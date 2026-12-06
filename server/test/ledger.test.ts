import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { pool, withTx } from '../src/db.js';
import { balances } from '../src/ledger.js';
import { deposit, withdraw } from '../src/wallet.js';
import { placeDiceBet } from '../src/betting.js';
import { reconcile } from '../src/backoffice.js';
import { codeOf, key, newPlayer, resetDb } from './helpers.js';

beforeEach(resetDb);
afterAll(() => pool.end());

describe('ledger', () => {
  it('credits a deposit and keeps the books balanced', async () => {
    const p = await newPlayer({ cash: 250_00 });
    expect(await balances(pool, p.id)).toEqual({ cash: 250_00, bonus: 0 });
    const rec = await reconcile();
    expect(rec.ok).toBe(true);
    expect(rec.houseBalance.house_cashier).toBe(-250_00);
  });

  it('moves money once when the same request is sent twice', async () => {
    const p = await newPlayer();
    const k = key();
    const first = await deposit(p.id, 100_00, k);
    const second = await deposit(p.id, 100_00, k);
    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    expect((await balances(pool, p.id)).cash).toBe(100_00);
  });

  it('moves money once when the same request is sent twice at the same moment', async () => {
    const p = await newPlayer();
    const k = key();
    await Promise.all(Array.from({ length: 8 }, () => deposit(p.id, 100_00, k)));
    expect((await balances(pool, p.id)).cash).toBe(100_00);
  });

  it('replays a bet instead of placing it again', async () => {
    const p = await newPlayer({ cash: 100_00 });
    const k = key();
    const first = await placeDiceBet(p.id, k, 1_00, { target: 50, direction: 'under' });
    const again = await placeDiceBet(p.id, k, 1_00, { target: 50, direction: 'under' });
    expect(again.replayed).toBe(true);
    expect(again.bet.id).toBe(first.bet.id);
    expect(again.bet.outcome).toEqual(first.bet.outcome);
    const { rows } = await pool.query('SELECT COUNT(*)::int AS n FROM bets WHERE player_id = $1', [p.id]);
    expect(rows[0].n).toBe(1);
  });

  it('refuses a withdrawal larger than the cash balance', async () => {
    const p = await newPlayer({ cash: 50_00 });
    expect(await codeOf(() => withdraw(p.id, 50_01, key()))).toBe('INSUFFICIENT_FUNDS');
    await withdraw(p.id, 50_00, key());
    expect((await balances(pool, p.id)).cash).toBe(0);
  });

  it('never overdraws under concurrent bets, and every unit is accounted for', async () => {
    const p = await newPlayer({ cash: 10_00 });
    // 40 bets of 1.00 against a balance of 10.00, all at once, at a 1% win chance.
    const results = await Promise.allSettled(
      Array.from({ length: 40 }, () => placeDiceBet(p.id, key(), 1_00, { target: 1, direction: 'under' })),
    );
    const failures = results.filter((r) => r.status === 'rejected').map((r) => (r as PromiseRejectedResult).reason.code);
    expect(new Set(failures)).toEqual(new Set(['INSUFFICIENT_FUNDS']));

    const totals = await pool.query(
      'SELECT COALESCE(SUM(stake), 0) AS staked, COALESCE(SUM(payout), 0) AS paid FROM bets WHERE player_id = $1',
      [p.id],
    );
    const { cash } = await balances(pool, p.id);
    expect(cash).toBeGreaterThanOrEqual(0);
    expect(cash).toBe(10_00 - totals.rows[0].staked + totals.rows[0].paid);
    expect((await reconcile()).ok).toBe(true);
  });

  it('keeps many players consistent under concurrent play', async () => {
    const players = await Promise.all(Array.from({ length: 6 }, () => newPlayer({ cash: 200_00 })));
    await Promise.allSettled(
      players.flatMap((p) =>
        Array.from({ length: 25 }, () => placeDiceBet(p.id, key(), 2_00, { target: 50, direction: 'over' })),
      ),
    );
    const rec = await reconcile();
    expect(rec.checks.filter((c) => !c.ok)).toEqual([]);
  });
});

describe('database guarantees', () => {
  it('rejects a transaction whose entries do not sum to zero', async () => {
    const p = await newPlayer({ cash: 10_00 });
    const attempt = withTx(async (c) => {
      const tx = await c.query(
        "INSERT INTO ledger_tx (idempotency_key, type, player_id, amount) VALUES ('rogue', 'deposit', $1, 500) RETURNING id",
        [p.id],
      );
      const account = await c.query("SELECT id FROM accounts WHERE player_id = $1 AND kind = 'player_cash'", [p.id]);
      await c.query('INSERT INTO ledger_entries (tx_id, account_id, amount) VALUES ($1, $2, 500)', [
        tx.rows[0].id,
        account.rows[0].id,
      ]);
    });
    await expect(attempt).rejects.toThrow(/does not balance/);
  });

  it('rejects edits and deletes on the ledger', async () => {
    await newPlayer({ cash: 10_00 });
    await expect(pool.query('UPDATE ledger_entries SET amount = amount + 1')).rejects.toThrow(/append-only/);
    await expect(pool.query('DELETE FROM ledger_tx')).rejects.toThrow(/append-only/);
  });

  it('rejects a negative player balance even if application checks are skipped', async () => {
    const p = await newPlayer({ cash: 10_00 });
    await expect(pool.query('UPDATE accounts SET balance = -1 WHERE player_id = $1', [p.id])).rejects.toThrow(
      /player_balance_not_negative/,
    );
  });
});
