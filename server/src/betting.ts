// Bet placement and settlement. Games never touch balances directly: they go through
// bet / win / rollback here, each a ledger transaction keyed by the bet id, which is the
// same contract a game provider uses against an operator's wallet ("seamless wallet").

import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { config } from './config.js';
import { pool, withTx } from './db.js';
import { AppError, notFound } from './errors.js';
import { floats } from './fairness.js';
import { houseAccounts, lockPlayer, post, type PlayerLock } from './ledger.js';
import { addWagering, convertIfComplete, loadActiveBonus, wageringContribution, type BonusRow } from './bonus.js';
import { assertBetWithinLimits, assertNotExcluded } from './rg.js';
import { takeNonce } from './seeds.js';
import { diceWinningOutcomes, playDice, type DiceParams } from './games/dice.js';
import { playSlots, SLOT_LINES } from './games/slots.js';

export type Game = 'dice' | 'slots' | 'crash';

type GameResult = { payout: number; multiplier: number; outcome: Record<string, unknown> };

type StakeSplit = { stakeCash: number; stakeBonus: number; bonus: BonusRow | null };

/** Checks every rule a stake must pass, then decides how much comes from cash and from bonus. */
async function authoriseStake(c: PoolClient, lock: PlayerLock, stake: number): Promise<StakeSplit> {
  if (!Number.isSafeInteger(stake) || stake < config.minBet || stake > config.maxBet) {
    throw new AppError('INVALID_STAKE', 'Stake is outside the allowed range');
  }
  assertNotExcluded(lock.player);
  const bonus = await loadActiveBonus(c, lock);
  if (bonus && stake > config.bonus.maxBet) {
    throw new AppError('BONUS_MAX_BET', 'Stake is above the maximum allowed while a bonus is active', 403, {
      maxBet: config.bonus.maxBet,
    });
  }
  await assertBetWithinLimits(c, lock.player.id, stake);

  const stakeCash = Math.min(lock.cash.balance, stake);
  const stakeBonus = stake - stakeCash;
  if (stakeBonus > 0 && (!bonus || lock.bonus.balance < stakeBonus)) {
    throw new AppError('INSUFFICIENT_FUNDS', 'Not enough balance', 402);
  }
  return { stakeCash, stakeBonus, bonus };
}

async function postStake(c: PoolClient, lock: PlayerLock, betId: string, game: Game, split: StakeSplit) {
  const house = await houseAccounts(c);
  const stake = split.stakeCash + split.stakeBonus;
  await post(c, {
    key: `bet:${betId}`,
    type: 'bet',
    playerId: lock.player.id,
    amount: stake,
    ref: betId,
    meta: { game },
    lock,
    postings: [
      { accountId: lock.cash.id, amount: -split.stakeCash },
      { accountId: lock.bonus.id, amount: -split.stakeBonus },
      { accountId: house.house_games, amount: stake, house: true },
    ],
  });
  if (split.bonus) await addWagering(c, split.bonus, wageringContribution(game, stake));
}

/**
 * Splits a payout between the wallets in the same proportion the stake was funded.
 * `bonusStatus` is the state of the bonus that part-funded the stake: winnings from bonus
 * funds stay in the bonus wallet while it is active, become cash once it has completed,
 * and are void if it was forfeited or expired in the meantime.
 */
export function splitPayout(payout: number, stake: number, stakeBonus: number, bonusStatus: string | null) {
  if (stakeBonus === 0 || payout === 0) return { cash: payout, bonus: 0, voided: 0 };
  const bonusShare = Math.ceil((payout * stakeBonus) / stake);
  if (bonusStatus === 'active') return { cash: payout - bonusShare, bonus: bonusShare, voided: 0 };
  if (bonusStatus === 'completed') return { cash: payout, bonus: 0, voided: 0 };
  return { cash: payout - bonusShare, bonus: 0, voided: bonusShare };
}

async function postWin(c: PoolClient, lock: PlayerLock, betId: string, game: Game, cash: number, bonus: number) {
  if (cash + bonus === 0) return;
  const house = await houseAccounts(c);
  await post(c, {
    key: `win:${betId}`,
    type: 'win',
    playerId: lock.player.id,
    amount: cash + bonus,
    ref: betId,
    meta: { game },
    lock,
    postings: [
      { accountId: house.house_games, amount: -(cash + bonus), house: true },
      { accountId: lock.cash.id, amount: cash },
      { accountId: lock.bonus.id, amount: bonus },
    ],
  });
}

const BET_COLUMNS = `b.id, b.game, b.stake, b.stake_cash, b.stake_bonus, b.payout, b.multiplier, b.status,
  b.params, b.outcome, b.nonce, b.round_id, b.created_at, b.settled_at,
  s.server_seed_hash, s.client_seed, CASE WHEN s.active THEN NULL ELSE s.server_seed END AS server_seed`;

type BetView = ReturnType<typeof betView>;

function betView(r: Record<string, any>) {
  return {
    id: r.id as string,
    game: r.game as Game,
    stake: r.stake as number,
    stakeCash: r.stake_cash as number,
    stakeBonus: r.stake_bonus as number,
    payout: r.payout as number,
    multiplier: r.multiplier as number | null,
    status: r.status as 'open' | 'settled' | 'void',
    params: r.params,
    outcome: r.outcome,
    roundId: r.round_id as number | null,
    fairness: r.server_seed_hash
      ? { serverSeedHash: r.server_seed_hash, clientSeed: r.client_seed, nonce: r.nonce, serverSeed: r.server_seed }
      : null,
    createdAt: r.created_at as Date,
    settledAt: r.settled_at as Date | null,
  };
}

async function loadBet(c: PoolClient, where: string, args: unknown[]): Promise<BetView | null> {
  const { rows } = await c.query(`SELECT ${BET_COLUMNS} FROM bets b LEFT JOIN seeds s ON s.id = b.seed_id WHERE ${where}`, args);
  return rows[0] ? betView(rows[0]) : null;
}

export type BetResponse = { bet: BetView; balances: { cash: number; bonus: number }; replayed: boolean };

/** A bet that is placed and settled in one step (dice, slots), inside one database transaction. */
async function placeInstantBet(
  playerId: string,
  game: Game,
  requestKey: string,
  stake: number,
  params: Record<string, unknown>,
  floatCount: number,
  resolve: (u: number[]) => GameResult,
): Promise<BetResponse> {
  return withTx(async (c) => {
    const lock = await lockPlayer(c, playerId);
    const existing = await loadBet(c, 'b.player_id = $1 AND b.request_key = $2', [playerId, requestKey]);
    if (existing) return { bet: existing, balances: { cash: lock.cash.balance, bonus: lock.bonus.balance }, replayed: true };

    const split = await authoriseStake(c, lock, stake);
    const seed = await takeNonce(c, playerId);
    const result = resolve(floats(seed.server_seed, seed.client_seed, seed.nonce, floatCount));
    const pay = splitPayout(result.payout, stake, split.stakeBonus, split.bonus ? 'active' : null);

    const betId = randomUUID();
    await c.query(
      `INSERT INTO bets (id, player_id, game, request_key, stake, stake_cash, stake_bonus, bonus_id, payout,
                         payout_cash, payout_bonus, multiplier, status, seed_id, nonce, params, outcome, settled_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'settled', $13, $14, $15, $16, now())`,
      [
        betId, playerId, game, requestKey, stake, split.stakeCash, split.stakeBonus, split.bonus?.id ?? null,
        result.payout, pay.cash, pay.bonus, result.multiplier, seed.id, seed.nonce, params, result.outcome,
      ],
    );
    await postStake(c, lock, betId, game, split);
    await postWin(c, lock, betId, game, pay.cash, pay.bonus);
    await convertIfComplete(c, lock);

    const bet = (await loadBet(c, 'b.id = $1', [betId]))!;
    return { bet, balances: { cash: lock.cash.balance, bonus: lock.bonus.balance }, replayed: false };
  });
}

export function placeDiceBet(playerId: string, requestKey: string, stake: number, params: DiceParams) {
  if (diceWinningOutcomes(params) === null) {
    throw new AppError('INVALID_TARGET', 'Target must give a win chance between 1% and 98%');
  }
  return placeInstantBet(playerId, 'dice', requestKey, stake, params, 1, ([u]) => playDice(u!, stake, params));
}

export function placeSlotsSpin(playerId: string, requestKey: string, stake: number) {
  if (stake % SLOT_LINES !== 0) throw new AppError('INVALID_STAKE', `Stake must be a multiple of ${SLOT_LINES} units`);
  return placeInstantBet(playerId, 'slots', requestKey, stake, { lines: SLOT_LINES }, 3, (u) =>
    playSlots([u[0]!, u[1]!, u[2]!], stake),
  );
}

// ---------------------------------------------------------------------------
// Crash: the stake is taken when the bet is placed and the bet settles later.
// ---------------------------------------------------------------------------

export async function placeCrashBet(
  playerId: string,
  roundId: number,
  requestKey: string,
  stake: number,
  autoCashout: number | null,
): Promise<BetResponse> {
  return withTx(async (c) => {
    const lock = await lockPlayer(c, playerId);
    const existing = await loadBet(c, 'b.player_id = $1 AND b.request_key = $2', [playerId, requestKey]);
    if (existing) return { bet: existing, balances: { cash: lock.cash.balance, bonus: lock.bonus.balance }, replayed: true };
    const inRound = await c.query('SELECT 1 FROM bets WHERE player_id = $1 AND round_id = $2', [playerId, roundId]);
    if (inRound.rows[0]) throw new AppError('ALREADY_BET', 'You already have a bet in this round', 409);

    const split = await authoriseStake(c, lock, stake);
    const betId = randomUUID();
    await c.query(
      `INSERT INTO bets (id, player_id, game, request_key, round_id, stake, stake_cash, stake_bonus, bonus_id, status, params)
       VALUES ($1, $2, 'crash', $3, $4, $5, $6, $7, $8, 'open', $9)`,
      [betId, playerId, requestKey, roundId, stake, split.stakeCash, split.stakeBonus, split.bonus?.id ?? null, { autoCashout }],
    );
    await postStake(c, lock, betId, 'crash', split);
    const bet = (await loadBet(c, 'b.id = $1', [betId]))!;
    return { bet, balances: { cash: lock.cash.balance, bonus: lock.bonus.balance }, replayed: false };
  });
}

/** Locks the player who owns a bet, then the bet itself. Returns null if the bet is not open. */
async function lockOpenBet(c: PoolClient, betId: string) {
  const owner = await c.query('SELECT player_id FROM bets WHERE id = $1', [betId]);
  if (!owner.rows[0]) throw notFound('Bet');
  const lock = await lockPlayer(c, owner.rows[0].player_id);
  const { rows } = await c.query(
    `SELECT b.*, bo.status AS bonus_status FROM bets b LEFT JOIN bonuses bo ON bo.id = b.bonus_id
     WHERE b.id = $1 AND b.status = 'open' FOR UPDATE OF b`,
    [betId],
  );
  return rows[0] ? { lock, bet: rows[0] as Record<string, any> } : null;
}

/** Pays an open crash bet at `multiplier`. Does nothing if the bet has already been settled. */
export async function settleCrashWin(betId: string, multiplier: number): Promise<{ payout: number } | null> {
  return withTx(async (c) => {
    const found = await lockOpenBet(c, betId);
    if (!found) return null;
    const { lock, bet } = found;
    await loadActiveBonus(c, lock);
    const payout = Math.floor((bet.stake * Math.round(multiplier * 100)) / 100);
    const refreshed = bet.bonus_id
      ? (await c.query('SELECT status FROM bonuses WHERE id = $1', [bet.bonus_id])).rows[0].status
      : null;
    const pay = splitPayout(payout, bet.stake, bet.stake_bonus, refreshed);
    const paid = pay.cash + pay.bonus;
    await c.query(
      `UPDATE bets SET status = 'settled', payout = $2, payout_cash = $3, payout_bonus = $4, multiplier = $5,
                       outcome = $6, settled_at = now() WHERE id = $1`,
      [betId, paid, pay.cash, pay.bonus, multiplier, { cashedOutAt: multiplier, bonusShareVoided: pay.voided }],
    );
    await postWin(c, lock, betId, 'crash', pay.cash, pay.bonus);
    await convertIfComplete(c, lock);
    return { payout: paid };
  });
}

/** Marks every bet still open in a crashed round as lost. No money moves: the stake was already taken. */
export async function settleCrashLosers(roundId: number, crashPoint: number) {
  await pool.query(
    `UPDATE bets SET status = 'settled', payout = 0, multiplier = 0, outcome = $2, settled_at = now()
     WHERE round_id = $1 AND status = 'open'`,
    [roundId, { crashedAt: crashPoint }],
  );
}

/** Cancels an open bet and returns the stake with a rollback transaction. */
export async function voidBet(betId: string, reason: string): Promise<boolean> {
  return withTx(async (c) => {
    const found = await lockOpenBet(c, betId);
    if (!found) return false;
    const { lock, bet } = found;
    const bonus = await loadActiveBonus(c, lock);
    // Bonus funds only go back to a bonus that is still running; otherwise they stay forfeited.
    const bonusBack = bonus && bonus.id === bet.bonus_id ? bet.stake_bonus : 0;
    const total = bet.stake_cash + bonusBack;
    const house = await houseAccounts(c);
    if (total > 0) {
      await post(c, {
        key: `rollback:${betId}`,
        type: 'rollback',
        playerId: lock.player.id,
        amount: total,
        ref: betId,
        meta: { reason },
        lock,
        postings: [
          { accountId: house.house_games, amount: -total, house: true },
          { accountId: lock.cash.id, amount: bet.stake_cash },
          { accountId: lock.bonus.id, amount: bonusBack },
        ],
      });
    }
    if (bonus && bonus.id === bet.bonus_id) await addWagering(c, bonus, -wageringContribution(bet.game, bet.stake));
    await c.query(
      `UPDATE bets SET status = 'void', outcome = $2, settled_at = now() WHERE id = $1`,
      [betId, { voided: reason }],
    );
    return true;
  });
}

export async function betHistory(playerId: string, limit = 30) {
  const { rows } = await pool.query(
    `SELECT ${BET_COLUMNS} FROM bets b LEFT JOIN seeds s ON s.id = b.seed_id
     WHERE b.player_id = $1 ORDER BY b.created_at DESC LIMIT $2`,
    [playerId, limit],
  );
  return rows.map(betView);
}
