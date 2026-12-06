// Monte Carlo check of each game's return to player against its theoretical value.
// Uses the same code path as live play: provably fair floats -> game maths.
//   npm run rtp            (1,000,000 rounds per game)
//   npm run rtp -- 5000000

import { floats, newServerSeed } from '../src/fairness.js';
import { DICE_RTP, playDice } from '../src/games/dice.js';
import { CRASH_RTP, crashPointFromFloat } from '../src/games/crashMath.js';
import { playSlots, slotsCycleStats } from '../src/games/slots.js';

const rounds = Number(process.argv[2] ?? 1_000_000);
const serverSeed = newServerSeed();
const pct = (x: number) => `${(x * 100).toFixed(3)}%`;

type Row = { game: string; rounds: number; theoretical: string; simulated: string; diff: string; hitRate: string };
const rows: Row[] = [];

function run(game: string, theoretical: number, floatCount: number, play: (u: number[]) => { stake: number; payout: number }) {
  let staked = 0;
  let paid = 0;
  let hits = 0;
  for (let nonce = 0; nonce < rounds; nonce++) {
    const r = play(floats(serverSeed, 'rtp-sim', nonce, floatCount));
    staked += r.stake;
    paid += r.payout;
    if (r.payout > 0) hits++;
  }
  const simulated = paid / staked;
  rows.push({
    game, rounds, theoretical: pct(theoretical), simulated: pct(simulated),
    diff: `${((simulated - theoretical) * 100).toFixed(3)} pp`, hitRate: pct(hits / rounds),
  });
}

run('dice under 50', DICE_RTP, 1, ([u]) => ({ stake: 100, payout: playDice(u!, 100, { target: 50, direction: 'under' }).payout }));
run('dice over 90', DICE_RTP, 1, ([u]) => ({ stake: 100, payout: playDice(u!, 100, { target: 90, direction: 'over' }).payout }));
for (const target of [1.5, 2, 10]) {
  run(`crash @ ${target}x`, CRASH_RTP, 1, ([u]) => ({ stake: 100, payout: crashPointFromFloat(u!) >= target ? 100 * target : 0 }));
}
run('slots (5 lines)', slotsCycleStats().rtp, 3, (u) => ({ stake: 500, payout: playSlots([u[0]!, u[1]!, u[2]!], 500).payout }));

console.table(rows);
