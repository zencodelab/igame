// Per-player provably fair seed pairs for the instant games (dice, slots).

import type { PoolClient } from 'pg';
import { pool, withTx, type Db } from './db.js';
import { newClientSeed, newServerSeed, sha256Hex } from './fairness.js';
import { lockPlayer } from './ledger.js';

export async function createSeed(c: Db, playerId: string, clientSeed?: string) {
  const serverSeed = newServerSeed();
  await c.query(
    'INSERT INTO seeds (player_id, server_seed, server_seed_hash, client_seed) VALUES ($1, $2, $3, $4)',
    [playerId, serverSeed, sha256Hex(serverSeed), clientSeed ?? newClientSeed()],
  );
}

/** Uses up the next nonce of the player's active seed. Call with the player row locked. */
export async function takeNonce(c: PoolClient, playerId: string) {
  const { rows } = await c.query(
    `UPDATE seeds SET nonce = nonce + 1 WHERE player_id = $1 AND active
     RETURNING id, server_seed, server_seed_hash, client_seed, nonce - 1 AS nonce`,
    [playerId],
  );
  if (!rows[0]) throw new Error(`player ${playerId} has no active seed`);
  return rows[0] as { id: string; server_seed: string; server_seed_hash: string; client_seed: string; nonce: number };
}

export async function fairnessState(playerId: string) {
  const active = await pool.query(
    'SELECT server_seed_hash, client_seed, nonce, created_at FROM seeds WHERE player_id = $1 AND active',
    [playerId],
  );
  const previous = await pool.query(
    `SELECT server_seed, server_seed_hash, client_seed, nonce, revealed_at
     FROM seeds WHERE player_id = $1 AND NOT active ORDER BY revealed_at DESC LIMIT 10`,
    [playerId],
  );
  const a = active.rows[0];
  return {
    active: a && { serverSeedHash: a.server_seed_hash, clientSeed: a.client_seed, nonce: a.nonce, createdAt: a.created_at },
    previous: previous.rows.map((r) => ({
      serverSeed: r.server_seed,
      serverSeedHash: r.server_seed_hash,
      clientSeed: r.client_seed,
      betsPlaced: r.nonce,
      revealedAt: r.revealed_at,
    })),
  };
}

/**
 * Retires the active seed pair, revealing its server seed, and starts a new one. This is
 * also how a player changes their client seed: a pair is never edited after it has been used.
 */
export async function rotateSeed(playerId: string, clientSeed?: string) {
  await withTx(async (c) => {
    await lockPlayer(c, playerId);
    await c.query('UPDATE seeds SET active = FALSE, revealed_at = now() WHERE player_id = $1 AND active', [playerId]);
    await createSeed(c, playerId, clientSeed);
  });
  return fairnessState(playerId);
}
