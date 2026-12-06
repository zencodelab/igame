// Independent re-computation of game outcomes in the browser, using Web Crypto only.
// Nothing here calls the server's game code: if these results match what the server
// reported, the outcome really was fixed by the seeds committed before the bet.

const enc = new TextEncoder();
const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

export async function sha256Hex(text: string) {
  return hex(await crypto.subtle.digest('SHA-256', enc.encode(text)));
}

async function hmac(keyText: string, message: string) {
  const key = await crypto.subtle.importKey('raw', enc.encode(keyText), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(message)));
}

export async function floats(serverSeed: string, clientSeed: string, nonce: number, count: number) {
  const out: number[] = [];
  for (let cursor = 0; out.length < count; cursor++) {
    const d = await hmac(serverSeed, `${clientSeed}:${nonce}:${cursor}`);
    for (let i = 0; i + 4 <= d.length && out.length < count; i += 4) {
      out.push(d[i]! / 256 + d[i + 1]! / 256 ** 2 + d[i + 2]! / 256 ** 3 + d[i + 3]! / 256 ** 4);
    }
  }
  return out;
}

export async function verifyDice(serverSeed: string, clientSeed: string, nonce: number) {
  const [u] = await floats(serverSeed, clientSeed, nonce, 1);
  return { roll: Math.floor(u! * 10_000) / 100 };
}

export async function verifySlots(serverSeed: string, clientSeed: string, nonce: number, reelLengths: number[]) {
  const u = await floats(serverSeed, clientSeed, nonce, 3);
  return { stops: u.map((x, reel) => Math.floor(x * reelLengths[reel]!)) };
}

export async function verifyCrash(seed: string, salt: string) {
  const d = await hmac(seed, salt);
  const view = new DataView(d.buffer);
  const int52 = view.getUint32(0) * 2 ** 20 + (view.getUint32(4) >>> 12);
  const u = int52 / 2 ** 52;
  return {
    seedHash: await sha256Hex(seed),
    crashPoint: Math.min(1000, Math.max(1, Math.floor(99 / (1 - u)) / 100)),
  };
}
