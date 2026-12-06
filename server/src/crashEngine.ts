// The crash game loop: betting window -> multiplier climbs -> crash -> short pause -> repeat.
// One engine runs per server; clients follow it over a WebSocket and bet over HTTP.

import { config } from './config.js';
import { pool } from './db.js';
import { AppError } from './errors.js';
import type { PlayerRow } from './ledger.js';
import { placeCrashBet, settleCrashLosers, settleCrashWin, voidBet, type BetResponse } from './betting.js';
import {
  buildCrashChain, crashPointFromSeed, multiplierAt, msToReach,
  CRASH_GROWTH, CRASH_MAX_MULTIPLIER, CRASH_SALT,
} from './games/crashMath.js';

type Phase = 'idle' | 'betting' | 'running' | 'crashed';

type LiveBet = {
  betId: string;
  playerId: string;
  name: string;
  stake: number;
  autoCashout: number | null;
  cashedAt: number | null;
  payout: number;
};

type Round = {
  id: number;
  seed: string;
  seedHash: string;
  crashPoint: number;
  durationMs: number;
  bettingEndsAt: number;
  startedAt: number;
};

type PastRound = { id: number; crashPoint: number; seed: string; seedHash: string };

const maskName = (name: string) => `${name.slice(0, 2)}***`;

export class CrashEngine {
  private chain: string[] = [];
  private chainNo = 1;
  private nextIndex = 1;
  private phase: Phase = 'idle';
  private round: Round | null = null;
  private bets = new Map<string, LiveBet>();
  private history: PastRound[] = [];
  private listeners = new Set<(message: string) => void>();
  private timer: NodeJS.Timeout | null = null;
  private ticker: NodeJS.Timeout | null = null;
  private settling = new Set<Promise<unknown>>();
  private stopped = false;

  constructor(private log: { error: (obj: unknown, msg?: string) => void } = console) {}

  async start() {
    this.stopped = false;
    await this.recover();
    await this.openBetting();
  }

  /** Stops the loop. A round in progress is voided and its stakes returned. */
  async stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.ticker) clearInterval(this.ticker);
    await Promise.allSettled([...this.settling]);
    if (this.round && this.phase !== 'crashed') await this.voidRound(this.round.id, 'server stopped');
    this.phase = 'idle';
  }

  subscribe(listener: (message: string) => void) {
    this.listeners.add(listener);
    listener(JSON.stringify(this.snapshot()));
    return () => this.listeners.delete(listener);
  }

  /** Everything a client needs to draw the current round. The crash point stays hidden until it happens. */
  snapshot() {
    const r = this.round;
    const crashed = this.phase === 'crashed';
    return {
      type: 'state' as const,
      phase: this.phase,
      roundId: r?.id ?? null,
      seedHash: r?.seedHash ?? null,
      seed: crashed ? r!.seed : null,
      crashPoint: crashed ? r!.crashPoint : null,
      bettingEndsInMs: this.phase === 'betting' ? Math.max(0, r!.bettingEndsAt - Date.now()) : 0,
      elapsedMs: this.phase === 'running' ? Date.now() - r!.startedAt : 0,
      growth: CRASH_GROWTH,
      bets: [...this.bets.values()].map((b) => ({
        name: b.name, stake: b.stake, cashedAt: b.cashedAt, payout: b.payout,
      })),
      history: this.history,
      fairness: { commitment: this.chain[0], chainNo: this.chainNo, salt: CRASH_SALT },
    };
  }

  myBet(playerId: string) {
    const b = this.bets.get(playerId);
    return b ? { betId: b.betId, stake: b.stake, autoCashout: b.autoCashout, cashedAt: b.cashedAt, payout: b.payout } : null;
  }

  async placeBet(player: PlayerRow, requestKey: string, stake: number, autoCashout: number | null): Promise<BetResponse> {
    const round = this.round;
    if (this.phase !== 'betting' || !round) throw new AppError('ROUND_CLOSED', 'Betting is closed for this round', 409);
    if (autoCashout !== null) {
      const cents = Math.round(autoCashout * 100);
      if (cents < 101 || cents > CRASH_MAX_MULTIPLIER * 100) {
        throw new AppError('INVALID_AUTO_CASHOUT', `Auto cash-out must be between 1.01x and ${CRASH_MAX_MULTIPLIER}x`);
      }
      autoCashout = cents / 100;
    }
    const res = await placeCrashBet(player.id, round.id, requestKey, stake, autoCashout);
    if (res.replayed) return res;
    // The stake was taken in its own transaction; if the round moved on meanwhile, give it back.
    if (this.phase !== 'betting' || this.round?.id !== round.id) {
      await voidBet(res.bet.id, 'round closed before the bet was accepted');
      throw new AppError('ROUND_CLOSED', 'Betting closed before your bet arrived', 409);
    }
    const live: LiveBet = {
      betId: res.bet.id, playerId: player.id, name: maskName(player.display_name),
      stake, autoCashout, cashedAt: null, payout: 0,
    };
    this.bets.set(player.id, live);
    this.broadcast({ type: 'bet', name: live.name, stake });
    return res;
  }

  /** Manual cash-out at whatever the multiplier is on the server right now. */
  async cashout(playerId: string): Promise<{ multiplier: number; payout: number }> {
    const round = this.round;
    const bet = this.bets.get(playerId);
    if (this.phase !== 'running' || !round) throw new AppError('ROUND_NOT_RUNNING', 'There is no round in flight', 409);
    if (!bet || bet.cashedAt !== null) throw new AppError('NO_OPEN_BET', 'You have no open bet in this round', 409);
    const elapsed = Date.now() - round.startedAt;
    const multiplier = Math.min(multiplierAt(elapsed), CRASH_MAX_MULTIPLIER);
    if (elapsed >= round.durationMs || multiplier > round.crashPoint) {
      throw new AppError('ROUND_NOT_RUNNING', 'Too late: the round has crashed', 409);
    }
    if (multiplier < 1.01) throw new AppError('TOO_EARLY', 'Cash-out opens at 1.01x', 409);
    const payout = await this.settle(bet, multiplier);
    return { multiplier, payout };
  }

  // -------------------------------------------------------------------------

  private broadcast(message: Record<string, unknown>) {
    const text = JSON.stringify(message);
    for (const listener of this.listeners) listener(text);
  }

  /** Marks the bet cashed out before the first await, so it cannot be paid twice or lost to the crash. */
  private settle(bet: LiveBet, multiplier: number): Promise<number> {
    bet.cashedAt = multiplier;
    const job = settleCrashWin(bet.betId, multiplier)
      .then((res) => {
        bet.payout = res?.payout ?? 0;
        this.broadcast({ type: 'cashout', name: bet.name, multiplier, payout: bet.payout });
        return bet.payout;
      })
      .catch((err) => {
        bet.cashedAt = null;
        throw err;
      });
    const tracked = job.catch(() => {});
    this.settling.add(tracked);
    void tracked.finally(() => this.settling.delete(tracked));
    return job;
  }

  private settleAutoCashouts(upTo: number) {
    for (const bet of this.bets.values()) {
      if (bet.cashedAt === null && bet.autoCashout !== null && bet.autoCashout <= upTo) {
        this.settle(bet, bet.autoCashout).catch((err) => this.log.error(err, 'auto cash-out failed'));
      }
    }
  }

  /** After a restart: rounds that never finished are voided and their stakes returned. */
  private async recover() {
    const unfinished = await pool.query("SELECT id FROM crash_rounds WHERE status IN ('betting', 'running')");
    for (const row of unfinished.rows) await this.voidRound(row.id, 'server restarted mid-round');

    const last = await pool.query(
      'SELECT chain_no, chain_index FROM crash_rounds ORDER BY chain_no DESC, chain_index DESC LIMIT 1',
    );
    this.chainNo = last.rows[0]?.chain_no ?? 1;
    this.nextIndex = (last.rows[0]?.chain_index ?? 0) + 1;
    if (this.nextIndex > config.crash.chainLength) {
      this.chainNo++;
      this.nextIndex = 1;
    }
    this.chain = buildCrashChain(config.crash.chainSecret, this.chainNo, config.crash.chainLength);

    const past = await pool.query(
      "SELECT id, crash_point, seed, seed_hash FROM crash_rounds WHERE status = 'crashed' ORDER BY id DESC LIMIT 30",
    );
    this.history = past.rows.map((r) => ({ id: r.id, crashPoint: r.crash_point, seed: r.seed, seedHash: r.seed_hash }));
  }

  private async voidRound(roundId: number, reason: string) {
    const open = await pool.query("SELECT id FROM bets WHERE round_id = $1 AND status = 'open'", [roundId]);
    for (const row of open.rows) await voidBet(row.id, reason);
    await pool.query("UPDATE crash_rounds SET status = 'void' WHERE id = $1", [roundId]);
  }

  private schedule(fn: () => Promise<void>, ms: number) {
    this.timer = setTimeout(() => {
      if (this.stopped) return;
      fn().catch((err) => {
        this.log.error(err, 'crash engine step failed; retrying');
        if (!this.stopped) this.schedule(() => this.openBetting(), 2_000);
      });
    }, ms);
  }

  private async openBetting() {
    if (this.nextIndex > config.crash.chainLength) {
      this.chainNo++;
      this.nextIndex = 1;
      this.chain = buildCrashChain(config.crash.chainSecret, this.chainNo, config.crash.chainLength);
    }
    const seed = this.chain[this.nextIndex]!;
    const seedHash = this.chain[this.nextIndex - 1]!;
    const { rows } = await pool.query(
      "INSERT INTO crash_rounds (chain_no, chain_index, seed_hash, status) VALUES ($1, $2, $3, 'betting') RETURNING id",
      [this.chainNo, this.nextIndex, seedHash],
    );
    this.nextIndex++;
    const crashPoint = crashPointFromSeed(seed);
    this.round = {
      id: rows[0].id, seed, seedHash, crashPoint,
      durationMs: msToReach(crashPoint),
      bettingEndsAt: Date.now() + config.crash.bettingMs,
      startedAt: 0,
    };
    this.bets.clear();
    this.phase = 'betting';
    this.broadcast(this.snapshot());
    this.schedule(() => this.startRound(), config.crash.bettingMs);
  }

  private async startRound() {
    const round = this.round!;
    await pool.query("UPDATE crash_rounds SET status = 'running' WHERE id = $1", [round.id]);
    round.startedAt = Date.now();
    this.phase = 'running';
    this.broadcast(this.snapshot());
    this.ticker = setInterval(() => {
      const elapsed = Date.now() - round.startedAt;
      if (elapsed >= round.durationMs) {
        this.crash().catch((err) => this.log.error(err, 'crash settlement failed'));
        return;
      }
      const multiplier = multiplierAt(elapsed);
      this.settleAutoCashouts(Math.min(multiplier, round.crashPoint));
      this.broadcast({ type: 'tick', multiplier, elapsedMs: elapsed });
    }, config.crash.tickMs);
  }

  private async crash() {
    if (this.phase !== 'running') return;
    const round = this.round!;
    this.phase = 'crashed';
    if (this.ticker) clearInterval(this.ticker);
    // Auto cash-outs at or below the crash point win even if no tick landed exactly on them.
    this.settleAutoCashouts(round.crashPoint);
    await Promise.allSettled([...this.settling]);
    await settleCrashLosers(round.id, round.crashPoint);
    await pool.query(
      "UPDATE crash_rounds SET status = 'crashed', seed = $2, crash_point = $3, crashed_at = now() WHERE id = $1",
      [round.id, round.seed, round.crashPoint],
    );
    this.history = [
      { id: round.id, crashPoint: round.crashPoint, seed: round.seed, seedHash: round.seedHash },
      ...this.history,
    ].slice(0, 30);
    this.broadcast(this.snapshot());
    this.schedule(() => this.openBetting(), config.crash.cooldownMs);
  }
}
