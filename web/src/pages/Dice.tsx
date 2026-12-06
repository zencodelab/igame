import { useState } from 'react';
import { api, type Bet, type BetResponse } from '../api';
import { useSession } from '../session';
import { credits, toUnits } from '../format';
import { RecentBets, StakeInput } from './shared';

export function Dice() {
  const { setBalances, refresh, fail } = useSession();
  const [stake, setStake] = useState('1.00');
  const [target, setTarget] = useState(50);
  const [direction, setDirection] = useState<'under' | 'over'>('under');
  const [busy, setBusy] = useState(false);
  const [last, setLast] = useState<Bet | null>(null);
  const [recent, setRecent] = useState<Bet[]>([]);

  // Same integer maths as the server: 10,000 possible rolls, 99% returned.
  const winning = direction === 'under' ? target * 100 : 9999 - target * 100;
  const multiplier = Math.floor(99_000_000 / winning) / 10_000;
  const stakeUnits = toUnits(stake);

  async function roll() {
    if (stakeUnits === null) return fail(new Error('Enter a stake like 1.00'));
    setBusy(true);
    try {
      const res = await api.money<BetResponse>('/games/dice/bet', { stake: stakeUnits, target, direction });
      setLast(res.bet);
      setRecent((r) => [res.bet, ...r].slice(0, 12));
      setBalances(res.balances);
      void refresh();
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  }

  const won = last ? last.payout > 0 : null;
  return (
    <>
      <div className="page-head">
        <h1>Dice</h1>
        <p className="muted">Roll 0.00–99.99. RTP 99% at every target.</p>
      </div>
      <div className="game-layout">
        <section className="card">
          <div className={`dice-result ${won === null ? '' : won ? 'win' : 'lose'}`} aria-live="polite">
            <span className="dice-roll">{last ? last.outcome.roll.toFixed(2) : '—'}</span>
            <span className="dice-verdict">
              {won === null ? 'Place a bet to roll' : won ? `Won ${credits(last!.payout)}` : 'No win'}
            </span>
          </div>

          <div className="dice-track">
            <div
              className="dice-zone"
              style={direction === 'under' ? { left: 0, width: `${target}%` } : { left: `${target}%`, right: 0 }}
            />
            {last && <div className={`dice-marker ${won ? 'win' : 'lose'}`} style={{ left: `${last.outcome.roll}%` }} />}
            <input
              type="range"
              min={2}
              max={98}
              step={1}
              value={target}
              aria-label="Target"
              onChange={(e) => setTarget(Number(e.target.value))}
            />
          </div>
          <div className="dice-scale">
            <span>0</span>
            <span>25</span>
            <span>50</span>
            <span>75</span>
            <span>100</span>
          </div>

          <div className="stats">
            <div className="stat">
              <small>Roll {direction}</small>
              <b>{target.toFixed(2)}</b>
            </div>
            <div className="stat">
              <small>Win chance</small>
              <b>{(winning / 100).toFixed(2)}%</b>
            </div>
            <div className="stat">
              <small>Multiplier</small>
              <b>{multiplier.toFixed(4)}×</b>
            </div>
          </div>
        </section>

        <aside className="card bet-panel">
          <StakeInput value={stake} onChange={setStake} />
          <div className="segmented" role="group" aria-label="Direction">
            <button className={direction === 'under' ? 'active' : ''} onClick={() => setDirection('under')}>
              Roll under
            </button>
            <button className={direction === 'over' ? 'active' : ''} onClick={() => setDirection('over')}>
              Roll over
            </button>
          </div>
          <div className="kv">
            <span>Payout on win</span>
            <b>{stakeUnits === null ? '—' : credits(Math.floor(stakeUnits * multiplier))}</b>
          </div>
          <button className="btn primary block big" disabled={busy} onClick={roll}>
            {busy ? 'Rolling…' : 'Roll'}
          </button>
        </aside>
      </div>

      <section className="card">
        <h2>Recent bets</h2>
        <RecentBets bets={recent} />
      </section>
    </>
  );
}
