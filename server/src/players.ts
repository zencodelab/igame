import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { config } from './config.js';
import { pool, withTx } from './db.js';
import { AppError } from './errors.js';
import type { PlayerRow } from './ledger.js';
import { createSeed } from './seeds.js';
import { audit } from './audit.js';

const scryptAsync = promisify(scrypt) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scryptAsync(password, salt, 64);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, saltHex, hashHex] = stored.split('$');
  if (scheme !== 'scrypt' || !saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, 'hex');
  const actual = await scryptAsync(password, Buffer.from(saltHex, 'hex'), expected.length);
  return timingSafeEqual(actual, expected);
}

export function ageOn(dateOfBirth: Date, today = new Date()): number {
  let age = today.getUTCFullYear() - dateOfBirth.getUTCFullYear();
  const beforeBirthday =
    today.getUTCMonth() < dateOfBirth.getUTCMonth() ||
    (today.getUTCMonth() === dateOfBirth.getUTCMonth() && today.getUTCDate() < dateOfBirth.getUTCDate());
  if (beforeBirthday) age--;
  return age;
}

export type RegisterInput = {
  email: string;
  password: string;
  displayName: string;
  dateOfBirth: string;
  country: string;
  role?: 'player' | 'admin';
  kycStatus?: PlayerRow['kyc_status'];
};

export async function register(input: RegisterInput): Promise<PlayerRow> {
  const dob = new Date(`${input.dateOfBirth}T00:00:00Z`);
  if (Number.isNaN(dob.getTime())) throw new AppError('INVALID_DOB', 'Date of birth is not valid');
  if (ageOn(dob) < config.minAge) {
    throw new AppError('UNDERAGE', `You must be at least ${config.minAge} to open an account`, 403);
  }
  const country = input.country.toUpperCase();
  if (config.blockedCountries.includes(country)) {
    throw new AppError('COUNTRY_BLOCKED', 'Accounts cannot be opened from this country', 403);
  }
  const passwordHash = await hashPassword(input.password);
  return withTx(async (c) => {
    let player: PlayerRow;
    try {
      const { rows } = await c.query(
        `INSERT INTO players (email, password_hash, display_name, date_of_birth, country, role, kyc_status)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
        [
          input.email.toLowerCase(),
          passwordHash,
          input.displayName,
          input.dateOfBirth,
          country,
          input.role ?? 'player',
          input.kycStatus ?? 'none',
        ],
      );
      player = rows[0];
    } catch (err) {
      if ((err as { code?: string }).code === '23505') {
        throw new AppError('EMAIL_TAKEN', 'An account with this email already exists', 409);
      }
      throw err;
    }
    await c.query("INSERT INTO accounts (player_id, kind) VALUES ($1, 'player_cash'), ($1, 'player_bonus')", [player.id]);
    await createSeed(c, player.id);
    await audit(c, { actorId: player.id, playerId: player.id, action: 'player.registered', detail: { country } });
    return player;
  });
}

const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex');

export async function login(email: string, password: string): Promise<{ token: string; player: PlayerRow }> {
  const { rows } = await pool.query('SELECT * FROM players WHERE email = $1', [email.toLowerCase()]);
  const player = rows[0] as PlayerRow | undefined;
  // Hash even when the email is unknown so the response time does not reveal which emails exist.
  const ok = await verifyPassword(password, player?.password_hash ?? 'scrypt$00$00');
  if (!player || !ok) throw new AppError('BAD_CREDENTIALS', 'Email or password is incorrect', 401);
  return { token: await startSession(player.id), player };
}

export async function startSession(playerId: string): Promise<string> {
  const token = randomBytes(32).toString('base64url');
  await pool.query(
    `INSERT INTO sessions (token_hash, player_id, expires_at) VALUES ($1, $2, now() + make_interval(hours => $3))`,
    [tokenHash(token), playerId, config.sessionHours],
  );
  return token;
}

export async function authenticate(token: string): Promise<{ player: PlayerRow; sessionStart: Date } | null> {
  const { rows } = await pool.query(
    `SELECT p.*, s.created_at AS session_start
     FROM sessions s JOIN players p ON p.id = s.player_id
     WHERE s.token_hash = $1 AND s.ended_at IS NULL AND s.expires_at > now()`,
    [tokenHash(token)],
  );
  if (!rows[0]) return null;
  const { session_start, ...player } = rows[0];
  return { player: player as PlayerRow, sessionStart: session_start };
}

export async function logout(token: string) {
  await pool.query('UPDATE sessions SET ended_at = now() WHERE token_hash = $1', [tokenHash(token)]);
}

export const publicProfile = (p: PlayerRow) => ({
  id: p.id,
  email: p.email,
  displayName: p.display_name,
  country: p.country,
  role: p.role,
  kycStatus: p.kyc_status,
  excludedUntil: p.excluded_until,
  exclusionKind: p.exclusion_kind,
  realityCheckMinutes: p.reality_check_minutes,
});
