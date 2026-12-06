import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type BetResponse, type Wallet } from '../api';
import { useSession } from '../session';
import { credits, shortHash, times, toUnits } from '../format';
import { StakeInput } from './shared';

type PublicBet = { name: string; stake: number; cashedAt: number | null; payout: number };
type PastRound = { id: number; crashPoint: number; seed: string; seedHash: string };
type State = {
  phase: 'idle' | 'betting' | 'running' | 'crashed';
  roundId: number | null;
  seedHash: string | null;
  crashPoint: number | null;
  bettingEndsInMs: number;
  elapsedMs: number;
  growth: number;
  bets: PublicBet[];
  history: PastRound[];
};
type MyBet = { betId: string; stake: number; autoCashout: number | null; cashedAt: number | null; payout: number } | null;

export function Crash() {
  const { refresh, setBalances, fail } = useSession();
  const [state, setState] = useState<State | null>(null);
  const [mine, setMine] = useState<MyBet>(null);
  const [stake, setStake] = useState('1.00');
  const [auto, setAuto] = useState('2.00');
  const [useAuto, setUseAuto] = useState(false);
  const [busy, setBusy] = useState(false);
  const [connected, setConnected] = useState(false);
  const [now, setNow] = useState(0);
  // When the latest server timing arrived, so the display can run smoothly between messages.
  const sync = useRef({ at: performance.now(), elapsedMs: 0, bettingEndsInMs: 0 });

  const loadMine = useCallback(async () => {
    try {
      const res = await api.get<{ myBet: MyBet }>('/games/crash/state');
      setMine(res.myBet);
    } catch {
      /* the socket keeps the round state; this only refreshes the player's own bet */
    }
  }, []);

  useEffect(() => {
    let socket: WebSocket | null = null;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let closed = false;

    const connect = () => {
      const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
      socket = new WebSocket(`${scheme}://${location.host}/api/ws/crash`);
      socket.onopen = () => setConnected(true);
      socket.onclose = () => {
        setConnected(false);
        if (!closed) retry = setTimeout(connect, 1500);
      };
      socket.onmessage = (event) => {
        const msg = JSON.parse(event.data);
        if (msg.type === 'state') {
          sync.current = { at: performance.now(), elapsedMs: msg.elapsedMs, bettingEndsInMs: msg.bettingEndsInMs };
          setState(msg);
          void loadMine();
          if (msg.phase === 'crashed') void refresh();
        } else if (msg.type === 'tick') {
          sync.current = { ...sync.current, at: performance.now(), elapsedMs: msg.elapsedMs };
        } else if (msg.type === 'bet') {
          setState((s) => s && { ...s, bets: [...s.bets, { name: msg.name, stake: msg.stake, cashedAt: null, payout: 0 }] });
        } else if (msg.type === 'cashout') {
          setState((s) => {
            if (!s) return s;
            const i = s.bets.findIndex((b) => b.name === msg.name && b.cashedAt === null);
            if (i < 0) return s;
            const bets = [...s.bets];
            bets[i] = { ...bets[i]!, cashedAt: msg.multiplier, payout: msg.payout };
            return { ...s, bets };
          });
          void loadMine();
          void refresh();
        }
      };
    };
    connect();
    return () => {
      closed = true;
      clearTimeout(retry);
      socket?.close();
    };
  }, [loadMine, refresh]);

  // Repaint each frame while a round is live.
  useEffect(() => {
    let frame = 0;
    const loop = () => {
      setNow(performance.now());
      frame = requestAnimationFrame(loop);
    };
    frame = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(frame);
  }, []);

  if (!state) return <p className="muted">Connecting to the round…</p>;

  const since = now - sync.current.at;
  const elapsed = state.phase === 'running' ? sync.current.elapsedMs + Math.max(0, since) : 0;
  const live = Math.floor(100 * Math.exp(state.growth * elapsed)) / 100;
  const multiplier = state.phase === 'crashed' ? state.crashPoint! : state.phase === 'running' ? live : 1;
  const countdown = Math.max(0, sync.current.bettingEndsInMs - since) / 1000;

  const stakeUnits = toUnits(stake);
  const autoValue = useAuto ? parseFloat(auto) : null;
  const canBet = state.phase === 'betting' && !mine;
  const canCashOut = state.phase === 'running' && mine && mine.cashedAt === null;

  async function bet() {
    if (stakeUnits === null) return fail(new Error('Enter a stake like 1.00'));
    if (useAuto && !(autoValue! >= 1.01)) return fail(new Error('Auto cash-out must be 1.01 or higher'));
    setBusy(true);
    try {
      const res = await api.money<BetResponse>('/games/crash/bet', { stake: stakeUnits, autoCashout: autoValue });
      setBalances(res.balances);
      await loadMine();
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  }

  async function cashOut() {
    setBusy(true);
    try {
      const res = await api.post<{ multiplier: number; payout: number; wallet: Wallet }>('/games/crash/cashout');
      setBalances(res.wallet.balances);
      await loadMine();
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div className="page-head">
        <h1>Crash</h1>
        <p className="muted">RTP 99% at any cash-out target. {connected ? '' : 'Reconnecting…'}</p>
      </div>

      <div className="chips" aria-label="Previous rounds">
        {state.history.slice(0, 14).map((r) => (
          <span key={r.id} className={`chip ${r.crashPoint >= 2 ? 'high' : 'low'}`} title={`Round ${r.id}`}>
            {times(r.crashPoint)}
          </span>
        ))}
      </div>

      <div className="game-layout">
        <section className={`card crash-stage ${state.phase}`}>
          <CrashCurve growth={state.growth} elapsed={state.phase === 'running' ? elapsed : 0} crashed={state.phase === 'crashed'} />
          <div className="crash-readout" aria-live="off">
            {state.phase === 'betting' ? (
              <>
                <span className="crash-label">Next round in</span>
                <span className="crash-number">{countdown.toFixed(1)}s</span>
              </>
            ) : (
              <>
                <span className="crash-label">{state.phase === 'crashed' ? 'Crashed at' : 'Multiplier'}</span>
                <span className="crash-number">{times(multiplier)}</span>
              </>
            )}
          </div>
          <div className="crash-foot">
            Round {state.roundId} · seed hash <code>{state.seedHash ? shortHash(state.seedHash) : '—'}</code>
          </div>
        </section>

        <aside className="card bet-panel">
          <StakeInput value={stake} onChange={setStake} />
          <label className="check">
            <input type="checkbox" checked={useAuto} onChange={(e) => setUseAuto(e.target.checked)} />
            Auto cash-out at
            <input className="input narrow" inputMode="decimal" value={auto} disabled={!useAuto} onChange={(e) => setAuto(e.target.value)} aria-label="Auto cash-out multiplier" />×
          </label>

          {canCashOut ? (
            <button className="btn warn block big" disabled={busy} onClick={cashOut}>
              Cash out {credits(Math.floor((mine!.stake * Math.round(live * 100)) / 100))}
            </button>
          ) : (
            <button className="btn primary block big" disabled={busy || !canBet} onClick={bet}>
              {state.phase === 'betting' ? (mine ? 'Bet placed' : 'Place bet') : 'Wait for next round'}
            </button>
          )}

          {mine && (
            <div className="kv">
              <span>Your bet</span>
              <b>
                {credits(mine.stake)}
                {mine.cashedAt !== null
                  ? ` → ${credits(mine.payout)} at ${times(mine.cashedAt)}`
                  : state.phase === 'crashed'
                    ? ' lost'
                    : mine.autoCashout
                      ? ` · auto ${times(mine.autoCashout)}`
                      : ''}
              </b>
            </div>
          )}
        </aside>
      </div>

      <section className="card">
        <h2>This round</h2>
        {state.bets.length === 0 ? (
          <p className="muted">No bets yet.</p>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>Player</th>
                <th className="num">Stake</th>
                <th className="num">Cashed out</th>
                <th className="num">Payout</th>
              </tr>
            </thead>
            <tbody>
              {state.bets.map((b, i) => (
                <tr key={i}>
                  <td>{b.name}</td>
                  <td className="num">{credits(b.stake)}</td>
                  <td className="num">{b.cashedAt ? times(b.cashedAt) : '—'}</td>
                  <td className={`num ${b.payout > 0 ? 'pos' : 'muted'}`}>{b.payout > 0 ? credits(b.payout) : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </>
  );
}

/** The multiplier curve so far, scaled so the latest point stays in view. */
function CrashCurve({ growth, elapsed, crashed }: { growth: number; elapsed: number; crashed: boolean }) {
  const W = 600;
  const H = 260;
  const span = Math.max(8000, elapsed * 1.15);
  const top = Math.max(2, Math.exp(growth * span));
  const points: string[] = [];
  const steps = 48;
  for (let i = 0; i <= steps; i++) {
    const t = (elapsed * i) / steps;
    const x = (t / span) * W;
    const y = H - ((Math.exp(growth * t) - 1) / (top - 1)) * (H - 20) - 4;
    points.push(`${x.toFixed(1)},${y.toFixed(1)}`);
  }
  const lastPoint = points[points.length - 1]!.split(',');
  return (
    <svg className={`crash-curve ${crashed ? 'crashed' : ''}`} viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden="true">
      {[0.25, 0.5, 0.75].map((f) => (
        <line key={f} x1="0" x2={W} y1={H * f} y2={H * f} className="grid-line" />
      ))}
      {elapsed > 0 && (
        <>
          <polyline points={`0,${H} ${points.join(' ')} ${lastPoint[0]},${H}`} className="curve-fill" />
          <polyline points={points.join(' ')} className="curve-line" />
          <circle cx={lastPoint[0]} cy={lastPoint[1]} r="5" className="curve-dot" />
        </>
      )}
    </svg>
  );
}
