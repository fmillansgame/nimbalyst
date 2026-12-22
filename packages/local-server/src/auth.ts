import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { type Store, type UserRow, newId } from './store.ts';

const JWT_TTL_SECONDS = 5 * 60;
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_FAILURES = 10;
const FAILURE_WINDOW_MS = 15 * 60 * 1000;
export const MIN_PASSWORD_LENGTH = 10;
export const DEFAULT_ADMIN_PASSWORD = 'admin';

const sha256 = (value: string): Buffer => createHash('sha256').update(value).digest();
const sameSecret = (a: string, b: string): boolean => timingSafeEqual(sha256(a), sha256(b));

function derive(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password.normalize('NFKC'), salt, 32, { N: 16384, r: 8, p: 5 }, (error, key) => (error ? reject(error) : resolve(key)));
  });
}

async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  return `${salt.toString('base64url')}.${(await derive(password, salt)).toString('base64url')}`;
}

async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [salt, key] = stored.split('.').map((part) => Buffer.from(part, 'base64url'));
  return timingSafeEqual(await derive(password, salt), key);
}

/** Who a verified token speaks for: `sub` is the member id inside `orgId`. */
export interface Identity {
  sub: string;
  orgId: string;
  user: UserRow;
}

export interface SignedInSession {
  token: string;
  expiresAt: number;
}

export class SignInError extends Error {}

/** The password to set: the chosen one if any, else a random one. */
function choosePassword(chosen: string): string {
  if (chosen && chosen.length < MIN_PASSWORD_LENGTH) {
    throw new SignInError(`Choose a password of at least ${MIN_PASSWORD_LENGTH} characters.`);
  }
  return chosen || randomBytes(12).toString('base64url');
}

export class Auth {
  private readonly store: Store;
  private readonly jwtKey: string;
  private readonly adminPassword: string;
  /** Kept in memory: restarting the server signs the admin out. */
  private readonly adminSessions = new Set<string>();
  private readonly failures = new Map<string, { count: number; resetAt: number }>();
  /** Checked for unknown emails, so they take as long as known ones. */
  private readonly decoyHash = hashPassword(randomBytes(16).toString('hex'));

  constructor(store: Store, adminPassword = DEFAULT_ADMIN_PASSWORD) {
    this.store = store;
    this.jwtKey = store.secret('jwt-key', 32);
    this.adminPassword = adminPassword;
  }

  /** `client` is the remote address; failures are counted per address and per email. */
  async signIn(email: string, password: string, client: string): Promise<UserRow> {
    const keys = [`ip:${client}`, `email:${email}`];
    this.assertNotThrottled(keys);
    const user = this.store.userByEmail(email);
    const valid = await verifyPassword(password, user?.password_hash ?? await this.decoyHash);
    if (!user || !valid) {
      this.recordFailure(keys);
      throw new SignInError('Wrong email or password.');
    }
    this.failures.delete(`email:${email}`);
    return user;
  }

  signInAdmin(password: string, client: string): string {
    const keys = [`admin:${client}`];
    this.assertNotThrottled(keys);
    if (!sameSecret(password, this.adminPassword)) {
      this.recordFailure(keys);
      throw new SignInError('Wrong admin password.');
    }
    const token = randomBytes(32).toString('base64url');
    this.adminSessions.add(token);
    return token;
  }

  isAdminSession(token: string): boolean {
    return this.adminSessions.has(token);
  }

  /** An empty password means a random one. */
  async createUser(address: string, chosenPassword = ''): Promise<{ user: UserRow; password: string }> {
    const email = address.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+$/.test(email) || email.length > 254) throw new SignInError('Enter a valid email address.');
    const password = choosePassword(chosenPassword);
    const hash = await hashPassword(password);
    const created = this.store.run(
      'INSERT OR IGNORE INTO users VALUES (?, ?, ?, ?, ?)',
      newId('member'), email, hash, newId('organization'), Date.now(),
    );
    if (!created) throw new SignInError('This email already has an account.');
    return { user: this.store.userByEmail(email)!, password };
  }

  /** Set a password, random unless chosen, and end the account's sessions. Null when there is no such account. */
  async resetPassword(email: string, chosenPassword = ''): Promise<string | null> {
    const user = this.store.userByEmail(email);
    if (!user) return null;
    const password = choosePassword(chosenPassword);
    const hash = await hashPassword(password);
    this.store.run('UPDATE users SET password_hash = ? WHERE id = ?', hash, user.id);
    this.store.run('DELETE FROM sessions WHERE user_id = ?', user.id);
    return password;
  }

  createSession(user: UserRow): SignedInSession {
    this.store.run('DELETE FROM sessions WHERE expires_at < ?', Date.now());
    const token = randomBytes(32).toString('base64url');
    const expiresAt = Date.now() + SESSION_TTL_MS;
    this.store.run('INSERT INTO sessions VALUES (?, ?, ?)', sha256(token).toString('hex'), user.id, expiresAt);
    return { token, expiresAt };
  }

  /** Look a session up and push its expiry back. The token stays the same, so concurrent refreshes are safe. */
  refreshSession(token: string): { user: UserRow; expiresAt: number } | null {
    const hash = sha256(token).toString('hex');
    const row = this.store.get<{ user_id: string }>(
      'SELECT user_id FROM sessions WHERE token_hash = ? AND expires_at > ?', hash, Date.now(),
    );
    const user = row && this.store.userById(row.user_id);
    if (!user) return null;
    const expiresAt = Date.now() + SESSION_TTL_MS;
    this.store.run('UPDATE sessions SET expires_at = ? WHERE token_hash = ?', expiresAt, hash);
    return { user, expiresAt };
  }

  /** The app reads the organization from either claim, depending on the code path. */
  issueJwt(user: UserRow, sub: string, orgId: string): string {
    const now = Math.floor(Date.now() / 1000);
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const body = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({
      sub,
      uid: user.id,
      organization_id: orgId,
      'https://stytch.com/organization': { organization_id: orgId },
      iat: now,
      exp: now + JWT_TTL_SECONDS,
    })}`;
    return `${body}.${this.sign(body)}`;
  }

  personalJwt(user: UserRow): string {
    return this.issueJwt(user, user.id, user.personal_org_id);
  }

  verifyJwt(jwt: string): Identity | null {
    const [header, payload, signature, extra] = jwt.split('.');
    if (!header || !payload || !signature || extra !== undefined) return null;
    // Only this server signs tokens, always with HS256: the header's `alg` is never consulted.
    if (!sameSecret(signature, this.sign(`${header}.${payload}`))) return null;
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString()) as {
      sub: string; uid: string; organization_id: string; exp: number;
    };
    if (claims.exp * 1000 <= Date.now()) return null;
    const user = this.store.userById(claims.uid);
    return user ? { sub: claims.sub, orgId: claims.organization_id, user } : null;
  }

  private sign(body: string): string {
    return createHmac('sha256', this.jwtKey).update(body).digest('base64url');
  }

  private assertNotThrottled(keys: string[]): void {
    const now = Date.now();
    for (const [key, entry] of this.failures) if (entry.resetAt <= now) this.failures.delete(key);
    if (keys.some((key) => (this.failures.get(key)?.count ?? 0) >= MAX_FAILURES)) {
      throw new SignInError('Too many failed attempts. Try again in 15 minutes.');
    }
  }

  private recordFailure(keys: string[]): void {
    for (const key of keys) {
      const entry = this.failures.get(key) ?? { count: 0, resetAt: Date.now() + FAILURE_WINDOW_MS };
      entry.count++;
      this.failures.set(key, entry);
    }
  }
}
