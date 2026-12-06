import { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import { useSession } from '../session';
import { credits, dateTime, duration, signed, toUnits } from '../format';

type Limit = {
  kind: 'deposit' | 'wager' | 'loss';
  period: 'day' | 'week' | 'month';
  amount: number | null;
  used: number;
  pending: { amount: number | null; effectiveAt: string } | null;
};
type Rg = { limits: Limit[]; realityCheckMinutes: number };

const KIND_LABEL = { deposit: 'Deposit limit', wager: 'Wager limit', loss: 'Loss limit' };
const KIND_HELP = {
  deposit: 'The most you can deposit in the period.',
  wager: 'The most you can stake in the period.',
  loss: 'The most you can lose, net of winnings, in the period.',
};
const PERIOD_LABEL = { day: '24 hours', week: '7 days', month: '30 days' };
const DURATION_LABEL: Record<string, string> = { '24h': '24 hours', '7d': '7 days', '30d': '30 days', '6m': '6 months', '1y': '1 year', '5y': '5 years' };

export function SaferPlay() {
  const { me, config, refresh, notify, fail } = useSession();
  const [rg, setRg] = useState<Rg | null>(null);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [confirm, setConfirm] = useState<{ kind: 'cool_off' | 'self_exclusion'; duration: string } | null>(null);

  const load = useCallback(async () => {
    try {
      setRg(await api.get<Rg>('/rg'));
    } catch (err) {
      fail(err);
    }
  }, [fail]);
  useEffect(() => void load(), [load]);

  if (!rg || !config) return <p className="muted">Loading…</p>;
  const delay = config.rg.increaseDelayHours;

  async function save(limit: Limit, amount: number | null) {
    try {
      const res = await api.put<{ applied: string; limits: Limit[] }>('/rg/limits', { kind: limit.kind, period: limit.period, amount });
      setRg((r) => r && { ...r, limits: res.limits });
      setDraft((d) => ({ ...d, [`${limit.kind}-${limit.period}`]: '' }));
      notify(
        res.applied === 'now' ? 'Limit applied.' : res.applied === 'pending' ? `Change takes effect in ${delay} hours.` : 'No limit was set.',
      );
    } catch (err) {
      fail(err);
    }
  }

  async function exclude() {
    if (!confirm) return;
    try {
      await api.post('/rg/exclude', confirm);
      setConfirm(null);
      await refresh();
      notify('Your break has started.');
    } catch (err) {
      fail(err);
    }
  }

  async function setReality(minutes: number) {
    try {
      await api.put('/rg/reality-check', { minutes });
      await Promise.all([refresh(), load()]);
    } catch (err) {
      fail(err);
    }
  }

  const s = me!.session;
  return (
    <>
      <div className="page-head">
        <h1>Safer play</h1>
        <p className="muted">
          Lowering a limit applies at once. Raising or removing one takes effect after {delay} hours, so the decision is
          never made in the heat of a session.
        </p>
      </div>

      <div className="stats wide">
        <div className="stat">
          <small>This session</small>
          <b>{duration(Date.now() - new Date(s.startedAt).getTime())}</b>
        </div>
        <div className="stat">
          <small>Staked</small>
          <b>{credits(s.wagered)}</b>
        </div>
        <div className="stat">
          <small>Net result</small>
          <b className={s.net >= 0 ? 'pos' : 'neg'}>{signed(s.net)}</b>
        </div>
      </div>

      {(['deposit', 'wager', 'loss'] as const).map((kind) => (
        <section className="card" key={kind}>
          <h2>{KIND_LABEL[kind]}</h2>
          <p className="muted">{KIND_HELP[kind]}</p>
          <table className="table limits">
            <thead>
              <tr>
                <th>Period</th>
                <th className="num">Used</th>
                <th className="num">Limit</th>
                <th>Change</th>
              </tr>
            </thead>
            <tbody>
              {rg.limits
                .filter((l) => l.kind === kind)
                .map((l) => {
                  const id = `${l.kind}-${l.period}`;
                  const value = draft[id] ?? '';
                  const units = toUnits(value);
                  return (
                    <tr key={id}>
                      <td>{PERIOD_LABEL[l.period]}</td>
                      <td className="num">{credits(l.used)}</td>
                      <td className="num">
                        {l.amount === null ? <span className="muted">None</span> : credits(l.amount)}
                        {l.pending && (
                          <div className="pending">
                            {l.pending.amount === null ? 'Removed' : `→ ${credits(l.pending.amount)}`} from {dateTime(l.pending.effectiveAt)}
                          </div>
                        )}
                      </td>
                      <td>
                        <div className="row">
                          <input
                            className="input narrow"
                            inputMode="decimal"
                            placeholder="0.00"
                            value={value}
                            aria-label={`${KIND_LABEL[kind]} for ${PERIOD_LABEL[l.period]}`}
                            onChange={(e) => setDraft({ ...draft, [id]: e.target.value })}
                          />
                          <button className="btn ghost small" disabled={units === null || units === 0} onClick={() => save(l, units)}>
                            Set
                          </button>
                          {l.amount !== null && (
                            <button className="btn ghost small" onClick={() => save(l, null)}>
                              Remove
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
            </tbody>
          </table>
        </section>
      ))}

      <section className="card">
        <h2>Time reminder</h2>
        <p className="muted">A check-in showing how long you have played and your net result.</p>
        <div className="segmented">
          {[15, 30, 60, 120].map((m) => (
            <button key={m} className={rg.realityCheckMinutes === m ? 'active' : ''} onClick={() => setReality(m)}>
              Every {m} min
            </button>
          ))}
        </div>
      </section>

      <div className="two-col">
        {(['cool_off', 'self_exclusion'] as const).map((kind) => (
          <section className="card" key={kind}>
            <h2>{kind === 'cool_off' ? 'Take a break' : 'Self-exclusion'}</h2>
            <p className="muted">
              {kind === 'cool_off'
                ? 'A short pause. Deposits and play stop for the time you choose.'
                : 'A long block for when gambling has stopped being fun.'}{' '}
              It cannot be ended early. You can still withdraw.
            </p>
            <div className="row">
              {Object.keys(config.rg.exclusions[kind] ?? {}).map((d) => (
                <button key={d} className="btn ghost small" onClick={() => setConfirm({ kind, duration: d })}>
                  {DURATION_LABEL[d] ?? d}
                </button>
              ))}
            </div>
          </section>
        ))}
      </div>

      {confirm && (
        <div className="modal-backdrop">
          <div className="modal" role="dialog" aria-modal="true" aria-labelledby="ex-title">
            <h2 id="ex-title">
              Block play for {DURATION_LABEL[confirm.duration]}?
            </h2>
            <p>
              You will not be able to deposit or place bets until it ends, and it cannot be undone or shortened. Your
              balance stays available to withdraw.
            </p>
            <div className="row end">
              <button className="btn ghost" onClick={() => setConfirm(null)}>
                Cancel
              </button>
              <button className="btn danger" onClick={exclude}>
                Start {confirm.kind === 'cool_off' ? 'break' : 'self-exclusion'}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
