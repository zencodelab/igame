// Slots: three reels, a 3x3 window, five fixed paylines. Pays are multiples of the line bet
// for three of a kind, or for the same symbol on the first two reels.
//
// Each reel stops on a uniformly random position, so every payline sees a uniformly random
// combination from the strips. That lets RTP be computed exactly by walking the whole cycle
// (every stop combination) rather than estimated: see slotsTheoreticalRtp().

export const SLOT_SYMBOLS = ['CROWN', 'GEM', 'BELL', 'STAR', 'CLOVER', 'LEMON', 'CHERRY'] as const;
export type SlotSymbol = (typeof SLOT_SYMBOLS)[number];

/** How many times each symbol appears on a reel (30 stops per reel). */
const COUNTS: Record<SlotSymbol, number> = { CROWN: 1, GEM: 2, BELL: 3, STAR: 4, CLOVER: 5, LEMON: 7, CHERRY: 8 };

export const SLOT_PAYTABLE: Record<SlotSymbol, { three: number; two: number }> = {
  CROWN: { three: 500, two: 30 },
  GEM: { three: 150, two: 12 },
  BELL: { three: 60, two: 6 },
  STAR: { three: 30, two: 4 },
  CLOVER: { three: 15, two: 3 },
  LEMON: { three: 10, two: 2 },
  CHERRY: { three: 6, two: 2 },
};

/** Deterministic strip layout: symbols dealt round-robin, rotated per reel so reels differ. */
function buildStrip(rotation: number): SlotSymbol[] {
  const left = { ...COUNTS };
  const strip: SlotSymbol[] = [];
  const order = [...SLOT_SYMBOLS].reverse(); // most common first, so rare symbols are spread out
  while (strip.length < 30) {
    for (const s of order) {
      if (left[s] > 0) {
        strip.push(s);
        left[s]--;
      }
    }
  }
  return [...strip.slice(rotation), ...strip.slice(0, rotation)];
}

export const SLOT_REELS: SlotSymbol[][] = [buildStrip(0), buildStrip(11), buildStrip(23)];

/** Row offsets (0 = top, 1 = middle, 2 = bottom) per reel for each payline. */
export const SLOT_PAYLINES = [
  [1, 1, 1],
  [0, 0, 0],
  [2, 2, 2],
  [0, 1, 2],
  [2, 1, 0],
] as const;

export const SLOT_LINES = SLOT_PAYLINES.length;

export function slotLinePay(a: SlotSymbol, b: SlotSymbol, c: SlotSymbol): number {
  if (a !== b) return 0;
  return a === c ? SLOT_PAYTABLE[a].three : SLOT_PAYTABLE[a].two;
}

/** The symbol `row` places below the stop position on a reel. Row 1 is the stop itself. */
const symbolAt = (reel: number, stop: number, row: number) => {
  const strip = SLOT_REELS[reel]!;
  return strip[(stop + row - 1 + strip.length) % strip.length]!;
};

export function playSlots(u: [number, number, number], stake: number) {
  if (stake % SLOT_LINES !== 0) throw new Error('stake must be a multiple of the line count');
  const lineBet = stake / SLOT_LINES;
  const stops = u.map((x, reel) => Math.floor(x * SLOT_REELS[reel]!.length));
  const window = [0, 1, 2].map((row) => [0, 1, 2].map((reel) => symbolAt(reel, stops[reel]!, row)));
  const wins: { line: number; symbol: SlotSymbol; count: number; pay: number; amount: number }[] = [];
  let payout = 0;
  SLOT_PAYLINES.forEach((rows, line) => {
    const [a, b, c] = rows.map((row, reel) => window[row]![reel]!) as [SlotSymbol, SlotSymbol, SlotSymbol];
    const pay = slotLinePay(a, b, c);
    if (pay > 0) {
      wins.push({ line, symbol: a, count: a === c ? 3 : 2, pay, amount: pay * lineBet });
      payout += pay * lineBet;
    }
  });
  return { payout, multiplier: payout / stake, outcome: { stops, window, wins, lineBet } };
}

/** Exact RTP and hit rate from the full cycle of 30 x 30 x 30 stop combinations. */
export function slotsCycleStats() {
  const [r0, r1, r2] = SLOT_REELS as [SlotSymbol[], SlotSymbol[], SlotSymbol[]];
  let totalPay = 0;
  let hits = 0;
  for (const a of r0) for (const b of r1) for (const c of r2) {
    const pay = slotLinePay(a, b, c);
    totalPay += pay;
    if (pay > 0) hits++;
  }
  const cycle = r0.length * r1.length * r2.length;
  return { cycle, rtp: totalPay / cycle, lineHitRate: hits / cycle };
}

export const SLOTS_RTP = slotsCycleStats().rtp;
