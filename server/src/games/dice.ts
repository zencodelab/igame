// Dice: a roll from 0.00 to 99.99; the player bets it lands under or over a target.
// The payout multiplier is 99 / (win chance in percent), so RTP is 99% for every target.

export const DICE_RTP = 0.99;
const OUTCOMES = 10_000; // rolls are integer hundredths, 0..9999
const MIN_WINNING = 100; // 1% win chance
const MAX_WINNING = 9_800; // 98% win chance

export type DiceParams = { target: number; direction: 'under' | 'over' };

/** How many of the 10,000 rolls win, or null if the target is not allowed. */
export function diceWinningOutcomes(params: DiceParams): number | null {
  const t = Math.round(params.target * 100);
  if (!Number.isInteger(t)) return null;
  const winning = params.direction === 'under' ? t : OUTCOMES - 1 - t;
  return winning >= MIN_WINNING && winning <= MAX_WINNING ? winning : null;
}

/** Multiplier in ten-thousandths, rounded down, so the house edge is never below 1%. */
export const diceMultiplierE4 = (winning: number) => Math.floor(99_000_000 / winning);

export function playDice(u: number, stake: number, params: DiceParams) {
  const winning = diceWinningOutcomes(params);
  if (winning === null) throw new Error('invalid dice target');
  const t = Math.round(params.target * 100);
  const rollInt = Math.floor(u * OUTCOMES);
  const won = params.direction === 'under' ? rollInt < t : rollInt > t;
  const multE4 = diceMultiplierE4(winning);
  const payout = won ? Math.floor((stake * multE4) / 10_000) : 0;
  return {
    payout,
    multiplier: won ? multE4 / 10_000 : 0,
    outcome: { roll: rollInt / 100, won, winChance: winning / 100, payoutMultiplier: multE4 / 10_000 },
  };
}
