import { useEffect, useRef, useState } from 'react';
import { api, type Bet, type BetResponse } from '../api';
import { useSession } from '../session';
import { credits, percent, toUnits } from '../format';
import { RecentBets, StakeInput } from './shared';

type SlotConfig = {
  reels: string[][];
  paylines: number[][];
  paytable: Record<string, { three: number; two: number }>;
  lines: number;
  rtp: number;
  cycle: number;
  lineHitRate: number;
};

const GLYPH: Record<string, string> = {
  CROWN: '👑', GEM: '💎', BELL: '🔔', STAR: '⭐', CLOVER: '🍀', LEMON: '🍋', CHERRY: '🍒',
};
const NAMES = Object.keys(GLYPH);
const randomWindow = () => [0, 1, 2].map(() => [0, 1, 2].map(() => NAMES[Math.floor(Math.random() * NAMES.length)]!));

export function Slots() {
  const { setBalances, refresh, fail } = useSession();
  const [cfg, setCfg] = useState<SlotConfig | null>(null);
  const [lineBet, setLineBet] = useState('0.20');
  const [grid, setGrid] = useState<string[][]>(() => randomWindow());
  const [spinning, setSpinning] = useState(false);
  const [last, setLast] = useState<Bet | null>(null);
  const [recent, setRecent] = useState<Bet[]>([]);
  const shuffle = useRef<ReturnType<typeof setInterval> | undefined>(undefined);

  useEffect(() => {
    api.get<SlotConfig>('/games/slots/config').then(setCfg).catch(fail);
    return () => clearInterval(shuffle.current);
  }, [fail]);

  const lineUnits = toUnits(lineBet);
  const lines = cfg?.lines ?? 5;

  async function spin() {
    if (lineUnits === null) return fail(new Error('Enter a line bet like 0.20'));
    setSpinning(true);
    setLast(null);
    // The shuffle is decoration only: the result comes from the server before the reels stop.
    shuffle.current = setInterval(() => setGrid(randomWindow()), 70);
    try {
      const [res] = await Promise.all([
        api.money<BetResponse>('/games/slots/spin', { stake: lineUnits * lines }),
        new Promise((r) => setTimeout(r, 650)),
      ]);
      clearInterval(shuffle.current);
      setGrid(res.bet.outcome.window);
      setLast(res.bet);
      setRecent((r) => [res.bet, ...r].slice(0, 12));
      setBalances(res.balances);
      void refresh();
    } catch (err) {
      clearInterval(shuffle.current);
      fail(err);
    } finally {
      setSpinning(false);
    }
  }

  // Cells on a winning line, as "row-reel" keys.
  const hot = new Set<string>();
  if (last && cfg) {
    for (const win of last.outcome.wins as { line: number; count: number }[]) {
      cfg.paylines[win.line]!.slice(0, win.count).forEach((row, reel) => hot.add(`${row}-${reel}`));
    }
  }

  return (
    <>
      <div className="page-head">
        <h1>Three Reels</h1>
        <p className="muted">
          {cfg ? `RTP ${percent(cfg.rtp)} · ${lines} lines · a line hits ${percent(cfg.lineHitRate, 1)} of the time` : 'Loading…'}
        </p>
      </div>
      <div className="game-layout">
        <section className="card">
          <div className={`reels ${spinning ? 'spinning' : ''}`} aria-live="polite">
            {grid.map((row, r) =>
              row.map((symbol, reel) => (
                <div key={`${r}-${reel}`} className={`cell ${hot.has(`${r}-${reel}`) ? 'hot' : ''}`} title={symbol}>
                  {GLYPH[symbol]}
                </div>
              )),
            )}
          </div>
          <p className={`slot-verdict ${last && last.payout > 0 ? 'pos' : 'muted'}`}>
            {spinning ? 'Spinning…' : !last ? 'Spin to play' : last.payout > 0 ? `Won ${credits(last.payout)}` : 'No win'}
          </p>
        </section>

        <aside className="card bet-panel">
          <StakeInput value={lineBet} onChange={setLineBet} label="Bet per line" />
          <div className="kv">
            <span>Total stake ({lines} lines)</span>
            <b>{lineUnits === null ? '—' : credits(lineUnits * lines)}</b>
          </div>
          <button className="btn primary block big" disabled={spinning} onClick={spin}>
            {spinning ? 'Spinning…' : 'Spin'}
          </button>
        </aside>
      </div>

      <div className="two-col">
        <section className="card">
          <h2>Paytable</h2>
          <p className="muted">Pays are multiples of the line bet, matched from the left reel.</p>
          <table className="table">
            <thead>
              <tr>
                <th>Symbol</th>
                <th className="num">Three</th>
                <th className="num">First two</th>
              </tr>
            </thead>
            <tbody>
              {cfg &&
                Object.entries(cfg.paytable).map(([symbol, pay]) => (
                  <tr key={symbol}>
                    <td>
                      <span className="glyph">{GLYPH[symbol]}</span> {symbol.toLowerCase()}
                    </td>
                    <td className="num">{pay.three}×</td>
                    <td className="num">{pay.two}×</td>
                  </tr>
                ))}
            </tbody>
          </table>
        </section>
        <section className="card">
          <h2>Recent spins</h2>
          <RecentBets bets={recent} />
        </section>
      </div>
    </>
  );
}
