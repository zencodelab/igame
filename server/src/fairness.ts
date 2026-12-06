// Provably fair randomness.
//
// Before a player bets, the server commits to a secret server seed by showing its SHA-256
// hash. Each outcome is HMAC-SHA256(serverSeed, "clientSeed:nonce:cursor"), so the result
// is fixed by values chosen before the bet: the server cannot change its seed without
// breaking the hash, and it cannot predict a client seed the player picks. When the seed is
// rotated the old one is revealed, and anyone can recompute every past outcome.

import { createHash, createHmac, randomBytes } from 'node:crypto';

export const sha256Hex = (value: string) => createHash('sha256').update(value).digest('hex');
export const newServerSeed = () => randomBytes(32).toString('hex');
export const newClientSeed = () => randomBytes(8).toString('hex');

/** `count` floats in [0, 1), 4 bytes of HMAC output each. */
export function floats(serverSeed: string, clientSeed: string, nonce: number, count: number): number[] {
  const out: number[] = [];
  for (let cursor = 0; out.length < count; cursor++) {
    const digest = createHmac('sha256', serverSeed).update(`${clientSeed}:${nonce}:${cursor}`).digest();
    for (let i = 0; i + 4 <= digest.length && out.length < count; i += 4) {
      out.push(digest[i]! / 256 + digest[i + 1]! / 256 ** 2 + digest[i + 2]! / 256 ** 3 + digest[i + 3]! / 256 ** 4);
    }
  }
  return out;
}
