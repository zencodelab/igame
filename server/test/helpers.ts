import { randomUUID } from 'node:crypto';
import { pool } from '../src/db.js';
import { resetHouseCache } from '../src/ledger.js';
import { register } from '../src/players.js';
import { deposit } from '../src/wallet.js';

/** Empties every table. TRUNCATE is not stopped by the append-only row triggers. */
export async function resetDb() {
  await pool.query(
    `TRUNCATE audit_log, rg_limits, bets, crash_rounds, bonuses, seeds, ledger_entries, ledger_tx,
              accounts, sessions, players RESTART IDENTITY CASCADE`,
  );
  await pool.query("INSERT INTO accounts (kind) VALUES ('house_cashier'), ('house_games'), ('house_bonus')");
  resetHouseCache();
}

export const key = () => randomUUID();

export async function newPlayer(opts: { cash?: number; bonusCode?: string; verified?: boolean } = {}) {
  const player = await register({
    email: `${randomUUID()}@example.test`,
    password: 'test-password-123',
    displayName: 'Tester',
    dateOfBirth: '1990-05-05',
    country: 'AE',
    kycStatus: opts.verified === false ? 'none' : 'verified',
  });
  if (opts.cash) await deposit(player.id, opts.cash, key(), opts.bonusCode);
  return player;
}

/** Runs `fn` and returns the AppError code it throws, or null if it succeeds. */
export async function codeOf(fn: () => Promise<unknown>): Promise<string | null> {
  try {
    await fn();
    return null;
  } catch (err) {
    return (err as { code?: string }).code ?? String(err);
  }
}
