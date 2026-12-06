import { useEffect, useState } from 'react';
import { useSession } from './session';
import { credits, duration, signed } from './format';
import { Auth } from './pages/Auth';
import { Lobby } from './pages/Lobby';
import { Dice } from './pages/Dice';
import { Slots } from './pages/Slots';
import { Crash } from './pages/Crash';
import { WalletPage } from './pages/Wallet';
import { SaferPlay } from './pages/SaferPlay';
import { Fairness } from './pages/Fairness';
import { Admin } from './pages/Admin';

function useRoute() {
  const read = () => window.location.hash.replace(/^#\/?/, '') || 'lobby';
  const [route, setRoute] = useState(read);
  useEffect(() => {
    const onChange = () => setRoute(read());
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  return route;
}

const NAV = [
  { route: 'lobby', label: 'Lobby' },
  { route: 'wallet', label: 'Wallet' },
  { route: 'safer-play', label: 'Safer play' },
  { route: 'fairness', label: 'Fairness' },
];

export function App() {
  const { me, loading, signOut, toasts } = useSession();
  const route = useRoute();

  if (loading) return <div className="center muted">Loading…</div>;

  const isAdmin = me?.player.role === 'admin';
  const page = !me ? (
    <Auth />
  ) : isAdmin ? (
    <Admin />
  ) : (
    {
      lobby: <Lobby />,
      dice: <Dice />,
      slots: <Slots />,
      crash: <Crash />,
      wallet: <WalletPage />,
      'safer-play': <SaferPlay />,
      fairness: <Fairness />,
    }[route] ?? <Lobby />
  );

  const excluded = me?.player.excludedUntil && new Date(me.player.excludedUntil).getTime() > Date.now();

  return (
    <div className="app">
      <div className="notice">Play money only. No deposits, stakes or winnings here are real.</div>
      <header className="topbar">
        <a className="brand" href="#/lobby">
          <span className="brand-mark" aria-hidden="true" />
          Fairline
        </a>
        {me && !isAdmin && (
          <nav className="nav">
            {NAV.map((n) => (
              <a key={n.route} href={`#/${n.route}`} className={route === n.route ? 'active' : ''}>
                {n.label}
              </a>
            ))}
          </nav>
        )}
        {isAdmin && <span className="tag">Back office</span>}
        <div className="spacer" />
        {me && !isAdmin && (
          <a className="balance" href="#/wallet" title="Open wallet">
            <span>
              <small>Cash</small>
              <b>{credits(me.wallet.balances.cash)}</b>
            </span>
            {me.wallet.balances.bonus > 0 && (
              <span className="bonus">
                <small>Bonus</small>
                <b>{credits(me.wallet.balances.bonus)}</b>
              </span>
            )}
          </a>
        )}
        {me && (
          <button className="btn ghost small" onClick={signOut}>
            Sign out
          </button>
        )}
      </header>

      {excluded && (
        <div className="banner warn">
          Your account is on a break until {new Date(me!.player.excludedUntil!).toLocaleString('en-GB')}. Deposits and
          play are paused; you can still withdraw.
        </div>
      )}

      <main className="page">{page}</main>

      {me && !isAdmin && <RealityCheck />}

      <div className="toasts" role="status" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`toast ${t.kind}`}>
            {t.text}
          </div>
        ))}
      </div>
    </div>
  );
}

/** Interrupts play at the interval the player chose, showing time and money spent this session. */
function RealityCheck() {
  const { me, refresh, signOut } = useSession();
  const [open, setOpen] = useState(false);
  const minutes = me!.player.realityCheckMinutes;
  const startedAt = me!.session.startedAt;

  useEffect(() => {
    const intervalMs = minutes * 60_000;
    const elapsed = Date.now() - new Date(startedAt).getTime();
    const untilNext = intervalMs - (elapsed % intervalMs);
    let repeat: ReturnType<typeof setInterval> | undefined;
    const show = () => {
      void refresh();
      setOpen(true);
    };
    const first = setTimeout(() => {
      show();
      repeat = setInterval(show, intervalMs);
    }, untilNext);
    return () => {
      clearTimeout(first);
      if (repeat) clearInterval(repeat);
    };
    // refresh is stable; re-arm only when the interval or session changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [minutes, startedAt]);

  if (!open) return null;
  const s = me!.session;
  return (
    <div className="modal-backdrop">
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="rc-title">
        <h2 id="rc-title">Time check</h2>
        <p className="muted">You asked to be reminded every {minutes} minutes.</p>
        <div className="stats">
          <div className="stat">
            <small>Playing for</small>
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
        <div className="row end">
          <button className="btn ghost" onClick={signOut}>
            Sign out
          </button>
          <a className="btn ghost" href="#/safer-play" onClick={() => setOpen(false)}>
            Set a limit
          </a>
          <button className="btn primary" onClick={() => setOpen(false)}>
            Keep playing
          </button>
        </div>
      </div>
    </div>
  );
}
