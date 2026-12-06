import { useState, type FormEvent } from 'react';
import { api, type Player } from '../api';
import { useSession } from '../session';

const COUNTRIES = [
  ['AE', 'United Arab Emirates'],
  ['GB', 'United Kingdom'],
  ['IN', 'India'],
  ['MT', 'Malta'],
  ['DE', 'Germany'],
  ['SE', 'Sweden'],
] as const;

export function Auth() {
  const { signIn, fail, config } = useSession();
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({ email: '', password: '', displayName: '', dateOfBirth: '', country: 'AE' });
  const set = (k: keyof typeof form) => (e: { target: { value: string } }) => setForm({ ...form, [k]: e.target.value });

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const body = mode === 'login' ? { email: form.email, password: form.password } : form;
      const res = await api.post<{ token: string; player: Player }>(`/auth/${mode}`, body);
      await signIn(res.token);
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="auth">
      <section className="auth-pitch">
        <h1>An iGaming platform you can read end to end.</h1>
        <p>
          Fairline is a play-money casino core: a double-entry wallet, provably fair games, responsible-gaming limits,
          a bonus engine and an operator back office.
        </p>
        <ul>
          <li>Every outcome can be recomputed in your browser from seeds committed before the bet.</li>
          <li>Every credit is a balanced ledger entry; the back office proves the books add up.</li>
          <li>Limits get stricter at once and looser only after a cooling-off delay.</li>
        </ul>
      </section>

      <form className="card auth-form" onSubmit={submit}>
        <div className="tabs">
          <button type="button" className={mode === 'login' ? 'active' : ''} onClick={() => setMode('login')}>
            Sign in
          </button>
          <button type="button" className={mode === 'register' ? 'active' : ''} onClick={() => setMode('register')}>
            Create account
          </button>
        </div>

        <label>
          Email
          <input className="input" type="email" required autoComplete="email" value={form.email} onChange={set('email')} />
        </label>
        <label>
          Password
          <input
            className="input"
            type="password"
            required
            minLength={mode === 'register' ? 8 : undefined}
            autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
            value={form.password}
            onChange={set('password')}
          />
        </label>

        {mode === 'register' && (
          <>
            <label>
              Display name
              <input className="input" required minLength={2} maxLength={30} value={form.displayName} onChange={set('displayName')} />
            </label>
            <div className="row">
              <label className="grow">
                Date of birth
                <input className="input" type="date" required value={form.dateOfBirth} onChange={set('dateOfBirth')} />
              </label>
              <label className="grow">
                Country
                <select className="input" value={form.country} onChange={set('country')}>
                  {COUNTRIES.map(([code, name]) => (
                    <option key={code} value={code}>
                      {name}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <p className="hint">You must be {config?.minAge ?? 21} or older. Use test details only: this is a demo.</p>
          </>
        )}

        <button className="btn primary block" disabled={busy}>
          {busy ? 'Please wait…' : mode === 'login' ? 'Sign in' : 'Create account'}
        </button>
        {mode === 'login' && <p className="hint">Demo player and operator accounts are listed in the project README.</p>}
      </form>
    </div>
  );
}
