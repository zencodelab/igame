import type { Db } from './db.js';

/** Records who did what to which player. Limits, exclusions and KYC decisions all land here. */
export async function audit(
  db: Db,
  entry: { actorId: string | null; playerId: string | null; action: string; detail?: Record<string, unknown> },
) {
  await db.query('INSERT INTO audit_log (actor_id, player_id, action, detail) VALUES ($1, $2, $3, $4)', [
    entry.actorId,
    entry.playerId,
    entry.action,
    entry.detail ?? {},
  ]);
}
