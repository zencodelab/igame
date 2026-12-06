import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { config } from '../src/config.js';
import { pool } from '../src/db.js';
import { balances } from '../src/ledger.js';
import { placeCrashBet, settleCrashLosers, settleCrashWin, voidBet } from '../src/betting.js';
import { CrashEngine } from '../src/crashEngine.js';
import { buildCrashChain, crashPointFromSeed } from '../src/games/crashMath.js';
import { sha256Hex } from '../src/fairness.js';
import { reconcile } from '../src/backoffice.js';
import { codeOf, key, newPlayer, resetDb } from './helpers.js';

beforeEach(resetDb);
afterAll(() => pool.end());

async function newRound() {
  const { rows } = await pool.query(
    "INSERT INTO crash_rounds (chain_no, chain_index, seed_hash, status) VALUES (9, (random() * 1e9)::int, 'h', 'betting') RETURNING id",
  );
  return rows[0].id as number;
}

describe('crash settlement', () => {
  it('takes the stake at once and pays stake x multiplier, rounded down, on cash-out', async () => {
    const p = await newPlayer({ cash: 100_00 });
    const round = await newRound();
    const placed = await placeCrashBet(p.id, round, key(), 3_33, null);
    expect(placed.balances.cash).toBe(100_00 - 3_33);
    expect(await settleCrashWin(placed.bet.id, 2.55)).toEqual({ payout: 849 });
    expect((await balances(pool, p.id)).cash).toBe(100_00 - 3_33 + 8_49);
  });

  it('pays a bet once even if it is settled twice at the same moment', async () => {
    const p = await newPlayer({ cash: 100_00 });
    const placed = await placeCrashBet(p.id, await newRound(), key(), 10_00, null);
    const results = await Promise.all([1, 2, 3, 4].map(() => settleCrashWin(placed.bet.id, 2)));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect((await balances(pool, p.id)).cash).toBe(110_00);
  });

  it('allows one bet per player per round', async () => {
    const p = await newPlayer({ cash: 100_00 });
    const round = await newRound();
    await placeCrashBet(p.id, round, key(), 1_00, null);
    expect(await codeOf(() => placeCrashBet(p.id, round, key(), 1_00, null))).toBe('ALREADY_BET');
  });

  it('loses bets still open at the crash, and cannot pay them afterwards', async () => {
    const p = await newPlayer({ cash: 100_00 });
    const round = await newRound();
    const placed = await placeCrashBet(p.id, round, key(), 10_00, null);
    await settleCrashLosers(round, 1.37);
    expect(await settleCrashWin(placed.bet.id, 1.2)).toBeNull();
    expect((await balances(pool, p.id)).cash).toBe(90_00);
  });

  it('returns the stake with a rollback when a bet is voided', async () => {
    const p = await newPlayer({ cash: 100_00 });
    const placed = await placeCrashBet(p.id, await newRound(), key(), 10_00, null);
    expect(await voidBet(placed.bet.id, 'test')).toBe(true);
    expect(await voidBet(placed.bet.id, 'test')).toBe(false);
    expect((await balances(pool, p.id)).cash).toBe(100_00);
    const rec = await reconcile();
    expect(rec.ok).toBe(true);
    expect(rec.houseBalance.house_games).toBe(0);
  });
});

describe('crash engine', () => {
  /** A chain secret whose first round crashes early, so the test is quick and its result known. */
  function quickSecret() {
    for (let i = 0; ; i++) {
      const point = crashPointFromSeed(buildCrashChain(`t${i}`, 1, 5)[1]!);
      if (point >= 1.05 && point <= 1.15) return { secret: `t${i}`, point };
    }
  }

  it('runs a round: auto cash-out pays, an open bet loses, and the seed revealed matches the commitment', async () => {
    const { secret, point } = quickSecret();
    Object.assign(config.crash, { chainSecret: secret, chainLength: 5, bettingMs: 300, cooldownMs: 60_000, tickMs: 20 });
    const winner = await newPlayer({ cash: 100_00 });
    const loser = await newPlayer({ cash: 100_00 });

    const engine = new CrashEngine({ error: () => {} });
    const messages: any[] = [];
    await engine.start();
    engine.subscribe((m) => messages.push(JSON.parse(m)));
    const commitment = engine.snapshot().seedHash;
    expect(engine.snapshot().crashPoint).toBeNull();

    await engine.placeBet(winner, key(), 10_00, 1.02);
    await engine.placeBet(loser, key(), 10_00, null);

    await new Promise<void>((resolve) => {
      const poll = setInterval(() => {
        if (engine.snapshot().phase === 'crashed') {
          clearInterval(poll);
          resolve();
        }
      }, 25);
    });
    expect(await codeOf(() => engine.placeBet(winner, key(), 1_00, null))).toBe('ROUND_CLOSED');
    expect(await codeOf(() => engine.cashout(loser.id))).toBe('ROUND_NOT_RUNNING');

    const end = engine.snapshot();
    expect(end.crashPoint).toBe(point);
    expect(sha256Hex(end.seed!)).toBe(commitment);
    expect(crashPointFromSeed(end.seed!)).toBe(point);
    expect((await balances(pool, winner.id)).cash).toBe(100_00 - 10_00 + 10_20);
    expect((await balances(pool, loser.id)).cash).toBe(90_00);
    expect(messages.some((m) => m.type === 'tick')).toBe(true);
    expect(messages.some((m) => m.type === 'cashout' && m.multiplier === 1.02)).toBe(true);

    await engine.stop();
    expect((await reconcile()).ok).toBe(true);
  });

  it('voids an unfinished round on restart and returns the stakes', async () => {
    Object.assign(config.crash, { chainSecret: 'restart', chainLength: 5, bettingMs: 60_000, cooldownMs: 60_000 });
    const p = await newPlayer({ cash: 50_00 });
    const first = new CrashEngine({ error: () => {} });
    await first.start();
    await first.placeBet(p, key(), 20_00, null);
    expect((await balances(pool, p.id)).cash).toBe(30_00);
    // Simulate a crash of the process: timers gone, no clean shutdown.
    (first as any).stopped = true;
    clearTimeout((first as any).timer);

    const second = new CrashEngine({ error: () => {} });
    await second.start();
    expect((await balances(pool, p.id)).cash).toBe(50_00);
    const rounds = await pool.query('SELECT status FROM crash_rounds ORDER BY id');
    expect(rounds.rows.map((r) => r.status)).toEqual(['void', 'betting']);
    await second.stop();
  });
});
