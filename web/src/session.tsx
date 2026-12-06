import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { api, ApiError, getToken, setToken, setUnauthenticatedHandler, type AppConfig, type Balances, type Me } from './api';

type Toast = { id: number; kind: 'error' | 'ok'; text: string };

type SessionValue = {
  me: Me | null;
  config: AppConfig | null;
  loading: boolean;
  refresh: () => Promise<void>;
  setBalances: (b: Balances) => void;
  signIn: (token: string) => Promise<void>;
  signOut: () => Promise<void>;
  toasts: Toast[];
  notify: (text: string, kind?: Toast['kind']) => void;
  /** Shows an API error as a toast and returns its code, for callers that branch on it. */
  fail: (err: unknown) => string;
};

const SessionContext = createContext<SessionValue | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [me, setMe] = useState<Me | null>(null);
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [loading, setLoading] = useState(true);
  const [toasts, setToasts] = useState<Toast[]>([]);

  const notify = useCallback((text: string, kind: Toast['kind'] = 'ok') => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t.slice(-2), { id, kind, text }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 4500);
  }, []);

  const fail = useCallback(
    (err: unknown) => {
      const e = err instanceof ApiError ? err : new ApiError('ERROR', String(err), 0);
      if (e.code !== 'UNAUTHENTICATED') notify(e.message, 'error');
      return e.code;
    },
    [notify],
  );

  const refresh = useCallback(async () => {
    if (!getToken()) {
      setMe(null);
      return;
    }
    try {
      setMe(await api.get<Me>('/me'));
    } catch {
      setMe(null);
    }
  }, []);

  useEffect(() => {
    setUnauthenticatedHandler(() => {
      setToken(null);
      setMe(null);
    });
    api.get<AppConfig>('/config').then(setConfig).catch(() => {});
    refresh().finally(() => setLoading(false));
  }, [refresh]);

  const value: SessionValue = {
    me,
    config,
    loading,
    refresh,
    setBalances: (balances) => setMe((m) => (m ? { ...m, wallet: { ...m.wallet, balances } } : m)),
    signIn: async (token) => {
      setToken(token);
      await refresh();
    },
    signOut: async () => {
      await api.post('/auth/logout').catch(() => {});
      setToken(null);
      setMe(null);
    },
    toasts,
    notify,
    fail,
  };
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession() {
  const value = useContext(SessionContext);
  if (!value) throw new Error('useSession outside SessionProvider');
  return value;
}
