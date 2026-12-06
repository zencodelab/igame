# Fairline — a play-money iGaming platform core

Fairline is the back end and front end of a small online casino, built to show the parts of iGaming
that are hard to get right: moving money safely, proving games are fair, enforcing responsible-gaming
rules, and giving the operator numbers they can trust.

**It is play money only.** No payment provider is connected, nothing can be deposited or withdrawn
for real, and it holds no gambling licence. It is a portfolio and learning project.

```bash
docker compose up --build
```

Then open <http://localhost:5183>. Two demo accounts are created on first start; their emails and
password are in [.env.example](.env.example). The player has 500.00 credits; the operator account
opens the back office.

## What is in it

| Area | What it does | Where |
|---|---|---|
| **Wallet and ledger** | Double-entry, append-only ledger in integer minor units. Every movement is one balanced transaction with an idempotency key. | [server/src/ledger.ts](server/src/ledger.ts), [server/sql/001_init.sql](server/sql/001_init.sql) |
| **Bet / win / rollback** | Games never touch balances; they call bet, win and rollback, each keyed by the bet id. This is the "seamless wallet" contract game providers use against an operator. | [server/src/betting.ts](server/src/betting.ts) |
| **Provably fair RNG** | Outcomes are HMAC-SHA256(server seed, client seed : nonce). The server seed's hash is shown before the bet and the seed after rotation. The Fairness page recomputes results in the browser with Web Crypto. | [server/src/fairness.ts](server/src/fairness.ts), [web/src/verify.ts](web/src/verify.ts) |
| **Three games** | Dice (99% RTP), Crash (99% RTP, shared live rounds over WebSocket, hash-chain seeds), Three Reels slots (95.92% RTP, computed exactly over the 27,000-stop cycle). | [server/src/games/](server/src/games/), [server/src/crashEngine.ts](server/src/crashEngine.ts) |
| **Responsible gaming** | Deposit, wager and loss limits over rolling 24 h / 7 d / 30 d. Stricter applies at once; looser waits 24 h. Cool-off and self-exclusion that cannot be ended early and never block a withdrawal. Session time reminders. | [server/src/rg.ts](server/src/rg.ts) |
| **Bonus engine** | 100% welcome match in a separate bonus wallet, 20x wagering, per-game contribution weights, max stake while active, expiry, forfeit on early withdrawal. | [server/src/bonus.ts](server/src/bonus.ts) |
| **Account rules** | Minimum age (21 by default), country block list, KYC gate on withdrawals with operator approval. | [server/src/players.ts](server/src/players.ts) |
| **Back office** | Turnover, GGR, bonus cost, NGR, player liabilities, actual vs theoretical RTP per game, risk flags, KYC decisions, audit trail, and a five-check ledger reconciliation. | [server/src/backoffice.ts](server/src/backoffice.ts) |

Stack: Node 24, TypeScript, Fastify, PostgreSQL 17, React 19, Vite. No ORM: the SQL is the design.

## Design decisions worth explaining

**The database refuses bad money, not just the code.** Three guarantees live in Postgres, so a bug in
the application cannot break them:

- a deferred constraint trigger rejects any ledger transaction whose entries do not sum to zero;
- triggers reject `UPDATE` and `DELETE` on the ledger (corrections are new `rollback` transactions);
- a `CHECK` rejects a negative player balance.

**One lock per player, none on the house.** Every money operation starts with
`SELECT … FROM players … FOR UPDATE`, so two requests for one player run in order and never read a
stale balance, while different players do not wait on each other. House accounts carry no stored
balance; it is summed from entries. Otherwise every bet on the site would queue on one row.

**Idempotency at two levels.** The client sends an `Idempotency-Key` on every money request; a bet
replays the stored result instead of betting again. Under that, each ledger transaction has its own
unique key (`bet:<id>`, `win:<id>`, `rollback:<id>`), so even a retried settlement cannot pay twice.

**RTP is proved, then measured.** Dice and crash RTP follow from the payout formula. Slots RTP is
computed by walking every stop combination. `npm run rtp` then plays millions of rounds through the
same code path as live play and prints simulated against theoretical.

**Crash seeds are a hash chain.** Rounds are shared, so there is no per-player seed. The server builds
`seed[i] = sha256(seed[i+1])`, publishes the first hash, and plays forwards: each revealed seed hashes
to the value shown before the round. A cash-out is marked in memory before the first `await`, and the
crash waits for in-flight settlements, so a bet cannot be paid twice or lost to a race.

**Crash recovery.** If the server stops mid-round, the next start voids the unfinished round and
returns every stake with a rollback transaction.

## Run it

**Everything in Docker**

```bash
docker compose up --build
```

Web on <http://localhost:5183>, API on <http://localhost:4100>, Postgres on port 54329.

**For development**

```bash
docker compose up -d db
```

```bash
cd server && npm install && npm run seed && npm run dev
```

```bash
cd web && npm install && npm run dev
```

**Tests** (need the `db` container; they use a separate `fairline_test` database)

```bash
cd server && npm test
```

61 tests: game maths, ledger guarantees and concurrency (40 simultaneous bets against a balance that
covers 10), limits and exclusion, the bonus lifecycle, crash settlement and a full engine round, and
the HTTP API including the bet → rotate → verify flow.

**RTP simulation**

```bash
cd server && npm run rtp
```

## What this is not

Being exact here matters more than sounding big.

- **Not a licensed or real-money product.** No payment service provider, no real KYC provider, no
  AML screening, no geolocation. KYC is a form plus an operator's click.
- **Not audited.** The RNG is HMAC-SHA256 and the maths is tested, but no test lab (GLI, eCOGRA,
  iTech Labs) has certified it, which a real launch requires.
- **Not load-tested.** One API process and one Postgres. The crash engine holds round state in
  memory, so it runs as a single instance; scaling it out would need a shared store and a leader.
- **Not integrated with real game providers or an aggregator.** The bet / win / rollback contract is
  the same shape, but it is called in-process, not over a signed HTTP API.
- **No sportsbook.** Casino-style games only.
- **Never used by real players.** All activity is demo data.

## Layout

```
server/
  sql/001_init.sql     schema, ledger triggers and constraints
  src/                 ledger, betting, fairness, games/, crashEngine, rg, bonus, backoffice, app (routes)
  test/                vitest suites against real Postgres
  scripts/rtp-sim.ts   Monte Carlo RTP check
web/
  src/pages/           Lobby, Dice, Slots, Crash, Wallet, SaferPlay, Fairness, Admin
  src/verify.ts        in-browser outcome verification
docker-compose.yml     db + api + web
```
