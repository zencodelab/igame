import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { pool } from '../src/db.js';
import { buildApp } from '../src/app.js';
import { register } from '../src/players.js';
import { key, resetDb } from './helpers.js';

let app: FastifyInstance;
beforeAll(async () => {
  app = await buildApp();
});
beforeEach(resetDb);
afterAll(async () => {
  await app.close();
  await pool.end();
});

const signup = { email: 'ada@example.test', password: 'correct-horse-1', displayName: 'Ada', dateOfBirth: '1991-03-04', country: 'AE' };

async function call(method: 'GET' | 'POST' | 'PUT', url: string, opts: { token?: string; body?: unknown; key?: string } = {}) {
  const res = await app.inject({
    method,
    url,
    payload: opts.body as object | undefined,
    headers: {
      ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
      ...(opts.key ? { 'idempotency-key': opts.key } : {}),
    },
  });
  return { status: res.statusCode, body: res.json() };
}

async function signedUp() {
  const res = await call('POST', '/api/auth/register', { body: signup });
  return res.body.token as string;
}

describe('account rules', () => {
  it('refuses registration below the minimum age', async () => {
    const dob = `${new Date().getUTCFullYear() - 20}-01-01`;
    const res = await call('POST', '/api/auth/register', { body: { ...signup, dateOfBirth: dob } });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('UNDERAGE');
  });

  it('refuses registration from a blocked country', async () => {
    const res = await call('POST', '/api/auth/register', { body: { ...signup, country: 'XX' } });
    expect(res.body.error.code).toBe('COUNTRY_BLOCKED');
  });

  it('signs in, and rejects a wrong password and a missing token', async () => {
    await signedUp();
    expect((await call('POST', '/api/auth/login', { body: { email: signup.email, password: 'nope' } })).status).toBe(401);
    expect((await call('GET', '/api/me')).status).toBe(401);
    const ok = await call('POST', '/api/auth/login', { body: { email: signup.email, password: signup.password } });
    expect(ok.status).toBe(200);
    const me = await call('GET', '/api/me', { token: ok.body.token });
    expect(me.body.player.email).toBe(signup.email);
    expect(JSON.stringify(me.body)).not.toContain('password');
  });

  it('ends the session on logout', async () => {
    const token = await signedUp();
    await call('POST', '/api/auth/logout', { token });
    expect((await call('GET', '/api/me', { token })).status).toBe(401);
  });
});

describe('money endpoints', () => {
  it('require an idempotency key', async () => {
    const token = await signedUp();
    const res = await call('POST', '/api/wallet/deposit', { token, body: { amount: 1000 } });
    expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
  });

  it('reject fractional and negative amounts', async () => {
    const token = await signedUp();
    for (const amount of [10.5, -100, 0]) {
      const res = await call('POST', '/api/wallet/deposit', { token, key: key(), body: { amount } });
      expect(res.status).toBe(400);
    }
  });

  it('hold a withdrawal until KYC is approved by an operator', async () => {
    const token = await signedUp();
    await call('POST', '/api/wallet/deposit', { token, key: key(), body: { amount: 50_00 } });
    const blocked = await call('POST', '/api/wallet/withdraw', { token, key: key(), body: { amount: 10_00 } });
    expect(blocked.body.error.code).toBe('KYC_REQUIRED');

    await call('POST', '/api/kyc/submit', { token, body: { fullName: 'Ada Example', documentType: 'passport' } });
    await register({ email: 'ops@example.test', password: 'operator-pass-1', displayName: 'Ops', dateOfBirth: '1985-01-01', country: 'AE', role: 'admin' });
    const ops = await call('POST', '/api/auth/login', { body: { email: 'ops@example.test', password: 'operator-pass-1' } });
    const players = await call('GET', '/api/admin/players', { token: ops.body.token });
    expect(players.body.players[0].flags).toContain('KYC_PENDING');
    const decided = await call('POST', `/api/admin/players/${players.body.players[0].id}/kyc`, {
      token: ops.body.token,
      body: { status: 'verified' },
    });
    expect(decided.body.kycStatus).toBe('verified');

    const paid = await call('POST', '/api/wallet/withdraw', { token, key: key(), body: { amount: 10_00 } });
    expect(paid.body.balances.cash).toBe(40_00);
    const trail = await call('GET', '/api/admin/audit', { token: ops.body.token });
    expect(trail.body.entries.map((e: any) => e.action)).toEqual(expect.arrayContaining(['kyc.submitted', 'kyc.decided']));
  });

  it('keep the back office closed to players', async () => {
    const token = await signedUp();
    for (const url of ['/api/admin/overview', '/api/admin/players', '/api/admin/reconcile', '/api/admin/audit']) {
      expect((await call('GET', url, { token })).status).toBe(403);
    }
  });
});

describe('provably fair flow', () => {
  it('hides the server seed while active, then lets anyone recompute the bet after rotation', async () => {
    const token = await signedUp();
    await call('POST', '/api/wallet/deposit', { token, key: key(), body: { amount: 100_00 } });
    const before = await call('GET', '/api/fairness', { token });
    expect(JSON.stringify(before.body)).not.toMatch(/"serverSeed":"/);

    const dice = await call('POST', '/api/games/dice/bet', { token, key: key(), body: { stake: 2_00, target: 60, direction: 'under' } });
    const spin = await call('POST', '/api/games/slots/spin', { token, key: key(), body: { stake: 5_00 } });
    expect(dice.body.bet.fairness.serverSeed).toBeNull();
    expect(dice.body.bet.fairness.serverSeedHash).toBe(before.body.active.serverSeedHash);

    const rotated = await call('POST', '/api/fairness/rotate', { token, body: { clientSeed: 'my-own-seed' } });
    const revealed = rotated.body.previous[0];
    expect(rotated.body.active.clientSeed).toBe('my-own-seed');
    expect(rotated.body.active.nonce).toBe(0);

    const checkDice = await call('POST', '/api/fairness/verify', {
      body: { game: 'dice', serverSeed: revealed.serverSeed, clientSeed: revealed.clientSeed, nonce: 0, stake: 2_00, target: 60, direction: 'under' },
    });
    expect(checkDice.body.serverSeedHash).toBe(before.body.active.serverSeedHash);
    expect(checkDice.body.outcome.roll).toBe(dice.body.bet.outcome.roll);
    expect(checkDice.body.payout).toBe(dice.body.bet.payout);

    const checkSpin = await call('POST', '/api/fairness/verify', {
      body: { game: 'slots', serverSeed: revealed.serverSeed, clientSeed: revealed.clientSeed, nonce: 1, stake: 5_00 },
    });
    expect(checkSpin.body.outcome.stops).toEqual(spin.body.bet.outcome.stops);
    expect(checkSpin.body.payout).toBe(spin.body.bet.payout);
  });
});

describe('back office', () => {
  it('reports GGR, RTP per game and a clean reconciliation', async () => {
    const token = await signedUp();
    await call('POST', '/api/wallet/deposit', { token, key: key(), body: { amount: 200_00 } });
    for (let i = 0; i < 20; i++) {
      await call('POST', '/api/games/dice/bet', { token, key: key(), body: { stake: 1_00, target: 50, direction: 'over' } });
    }
    await register({ email: 'ops@example.test', password: 'operator-pass-1', displayName: 'Ops', dateOfBirth: '1985-01-01', country: 'AE', role: 'admin' });
    const ops = (await call('POST', '/api/auth/login', { body: { email: 'ops@example.test', password: 'operator-pass-1' } })).body.token;

    const o = (await call('GET', '/api/admin/overview', { token: ops })).body;
    expect(o.deposits).toBe(200_00);
    expect(o.turnover).toBe(20_00);
    expect(o.ggr).toBe(o.turnover - o.payouts);
    expect(o.games[0]).toMatchObject({ game: 'dice', rounds: 20, theoreticalRtp: 0.99 });
    expect(o.playerLiabilities.cash).toBe(200_00 - o.ggr);

    const rec = (await call('GET', '/api/admin/reconcile', { token: ops })).body;
    expect(rec.ok).toBe(true);
    expect(rec.checks).toHaveLength(5);
  });
});
