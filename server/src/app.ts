import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import websocket from '@fastify/websocket';
import { z, ZodError } from 'zod';
import { config } from './config.js';
import { pool } from './db.js';
import { AppError } from './errors.js';
import { audit } from './audit.js';
import type { PlayerRow } from './ledger.js';
import { authenticate, login, logout, publicProfile, register } from './players.js';
import { deposit, transactions, walletState, withdraw } from './wallet.js';
import { betHistory, placeDiceBet, placeSlotsSpin } from './betting.js';
import { fairnessState, rotateSeed } from './seeds.js';
import { floats, sha256Hex } from './fairness.js';
import { EXCLUSION_DAYS, exclude, LIMIT_KINDS, LIMIT_PERIODS, limitsWithUsage, sessionStats, setLimit } from './rg.js';
import { auditTrail, decideKyc, listPlayers, overview, reconcile, THEORETICAL_RTP } from './backoffice.js';
import { DICE_RTP, playDice } from './games/dice.js';
import { playSlots, SLOT_LINES, SLOT_PAYLINES, SLOT_PAYTABLE, SLOT_REELS, SLOTS_RTP, slotsCycleStats } from './games/slots.js';
import { CRASH_MAX_MULTIPLIER, CRASH_RTP, CRASH_SALT, crashPointFromSeed } from './games/crashMath.js';
import type { CrashEngine } from './crashEngine.js';

declare module 'fastify' {
  interface FastifyRequest {
    player: PlayerRow;
    sessionStart: Date;
    token: string;
  }
}

const amount = z.number().int().positive();

export async function buildApp(opts: { crash?: CrashEngine; logger?: boolean } = {}) {
  const app = Fastify({ logger: opts.logger ?? false });
  await app.register(cors, { origin: true });
  await app.register(rateLimit, { max: 600, timeWindow: '1 minute' });
  await app.register(websocket);

  app.setErrorHandler((err: unknown, _req, reply) => {
    if (err instanceof AppError) {
      return reply.status(err.status).send({ error: { code: err.code, message: err.message, detail: err.detail } });
    }
    if (err instanceof ZodError) {
      return reply.status(400).send({ error: { code: 'VALIDATION', message: 'Request is not valid', detail: err.issues } });
    }
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status < 500) {
      return reply.status(status).send({ error: { code: 'REQUEST_ERROR', message: (err as Error).message } });
    }
    app.log.error(err);
    return reply.status(500).send({ error: { code: 'INTERNAL', message: 'Something went wrong' } });
  });

  const requireAuth = async (req: FastifyRequest) => {
    const header = req.headers.authorization;
    const token = header?.startsWith('Bearer ') ? header.slice(7) : null;
    const session = token ? await authenticate(token) : null;
    if (!token || !session) throw new AppError('UNAUTHENTICATED', 'Sign in to continue', 401);
    req.player = session.player;
    req.sessionStart = session.sessionStart;
    req.token = token;
  };
  const requireAdmin = async (req: FastifyRequest) => {
    await requireAuth(req);
    if (req.player.role !== 'admin') throw new AppError('FORBIDDEN', 'Operator access only', 403);
  };
  /** Money-moving requests must carry a key, so a client retry cannot repeat the movement. */
  const idempotencyKey = (req: FastifyRequest) => {
    const key = req.headers['idempotency-key'];
    if (typeof key !== 'string' || key.length < 8 || key.length > 100) {
      throw new AppError('IDEMPOTENCY_KEY_REQUIRED', 'Send an Idempotency-Key header (8-100 characters)');
    }
    return key;
  };
  const auth = { preHandler: requireAuth };
  const admin = { preHandler: requireAdmin };
  const strict = { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } };

  app.get('/api/health', async () => {
    await pool.query('SELECT 1');
    return { ok: true };
  });

  app.get('/api/config', async () => ({
    minAge: config.minAge,
    minDeposit: config.minDeposit,
    maxDeposit: config.maxDeposit,
    minBet: config.minBet,
    maxBet: config.maxBet,
    bonus: {
      code: config.bonus.code,
      matchPercent: config.bonus.matchPercent,
      maxAmount: config.bonus.maxAmount,
      wageringMultiplier: config.bonus.wageringMultiplier,
      validDays: config.bonus.validDays,
      maxBet: config.bonus.maxBet,
      contribution: config.bonus.contribution,
    },
    rg: { increaseDelayHours: config.rg.increaseDelayHours, exclusions: EXCLUSION_DAYS },
    rtp: THEORETICAL_RTP,
  }));

  // --- Account ---------------------------------------------------------------

  const registerBody = z.object({
    email: z.email(),
    password: z.string().min(8).max(200),
    displayName: z.string().trim().min(2).max(30),
    dateOfBirth: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    country: z.string().length(2),
  });
  app.post('/api/auth/register', strict, async (req) => {
    const body = registerBody.parse(req.body);
    await register(body);
    const session = await login(body.email, body.password);
    return { token: session.token, player: publicProfile(session.player) };
  });

  app.post('/api/auth/login', strict, async (req) => {
    const body = z.object({ email: z.string(), password: z.string() }).parse(req.body);
    const session = await login(body.email, body.password);
    return { token: session.token, player: publicProfile(session.player) };
  });

  app.post('/api/auth/logout', auth, async (req) => {
    await logout(req.token);
    return { ok: true };
  });

  app.get('/api/me', auth, async (req) => ({
    player: publicProfile(req.player),
    wallet: await walletState(req.player.id),
    session: await sessionStats(req.player.id, req.sessionStart),
  }));

  app.post('/api/kyc/submit', auth, async (req) => {
    const body = z
      .object({ fullName: z.string().trim().min(3).max(100), documentType: z.enum(['passport', 'national_id', 'driving_licence']) })
      .parse(req.body);
    if (req.player.kyc_status === 'verified') throw new AppError('KYC_ALREADY_VERIFIED', 'You are already verified', 409);
    // A stub: a real integration sends documents to a KYC provider. Here an operator approves by hand.
    await pool.query("UPDATE players SET kyc_status = 'pending', kyc_full_name = $2, kyc_document_type = $3 WHERE id = $1", [
      req.player.id, body.fullName, body.documentType,
    ]);
    await audit(pool, { actorId: req.player.id, playerId: req.player.id, action: 'kyc.submitted', detail: { documentType: body.documentType } });
    return { kycStatus: 'pending' };
  });

  // --- Wallet ----------------------------------------------------------------

  app.post('/api/wallet/deposit', auth, async (req) => {
    const body = z.object({ amount, bonusCode: z.string().max(40).optional() }).parse(req.body);
    return deposit(req.player.id, body.amount, idempotencyKey(req), body.bonusCode || undefined);
  });

  app.post('/api/wallet/withdraw', auth, async (req) => {
    const body = z.object({ amount, forfeitBonus: z.boolean().optional() }).parse(req.body);
    return withdraw(req.player.id, body.amount, idempotencyKey(req), body.forfeitBonus);
  });

  app.get('/api/wallet/transactions', auth, async (req) => ({ transactions: await transactions(req.player.id) }));

  // --- Games -----------------------------------------------------------------

  app.post('/api/games/dice/bet', auth, async (req) => {
    const body = z
      .object({ stake: amount, target: z.number().min(0).max(99.99), direction: z.enum(['under', 'over']) })
      .parse(req.body);
    return placeDiceBet(req.player.id, idempotencyKey(req), body.stake, { target: body.target, direction: body.direction });
  });

  app.get('/api/games/slots/config', async () => ({
    reels: SLOT_REELS,
    paylines: SLOT_PAYLINES,
    paytable: SLOT_PAYTABLE,
    lines: SLOT_LINES,
    ...slotsCycleStats(),
  }));

  app.post('/api/games/slots/spin', auth, async (req) => {
    const body = z.object({ stake: amount }).parse(req.body);
    return placeSlotsSpin(req.player.id, idempotencyKey(req), body.stake);
  });

  app.get('/api/games/history', auth, async (req) => ({ bets: await betHistory(req.player.id) }));

  const crash = opts.crash;
  if (crash) {
    app.get('/api/games/crash/state', auth, async (req) => ({ ...crash.snapshot(), myBet: crash.myBet(req.player.id) }));

    app.post('/api/games/crash/bet', auth, async (req) => {
      const body = z.object({ stake: amount, autoCashout: z.number().nullable().optional() }).parse(req.body);
      return crash.placeBet(req.player, idempotencyKey(req), body.stake, body.autoCashout ?? null);
    });

    app.post('/api/games/crash/cashout', auth, async (req) => {
      const result = await crash.cashout(req.player.id);
      return { ...result, wallet: await walletState(req.player.id) };
    });

    app.get('/api/ws/crash', { websocket: true }, (socket) => {
      const unsubscribe = crash.subscribe((message) => {
        if (socket.readyState === socket.OPEN) socket.send(message);
      });
      socket.on('close', unsubscribe);
      socket.on('error', unsubscribe);
    });
  }

  // --- Fairness --------------------------------------------------------------

  app.get('/api/fairness', auth, async (req) => fairnessState(req.player.id));

  app.post('/api/fairness/rotate', auth, async (req) => {
    const body = z.object({ clientSeed: z.string().trim().min(1).max(64).optional() }).parse(req.body ?? {});
    return rotateSeed(req.player.id, body.clientSeed);
  });

  /** Recomputes an outcome from revealed seeds. Stateless and public: it reads no stored data. */
  app.post('/api/fairness/verify', async (req) => {
    const body = z
      .discriminatedUnion('game', [
        z.object({
          game: z.literal('dice'), serverSeed: z.string(), clientSeed: z.string(), nonce: z.number().int().min(0),
          stake: amount, target: z.number(), direction: z.enum(['under', 'over']),
        }),
        z.object({
          game: z.literal('slots'), serverSeed: z.string(), clientSeed: z.string(), nonce: z.number().int().min(0),
          stake: amount,
        }),
        z.object({ game: z.literal('crash'), seed: z.string() }),
      ])
      .parse(req.body);
    if (body.game === 'crash') {
      return { seedHash: sha256Hex(body.seed), crashPoint: crashPointFromSeed(body.seed), salt: CRASH_SALT };
    }
    const serverSeedHash = sha256Hex(body.serverSeed);
    if (body.game === 'dice') {
      const [u] = floats(body.serverSeed, body.clientSeed, body.nonce, 1);
      return { serverSeedHash, ...playDice(u!, body.stake, { target: body.target, direction: body.direction }) };
    }
    const u = floats(body.serverSeed, body.clientSeed, body.nonce, 3);
    return { serverSeedHash, ...playSlots([u[0]!, u[1]!, u[2]!], body.stake) };
  });

  // --- Responsible gaming ----------------------------------------------------

  app.get('/api/rg', auth, async (req) => ({
    limits: await limitsWithUsage(req.player.id),
    excludedUntil: req.player.excluded_until,
    exclusionKind: req.player.exclusion_kind,
    realityCheckMinutes: req.player.reality_check_minutes,
    session: await sessionStats(req.player.id, req.sessionStart),
  }));

  app.put('/api/rg/limits', auth, async (req) => {
    const body = z
      .object({ kind: z.enum(LIMIT_KINDS), period: z.enum(LIMIT_PERIODS), amount: amount.nullable() })
      .parse(req.body);
    const applied = await setLimit(req.player.id, body.kind, body.period, body.amount);
    return { applied, limits: await limitsWithUsage(req.player.id) };
  });

  app.post('/api/rg/exclude', auth, async (req) => {
    const body = z.object({ kind: z.enum(['cool_off', 'self_exclusion']), duration: z.string() }).parse(req.body);
    return exclude(req.player.id, body.kind, body.duration);
  });

  app.put('/api/rg/reality-check', auth, async (req) => {
    const body = z.object({ minutes: z.number().int().min(5).max(240) }).parse(req.body);
    await pool.query('UPDATE players SET reality_check_minutes = $2 WHERE id = $1', [req.player.id, body.minutes]);
    return { realityCheckMinutes: body.minutes };
  });

  // --- Back office -----------------------------------------------------------

  app.get('/api/admin/overview', admin, async () => overview());
  app.get('/api/admin/players', admin, async () => ({ players: await listPlayers() }));
  app.get('/api/admin/reconcile', admin, async () => reconcile());
  app.get('/api/admin/audit', admin, async () => ({ entries: await auditTrail() }));
  app.post('/api/admin/players/:id/kyc', admin, async (req) => {
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const body = z.object({ status: z.enum(['verified', 'rejected']) }).parse(req.body);
    return decideKyc(req.player.id, id, body.status);
  });

  return app;
}

export const GAME_INFO = { DICE_RTP, CRASH_RTP, SLOTS_RTP, CRASH_MAX_MULTIPLIER };
