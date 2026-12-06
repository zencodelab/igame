// Cashier: deposits, withdrawals and the player's transaction history.
// This is a demo cashier: no payment provider is connected and no real money moves.

import { config } from './config.js';
import { pool, withTx } from './db.js';
import { AppError } from './errors.js';
import { balances, findTx, houseAccounts, lockPlayer, post } from './ledger.js';
import { bonusView, closeBonus, grantWelcomeBonus, loadActiveBonus, type BonusRow } from './bonus.js';
import { assertDepositWithinLimits, assertNotExcluded } from './rg.js';

export async function deposit(playerId: string, amount: number, requestKey: string, bonusCode?: string) {
  if (!Number.isSafeInteger(amount) || amount < config.minDeposit || amount > config.maxDeposit) {
    throw new AppError('INVALID_AMOUNT', 'Deposit amount is outside the allowed range');
  }
  const key = `deposit:${playerId}:${requestKey}`;
  return withTx(async (c) => {
    const lock = await lockPlayer(c, playerId);
    if (await findTx(c, key)) return { replayed: true, balances: await balances(c, playerId), bonus: null };

    assertNotExcluded(lock.player);
    await loadActiveBonus(c, lock);
    await assertDepositWithinLimits(c, playerId, amount);

    const house = await houseAccounts(c);
    await post(c, {
      key,
      type: 'deposit',
      playerId,
      amount,
      lock,
      postings: [
        { accountId: house.house_cashier, amount: -amount, house: true },
        { accountId: lock.cash.id, amount },
      ],
    });
    let bonus: BonusRow | null = null;
    if (bonusCode) bonus = await grantWelcomeBonus(c, lock, bonusCode, amount);
    return {
      replayed: false,
      balances: { cash: lock.cash.balance, bonus: lock.bonus.balance },
      bonus: bonusView(bonus),
    };
  });
}

export async function withdraw(playerId: string, amount: number, requestKey: string, forfeitBonus = false) {
  if (!Number.isSafeInteger(amount) || amount <= 0) throw new AppError('INVALID_AMOUNT', 'Withdrawal amount is not valid');
  const key = `withdrawal:${playerId}:${requestKey}`;
  return withTx(async (c) => {
    const lock = await lockPlayer(c, playerId);
    if (await findTx(c, key)) return { replayed: true, balances: await balances(c, playerId) };

    // An excluded player can still withdraw: a break must never trap someone's money.
    if (lock.player.kyc_status !== 'verified') {
      throw new AppError('KYC_REQUIRED', 'Identity verification is needed before a withdrawal', 403);
    }
    const bonus = await loadActiveBonus(c, lock);
    if (amount > lock.cash.balance) throw new AppError('INSUFFICIENT_FUNDS', 'Not enough cash balance', 402);
    if (bonus) {
      if (!forfeitBonus) {
        throw new AppError('BONUS_ACTIVE', 'Withdrawing now forfeits your active bonus', 409, {
          bonusBalance: lock.bonus.balance,
        });
      }
      await closeBonus(c, lock, bonus, 'forfeited');
    }
    const house = await houseAccounts(c);
    await post(c, {
      key,
      type: 'withdrawal',
      playerId,
      amount,
      lock,
      postings: [
        { accountId: lock.cash.id, amount: -amount },
        { accountId: house.house_cashier, amount, house: true },
      ],
    });
    return { replayed: false, balances: { cash: lock.cash.balance, bonus: lock.bonus.balance } };
  });
}

export async function walletState(playerId: string) {
  const [bal, bonus] = await Promise.all([
    balances(pool, playerId),
    pool.query("SELECT * FROM bonuses WHERE player_id = $1 AND status = 'active' AND expires_at > now()", [playerId]),
  ]);
  return { balances: bal, bonus: bonusView((bonus.rows[0] as BonusRow | undefined) ?? null) };
}

/** The player's own ledger lines, newest first, with the balance after each. */
export async function transactions(playerId: string, limit = 50) {
  const { rows } = await pool.query(
    `SELECT t.id, t.type, t.created_at, t.ref, a.kind AS wallet, e.amount, e.balance_after
     FROM ledger_entries e
     JOIN ledger_tx t ON t.id = e.tx_id
     JOIN accounts a ON a.id = e.account_id
     WHERE a.player_id = $1
     ORDER BY e.id DESC LIMIT $2`,
    [playerId, limit],
  );
  return rows.map((r) => ({
    id: r.id,
    type: r.type,
    wallet: r.wallet === 'player_cash' ? 'cash' : 'bonus',
    amount: r.amount,
    balanceAfter: r.balance_after,
    ref: r.ref,
    createdAt: r.created_at,
  }));
}
