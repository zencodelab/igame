import { useSession } from '../session';
import { credits, percent } from '../format';

const GAMES = [
  {
    route: 'crash',
    name: 'Crash',
    art: 'art-crash',
    blurb: 'A shared round. The multiplier climbs until it crashes: cash out before it does.',
    rtpKey: 'crash',
  },
  {
    route: 'dice',
    name: 'Dice',
    art: 'art-dice',
    blurb: 'Pick a target and a side. You set the win chance; the payout follows from it.',
    rtpKey: 'dice',
  },
  {
    route: 'slots',
    name: 'Three Reels',
    art: 'art-slots',
    blurb: 'Three reels, five lines. RTP computed exactly over the full 27,000-stop cycle.',
    rtpKey: 'slots',
  },
];

export function Lobby() {
  const { me, config } = useSession();
  const bonus = me!.wallet.bonus;
  return (
    <>
      <div className="page-head">
        <h1>Lobby</h1>
        <p className="muted">Welcome back, {me!.player.displayName}.</p>
      </div>

      {bonus ? (
        <div className="banner bonus">
          <b>Welcome bonus active.</b> {credits(bonus.wageringProgress)} of {credits(bonus.wageringRequired)} wagered.
          <a href="#/wallet">See progress</a>
        </div>
      ) : (
        config && (
          <div className="banner">
            <b>
              {config.bonus.matchPercent}% welcome bonus up to {credits(config.bonus.maxAmount)}.
            </b>{' '}
            Claim it with a deposit; {config.bonus.wageringMultiplier}× wagering applies.
            <a href="#/wallet">Go to wallet</a>
          </div>
        )
      )}

      <div className="games">
        {GAMES.map((g) => (
          <a key={g.route} className="game-card" href={`#/${g.route}`}>
            <div className={`game-art ${g.art}`} aria-hidden="true" />
            <div className="game-body">
              <h2>{g.name}</h2>
              <p>{g.blurb}</p>
              <span className="tag">RTP {config ? percent(config.rtp[g.rtpKey] ?? 0) : '…'}</span>
            </div>
          </a>
        ))}
      </div>
    </>
  );
}
