const cookieName = '__Host-oclex_dispatch';
const sessionSeconds = 12 * 60 * 60;
const encoder = new TextEncoder();
const hex = buffer => Array.from(new Uint8Array(buffer), byte => byte.toString(16).padStart(2, '0')).join('');
const digest = value => crypto.subtle.digest('SHA-256', encoder.encode(value));
export const sameOrigin = request => request.headers.get('Origin') === new URL(request.url).origin;

export async function matches(a, b) {
  const [actual, expected] = await Promise.all([digest(a), digest(b)]);
  return crypto.subtle.timingSafeEqual(actual, expected);
}

export const authReady = async db => Boolean(await db.prepare(
  "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'dispatch_users'"
).first());

export async function createAuthTables(db) {
  await db.batch([
    db.prepare('CREATE TABLE IF NOT EXISTS dispatch_users (username TEXT PRIMARY KEY, name TEXT NOT NULL, password_hash TEXT NOT NULL, salt TEXT NOT NULL, role TEXT NOT NULL, last_login INTEGER, last_logout INTEGER)'),
    db.prepare('CREATE TABLE IF NOT EXISTS dispatch_sessions (hash TEXT PRIMARY KEY, username TEXT NOT NULL, expires INTEGER NOT NULL, seen INTEGER NOT NULL)'),
    db.prepare('CREATE TABLE IF NOT EXISTS dispatch_attempts (bucket TEXT PRIMARY KEY, count INTEGER NOT NULL, expires INTEGER NOT NULL)')
  ]);
}

export function randomSecret() {
  return hex(crypto.getRandomValues(new Uint8Array(32)));
}

export async function passwordHash(password, salt) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
  return hex(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: encoder.encode(salt), iterations: 100000 }, key, 256));
}

export async function currentSession(request, db) {
  const token = (request.headers.get('Cookie') || '').match(/(?:^|;\s*)__Host-oclex_dispatch=([a-f0-9]{64})(?:;|$)/)?.[1];
  if (!token) return null;
  const hash = hex(await digest(token));
  const now = Date.now();
  const row = await db.prepare('SELECT u.username, u.name, u.role FROM dispatch_sessions s JOIN dispatch_users u ON u.username = s.username WHERE s.hash = ? AND s.expires > ?')
    .bind(hash, now).first();
  if (!row) return null;
  await db.prepare('UPDATE dispatch_sessions SET seen = ? WHERE hash = ? AND seen < ?').bind(now, hash, now - 60000).run();
  return { ...row, hash };
}

export async function startSession(db, user) {
  const token = randomSecret();
  const now = Date.now();
  await db.batch([
    db.prepare('DELETE FROM dispatch_sessions WHERE expires <= ?').bind(now),
    db.prepare('INSERT INTO dispatch_sessions VALUES (?, ?, ?, ?)').bind(hex(await digest(token)), user.username, now + sessionSeconds * 1000, now),
    db.prepare('UPDATE dispatch_users SET last_login = ? WHERE username = ?').bind(now, user.username)
  ]);
  return sessionCookie(token, sessionSeconds);
}

export function sessionCookie(token = '', maxAge = 0) {
  return cookieName + '=' + token + '; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=' + maxAge;
}
