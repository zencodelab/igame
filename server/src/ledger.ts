// Double-entry ledger. Every money movement is one transaction whose postings sum to zero,
// keyed by an idempotency key so a retried request can never move money twice.

import type { PoolClient } from 'pg';
import { pool, type Db } from './db.js';
import { AppError, notFound } from './errors.js';

export type TxType =
  | 'deposit' | 'withdrawal' | 'bet' | 'win' | 'rollback'
  | 'bonus_grant' | 'bonus_convert' | 'bonus_forfeit';

export type HouseKind = 'house_cashier' | 'house_games' | 'house_bonus';

export type PlayerRow = {
  id: string;
  email: string;
  password_hash: string;
  display_name: string;
  date_of_birth: Date;
  country: string;
  role: 'player' | 'admin';
  kyc_status: 'none' | 'pending' | 'verified' | 'rejected';
  kyc_full_name: string | null;
  kyc_document_type: string | null;
  excluded_until: Date | null;
  exclusion_kind: 'cool_off' | 'self_exclusion' | null;
  reality_check_minutes: number;
  created_at: Date;
};

type AccountRef = { id: number; balance: number };

/** A player's row, locked, with both wallet balances. Held for the whole money operation. */
export type PlayerLock = { player: PlayerRow; cash: AccountRef; bonus: AccountRef };

let houseCache: Record<HouseKind, number> | null = null;

export async function houseAccounts(db: Db = pool): Promise<Record<HouseKind, number>> {
  if (!houseCache) {
    const { rows } = await db.query('SELECT id, kind FROM accounts WHERE player_id IS NULL');
    houseCache = Object.fromEntries(rows.map((r) => [r.kind, r.id])) as Record<HouseKind, number>;
  }
  return houseCache;
}

export const resetHouseCache = () => {
  houseCache = null;
};

/**
 * Locks the player row. Every money operation for a player starts here, so two operations
 * for the same player run one after the other and never see a stale balance, while
 * different players do not block each other.
 */
export async function lockPlayer(c: PoolClient, playerId: string): Promise<PlayerLock> {
  const p = await c.query('SELECT * FROM players WHERE id = $1 FOR UPDATE', [playerId]);
  const player = p.rows[0] as PlayerRow | undefined;
  if (!player) throw notFound('Player');
  const { rows } = await c.query('SELECT id, kind, balance FROM accounts WHERE player_id = $1', [playerId]);
  const cash = rows.find((r) => r.kind === 'player_cash');
  const bonus = rows.find((r) => r.kind === 'player_bonus');
  if (!cash || !bonus) throw new Error(`player ${playerId} has no wallet accounts`);
  return {
    player,
    cash: { id: cash.id, balance: cash.balance },
    bonus: { id: bonus.id, balance: bonus.balance },
  };
}

export type Posting = { accountId: number; amount: number; house?: boolean };

export type PostInput = {
  key: string;
  type: TxType;
  playerId: string;
  amount: number;
  ref?: string;
  meta?: Record<string, unknown>;
  postings: Posting[];
  /** Kept in step with the new balances when given. */
  lock?: PlayerLock;
};

/**
 * Writes one ledger transaction. Returns created = false, and moves nothing, when the
 * idempotency key has been used before.
 */
export async function post(c: PoolClient, input: PostInput): Promise<{ id: string; created: boolean }> {
  const postings = input.postings.filter((p) => p.amount !== 0);
  if (postings.some((p) => !Number.isSafeInteger(p.amount))) throw new Error('postings must be integers');
  if (postings.reduce((sum, p) => sum + p.amount, 0) !== 0) throw new Error('postings do not balance');

  const inserted = await c.query(
    `INSERT INTO ledger_tx (idempotency_key, type, player_id, amount, ref, meta)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (idempotency_key) DO NOTHING
     RETURNING id`,
    [input.key, input.type, input.playerId, input.amount, input.ref ?? null, input.meta ?? {}],
  );
  if (!inserted.rows[0]) {
    const existing = await c.query('SELECT id FROM ledger_tx WHERE idempotency_key = $1', [input.key]);
    return { id: existing.rows[0].id, created: false };
  }
  const txId: string = inserted.rows[0].id;

  for (const p of postings) {
    let balanceAfter: number | null = null;
    if (!p.house) {
      try {
        const r = await c.query('UPDATE accounts SET balance = balance + $1 WHERE id = $2 RETURNING balance', [
          p.amount,
          p.accountId,
        ]);
        balanceAfter = r.rows[0].balance;
      } catch (err) {
        if ((err as { constraint?: string }).constraint === 'player_balance_not_negative') {
          throw new AppError('INSUFFICIENT_FUNDS', 'Not enough balance', 402);
        }
        throw err;
      }
      if (input.lock?.cash.id === p.accountId) input.lock.cash.balance = balanceAfter!;
      if (input.lock?.bonus.id === p.accountId) input.lock.bonus.balance = balanceAfter!;
    }
    await c.query('INSERT INTO ledger_entries (tx_id, account_id, amount, balance_after) VALUES ($1, $2, $3, $4)', [
      txId,
      p.accountId,
      p.amount,
      balanceAfter,
    ]);
  }
  return { id: txId, created: true };
}

export async function findTx(db: Db, key: string): Promise<{ id: string } | null> {
  const { rows } = await db.query('SELECT id FROM ledger_tx WHERE idempotency_key = $1', [key]);
  return rows[0] ?? null;
}

export async function balances(db: Db, playerId: string): Promise<{ cash: number; bonus: number }> {
  const { rows } = await db.query('SELECT kind, balance FROM accounts WHERE player_id = $1', [playerId]);
  return {
    cash: rows.find((r) => r.kind === 'player_cash')?.balance ?? 0,
    bonus: rows.find((r) => r.kind === 'player_bonus')?.balance ?? 0,
  };
}
