import { describe, expect, it } from 'vitest';
import { floats, sha256Hex } from '../src/fairness.js';
import { diceMultiplierE4, diceWinningOutcomes, playDice } from '../src/games/dice.js';
import { buildCrashChain, crashPointFromFloat, crashPointFromSeed, multiplierAt, msToReach } from '../src/games/crashMath.js';
import { playSlots, SLOT_REELS, slotLinePay, slotsCycleStats } from '../src/games/slots.js';

describe('provably fair floats', () => {
  it('is deterministic for the same seeds and nonce', () => {
    expect(floats('server', 'client', 7, 5)).toEqual(floats('server', 'client', 7, 5));
  });

  it('changes when any input changes', () => {
    const base = floats('server', 'client', 7, 1)[0];
    expect(floats('server2', 'client', 7, 1)[0]).not.toBe(base);
    expect(floats('server', 'client2', 7, 1)[0]).not.toBe(base);
    expect(floats('server', 'client', 8, 1)[0]).not.toBe(base);
  });

  it('stays in [0, 1) and is roughly uniform', () => {
    const us = Array.from({ length: 4000 }, (_, n) => floats('s', 'c', n, 1)[0]!);
    expect(us.every((u) => u >= 0 && u < 1)).toBe(true);
    const mean = us.reduce((a, b) => a + b, 0) / us.length;
    expect(mean).toBeGreaterThan(0.47);
    expect(mean).toBeLessThan(0.53);
  });

  it('matches a fixed vector, so the algorithm cannot drift unnoticed', () => {
    // Checked independently with: printf 'b:0:0' | openssl dgst -sha256 -hmac 'a'
    expect(floats('a', 'b', 0, 2).map((u) => u.toFixed(10))).toEqual(['0.6782317061', '0.0128907338']);
  });
});

describe('dice', () => {
  it('never pays more than 99% RTP, and rounds down by less than 0.1%', () => {
    for (let t = 1; t <= 99; t += 0.5) {
      for (const direction of ['under', 'over'] as const) {
        const winning = diceWinningOutcomes({ target: t, direction });
        if (winning === null) continue;
        // Integer form of (winning / 10,000) x (multiplier / 10,000), in units of 1e-8.
        const rtpE8 = winning * diceMultiplierE4(winning);
        expect(rtpE8).toBeLessThanOrEqual(99_000_000);
        expect(rtpE8).toBeGreaterThan(98_900_000);
      }
    }
  });

  it('rejects targets outside a 1%-98% win chance', () => {
    expect(diceWinningOutcomes({ target: 0.5, direction: 'under' })).toBeNull();
    expect(diceWinningOutcomes({ target: 99, direction: 'under' })).toBeNull();
    expect(diceWinningOutcomes({ target: 50, direction: 'under' })).toBe(5000);
    expect(diceWinningOutcomes({ target: 50, direction: 'over' })).toBe(4999);
  });

  it('settles a roll on the right side of the target', () => {
    const win = playDice(0.25, 1000, { target: 50, direction: 'under' });
    expect(win.outcome.roll).toBe(25);
    expect(win.payout).toBe(1980);
    const lose = playDice(0.75, 1000, { target: 50, direction: 'under' });
    expect(lose.payout).toBe(0);
    // A roll exactly on the target loses in both directions.
    expect(playDice(0.5, 1000, { target: 50, direction: 'under' }).payout).toBe(0);
    expect(playDice(0.5, 1000, { target: 50, direction: 'over' }).payout).toBe(0);
  });
});

describe('crash', () => {
  it('gives P(crash point >= m) = 0.99 / m', () => {
    const n = 200_000;
    const points = Array.from({ length: n }, (_, i) => crashPointFromFloat((i + 0.5) / n));
    for (const m of [1.01, 1.5, 2, 5, 20]) {
      const p = points.filter((x) => x >= m).length / n;
      expect(p).toBeCloseTo(0.99 / m, 3);
    }
  });

  it('is at least 1.00x and capped', () => {
    expect(crashPointFromFloat(0)).toBe(1);
    expect(crashPointFromFloat(1 - 1e-12)).toBe(1000);
  });

  it('builds a chain where each seed hashes to the previous one', () => {
    const chain = buildCrashChain('secret', 1, 50);
    for (let i = 1; i <= 50; i++) expect(sha256Hex(chain[i]!)).toBe(chain[i - 1]);
    expect(buildCrashChain('secret', 2, 50)[0]).not.toBe(chain[0]);
    expect(crashPointFromSeed(chain[1]!)).toBe(crashPointFromSeed(chain[1]!));
  });

  it('reaches a multiplier at the time msToReach says', () => {
    expect(multiplierAt(0)).toBe(1);
    expect(multiplierAt(msToReach(2) + 1)).toBe(2);
  });
});

describe('slots', () => {
  it('has an exact RTP just under 96% over the full 27,000-stop cycle', () => {
    const stats = slotsCycleStats();
    expect(stats.cycle).toBe(27_000);
    expect(stats.rtp).toBeCloseTo(0.9592, 4);
    expect(stats.rtp).toBeLessThan(1);
  });

  it('pays three of a kind, or two from the left, and nothing else', () => {
    expect(slotLinePay('CROWN', 'CROWN', 'CROWN')).toBe(500);
    expect(slotLinePay('CHERRY', 'CHERRY', 'BELL')).toBe(2);
    expect(slotLinePay('BELL', 'CHERRY', 'CHERRY')).toBe(0);
  });

  it('pays the sum of its winning lines and shows the window that produced them', () => {
    for (let i = 0; i < 500; i++) {
      const u: [number, number, number] = [(i * 7 % 30) / 30, (i * 11 % 30) / 30, (i * 13 % 30) / 30];
      const spin = playSlots(u, 500);
      expect(spin.payout).toBe(spin.outcome.wins.reduce((s, w) => s + w.amount, 0));
      expect(spin.outcome.window[1]![0]).toBe(SLOT_REELS[0]![spin.outcome.stops[0]!]);
    }
  });
});
