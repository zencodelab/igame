import { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import { useSession } from '../session';
import { credits, dateTime, percent, signed } from '../format';

type Overview = {
  deposits: number; withdrawals: number; turnover: number; payouts: number; ggr: number;
  bonusGranted: number; bonusForfeited: number; bonusConverted: number; bonusCost: number; ngr: number;
  playerLiabilities: { cash: number; bonus: number };
  players: number; activePlayers24h: number;
  games: { game: string; rounds: number; turnover: number; payouts: number; ggr: number; actualRtp: number | null; theoreticalRtp: number | null }[];
  daily: { day: string; turnover: number; ggr: number }[];
};
type PlayerRow = {
  id: string; email: string; displayName: string; country: string; kycStatus: string;
  cash: number; bonus: number; deposits: number; bets: number; turnover: number; ggr: number; flags: string[];
};
type Reconcile = { ok: boolean; entries: number; checks: { name: string; ok: boolean; detail: string }[] };
type Audit = { id: number; action: string; detail: unknown; actor: string | null; player: string | null; createdAt: string };

const FLAG_LABEL: Record<string, string> = {
  KYC_PENDING: 'KYC pending', EXCLUDED: 'On a break', DEPOSIT_VELOCITY: 'Many deposits in 24h',
  HIGH_LOSS_24H: 'High loss in 24h', RTP_OUTLIER: 'Unusual win rate',
};

export function Admin() {
  const { fail, notify } = useSession();
  const [o, setO] = useState<Overview | null>(null);
  const [players, setPlayers] = useState<PlayerRow[]>([]);
  const [rec, setRec] = useState<Reconcile | null>(null);
  const [trail, setTrail] = useState<Audit[]>([]);

  const load = useCallback(async () => {
    try {
      const [ov, pl, rc, au] = await Promise.all([
        api.get<Overview>('/admin/overview'),
        api.get<{ players: PlayerRow[] }>('/admin/players'),
        api.get<Reconcile>('/admin/reconcile'),
        api.get<{ entries: Audit[] }>('/admin/audit'),
      ]);
      setO(ov);
      setPlayers(pl.players);
      setRec(rc);
      setTrail(au.entries);
    } catch (err) {
      fail(err);
    }
  }, [fail]);
  useEffect(() => {
    void load();
    const timer = setInterval(load, 10_000);
    return () => clearInterval(timer);
  }, [load]);

  async function decide(id: string, status: 'verified' | 'rejected') {
    try {
      await api.post(`/admin/players/${id}/kyc`, { status });
      notify(`Verification ${status}.`);
      await load();
    } catch (err) {
      fail(err);
    }
  }

  if (!o || !rec) return <p className="muted">Loading…</p>;
  const maxGgr = Math.max(1, ...o.daily.map((d) => Math.abs(d.ggr)));

  return (
    <>
      <div className="page-head">
        <h1>Back office</h1>
        <p className="muted">Figures are in play credits and refresh every 10 seconds.</p>
      </div>

      <div className="stats wide">
        <Stat label="Turnover" value={credits(o.turnover)} help="Total staked on settled bets" />
        <Stat label="GGR" value={credits(o.ggr)} help="Gross gaming revenue: stakes minus payouts" tone={o.ggr >= 0 ? 'pos' : 'neg'} />
        <Stat label="Bonus cost" value={credits(o.bonusCost)} help="Bonus granted minus bonus forfeited" />
        <Stat label="NGR" value={credits(o.ngr)} help="Net gaming revenue: GGR minus bonus cost" tone={o.ngr >= 0 ? 'pos' : 'neg'} />
        <Stat label="Deposits" value={credits(o.deposits)} />
        <Stat label="Withdrawals" value={credits(o.withdrawals)} />
        <Stat label="Owed to players" value={credits(o.playerLiabilities.cash)} help={`Plus ${credits(o.playerLiabilities.bonus)} in bonus balances`} />
        <Stat label="Players" value={String(o.players)} help={`${o.activePlayers24h} active in 24h`} />
      </div>

      <div className="two-col">
        <section className="card">
          <h2>Games</h2>
          {o.games.length === 0 ? (
            <p className="muted">No settled bets yet.</p>
          ) : (
            <table className="table">
              <thead>
                <tr>
                  <th>Game</th>
                  <th className="num">Rounds</th>
                  <th className="num">Turnover</th>
                  <th className="num">GGR</th>
                  <th className="num">RTP actual</th>
                  <th className="num">RTP theory</th>
                </tr>
              </thead>
              <tbody>
                {o.games.map((g) => (
                  <tr key={g.game}>
                    <td>{g.game}</td>
                    <td className="num">{g.rounds}</td>
                    <td className="num">{credits(g.turnover)}</td>
                    <td className={`num ${g.ggr >= 0 ? 'pos' : 'neg'}`}>{signed(g.ggr)}</td>
                    <td className="num">{g.actualRtp === null ? '—' : percent(g.actualRtp)}</td>
                    <td className="num">{g.theoreticalRtp === null ? '—' : percent(g.theoreticalRtp)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <p className="hint">Actual RTP drifts around theory on small samples and converges over many rounds.</p>
        </section>

        <section className="card">
          <h2>
            Ledger reconciliation <span className={`tag ${rec.ok ? 'ok' : 'bad'}`}>{rec.ok ? 'All checks pass' : 'Check failed'}</span>
          </h2>
          <ul className="checks">
            {rec.checks.map((c) => (
              <li key={c.name} className={c.ok ? 'ok' : 'bad'}>
                <span>{c.ok ? '✓' : '✗'}</span>
                <div>
                  {c.name}
                  <small>{c.detail}</small>
                </div>
              </li>
            ))}
          </ul>
          <p className="hint">{rec.entries.toLocaleString()} ledger entries checked.</p>
        </section>
      </div>

      {o.daily.length > 0 && (
        <section className="card">
          <h2>GGR by day</h2>
          <div className="bars">
            {o.daily.map((d) => (
              <div key={d.day} className="bar-row">
                <span className="bar-label">{d.day.slice(5)}</span>
                <div className="bar-track">
                  <div className={`bar ${d.ggr >= 0 ? 'pos' : 'neg'}`} style={{ width: `${(Math.abs(d.ggr) / maxGgr) * 100}%` }} />
                </div>
                <span className={`bar-value ${d.ggr >= 0 ? 'pos' : 'neg'}`}>{signed(d.ggr)}</span>
              </div>
            ))}
          </div>
        </section>
      )}

      <section className="card">
        <h2>Players</h2>
        <table className="table">
          <thead>
            <tr>
              <th>Player</th>
              <th>KYC</th>
              <th className="num">Cash</th>
              <th className="num">Deposits</th>
              <th className="num">Bets</th>
              <th className="num">GGR</th>
              <th>Flags</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {players.map((p) => (
              <tr key={p.id}>
                <td>
                  {p.displayName}
                  <small className="sub">
                    {p.email} · {p.country}
                  </small>
                </td>
                <td>{p.kycStatus}</td>
                <td className="num">{credits(p.cash)}</td>
                <td className="num">{credits(p.deposits)}</td>
                <td className="num">{p.bets}</td>
                <td className={`num ${p.ggr >= 0 ? 'pos' : 'neg'}`}>{signed(p.ggr)}</td>
                <td>
                  {p.flags.map((f) => (
                    <span key={f} className="tag warn">
                      {FLAG_LABEL[f] ?? f}
                    </span>
                  ))}
                </td>
                <td>
                  {p.kycStatus === 'pending' && (
                    <div className="row">
                      <button className="btn primary small" onClick={() => decide(p.id, 'verified')}>
                        Approve
                      </button>
                      <button className="btn ghost small" onClick={() => decide(p.id, 'rejected')}>
                        Reject
                      </button>
                    </div>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section className="card">
        <h2>Audit trail</h2>
        <table className="table">
          <thead>
            <tr>
              <th>When</th>
              <th>Action</th>
              <th>By</th>
              <th>Player</th>
              <th>Detail</th>
            </tr>
          </thead>
          <tbody>
            {trail.slice(0, 25).map((a) => (
              <tr key={a.id}>
                <td>{dateTime(a.createdAt)}</td>
                <td>
                  <code>{a.action}</code>
                </td>
                <td>{a.actor ?? '—'}</td>
                <td>{a.player ?? '—'}</td>
                <td>
                  <code>{JSON.stringify(a.detail)}</code>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </>
  );
}

function Stat({ label, value, help, tone }: { label: string; value: string; help?: string; tone?: string }) {
  return (
    <div className="stat">
      <small>{label}</small>
      <b className={tone}>{value}</b>
      {help && <span className="stat-help">{help}</span>}
    </div>
  );
}
