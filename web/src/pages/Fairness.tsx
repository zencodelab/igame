import { useCallback, useEffect, useState } from 'react';
import { api, type Bet } from '../api';
import { useSession } from '../session';
import { credits, dateTime, shortHash, times } from '../format';
import { sha256Hex, verifyCrash, verifyDice, verifySlots } from '../verify';
import { describe } from './shared';

type Seeds = {
  active: { serverSeedHash: string; clientSeed: string; nonce: number };
  previous: { serverSeed: string; serverSeedHash: string; clientSeed: string; betsPlaced: number; revealedAt: string }[];
};
type CrashState = {
  history: { id: number; crashPoint: number; seed: string; seedHash: string }[];
  fairness: { commitment: string; salt: string };
};
type Check = { ok: boolean; text: string };

export function Fairness() {
  const { fail, notify } = useSession();
  const [seeds, setSeeds] = useState<Seeds | null>(null);
  const [bets, setBets] = useState<Bet[]>([]);
  const [crash, setCrash] = useState<CrashState | null>(null);
  const [reelLengths, setReelLengths] = useState<number[]>([]);
  const [clientSeed, setClientSeed] = useState('');
  const [checks, setChecks] = useState<Record<string, Check>>({});

  const load = useCallback(async () => {
    try {
      const [s, h, c, slot] = await Promise.all([
        api.get<Seeds>('/fairness'),
        api.get<{ bets: Bet[] }>('/games/history'),
        api.get<CrashState>('/games/crash/state').catch(() => null),
        api.get<{ reels: string[][] }>('/games/slots/config'),
      ]);
      setSeeds(s);
      setBets(h.bets);
      setCrash(c);
      setReelLengths(slot.reels.map((r) => r.length));
    } catch (err) {
      fail(err);
    }
  }, [fail]);
  useEffect(() => void load(), [load]);

  async function rotate() {
    try {
      setSeeds(await api.post<Seeds>('/fairness/rotate', clientSeed.trim() ? { clientSeed: clientSeed.trim() } : {}));
      setClientSeed('');
      setBets((await api.get<{ bets: Bet[] }>('/games/history')).bets);
      notify('New seed pair started. The previous server seed is now revealed.');
    } catch (err) {
      fail(err);
    }
  }

  /** Recomputes a bet in the browser from its revealed seeds and compares with what the server reported. */
  async function verifyBet(bet: Bet) {
    const f = bet.fairness!;
    const hashOk = (await sha256Hex(f.serverSeed!)) === f.serverSeedHash;
    let outcomeOk = false;
    let detail = '';
    if (bet.game === 'dice') {
      const { roll } = await verifyDice(f.serverSeed!, f.clientSeed, f.nonce);
      outcomeOk = roll === bet.outcome.roll;
      detail = `roll ${roll.toFixed(2)}`;
    } else {
      const { stops } = await verifySlots(f.serverSeed!, f.clientSeed, f.nonce, reelLengths);
      outcomeOk = stops.join() === bet.outcome.stops.join();
      detail = `stops ${stops.join(', ')}`;
    }
    setChecks((c) => ({
      ...c,
      [bet.id]: {
        ok: hashOk && outcomeOk,
        text: hashOk && outcomeOk ? `Verified: ${detail}` : !hashOk ? 'Seed does not match its hash' : `Mismatch: computed ${detail}`,
      },
    }));
  }

  async function verifyRound(round: CrashState['history'][number]) {
    const res = await verifyCrash(round.seed, crash!.fairness.salt);
    const ok = res.seedHash === round.seedHash && res.crashPoint === round.crashPoint;
    setChecks((c) => ({
      ...c,
      [`round-${round.id}`]: { ok, text: ok ? `Verified: ${times(res.crashPoint)}` : `Mismatch: computed ${times(res.crashPoint)}` },
    }));
  }

  if (!seeds) return <p className="muted">Loading…</p>;
  return (
    <>
      <div className="page-head">
        <h1>Fairness</h1>
        <p className="muted">
          Each result is HMAC-SHA256 of a server seed, your client seed and a counter. You see the server seed's hash
          before you bet and the seed itself once you rotate it, so you can check that nothing was changed afterwards.
          The checks on this page run in your browser.
        </p>
      </div>

      <section className="card">
        <h2>Your active seed pair</h2>
        <dl className="defs">
          <dt>Server seed (hashed)</dt>
          <dd>
            <code>{seeds.active.serverSeedHash}</code>
          </dd>
          <dt>Client seed</dt>
          <dd>
            <code>{seeds.active.clientSeed}</code>
          </dd>
          <dt>Bets placed with it</dt>
          <dd>{seeds.active.nonce}</dd>
        </dl>
        <div className="row">
          <input className="input grow" placeholder="New client seed (optional: leave blank for a random one)" value={clientSeed} maxLength={64} onChange={(e) => setClientSeed(e.target.value)} aria-label="New client seed" />
          <button className="btn primary" onClick={rotate}>
            Rotate and reveal
          </button>
        </div>
      </section>

      <section className="card">
        <h2>Dice and slots bets</h2>
        {bets.filter((b) => b.fairness).length === 0 ? (
          <p className="muted">No bets yet.</p>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>When</th>
                <th>Game</th>
                <th>Result</th>
                <th className="num">Payout</th>
                <th className="num">Nonce</th>
                <th>Check</th>
              </tr>
            </thead>
            <tbody>
              {bets
                .filter((b) => b.fairness)
                .map((b) => (
                  <tr key={b.id}>
                    <td>{dateTime(b.createdAt)}</td>
                    <td>{b.game}</td>
                    <td>{describe(b)}</td>
                    <td className="num">{credits(b.payout)}</td>
                    <td className="num">{b.fairness!.nonce}</td>
                    <td>
                      {checks[b.id] ? (
                        <span className={checks[b.id]!.ok ? 'pos' : 'neg'}>{checks[b.id]!.text}</span>
                      ) : b.fairness!.serverSeed ? (
                        <button className="btn ghost small" onClick={() => verifyBet(b)}>
                          Verify
                        </button>
                      ) : (
                        <span className="muted">Rotate seed to reveal</span>
                      )}
                    </td>
                  </tr>
                ))}
            </tbody>
          </table>
        )}
      </section>

      {crash && (
        <section className="card">
          <h2>Crash rounds</h2>
          <p className="muted">
            Crash seeds form a hash chain: each round's seed hashes to the value shown before that round began. Chain
            commitment <code>{shortHash(crash.fairness.commitment)}</code>.
          </p>
          <table className="table">
            <thead>
              <tr>
                <th className="num">Round</th>
                <th className="num">Crashed at</th>
                <th>Revealed seed</th>
                <th>Check</th>
              </tr>
            </thead>
            <tbody>
              {crash.history.slice(0, 10).map((r) => (
                <tr key={r.id}>
                  <td className="num">{r.id}</td>
                  <td className="num">{times(r.crashPoint)}</td>
                  <td>
                    <code>{shortHash(r.seed)}</code>
                  </td>
                  <td>
                    {checks[`round-${r.id}`] ? (
                      <span className={checks[`round-${r.id}`]!.ok ? 'pos' : 'neg'}>{checks[`round-${r.id}`]!.text}</span>
                    ) : (
                      <button className="btn ghost small" onClick={() => verifyRound(r)}>
                        Verify
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}

      {seeds.previous.length > 0 && (
        <section className="card">
          <h2>Revealed seeds</h2>
          <table className="table">
            <thead>
              <tr>
                <th>Revealed</th>
                <th>Server seed</th>
                <th>Client seed</th>
                <th className="num">Bets</th>
              </tr>
            </thead>
            <tbody>
              {seeds.previous.map((p) => (
                <tr key={p.serverSeedHash}>
                  <td>{dateTime(p.revealedAt)}</td>
                  <td>
                    <code title={p.serverSeed}>{shortHash(p.serverSeed)}</code>
                  </td>
                  <td>
                    <code>{p.clientSeed}</code>
                  </td>
                  <td className="num">{p.betsPlaced}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
    </>
  );
}
