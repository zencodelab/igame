// Crash: a multiplier climbs from 1.00x and stops at a point fixed before the round starts.
// A cash-out at m wins when the crash point is at least m, which happens with probability
// 0.99 / m, so RTP is 99% whatever target a player picks.
//
// Rounds are shared by all players, so the seed cannot be per player. Instead the server
// builds a hash chain: seed[i] = sha256(seed[i + 1]). It publishes the first hash and plays
// the chain forwards, so each revealed seed hashes to the one shown the round before.

import { createHmac } from 'node:crypto';
import { sha256Hex } from '../fairness.js';

export const CRASH_RTP = 0.99;
export const CRASH_SALT = 'fairline-crash-v1';
export const CRASH_MAX_MULTIPLIER = 1_000;
/** Growth rate per millisecond: 2x after about 11.5 s, 10x after about 38 s. */
export const CRASH_GROWTH = 0.00006;

export const crashPointFromFloat = (u: number) =>
  Math.min(CRASH_MAX_MULTIPLIER, Math.max(1, Math.floor(99 / (1 - u)) / 100));

/** The crash point for a round seed: 52 bits of HMAC-SHA256(seed, salt) as a float. */
export function crashPointFromSeed(seed: string): number {
  const digest = createHmac('sha256', seed).update(CRASH_SALT).digest();
  const int52 = digest.readUInt32BE(0) * 2 ** 20 + (digest.readUInt32BE(4) >>> 12);
  return crashPointFromFloat(int52 / 2 ** 52);
}

/** Multiplier shown `elapsedMs` into a round, rounded down to hundredths. */
export const multiplierAt = (elapsedMs: number) => Math.floor(100 * Math.exp(CRASH_GROWTH * elapsedMs)) / 100;

/** Milliseconds until the multiplier reaches `m`. */
export const msToReach = (m: number) => Math.log(m) / CRASH_GROWTH;

/**
 * chain[0] is the public commitment; rounds use chain[1], chain[2], ... in order.
 * sha256(chain[i]) === chain[i - 1], so a revealed seed proves it was fixed in advance.
 */
export function buildCrashChain(secret: string, chainNo: number, length: number): string[] {
  const chain = new Array<string>(length + 1);
  chain[length] = sha256Hex(`${secret}:${chainNo}`);
  for (let i = length - 1; i >= 0; i--) chain[i] = sha256Hex(chain[i + 1]!);
  return chain;
}
