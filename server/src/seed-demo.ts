// Demo accounts, created once so the app can be explored straight after `docker compose up`.
// The password comes from DEMO_PASSWORD, falling back to the value documented in .env.example.

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool } from './db.js';
import { migrate } from './migrate.js';
import { register } from './players.js';
import { deposit } from './wallet.js';

export const DEMO_ACCOUNTS = [
  { email: 'operator@fairline.test', displayName: 'Operator', role: 'admin' as const },
  { email: 'player@fairline.test', displayName: 'Demo Player', role: 'player' as const },
];

export async function seedDemo(): Promise<boolean> {
  const password = process.env.DEMO_PASSWORD || 'fairline-demo-1';
  const existing = await pool.query('SELECT 1 FROM players WHERE email = $1', [DEMO_ACCOUNTS[0]!.email]);
  if (existing.rows[0]) return false;
  for (const account of DEMO_ACCOUNTS) {
    const player = await register({
      email: account.email,
      password,
      displayName: account.displayName,
      dateOfBirth: '1990-01-01',
      country: 'AE',
      role: account.role,
      kycStatus: 'verified',
    });
    if (account.role === 'player') await deposit(player.id, 500_00, 'demo-seed-deposit');
  }
  return true;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  migrate()
    .then(seedDemo)
    .then((created) => {
      console.log(created ? 'demo accounts created' : 'demo accounts already exist');
      return pool.end();
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
