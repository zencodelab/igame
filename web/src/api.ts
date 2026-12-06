// Thin client for the Fairline API. Every money-moving call sends an Idempotency-Key.

export type Player = {
  id: string;
  email: string;
  displayName: string;
  country: string;
  role: 'player' | 'admin';
  kycStatus: 'none' | 'pending' | 'verified' | 'rejected';
  excludedUntil: string | null;
  exclusionKind: 'cool_off' | 'self_exclusion' | null;
  realityCheckMinutes: number;
};
export type Balances = { cash: number; bonus: number };
export type Bonus = { id: string; code: string; amount: number; wageringRequired: number; wageringProgress: number; expiresAt: string };
export type Wallet = { balances: Balances; bonus: Bonus | null };
export type SessionStats = { startedAt: string; bets: number; wagered: number; net: number };
export type Me = { player: Player; wallet: Wallet; session: SessionStats };

export type Bet = {
  id: string;
  game: 'dice' | 'slots' | 'crash';
  stake: number;
  stakeCash: number;
  stakeBonus: number;
  payout: number;
  multiplier: number | null;
  status: 'open' | 'settled' | 'void';
  params: any;
  outcome: any;
  roundId: number | null;
  fairness: { serverSeedHash: string; clientSeed: string; nonce: number; serverSeed: string | null } | null;
  createdAt: string;
};
export type BetResponse = { bet: Bet; balances: Balances; replayed: boolean };

export type AppConfig = {
  minAge: number;
  minDeposit: number;
  maxDeposit: number;
  minBet: number;
  maxBet: number;
  bonus: { code: string; matchPercent: number; maxAmount: number; wageringMultiplier: number; validDays: number; maxBet: number; contribution: Record<string, number> };
  rg: { increaseDelayHours: number; exclusions: Record<string, Record<string, number>> };
  rtp: Record<string, number>;
};

export class ApiError extends Error {
  constructor(
    public code: string,
    message: string,
    public status: number,
    public detail?: any,
  ) {
    super(message);
  }
}

const TOKEN_KEY = 'fairline.token';
export const getToken = () => localStorage.getItem(TOKEN_KEY);
export const setToken = (token: string | null) =>
  token ? localStorage.setItem(TOKEN_KEY, token) : localStorage.removeItem(TOKEN_KEY);

let onUnauthenticated: () => void = () => {};
export const setUnauthenticatedHandler = (fn: () => void) => {
  onUnauthenticated = fn;
};

async function request<T>(method: string, path: string, body?: unknown, idempotent = false): Promise<T> {
  const headers: Record<string, string> = {};
  const token = getToken();
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (idempotent) headers['idempotency-key'] = crypto.randomUUID();

  let res: Response;
  try {
    res = await fetch(`/api${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  } catch {
    throw new ApiError('NETWORK', 'Cannot reach the server', 0);
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const err = data?.error ?? {};
    if (res.status === 401 && err.code === 'UNAUTHENTICATED') onUnauthenticated();
    throw new ApiError(err.code ?? 'ERROR', err.message ?? `Request failed (${res.status})`, res.status, err.detail);
  }
  return data as T;
}

export const api = {
  get: <T,>(path: string) => request<T>('GET', path),
  post: <T,>(path: string, body: unknown = {}) => request<T>('POST', path, body),
  put: <T,>(path: string, body: unknown) => request<T>('PUT', path, body),
  /** A POST that moves money: carries a fresh idempotency key. */
  money: <T,>(path: string, body: unknown) => request<T>('POST', path, body, true),
};
