// Bonus engine: a deposit-match bonus held in a separate wallet until its wagering
// requirement is met. Bets spend cash first, then bonus funds; the bonus converts to cash
// once enough has been wagered, and is forfeited on an early withdrawal or on expiry.

import type { PoolClient } from 'pg';
import { config } from './config.js';
import { AppError } from './errors.js';
import { houseAccounts, post, type PlayerLock } from './ledger.js';

export type BonusRow = {
  id: string;
  player_id: string;
  code: string;
  amount: number;
  wagering_required: number;
  wagering_progress: number;
  status: 'active' | 'completed' | 'forfeited' | 'expired';
  granted_at: Date;
  expires_at: Date;
};

/** The player's active bonus, if any. An expired one is forfeited here, on first touch. */
export async function loadActiveBonus(c: PoolClient, lock: PlayerLock): Promise<BonusRow | null> {
  const { rows } = await c.query("SELECT * FROM bonuses WHERE player_id = $1 AND status = 'active'", [lock.player.id]);
  const bonus = rows[0] as BonusRow | undefined;
  if (!bonus) return null;
  if (new Date(bonus.expires_at).getTime() <= Date.now()) {
    await closeBonus(c, lock, bonus, 'expired');
    return null;
  }
  return bonus;
}

/** Ends a bonus without paying it out: whatever is left in the bonus wallet returns to the house. */
export async function closeBonus(c: PoolClient, lock: PlayerLock, bonus: BonusRow, status: 'forfeited' | 'expired') {
  const house = await houseAccounts(c);
  const remaining = lock.bonus.balance;
  if (remaining > 0) {
    await post(c, {
      key: `bonus_forfeit:${bonus.id}`,
      type: 'bonus_forfeit',
      playerId: lock.player.id,
      amount: remaining,
      ref: bonus.id,
      meta: { reason: status },
      lock,
      postings: [
        { accountId: lock.bonus.id, amount: -remaining },
        { accountId: house.house_bonus, amount: remaining, house: true },
      ],
    });
  }
  await c.query('UPDATE bonuses SET status = $2, closed_at = now() WHERE id = $1', [bonus.id, status]);
}

/** Grants the welcome bonus against a deposit. One per player, ever. */
export async function grantWelcomeBonus(c: PoolClient, lock: PlayerLock, code: string, depositAmount: number) {
  if (code.toUpperCase() !== config.bonus.code) throw new AppError('BONUS_INVALID', 'That bonus code is not valid');
  const prior = await c.query('SELECT 1 FROM bonuses WHERE player_id = $1 LIMIT 1', [lock.player.id]);
  if (prior.rows[0]) throw new AppError('BONUS_ALREADY_CLAIMED', 'The welcome bonus can only be claimed once', 409);

  const amount = Math.min(Math.floor((depositAmount * config.bonus.matchPercent) / 100), config.bonus.maxAmount);
  const { rows } = await c.query(
    `INSERT INTO bonuses (player_id, code, amount, wagering_required, expires_at)
     VALUES ($1, $2, $3, $4, now() + make_interval(days => $5)) RETURNING *`,
    [lock.player.id, config.bonus.code, amount, amount * config.bonus.wageringMultiplier, config.bonus.validDays],
  );
  const bonus = rows[0] as BonusRow;
  const house = await houseAccounts(c);
  await post(c, {
    key: `bonus_grant:${bonus.id}`,
    type: 'bonus_grant',
    playerId: lock.player.id,
    amount,
    ref: bonus.id,
    lock,
    postings: [
      { accountId: house.house_bonus, amount: -amount, house: true },
      { accountId: lock.bonus.id, amount },
    ],
  });
  return bonus;
}

/** How much of a stake counts towards wagering for a game. */
export const wageringContribution = (game: string, stake: number) =>
  Math.floor(stake * (config.bonus.contribution[game] ?? 0));

export async function addWagering(c: PoolClient, bonus: BonusRow, delta: number) {
  if (delta === 0) return;
  await c.query('UPDATE bonuses SET wagering_progress = GREATEST(0, wagering_progress + $2) WHERE id = $1', [
    bonus.id,
    delta,
  ]);
}

/** Converts the bonus wallet to cash once the wagering requirement has been met. */
export async function convertIfComplete(c: PoolClient, lock: PlayerLock): Promise<boolean> {
  const { rows } = await c.query(
    "SELECT * FROM bonuses WHERE player_id = $1 AND status = 'active' AND wagering_progress >= wagering_required",
    [lock.player.id],
  );
  const bonus = rows[0] as BonusRow | undefined;
  if (!bonus) return false;
  const amount = lock.bonus.balance;
  if (amount > 0) {
    await post(c, {
      key: `bonus_convert:${bonus.id}`,
      type: 'bonus_convert',
      playerId: lock.player.id,
      amount,
      ref: bonus.id,
      lock,
      postings: [
        { accountId: lock.bonus.id, amount: -amount },
        { accountId: lock.cash.id, amount },
      ],
    });
  }
  await c.query("UPDATE bonuses SET status = 'completed', closed_at = now() WHERE id = $1", [bonus.id]);
  return true;
}

export const bonusView = (b: BonusRow | null) =>
  b && {
    id: b.id,
    code: b.code,
    amount: b.amount,
    wageringRequired: b.wagering_required,
    wageringProgress: Math.min(b.wagering_progress, b.wagering_required),
    expiresAt: b.expires_at,
  };
