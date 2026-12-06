// Responsible gaming: deposit / wager / loss limits, cool-off and self-exclusion.
//
// Rules that mirror what regulators ask for:
//   - a player can always make a limit stricter, effective at once;
//   - loosening or removing a limit only takes effect after a cooling-off delay;
//   - an exclusion cannot be lifted early, and blocks deposits and bets but never withdrawals.

import type { PoolClient } from 'pg';
import { config } from './config.js';
import { pool, withTx, type Db } from './db.js';
import { AppError } from './errors.js';
import { lockPlayer, type PlayerRow } from './ledger.js';
import { audit } from './audit.js';

export const LIMIT_KINDS = ['deposit', 'wager', 'loss'] as const;
export const LIMIT_PERIODS = ['day', 'week', 'month'] as const;
export type LimitKind = (typeof LIMIT_KINDS)[number];
export type LimitPeriod = (typeof LIMIT_PERIODS)[number];

/** Rolling windows, which are stricter than calendar ones: no reset at midnight. */
const PERIOD_DAYS: Record<LimitPeriod, number> = { day: 1, week: 7, month: 30 };

export const EXCLUSION_DAYS = {
  cool_off: { '24h': 1, '7d': 7, '30d': 30 },
  self_exclusion: { '6m': 183, '1y': 365, '5y': 1826 },
} as const;

type LimitRow = {
  kind: LimitKind;
  period: LimitPeriod;
  amount: number | null;
  pendingAmount: number | null;
  pendingEffectiveAt: Date | null;
};

/** Limits as they stand now: a pending change whose delay has passed counts as applied. */
async function effectiveLimits(db: Db, playerId: string): Promise<LimitRow[]> {
  const { rows } = await db.query(
    `SELECT kind, period,
            CASE WHEN pending_effective_at <= now() THEN pending_amount ELSE amount END AS amount,
            CASE WHEN pending_effective_at > now() THEN pending_amount END AS pending_amount,
            CASE WHEN pending_effective_at > now() THEN pending_effective_at END AS pending_effective_at
     FROM rg_limits WHERE player_id = $1`,
    [playerId],
  );
  return rows.map((r) => ({
    kind: r.kind,
    period: r.period,
    amount: r.amount,
    pendingAmount: r.pending_amount,
    pendingEffectiveAt: r.pending_effective_at,
  }));
}

type Usage = Record<LimitKind, Record<LimitPeriod, number>>;

async function usage(db: Db, playerId: string): Promise<Usage> {
  const dep = await db.query(
    `SELECT COALESCE(SUM(amount) FILTER (WHERE created_at > now() - interval '1 day'), 0)  AS day,
            COALESCE(SUM(amount) FILTER (WHERE created_at > now() - interval '7 days'), 0) AS week,
            COALESCE(SUM(amount), 0) AS month
     FROM ledger_tx WHERE player_id = $1 AND type = 'deposit' AND created_at > now() - interval '30 days'`,
    [playerId],
  );
  const bet = await db.query(
    `SELECT COALESCE(SUM(stake) FILTER (WHERE created_at > now() - interval '1 day'), 0)  AS wager_day,
            COALESCE(SUM(stake) FILTER (WHERE created_at > now() - interval '7 days'), 0) AS wager_week,
            COALESCE(SUM(stake), 0) AS wager_month,
            COALESCE(SUM(stake - payout) FILTER (WHERE created_at > now() - interval '1 day'), 0)  AS loss_day,
            COALESCE(SUM(stake - payout) FILTER (WHERE created_at > now() - interval '7 days'), 0) AS loss_week,
            COALESCE(SUM(stake - payout), 0) AS loss_month
     FROM bets WHERE player_id = $1 AND status <> 'void' AND created_at > now() - interval '30 days'`,
    [playerId],
  );
  const d = dep.rows[0];
  const b = bet.rows[0];
  return {
    deposit: { day: d.day, week: d.week, month: d.month },
    wager: { day: b.wager_day, week: b.wager_week, month: b.wager_month },
    // A net win is not "negative loss" to be spent: usage never drops below zero.
    loss: { day: Math.max(0, b.loss_day), week: Math.max(0, b.loss_week), month: Math.max(0, b.loss_month) },
  };
}

export async function limitsWithUsage(playerId: string) {
  const [limits, used] = await Promise.all([effectiveLimits(pool, playerId), usage(pool, playerId)]);
  return LIMIT_KINDS.flatMap((kind) =>
    LIMIT_PERIODS.map((period) => {
      const row = limits.find((l) => l.kind === kind && l.period === period);
      return {
        kind,
        period,
        amount: row?.amount ?? null,
        used: used[kind][period],
        pending: row?.pendingEffectiveAt
          ? { amount: row.pendingAmount, effectiveAt: row.pendingEffectiveAt }
          : null,
      };
    }),
  );
}

/** Sets or clears a limit. `amount = null` asks for the limit to be removed. */
export async function setLimit(playerId: string, kind: LimitKind, period: LimitPeriod, amount: number | null) {
  return withTx(async (c) => {
    await lockPlayer(c, playerId);
    const current = (await effectiveLimits(c, playerId)).find((l) => l.kind === kind && l.period === period);
    const active = current?.amount ?? null;
    const stricter = amount !== null && (active === null || amount <= active);

    let applied: 'now' | 'pending' | 'none';
    if (stricter) {
      await upsertLimit(c, playerId, kind, period, amount, null, null);
      applied = 'now';
    } else if (active === null) {
      // Removing a limit that does not exist.
      applied = 'none';
    } else {
      await c.query(
        `INSERT INTO rg_limits (player_id, kind, period, amount, pending_amount, pending_effective_at)
         VALUES ($1, $2, $3, $4, $5, now() + make_interval(hours => $6))
         ON CONFLICT (player_id, kind, period) DO UPDATE
           SET amount = EXCLUDED.amount, pending_amount = EXCLUDED.pending_amount,
               pending_effective_at = EXCLUDED.pending_effective_at, updated_at = now()`,
        [playerId, kind, period, active, amount, config.rg.increaseDelayHours],
      );
      applied = 'pending';
    }
    await audit(c, { actorId: playerId, playerId, action: 'rg.limit_set', detail: { kind, period, amount, applied } });
    return applied;
  });
}

async function upsertLimit(
  c: PoolClient,
  playerId: string,
  kind: LimitKind,
  period: LimitPeriod,
  amount: number | null,
  pendingAmount: number | null,
  pendingAt: Date | null,
) {
  await c.query(
    `INSERT INTO rg_limits (player_id, kind, period, amount, pending_amount, pending_effective_at)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (player_id, kind, period) DO UPDATE
       SET amount = EXCLUDED.amount, pending_amount = EXCLUDED.pending_amount,
           pending_effective_at = EXCLUDED.pending_effective_at, updated_at = now()`,
    [playerId, kind, period, amount, pendingAmount, pendingAt],
  );
}

const PERIOD_LABEL: Record<LimitPeriod, string> = { day: '24-hour', week: '7-day', month: '30-day' };

async function assertWithinLimits(c: PoolClient, playerId: string, checks: { kind: LimitKind; add: number }[]) {
  const limits = (await effectiveLimits(c, playerId)).filter((l) => l.amount !== null);
  if (limits.length === 0) return;
  const used = await usage(c, playerId);
  for (const { kind, add } of checks) {
    for (const limit of limits.filter((l) => l.kind === kind)) {
      const soFar = used[kind][limit.period];
      if (soFar + add > limit.amount!) {
        throw new AppError('RG_LIMIT_REACHED', `This would go over your ${PERIOD_LABEL[limit.period]} ${kind} limit`, 403, {
          kind,
          period: limit.period,
          limit: limit.amount,
          used: soFar,
          remaining: Math.max(0, limit.amount! - soFar),
        });
      }
    }
  }
}

export const assertDepositWithinLimits = (c: PoolClient, playerId: string, amount: number) =>
  assertWithinLimits(c, playerId, [{ kind: 'deposit', add: amount }]);

/** A stake counts in full against the loss limit: the check has to hold if the bet loses. */
export const assertBetWithinLimits = (c: PoolClient, playerId: string, stake: number) =>
  assertWithinLimits(c, playerId, [
    { kind: 'wager', add: stake },
    { kind: 'loss', add: stake },
  ]);

export function isExcluded(player: Pick<PlayerRow, 'excluded_until'>): boolean {
  return player.excluded_until !== null && new Date(player.excluded_until).getTime() > Date.now();
}

export function assertNotExcluded(player: PlayerRow) {
  if (isExcluded(player)) {
    throw new AppError('RG_EXCLUDED', 'Your account is in a break period: deposits and play are paused', 403, {
      kind: player.exclusion_kind,
      until: player.excluded_until,
    });
  }
}

/** Starts a cool-off or self-exclusion. It can be extended, never shortened. */
export async function exclude(playerId: string, kind: keyof typeof EXCLUSION_DAYS, duration: string) {
  const days = (EXCLUSION_DAYS[kind] as Record<string, number>)[duration];
  if (!days) throw new AppError('INVALID_DURATION', 'That duration is not available');
  return withTx(async (c) => {
    await lockPlayer(c, playerId);
    const { rows } = await c.query(
      `UPDATE players
       SET excluded_until = GREATEST(COALESCE(excluded_until, now()), now() + make_interval(days => $2)),
           exclusion_kind = CASE WHEN exclusion_kind = 'self_exclusion' AND excluded_until > now()
                                 THEN 'self_exclusion' ELSE $3 END
       WHERE id = $1 RETURNING excluded_until, exclusion_kind`,
      [playerId, days, kind],
    );
    await audit(c, { actorId: playerId, playerId, action: 'rg.excluded', detail: { kind, duration } });
    return { excludedUntil: rows[0].excluded_until as Date, exclusionKind: rows[0].exclusion_kind as string };
  });
}

/** Time played, amount staked and net result since login, for the reality-check reminder. */
export async function sessionStats(playerId: string, sessionStart: Date) {
  const { rows } = await pool.query(
    `SELECT COUNT(*)::int AS bets, COALESCE(SUM(stake), 0) AS wagered, COALESCE(SUM(payout - stake), 0) AS net
     FROM bets WHERE player_id = $1 AND status <> 'void' AND created_at >= $2`,
    [playerId, sessionStart],
  );
  return { startedAt: sessionStart, bets: rows[0].bets, wagered: rows[0].wagered, net: rows[0].net };
}
