-- Fairline schema. All money is BIGINT minor units (1 credit = 100 units). Play money only.

CREATE TABLE players (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email                 TEXT NOT NULL UNIQUE,
  password_hash         TEXT NOT NULL,
  display_name          TEXT NOT NULL,
  date_of_birth         DATE NOT NULL,
  country               TEXT NOT NULL,
  role                  TEXT NOT NULL DEFAULT 'player' CHECK (role IN ('player', 'admin')),
  kyc_status            TEXT NOT NULL DEFAULT 'none' CHECK (kyc_status IN ('none', 'pending', 'verified', 'rejected')),
  kyc_full_name         TEXT,
  kyc_document_type     TEXT,
  excluded_until        TIMESTAMPTZ,
  exclusion_kind        TEXT CHECK (exclusion_kind IN ('cool_off', 'self_exclusion')),
  reality_check_minutes INT NOT NULL DEFAULT 30 CHECK (reality_check_minutes BETWEEN 5 AND 240),
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  player_id  UUID NOT NULL REFERENCES players (id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  ended_at   TIMESTAMPTZ
);
CREATE INDEX sessions_player ON sessions (player_id);

-- ---------------------------------------------------------------------------
-- Double-entry ledger
-- ---------------------------------------------------------------------------
-- Player accounts carry a materialised balance, guarded by a CHECK so an
-- overdraft cannot commit. House accounts carry none: every bet would have to
-- lock the same row, so their balance is derived from the entries instead.
CREATE TABLE accounts (
  id        BIGSERIAL PRIMARY KEY,
  player_id UUID REFERENCES players (id),
  kind      TEXT NOT NULL CHECK (kind IN ('player_cash', 'player_bonus', 'house_cashier', 'house_games', 'house_bonus')),
  balance   BIGINT NOT NULL DEFAULT 0,
  CONSTRAINT player_balance_not_negative CHECK (balance >= 0),
  CONSTRAINT kind_matches_owner CHECK ((player_id IS NULL) = (kind LIKE 'house_%'))
);
CREATE UNIQUE INDEX accounts_player_kind ON accounts (player_id, kind) WHERE player_id IS NOT NULL;
CREATE UNIQUE INDEX accounts_house_kind ON accounts (kind) WHERE player_id IS NULL;

INSERT INTO accounts (kind) VALUES ('house_cashier'), ('house_games'), ('house_bonus');

CREATE TABLE ledger_tx (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key TEXT NOT NULL UNIQUE,
  type            TEXT NOT NULL CHECK (type IN (
                    'deposit', 'withdrawal', 'bet', 'win', 'rollback',
                    'bonus_grant', 'bonus_convert', 'bonus_forfeit')),
  player_id       UUID NOT NULL REFERENCES players (id),
  amount          BIGINT NOT NULL CHECK (amount > 0),
  ref             TEXT,
  meta            JSONB NOT NULL DEFAULT '{}',
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX ledger_tx_player_time ON ledger_tx (player_id, created_at DESC);
CREATE INDEX ledger_tx_type_time ON ledger_tx (type, created_at);

CREATE TABLE ledger_entries (
  id            BIGSERIAL PRIMARY KEY,
  tx_id         UUID NOT NULL REFERENCES ledger_tx (id),
  account_id    BIGINT NOT NULL REFERENCES accounts (id),
  amount        BIGINT NOT NULL CHECK (amount <> 0),
  balance_after BIGINT
);
CREATE INDEX ledger_entries_tx ON ledger_entries (tx_id);
CREATE INDEX ledger_entries_account ON ledger_entries (account_id);

-- The ledger is append-only: corrections are new transactions (see 'rollback').
CREATE FUNCTION ledger_is_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'ledger is append-only: % on % is not allowed', TG_OP, TG_TABLE_NAME;
END $$;
CREATE TRIGGER ledger_tx_append_only BEFORE UPDATE OR DELETE ON ledger_tx
  FOR EACH ROW EXECUTE FUNCTION ledger_is_append_only();
CREATE TRIGGER ledger_entries_append_only BEFORE UPDATE OR DELETE ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION ledger_is_append_only();

-- Every transaction must balance to zero. Checked at COMMIT, so the database
-- refuses unbalanced money movement even if application code has a bug.
CREATE FUNCTION ledger_tx_must_balance() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE total BIGINT;
BEGIN
  SELECT COALESCE(SUM(amount), 0) INTO total FROM ledger_entries WHERE tx_id = NEW.tx_id;
  IF total <> 0 THEN
    RAISE EXCEPTION 'ledger transaction % does not balance (sum = %)', NEW.tx_id, total;
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER ledger_entries_balanced AFTER INSERT ON ledger_entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ledger_tx_must_balance();

-- ---------------------------------------------------------------------------
-- Provably fair seeds, bonuses, bets
-- ---------------------------------------------------------------------------
CREATE TABLE seeds (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  player_id        UUID NOT NULL REFERENCES players (id),
  server_seed      TEXT NOT NULL,
  server_seed_hash TEXT NOT NULL,
  client_seed      TEXT NOT NULL,
  nonce            BIGINT NOT NULL DEFAULT 0,
  active           BOOLEAN NOT NULL DEFAULT TRUE,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  revealed_at      TIMESTAMPTZ
);
CREATE UNIQUE INDEX seeds_one_active ON seeds (player_id) WHERE active;

CREATE TABLE bonuses (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  player_id          UUID NOT NULL REFERENCES players (id),
  code               TEXT NOT NULL,
  amount             BIGINT NOT NULL CHECK (amount > 0),
  wagering_required  BIGINT NOT NULL,
  wagering_progress  BIGINT NOT NULL DEFAULT 0,
  status             TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'completed', 'forfeited', 'expired')),
  granted_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at         TIMESTAMPTZ NOT NULL,
  closed_at          TIMESTAMPTZ
);
CREATE UNIQUE INDEX bonuses_one_active ON bonuses (player_id) WHERE status = 'active';

CREATE TABLE crash_rounds (
  id          BIGSERIAL PRIMARY KEY,
  chain_no    INT NOT NULL,
  chain_index INT NOT NULL,
  seed_hash   TEXT NOT NULL,
  seed        TEXT,
  crash_point NUMERIC(12, 2),
  status      TEXT NOT NULL CHECK (status IN ('betting', 'running', 'crashed', 'void')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  crashed_at  TIMESTAMPTZ,
  UNIQUE (chain_no, chain_index)
);

CREATE TABLE bets (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  player_id    UUID NOT NULL REFERENCES players (id),
  game         TEXT NOT NULL CHECK (game IN ('dice', 'slots', 'crash')),
  request_key  TEXT NOT NULL,
  round_id     BIGINT REFERENCES crash_rounds (id),
  stake        BIGINT NOT NULL CHECK (stake > 0),
  stake_cash   BIGINT NOT NULL CHECK (stake_cash >= 0),
  stake_bonus  BIGINT NOT NULL CHECK (stake_bonus >= 0),
  bonus_id     UUID REFERENCES bonuses (id),
  payout       BIGINT NOT NULL DEFAULT 0 CHECK (payout >= 0),
  payout_cash  BIGINT NOT NULL DEFAULT 0,
  payout_bonus BIGINT NOT NULL DEFAULT 0,
  multiplier   NUMERIC(14, 4),
  status       TEXT NOT NULL CHECK (status IN ('open', 'settled', 'void')),
  seed_id      UUID REFERENCES seeds (id),
  nonce        BIGINT,
  params       JSONB NOT NULL DEFAULT '{}',
  outcome      JSONB NOT NULL DEFAULT '{}',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  settled_at   TIMESTAMPTZ,
  CONSTRAINT stake_split CHECK (stake = stake_cash + stake_bonus),
  UNIQUE (player_id, request_key)
);
CREATE INDEX bets_player_time ON bets (player_id, created_at DESC);
CREATE INDEX bets_round ON bets (round_id) WHERE round_id IS NOT NULL;
CREATE UNIQUE INDEX bets_one_per_round ON bets (player_id, round_id) WHERE round_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Responsible gaming and audit
-- ---------------------------------------------------------------------------
CREATE TABLE rg_limits (
  player_id            UUID NOT NULL REFERENCES players (id),
  kind                 TEXT NOT NULL CHECK (kind IN ('deposit', 'wager', 'loss')),
  period               TEXT NOT NULL CHECK (period IN ('day', 'week', 'month')),
  amount               BIGINT CHECK (amount > 0),
  pending_amount       BIGINT CHECK (pending_amount > 0),
  pending_effective_at TIMESTAMPTZ,
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (player_id, kind, period)
);

CREATE TABLE audit_log (
  id         BIGSERIAL PRIMARY KEY,
  actor_id   UUID REFERENCES players (id),
  player_id  UUID REFERENCES players (id),
  action     TEXT NOT NULL,
  detail     JSONB NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX audit_log_player ON audit_log (player_id, created_at DESC);
