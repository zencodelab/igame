# CLAUDE.md / AGENTS.md

Guidance for coding agents working in this folder. `AGENTS.md` is a symlink to this file, so edit
either path. Never replace the symlink with a real file.

## What this is

**Fairline**: a play-money iGaming platform core, built 2026-12-04 as a portfolio project. It is the
back end and front end of a small online casino: a wallet ledger, three provably fair games,
responsible-gaming rules, a bonus engine and an operator back office.

- `server/`: Node 24, TypeScript (ESM), Fastify 5, PostgreSQL 17 through `pg`. No ORM.
- `web/`: React 19 + Vite, no UI library, hash routing.
- `docker-compose.yml`: `db`, `api`, `web`.

`README.md` is the description for people (features, design decisions, what the project is not).
This file is the working instructions. Keep the two in step.

## Commands

Run from the project root unless a `cd` is shown.

| Task | Command |
|---|---|
| Whole stack | `docker compose up --build` → web <http://localhost:5183>, API <http://localhost:4100>, Postgres on host port 54329 |
| Postgres only (for dev and tests) | `docker compose up -d db` |
| Stop | `docker compose down` |
| API in watch mode | `cd server && npm install && npm run seed && npm run dev` |
| Web in dev mode | `cd web && npm install && npm run dev` (port 5183, proxies `/api` and the WebSocket to :4100) |
| Tests | `cd server && npm test` (needs the `db` container) |
| Type-check | `cd server && npm run typecheck` and `cd web && npx tsc --noEmit` |
| RTP simulation | `cd server && npm run rtp` (1M rounds per game), or `npm run rtp -- 5000000` |
| Apply migrations by hand | `cd server && npm run migrate` (the API also does this on start) |
| Rebuild after a code change | `docker compose up --build -d api web` |

Things to know about them:

- **Tests use a separate database, `fairline_test`,** on the same Postgres. It is created by
  `server/sql/000_test_db.sh` only when the `fairline-db` volume is first made. If it is missing:
  `docker compose exec db createdb -U fairline fairline_test`.
- Test files run one at a time (`fileParallelism: false`) because they share that database, and
  `resetDb()` in `server/test/helpers.ts` truncates every table. Never point the tests at `fairline`.
- `docker compose down -v` deletes the database volume and every demo bet with it. Ask before
  running it.
- The API container runs migrations and creates the demo accounts on start (`SEED_DEMO=true`).
- The web container is nginx; it proxies `/api/` (including the WebSocket) to `api:4100`. The web
  code always calls relative `/api/...` paths, so do not hard-code a host.

## Demo accounts and secrets

- Two demo accounts are created once: a verified player with 500.00 credits and an operator (admin).
  Their emails and the password are in `.env.example`; the password default is also in
  `server/src/seed-demo.ts`.
- **Never print the demo password in chat.** Point at `.env.example` instead.
- Every value in `.env.example` and `docker-compose.yml` is a demo default, not a real secret. A real
  `.env` is gitignored: never commit or print one.
- Environment variables read by `server/src/config.ts`: `DATABASE_URL`, `PORT`, `MIN_AGE`,
  `BLOCKED_COUNTRIES`, `SESSION_HOURS`, `RG_INCREASE_DELAY_HOURS`, `CRASH_CHAIN_SECRET`,
  `CRASH_CHAIN_LENGTH`, `CRASH_BETTING_MS`, `CRASH_COOLDOWN_MS`, `CRASH_ENGINE` (`off` disables the
  crash engine and its routes), `SEED_DEMO`, `DEMO_PASSWORD`. Tests also accept `TEST_DATABASE_URL`.

## Where things are

```
server/sql/001_init.sql     schema, ledger triggers, constraints (already applied: do not edit)
server/sql/000_test_db.sh   creates fairline_test on first volume init
server/src/
  config.ts       limits, bonus terms, crash timings, env parsing
  db.ts           pool, withTx(); int8 and numeric are parsed to JS numbers
  migrate.ts      applies sql/NNN_*.sql in order, records them in schema_migrations
  errors.ts       AppError(code, message, status, detail)
  ledger.ts       lockPlayer(), post(): the only code that moves money
  wallet.ts       deposit, withdraw, wallet state, transaction list
  betting.ts      stake authorisation, dice / slots / crash bets, settle, void, history
  fairness.ts     HMAC-SHA256 float stream from server seed, client seed, nonce
  seeds.ts        per-player seed pairs, nonce, rotation (reveals the old server seed)
  games/          dice.ts, slots.ts, crashMath.ts: pure maths, no database
  crashEngine.ts  shared live rounds: betting → running → crashed, WebSocket broadcast
  rg.ts           limits, exclusion, session stats
  bonus.ts        welcome bonus: grant, wagering, convert, forfeit, expiry
  players.ts      register, login, sessions, age and country rules
  backoffice.ts   overview (GGR/NGR/RTP), player list with risk flags, KYC, reconcile, audit
  audit.ts        audit_log writer
  app.ts          every HTTP and WebSocket route, auth, validation, error handler
  seed-demo.ts    the two demo accounts
  index.ts        migrate → seed → start engine → listen
server/test/      vitest suites against real Postgres (math, ledger, rg, bonus, crash, api)
server/scripts/rtp-sim.ts   Monte Carlo RTP check through the live code path
web/src/
  api.ts          fetch wrapper; api.money() adds the Idempotency-Key
  session.tsx     signed-in player, config, balances, toasts
  App.tsx         hash router, top bar, exclusion banner, reality-check modal
  verify.ts       independent re-implementation of the outcome maths (Web Crypto)
  pages/          Auth, Lobby, Dice, Slots, Crash, Wallet, SaferPlay, Fairness, Admin, shared
  styles.css      all styling
```

## Rules that must keep holding

### Money and the ledger

- Money is **integer minor units** everywhere: 100 = 1.00 credit. Never use floats for an amount,
  in the server, the database or the browser. Format only at display time (`web/src/format.ts`).
- All money moves through `post()` in `server/src/ledger.ts`, inside a `withTx()` transaction whose
  first step is `lockPlayer()` (a `SELECT … FOR UPDATE` on the player row). Do not write to
  `accounts.balance`, `ledger_tx` or `ledger_entries` anywhere else.
- Every `post()` carries an idempotency key and postings that sum to zero. Existing key formats:
  `bet:<betId>`, `win:<betId>`, `rollback:<betId>`, `deposit:<playerId>:<requestKey>`,
  `withdrawal:<playerId>:<requestKey>`, `bonus_grant:<bonusId>`, `bonus_convert:<bonusId>`,
  `bonus_forfeit:<bonusId>`. A new kind of movement needs its own key format and, if it is a new
  type, a migration that extends the `ledger_tx.type` check.
- The database enforces three things, by design, so an application bug cannot break them: a deferred
  constraint trigger rejects a transaction that does not sum to zero; triggers reject `UPDATE` and
  `DELETE` on the ledger tables; a `CHECK` rejects a negative player balance. Do not weaken or
  bypass them. To undo something, post a `rollback` transaction.
- House accounts have no stored balance (it is summed from entries), so bets from different players
  never queue on one row. Do not add one.
- Games never touch balances. They go through bet, win and rollback in `betting.ts`.
- Every money-moving `POST` requires an `Idempotency-Key` header (8–100 characters), and a retry
  with the same key must return the stored result, not move money again. In the browser use
  `api.money()`, never `api.post()`, for those calls.

### Game maths and fairness

- Outcomes come only from `floats(serverSeed, clientSeed, nonce, count)` in `fairness.ts`. Never use
  `Math.random()` for a game result.
- The server seed stays secret until the player rotates it; only its SHA-256 hash is shown before.
  Never return an active server seed from any route. Crash rounds use a hash chain instead, and the
  crash point must stay hidden in `snapshot()` until the round has crashed.
- Changing a payout formula, reel strip, paytable or house edge changes RTP. After any such change:
  run `npm test` and `npm run rtp`, then update the RTP figures in `README.md`, the lobby text and
  this file. Current values: dice 99%, crash 99%, slots 95.92% (exact, over the 27,000-stop cycle).
- `web/src/verify.ts` deliberately re-implements the maths so the browser check does not depend on
  the server. If server maths changes, change it there too and re-check the Fairness page.
- Keep payout maths in integers (see `diceMultiplierE4` in `games/dice.ts`).

### Responsible gaming and account rules

- A stricter limit applies at once; a looser one (or removal) waits `RG_INCREASE_DELAY_HOURS`.
- Cool-off and self-exclusion can be extended but never shortened or ended early.
- **Exclusion and limits never block a withdrawal.** Withdrawals need verified KYC, and an active
  bonus must be forfeited explicitly.
- Minimum age is 21 by default (UAE GCGRA); blocked countries are refused at registration.
- Stake checks happen in `authoriseStake()` in `betting.ts`, in this order: stake range, exclusion,
  bonus max bet, wager and loss limits, then the cash-first, bonus-second split. A new game must call
  it, not re-implement it.

### Schema

- `001_init.sql` has been applied. A schema change goes in a new `server/sql/NNN_*.sql` file; the
  migrator runs files in name order, each in its own transaction.
- If you add a table, add it to the `TRUNCATE` list in `server/test/helpers.ts`.

### API and web conventions

- Routes live in `server/src/app.ts` under `/api`. Validate bodies with zod. Throw
  `AppError(code, message, status, detail)` for expected failures; the client branches on `code`, so
  keep codes stable. Error responses are `{ error: { code, message, detail } }`.
- Protect routes with the `auth` or `admin` pre-handlers. Register and login use the stricter rate
  limit (20 a minute); everything else is 600 a minute.
- Server imports use `.js` extensions (NodeNext).
- Web routes are hash routes: `#/lobby`, `#/dice`, `#/slots`, `#/crash`, `#/wallet`, `#/safer-play`,
  `#/fairness`. An admin sees only the back office.
- No UI or state library. Keep new pages in `web/src/pages/` and styles in `styles.css`.
- The "Play money only" banner stays visible on every screen.

## How to verify a change

1. `cd server && npm test`: all tests must pass. Add a test for any new rule.
2. `cd server && npm run typecheck` and `cd web && npx tsc --noEmit`.
3. If game maths changed: `cd server && npm run rtp`, and compare simulated with theoretical.
4. If money, bonus or betting code changed: sign in as the operator and check that all five
   reconciliation checks pass in the back office.
5. For anything visible: rebuild (`docker compose up --build -d api web`) and use the screen in a
   browser. Check the console for errors and a narrow (mobile) width for overflow.

Last verified 2026-12-06: 61 tests in 6 files pass (math 14, bonus 11, ledger 10, api 10, rg 9,
crash 7); both type-checks are clean.

## Repository and housekeeping

- This is its own git repository: branch `main`, remote `github.com/zencodelab/igame`, **public**.
  Commit or push only when the owner asks.
- Everything committed here is public. Do not commit a real `.env`, personal notes, or anything
  that is not about the project itself.
- Keep the project Dockerized. A new service gets a `Dockerfile` and an entry in
  `docker-compose.yml`.
- Apple Silicon is the development machine: prefer ARM-native images and tools.
- Do not add planning or analysis documents unless asked.

## Claims: what can and cannot be said about this project

Any description of this project must match what the code does. Keep it exact.

- Say "built": a double-entry ledger, provably fair games, responsible-gaming limits, a bonus engine,
  a back office, tests against real Postgres, RTP checked by simulation.
- Do not say: real money, licensed, certified or audited RNG, production, live players, load-tested,
  integrated with a payment or KYC provider, integrated with game providers or an aggregator,
  sportsbook.
- KYC here is a form plus an operator's click. The bet / win / rollback contract has the same shape
  as a provider integration but is called in-process, not over a signed HTTP API.
- It is a project that shows domain knowledge. It is not operating experience at a gambling
  company, and must not be described as such.
- **Re-count before quoting a number.** Run the tests and the simulation again; do not copy a figure
  from this file or the README.
- If you add a feature, add it to `README.md`. If you remove or weaken one, remove the claim in the
  same change, and keep the "What this is not" section true.
