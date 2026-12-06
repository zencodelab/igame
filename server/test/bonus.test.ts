import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { pool } from '../src/db.js';
import { balances } from '../src/ledger.js';
import { deposit, walletState, withdraw } from '../src/wallet.js';
import { placeDiceBet, placeSlotsSpin, splitPayout } from '../src/betting.js';
import { reconcile } from '../src/backoffice.js';
import { codeOf, key, newPlayer, resetDb } from './helpers.js';

beforeEach(resetDb);
afterAll(() => pool.end());

describe('welcome bonus', () => {
  it('matches the deposit up to the cap and sets a 20x wagering requirement', async () => {
    const small = await newPlayer({ cash: 40_00, bonusCode: 'WELCOME100' });
    expect(await balances(pool, small.id)).toEqual({ cash: 40_00, bonus: 40_00 });
    expect((await walletState(small.id)).bonus?.wageringRequired).toBe(800_00);

    const big = await newPlayer({ cash: 500_00, bonusCode: 'welcome100' });
    expect((await balances(pool, big.id)).bonus).toBe(100_00);
  });

  it('can be claimed once, and an unknown code moves no money', async () => {
    const p = await newPlayer({ cash: 20_00, bonusCode: 'WELCOME100' });
    expect(await codeOf(() => deposit(p.id, 20_00, key(), 'WELCOME100'))).toBe('BONUS_ALREADY_CLAIMED');
    expect(await codeOf(() => deposit(p.id, 20_00, key(), 'FREEMONEY'))).toBe('BONUS_INVALID');
    expect((await balances(pool, p.id)).cash).toBe(20_00);
  });

  it('spends cash before bonus funds', async () => {
    const p = await newPlayer({ cash: 3_00, bonusCode: 'WELCOME100' });
    const res = await placeDiceBet(p.id, key(), 5_00, { target: 1, direction: 'under' });
    expect(res.bet.stakeCash).toBe(3_00);
    expect(res.bet.stakeBonus).toBe(2_00);
  });

  it('caps the stake while a bonus is active', async () => {
    const p = await newPlayer({ cash: 100_00, bonusCode: 'WELCOME100' });
    expect(await codeOf(() => placeDiceBet(p.id, key(), 5_01, { target: 50, direction: 'under' }))).toBe('BONUS_MAX_BET');
  });

  it('counts slots in full and dice at 10% towards wagering', async () => {
    const p = await newPlayer({ cash: 100_00, bonusCode: 'WELCOME100' });
    await placeSlotsSpin(p.id, key(), 5_00);
    await placeDiceBet(p.id, key(), 5_00, { target: 50, direction: 'under' });
    expect((await walletState(p.id)).bonus?.wageringProgress).toBe(5_00 + 50);
  });

  it('asks before a withdrawal forfeits the bonus, then returns it to the house', async () => {
    const p = await newPlayer({ cash: 50_00, bonusCode: 'WELCOME100' });
    expect(await codeOf(() => withdraw(p.id, 10_00, key()))).toBe('BONUS_ACTIVE');
    const out = await withdraw(p.id, 10_00, key(), true);
    expect(out.balances).toEqual({ cash: 40_00, bonus: 0 });
    expect((await walletState(p.id)).bonus).toBeNull();
    const rec = await reconcile();
    expect(rec.ok).toBe(true);
    expect(rec.houseBalance.house_bonus).toBe(0);
  });

  it('converts the bonus wallet to cash when wagering completes', async () => {
    const p = await newPlayer({ cash: 50_00, bonusCode: 'WELCOME100' });
    await pool.query('UPDATE bonuses SET wagering_progress = wagering_required - 100 WHERE player_id = $1', [p.id]);
    const before = await balances(pool, p.id);
    const spin = await placeSlotsSpin(p.id, key(), 5_00);
    expect(spin.balances.bonus).toBe(0);
    expect(spin.balances.cash).toBe(before.cash + before.bonus - 5_00 + spin.bet.payout);
    expect((await walletState(p.id)).bonus).toBeNull();
    const status = await pool.query('SELECT status FROM bonuses WHERE player_id = $1', [p.id]);
    expect(status.rows[0].status).toBe('completed');
  });

  it('forfeits an expired bonus the next time the wallet is touched', async () => {
    const p = await newPlayer({ cash: 50_00, bonusCode: 'WELCOME100' });
    await pool.query("UPDATE bonuses SET expires_at = now() - interval '1 hour' WHERE player_id = $1", [p.id]);
    await placeDiceBet(p.id, key(), 1_00, { target: 50, direction: 'under' });
    expect((await balances(pool, p.id)).bonus).toBe(0);
    const status = await pool.query('SELECT status FROM bonuses WHERE player_id = $1', [p.id]);
    expect(status.rows[0].status).toBe('expired');
    expect((await reconcile()).ok).toBe(true);
  });
});

describe('payout split', () => {
  it('pays cash-funded bets in cash', () => {
    expect(splitPayout(900, 300, 0, null)).toEqual({ cash: 900, bonus: 0, voided: 0 });
  });
  it('splits in proportion to how the stake was funded', () => {
    expect(splitPayout(900, 300, 100, 'active')).toEqual({ cash: 600, bonus: 300, voided: 0 });
  });
  it('pays in cash once the bonus has completed, and voids the bonus share if it was forfeited', () => {
    expect(splitPayout(900, 300, 100, 'completed')).toEqual({ cash: 900, bonus: 0, voided: 0 });
    expect(splitPayout(900, 300, 100, 'forfeited')).toEqual({ cash: 600, bonus: 0, voided: 300 });
  });
});
