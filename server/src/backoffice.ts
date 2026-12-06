// Operator back office: revenue figures, per-game RTP, player risk flags, KYC decisions
// and a ledger reconciliation that proves the books balance.

import { pool, withTx } from './db.js';
import { AppError, notFound } from './errors.js';
import { audit } from './audit.js';
import { DICE_RTP } from './games/dice.js';
import { CRASH_RTP } from './games/crashMath.js';
import { SLOTS_RTP } from './games/slots.js';

export const THEORETICAL_RTP: Record<string, number> = { dice: DICE_RTP, crash: CRASH_RTP, slots: SLOTS_RTP };

export async function overview() {
  const [byType, byGame, liabilities, players, active, daily] = await Promise.all([
    pool.query('SELECT type, COUNT(*)::int AS count, COALESCE(SUM(amount), 0) AS total FROM ledger_tx GROUP BY type'),
    pool.query(
      `SELECT game, COUNT(*)::int AS rounds, COALESCE(SUM(stake), 0) AS turnover, COALESCE(SUM(payout), 0) AS payouts
       FROM bets WHERE status = 'settled' GROUP BY game ORDER BY game`,
    ),
    pool.query(
      `SELECT COALESCE(SUM(balance) FILTER (WHERE kind = 'player_cash'), 0) AS cash,
              COALESCE(SUM(balance) FILTER (WHERE kind = 'player_bonus'), 0) AS bonus
       FROM accounts WHERE player_id IS NOT NULL`,
    ),
    pool.query("SELECT COUNT(*)::int AS n FROM players WHERE role = 'player'"),
    pool.query("SELECT COUNT(DISTINCT player_id)::int AS n FROM bets WHERE created_at > now() - interval '1 day'"),
    pool.query(
      `SELECT to_char(date_trunc('day', created_at), 'YYYY-MM-DD') AS day,
              COALESCE(SUM(stake), 0) AS turnover, COALESCE(SUM(stake - payout), 0) AS ggr
       FROM bets WHERE status = 'settled' AND created_at > now() - interval '14 days'
       GROUP BY 1 ORDER BY 1`,
    ),
  ]);
  const total = (type: string) => byType.rows.find((r) => r.type === type)?.total ?? 0;
  const turnover = byGame.rows.reduce((s, r) => s + r.turnover, 0);
  const payouts = byGame.rows.reduce((s, r) => s + r.payouts, 0);
  const ggr = turnover - payouts;
  // Bonus money that reached players and was not taken back. Stakes funded by bonus count
  // in GGR, so the same amount comes off here to give revenue from real deposits only.
  const bonusCost = total('bonus_grant') - total('bonus_forfeit');
  return {
    deposits: total('deposit'),
    withdrawals: total('withdrawal'),
    turnover,
    payouts,
    ggr,
    bonusGranted: total('bonus_grant'),
    bonusForfeited: total('bonus_forfeit'),
    bonusConverted: total('bonus_convert'),
    bonusCost,
    ngr: ggr - bonusCost,
    playerLiabilities: liabilities.rows[0],
    players: players.rows[0].n,
    activePlayers24h: active.rows[0].n,
    games: byGame.rows.map((r) => ({
      game: r.game,
      rounds: r.rounds,
      turnover: r.turnover,
      payouts: r.payouts,
      ggr: r.turnover - r.payouts,
      actualRtp: r.turnover > 0 ? r.payouts / r.turnover : null,
      theoreticalRtp: THEORETICAL_RTP[r.game] ?? null,
    })),
    daily: daily.rows,
  };
}

const HIGH_LOSS_24H = 500_00;
const DEPOSIT_VELOCITY_24H = 5;

export async function listPlayers() {
  const { rows } = await pool.query(
    `SELECT p.id, p.email, p.display_name, p.country, p.kyc_status, p.excluded_until, p.exclusion_kind, p.created_at,
            COALESCE((SELECT balance FROM accounts a WHERE a.player_id = p.id AND a.kind = 'player_cash'), 0) AS cash,
            COALESCE((SELECT balance FROM accounts a WHERE a.player_id = p.id AND a.kind = 'player_bonus'), 0) AS bonus,
            COALESCE(d.deposits, 0) AS deposits, COALESCE(d.deposits_24h, 0)::int AS deposits_24h,
            COALESCE(b.bets, 0)::int AS bets, COALESCE(b.turnover, 0) AS turnover, COALESCE(b.payouts, 0) AS payouts,
            COALESCE(b.loss_24h, 0) AS loss_24h
     FROM players p
     LEFT JOIN LATERAL (
       SELECT SUM(amount) AS deposits, COUNT(*) FILTER (WHERE created_at > now() - interval '1 day') AS deposits_24h
       FROM ledger_tx t WHERE t.player_id = p.id AND t.type = 'deposit'
     ) d ON TRUE
     LEFT JOIN LATERAL (
       SELECT COUNT(*) AS bets, SUM(stake) AS turnover, SUM(payout) AS payouts,
              SUM(stake - payout) FILTER (WHERE created_at > now() - interval '1 day') AS loss_24h
       FROM bets x WHERE x.player_id = p.id AND x.status = 'settled'
     ) b ON TRUE
     WHERE p.role = 'player'
     ORDER BY p.created_at DESC LIMIT 200`,
  );
  return rows.map((r) => {
    const flags: string[] = [];
    if (r.kyc_status === 'pending') flags.push('KYC_PENDING');
    if (r.excluded_until && new Date(r.excluded_until).getTime() > Date.now()) flags.push('EXCLUDED');
    if (r.deposits_24h >= DEPOSIT_VELOCITY_24H) flags.push('DEPOSIT_VELOCITY');
    if (r.loss_24h >= HIGH_LOSS_24H) flags.push('HIGH_LOSS_24H');
    if (r.bets >= 100 && r.payouts > r.turnover * 1.5) flags.push('RTP_OUTLIER');
    return {
      id: r.id,
      email: r.email,
      displayName: r.display_name,
      country: r.country,
      kycStatus: r.kyc_status,
      excludedUntil: r.excluded_until,
      exclusionKind: r.exclusion_kind,
      cash: r.cash,
      bonus: r.bonus,
      deposits: r.deposits,
      bets: r.bets,
      turnover: r.turnover,
      ggr: r.turnover - r.payouts,
      flags,
      createdAt: r.created_at,
    };
  });
}

export async function decideKyc(adminId: string, playerId: string, status: 'verified' | 'rejected') {
  return withTx(async (c) => {
    const { rows } = await c.query('SELECT kyc_status FROM players WHERE id = $1 FOR UPDATE', [playerId]);
    if (!rows[0]) throw notFound('Player');
    if (rows[0].kyc_status !== 'pending') throw new AppError('KYC_NOT_PENDING', 'This player has no pending verification', 409);
    await c.query('UPDATE players SET kyc_status = $2 WHERE id = $1', [playerId, status]);
    await audit(c, { actorId: adminId, playerId, action: 'kyc.decided', detail: { status } });
    return { kycStatus: status };
  });
}

/** Independent checks that the ledger is internally consistent. Every one should pass. */
export async function reconcile() {
  const [sum, unbalanced, drift, house, liabilities, games] = await Promise.all([
    pool.query('SELECT COALESCE(SUM(amount), 0) AS total, COUNT(*)::int AS entries FROM ledger_entries'),
    pool.query('SELECT COUNT(*)::int AS n FROM (SELECT tx_id FROM ledger_entries GROUP BY tx_id HAVING SUM(amount) <> 0) x'),
    pool.query(
      `SELECT COUNT(*)::int AS n FROM accounts a
       WHERE a.player_id IS NOT NULL
         AND a.balance <> COALESCE((SELECT SUM(amount) FROM ledger_entries e WHERE e.account_id = a.id), 0)`,
    ),
    pool.query(
      `SELECT a.kind, COALESCE(SUM(e.amount), 0) AS balance
       FROM accounts a LEFT JOIN ledger_entries e ON e.account_id = a.id
       WHERE a.player_id IS NULL GROUP BY a.kind`,
    ),
    pool.query('SELECT COALESCE(SUM(balance), 0) AS total FROM accounts WHERE player_id IS NOT NULL'),
    pool.query(
      `SELECT COALESCE(SUM(amount) FILTER (WHERE type = 'bet'), 0)
            - COALESCE(SUM(amount) FILTER (WHERE type = 'win'), 0)
            - COALESCE(SUM(amount) FILTER (WHERE type = 'rollback'), 0) AS expected
       FROM ledger_tx`,
    ),
  ]);
  const houseBalance = Object.fromEntries(house.rows.map((r) => [r.kind, r.balance])) as Record<string, number>;
  const houseTotal = Object.values(houseBalance).reduce((s, v) => s + v, 0);
  const checks = [
    { name: 'All ledger entries sum to zero', ok: sum.rows[0].total === 0, detail: `sum = ${sum.rows[0].total}` },
    { name: 'Every transaction balances', ok: unbalanced.rows[0].n === 0, detail: `${unbalanced.rows[0].n} unbalanced` },
    { name: 'Player balances match their entries', ok: drift.rows[0].n === 0, detail: `${drift.rows[0].n} accounts differ` },
    {
      name: 'House accounts offset player balances',
      ok: houseTotal + liabilities.rows[0].total === 0,
      detail: `house ${houseTotal} + players ${liabilities.rows[0].total}`,
    },
    {
      name: 'Games account equals bets - wins - rollbacks',
      ok: (houseBalance.house_games ?? 0) === games.rows[0].expected,
      detail: `account ${houseBalance.house_games ?? 0}, expected ${games.rows[0].expected}`,
    },
  ];
  return { ok: checks.every((c) => c.ok), entries: sum.rows[0].entries, houseBalance, checks };
}

export async function auditTrail(limit = 100) {
  const { rows } = await pool.query(
    `SELECT l.id, l.action, l.detail, l.created_at, actor.email AS actor, subject.email AS player
     FROM audit_log l
     LEFT JOIN players actor ON actor.id = l.actor_id
     LEFT JOIN players subject ON subject.id = l.player_id
     ORDER BY l.id DESC LIMIT $1`,
    [limit],
  );
  return rows.map((r) => ({ id: r.id, action: r.action, detail: r.detail, actor: r.actor, player: r.player, createdAt: r.created_at }));
}
