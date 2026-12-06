import type { Bet } from '../api';
import { credits, times } from '../format';

/** Stake box with halve / double shortcuts. `value` is what the person typed, in credits. */
export function StakeInput({ value, onChange, label = 'Stake' }: { value: string; onChange: (v: string) => void; label?: string }) {
  const scale = (f: number) => {
    const n = parseFloat(value);
    if (Number.isFinite(n)) onChange(Math.max(0.1, n * f).toFixed(2));
  };
  return (
    <label>
      {label}
      <div className="stake">
        <input className="input" inputMode="decimal" value={value} onChange={(e) => onChange(e.target.value)} />
        <button type="button" className="btn ghost small" onClick={() => scale(0.5)}>
          ½
        </button>
        <button type="button" className="btn ghost small" onClick={() => scale(2)}>
          2×
        </button>
      </div>
    </label>
  );
}

export function RecentBets({ bets }: { bets: Bet[] }) {
  if (bets.length === 0) return <p className="muted">Your bets this visit will appear here.</p>;
  return (
    <table className="table">
      <thead>
        <tr>
          <th>Result</th>
          <th className="num">Stake</th>
          <th className="num">Multiplier</th>
          <th className="num">Payout</th>
        </tr>
      </thead>
      <tbody>
        {bets.map((b) => (
          <tr key={b.id}>
            <td>{describe(b)}</td>
            <td className="num">{credits(b.stake)}</td>
            <td className="num">{b.payout > 0 && b.multiplier ? times(b.multiplier) : '—'}</td>
            <td className={`num ${b.payout > 0 ? 'pos' : 'muted'}`}>{credits(b.payout)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function describe(b: Bet): string {
  if (b.status === 'void') return 'Voided, stake returned';
  if (b.status === 'open') return 'In play';
  if (b.game === 'dice') return `Rolled ${b.outcome.roll.toFixed(2)}, ${b.params.direction} ${b.params.target}`;
  if (b.game === 'slots') return b.outcome.wins.length ? `${b.outcome.wins.length} winning line(s)` : 'No win';
  return b.payout > 0 ? `Cashed out at ${times(b.outcome.cashedOutAt)}` : `Crashed at ${times(b.outcome.crashedAt ?? 0)}`;
}
