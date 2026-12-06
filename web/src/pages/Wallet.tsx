import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api, ApiError, type Balances } from '../api';
import { useSession } from '../session';
import { credits, dateTime, signed, toUnits } from '../format';

type Tx = { id: string; type: string; wallet: 'cash' | 'bonus'; amount: number; balanceAfter: number; createdAt: string };

const TX_LABEL: Record<string, string> = {
  deposit: 'Deposit', withdrawal: 'Withdrawal', bet: 'Bet', win: 'Win', rollback: 'Stake returned',
  bonus_grant: 'Bonus granted', bonus_convert: 'Bonus converted', bonus_forfeit: 'Bonus forfeited',
};

export function WalletPage() {
  const { me, config, refresh, notify, fail } = useSession();
  const [txs, setTxs] = useState<Tx[]>([]);
  const [depositAmount, setDepositAmount] = useState('50.00');
  const [claimBonus, setClaimBonus] = useState(false);
  const [withdrawAmount, setWithdrawAmount] = useState('');
  const [confirmForfeit, setConfirmForfeit] = useState(false);
  const [kyc, setKyc] = useState({ fullName: '', documentType: 'passport' });
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setTxs((await api.get<{ transactions: Tx[] }>('/wallet/transactions')).transactions);
    } catch (err) {
      fail(err);
    }
  }, [fail]);
  useEffect(() => void load(), [load]);

  const { player, wallet } = me!;
  const bonus = wallet.bonus;

  async function run(action: () => Promise<void>) {
    setBusy(true);
    try {
      await action();
      await Promise.all([refresh(), load()]);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'BONUS_ACTIVE') setConfirmForfeit(true);
      else fail(err);
    } finally {
      setBusy(false);
    }
  }

  const deposit = (e: FormEvent) => {
    e.preventDefault();
    const amount = toUnits(depositAmount);
    if (amount === null) return void fail(new Error('Enter an amount like 50.00'));
    void run(async () => {
      await api.money<{ balances: Balances }>('/wallet/deposit', {
        amount,
        bonusCode: claimBonus ? config?.bonus.code : undefined,
      });
      setClaimBonus(false);
      notify(`Deposited ${credits(amount)}`);
    });
  };

  const withdraw = (forfeitBonus: boolean) => {
    const amount = toUnits(withdrawAmount);
    if (amount === null) return void fail(new Error('Enter an amount like 20.00'));
    void run(async () => {
      await api.money('/wallet/withdraw', { amount, forfeitBonus });
      setConfirmForfeit(false);
      setWithdrawAmount('');
      notify(`Withdrew ${credits(amount)}`);
    });
  };

  const submitKyc = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      await api.post('/kyc/submit', kyc);
      notify('Verification submitted. An operator will review it.');
    });
  };

  return (
    <>
      <div className="page-head">
        <h1>Wallet</h1>
        <p className="muted">A demo cashier: no payment provider is connected and no real money moves.</p>
      </div>

      <div className="stats wide">
        <div className="stat">
          <small>Cash balance</small>
          <b>{credits(wallet.balances.cash)}</b>
        </div>
        <div className="stat">
          <small>Bonus balance</small>
          <b className="amber">{credits(wallet.balances.bonus)}</b>
        </div>
        <div className="stat">
          <small>Identity check</small>
          <b className={player.kycStatus === 'verified' ? 'pos' : ''}>{player.kycStatus}</b>
        </div>
      </div>

      {bonus && config && (
        <section className="card">
          <h2>Welcome bonus</h2>
          <div className="progress" role="progressbar" aria-valuemin={0} aria-valuemax={bonus.wageringRequired} aria-valuenow={bonus.wageringProgress}>
            <div style={{ width: `${Math.min(100, (bonus.wageringProgress / bonus.wageringRequired) * 100)}%` }} />
          </div>
          <p>
            {credits(bonus.wageringProgress)} of {credits(bonus.wageringRequired)} wagered. When it completes, your bonus
            balance becomes cash.
          </p>
          <ul className="rules">
            <li>Bets use cash first, then bonus funds. Winnings from bonus funds stay in the bonus balance.</li>
            <li>
              Counts towards wagering: slots {config.bonus.contribution.slots! * 100}%, dice {config.bonus.contribution.dice! * 100}%, crash{' '}
              {config.bonus.contribution.crash! * 100}%.
            </li>
            <li>Largest stake while the bonus is active: {credits(config.bonus.maxBet)}.</li>
            <li>Expires {dateTime(bonus.expiresAt)}. Withdrawing before it completes forfeits the bonus balance.</li>
          </ul>
        </section>
      )}

      <div className="two-col">
        <form className="card" onSubmit={deposit}>
          <h2>Deposit</h2>
          <label>
            Amount
            <input className="input" inputMode="decimal" value={depositAmount} onChange={(e) => setDepositAmount(e.target.value)} />
          </label>
          <div className="row">
            {['20.00', '50.00', '100.00', '250.00'].map((v) => (
              <button type="button" key={v} className="btn ghost small" onClick={() => setDepositAmount(v)}>
                {v}
              </button>
            ))}
          </div>
          {config && !bonus && (
            <label className="check">
              <input type="checkbox" checked={claimBonus} onChange={(e) => setClaimBonus(e.target.checked)} />
              Claim the {config.bonus.matchPercent}% welcome bonus (up to {credits(config.bonus.maxAmount)},{' '}
              {config.bonus.wageringMultiplier}× wagering, once per account)
            </label>
          )}
          <button className="btn primary block" disabled={busy}>
            Deposit
          </button>
        </form>

        <div className="card">
          <h2>Withdraw</h2>
          {player.kycStatus === 'verified' ? (
            <>
              <label>
                Amount
                <input className="input" inputMode="decimal" placeholder="0.00" value={withdrawAmount} onChange={(e) => setWithdrawAmount(e.target.value)} />
              </label>
              {confirmForfeit ? (
                <div className="banner warn">
                  Withdrawing now forfeits your bonus balance of {credits(wallet.balances.bonus)}.
                  <div className="row end">
                    <button className="btn ghost small" onClick={() => setConfirmForfeit(false)}>
                      Keep bonus
                    </button>
                    <button className="btn danger small" disabled={busy} onClick={() => withdraw(true)}>
                      Forfeit and withdraw
                    </button>
                  </div>
                </div>
              ) : (
                <button className="btn primary block" disabled={busy} onClick={() => withdraw(false)}>
                  Withdraw
                </button>
              )}
            </>
          ) : player.kycStatus === 'pending' ? (
            <p className="muted">Your identity check is with an operator. Withdrawals open once it is approved.</p>
          ) : (
            <form onSubmit={submitKyc}>
              <p className="muted">
                Withdrawals need an identity check first. This demo collects a name and document type only, and an
                operator approves it in the back office.
              </p>
              <label>
                Full name
                <input className="input" required minLength={3} value={kyc.fullName} onChange={(e) => setKyc({ ...kyc, fullName: e.target.value })} />
              </label>
              <label>
                Document
                <select className="input" value={kyc.documentType} onChange={(e) => setKyc({ ...kyc, documentType: e.target.value })}>
                  <option value="passport">Passport</option>
                  <option value="national_id">National ID</option>
                  <option value="driving_licence">Driving licence</option>
                </select>
              </label>
              <button className="btn primary block" disabled={busy}>
                Submit for verification
              </button>
            </form>
          )}
        </div>
      </div>

      <section className="card">
        <h2>Transactions</h2>
        {txs.length === 0 ? (
          <p className="muted">No transactions yet.</p>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>When</th>
                <th>Type</th>
                <th>Wallet</th>
                <th className="num">Amount</th>
                <th className="num">Balance after</th>
              </tr>
            </thead>
            <tbody>
              {txs.map((t, i) => (
                <tr key={`${t.id}-${i}`}>
                  <td>{dateTime(t.createdAt)}</td>
                  <td>{TX_LABEL[t.type] ?? t.type}</td>
                  <td>{t.wallet}</td>
                  <td className={`num ${t.amount > 0 ? 'pos' : 'neg'}`}>{signed(t.amount)}</td>
                  <td className="num">{credits(t.balanceAfter)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </>
  );
}
