// Runtime configuration. Money is always integer minor units: 100 units = 1.00 credit.

const int = (name: string, fallback: number) => {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`${name} must be a number`);
  return n;
};

export const config = {
  port: int('PORT', 4100),
  databaseUrl: process.env.DATABASE_URL ?? 'postgres://fairline:fairline@localhost:54329/fairline',

  // Jurisdiction rules. 21 is the UAE (GCGRA) minimum; many European licences use 18.
  minAge: int('MIN_AGE', 21),
  blockedCountries: (process.env.BLOCKED_COUNTRIES ?? '')
    .split(',')
    .map((c) => c.trim().toUpperCase())
    .filter(Boolean),

  sessionHours: int('SESSION_HOURS', 12),

  minDeposit: 1_00,
  maxDeposit: 10_000_00,
  minBet: 10,
  maxBet: 1_000_00,

  bonus: {
    code: 'WELCOME100',
    matchPercent: 100,
    maxAmount: 100_00,
    wageringMultiplier: 20,
    validDays: 7,
    // Largest single stake allowed while a bonus is active.
    maxBet: 5_00,
    // Share of each stake that counts towards the wagering requirement.
    contribution: { slots: 1, dice: 0.1, crash: 0.1 } as Record<string, number>,
  },

  rg: {
    // A lower limit applies at once; a higher one (or removal) only after this delay.
    increaseDelayHours: int('RG_INCREASE_DELAY_HOURS', 24),
  },

  crash: {
    chainSecret: process.env.CRASH_CHAIN_SECRET ?? 'fairline-dev-chain-secret',
    chainLength: int('CRASH_CHAIN_LENGTH', 10_000),
    bettingMs: int('CRASH_BETTING_MS', 6_000),
    cooldownMs: int('CRASH_COOLDOWN_MS', 3_000),
    tickMs: 100,
    enabled: process.env.CRASH_ENGINE !== 'off',
  },

  seedDemo: process.env.SEED_DEMO === 'true',
};
