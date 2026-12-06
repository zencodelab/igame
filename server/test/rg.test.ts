import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { pool } from '../src/db.js';
import { deposit, withdraw } from '../src/wallet.js';
import { placeDiceBet } from '../src/betting.js';
import { exclude, limitsWithUsage, setLimit } from '../src/rg.js';
import { codeOf, key, newPlayer, resetDb } from './helpers.js';

beforeEach(resetDb);
afterAll(() => pool.end());

const limit = async (playerId: string, kind: string, period: string) =>
  (await limitsWithUsage(playerId)).find((l) => l.kind === kind && l.period === period)!;

describe('limits', () => {
  it('blocks a deposit that would pass the limit and allows one that fits', async () => {
    const p = await newPlayer();
    await setLimit(p.id, 'deposit', 'day', 100_00);
    await deposit(p.id, 60_00, key());
    expect(await codeOf(() => deposit(p.id, 50_00, key()))).toBe('RG_LIMIT_REACHED');
    await deposit(p.id, 40_00, key());
    expect((await limit(p.id, 'deposit', 'day')).used).toBe(100_00);
  });

  it('applies a lower limit at once', async () => {
    const p = await newPlayer();
    await setLimit(p.id, 'deposit', 'week', 500_00);
    expect(await setLimit(p.id, 'deposit', 'week', 200_00)).toBe('now');
    expect((await limit(p.id, 'deposit', 'week')).amount).toBe(200_00);
  });

  it('holds a higher limit back until the cooling-off delay has passed', async () => {
    const p = await newPlayer();
    await setLimit(p.id, 'deposit', 'day', 100_00);
    expect(await setLimit(p.id, 'deposit', 'day', 900_00)).toBe('pending');

    const pending = await limit(p.id, 'deposit', 'day');
    expect(pending.amount).toBe(100_00);
    expect(pending.pending?.amount).toBe(900_00);
    expect(await codeOf(() => deposit(p.id, 150_00, key()))).toBe('RG_LIMIT_REACHED');

    // Time passes.
    await pool.query("UPDATE rg_limits SET pending_effective_at = now() - interval '1 minute' WHERE player_id = $1", [p.id]);
    const after = await limit(p.id, 'deposit', 'day');
    expect(after.amount).toBe(900_00);
    expect(after.pending).toBeNull();
    await deposit(p.id, 150_00, key());
  });

  it('delays removing a limit in the same way', async () => {
    const p = await newPlayer();
    await setLimit(p.id, 'wager', 'day', 10_00);
    expect(await setLimit(p.id, 'wager', 'day', null)).toBe('pending');
    expect((await limit(p.id, 'wager', 'day')).amount).toBe(10_00);
    await pool.query("UPDATE rg_limits SET pending_effective_at = now() - interval '1 minute' WHERE player_id = $1", [p.id]);
    expect((await limit(p.id, 'wager', 'day')).amount).toBeNull();
  });

  it('stops play at the wager limit', async () => {
    const p = await newPlayer({ cash: 100_00 });
    await setLimit(p.id, 'wager', 'day', 5_00);
    await placeDiceBet(p.id, key(), 3_00, { target: 50, direction: 'under' });
    expect(await codeOf(() => placeDiceBet(p.id, key(), 3_00, { target: 50, direction: 'under' }))).toBe('RG_LIMIT_REACHED');
    await placeDiceBet(p.id, key(), 2_00, { target: 50, direction: 'under' });
  });

  it('counts the whole stake against the loss limit before the bet is placed', async () => {
    const p = await newPlayer({ cash: 100_00 });
    await setLimit(p.id, 'loss', 'day', 4_00);
    expect(await codeOf(() => placeDiceBet(p.id, key(), 5_00, { target: 50, direction: 'under' }))).toBe('RG_LIMIT_REACHED');
    await placeDiceBet(p.id, key(), 4_00, { target: 50, direction: 'under' });
  });
});

describe('exclusion', () => {
  it('blocks deposits and bets but never a withdrawal', async () => {
    const p = await newPlayer({ cash: 100_00 });
    await exclude(p.id, 'cool_off', '24h');
    expect(await codeOf(() => deposit(p.id, 10_00, key()))).toBe('RG_EXCLUDED');
    expect(await codeOf(() => placeDiceBet(p.id, key(), 1_00, { target: 50, direction: 'under' }))).toBe('RG_EXCLUDED');
    const out = await withdraw(p.id, 100_00, key());
    expect(out.balances.cash).toBe(0);
  });

  it('can be extended but not shortened', async () => {
    const p = await newPlayer();
    const long = await exclude(p.id, 'self_exclusion', '6m');
    const short = await exclude(p.id, 'cool_off', '24h');
    expect(short.excludedUntil.getTime()).toBe(long.excludedUntil.getTime());
    expect(short.exclusionKind).toBe('self_exclusion');
    const longer = await exclude(p.id, 'self_exclusion', '1y');
    expect(longer.excludedUntil.getTime()).toBeGreaterThan(long.excludedUntil.getTime());
  });

  it('rejects a duration that is not on the list', async () => {
    const p = await newPlayer();
    expect(await codeOf(() => exclude(p.id, 'cool_off', '5m'))).toBe('INVALID_DURATION');
  });
});
