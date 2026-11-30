import { passwordHash, randomSecret, matches, sameOrigin } from '../lib/dispatch-auth.js';
import { reply } from '../lib/tracking.js';

const cookieName = '__Host-oclex_customer';
const sessionSeconds = 7 * 86400;
const clean = (value, max) => typeof value === 'string' && value.trim().length <= max ? value.trim() : '';

async function fingerprint(value) {
  const data = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(data), byte => byte.toString(16).padStart(2, '0')).join('');
}

function cookieReply(body, token = '', seconds = 0) {
  const response = reply(body);
  response.headers.set('Set-Cookie', cookieName + '=' + token + '; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=' + seconds);
  return response;
}

async function init(db) {
  await db.batch([
    db.prepare('CREATE TABLE IF NOT EXISTS customer_users (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, salt TEXT NOT NULL, password_hash TEXT NOT NULL)'),
    db.prepare('CREATE TABLE IF NOT EXISTS customer_sessions (hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires INTEGER NOT NULL)'),
    db.prepare('CREATE TABLE IF NOT EXISTS customer_addresses (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, label TEXT NOT NULL, address TEXT NOT NULL)'),
    db.prepare('CREATE TABLE IF NOT EXISTS customer_attempts (bucket TEXT PRIMARY KEY, attempts INTEGER NOT NULL, expires INTEGER NOT NULL)')
  ]);
  await db.prepare('CREATE INDEX IF NOT EXISTS customer_addresses_by_user ON customer_addresses (user_id)').run();
}

async function permit(request, db, action, email, now) {
  const period = Math.floor(now / 900000);
  const expires = (period + 1) * 900000;
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const buckets = [await fingerprint(period + ':' + action + ':ip:' + ip)];
  if (action === 'login') buckets.push(await fingerprint(period + ':login:email:' + email));
  await db.prepare('DELETE FROM customer_attempts WHERE expires <= ?').bind(now).run();
  const counts = await db.batch(buckets.map(bucket => db.prepare(
    'INSERT INTO customer_attempts VALUES (?, 1, ?) ON CONFLICT(bucket) DO UPDATE SET attempts = attempts + 1 RETURNING attempts'
  ).bind(bucket, expires)));
  return counts.every(({ results }, index) => results[0]?.attempts <= (index ? 12 : action === 'signup' ? 6 : 18));
}

export async function onRequestPost({ request, env }) {
  if (!sameOrigin(request)) return reply({ error: 'Invalid request origin.' }, 403);
  const db = env.TRACKING_DB;
  if (!db) return reply({ error: 'Customer accounts are temporarily unavailable.' }, 503);
  try {
    const raw = await request.text();
    if (raw.length > 8192) return reply({ error: 'Request too large.' }, 413);
    const body = JSON.parse(raw);
    const action = body?.action;
    const now = Date.now();
    const token = (request.headers.get('Cookie') || '').match(/(?:^|;\s*)__Host-oclex_customer=([a-f0-9]{64})(?:;|$)/)?.[1];

    if (action === 'state' && !token) return reply({ customer: null, addresses: [] });
    if (action === 'signup' || action === 'login') {
      const email = clean(body.email, 254).toLowerCase();
      const password = body.password;
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || typeof password !== 'string' || password.length < 12 || password.length > 128) {
        return reply({ error: 'Enter a valid email and a password of 12–128 characters.' }, 400);
      }
      await init(db);
      if (!await permit(request, db, action, email, now)) return reply({ error: 'Too many attempts. Try again in 15 minutes.' }, 429);
      let user;
      if (action === 'signup') {
        const id = crypto.randomUUID();
        const salt = randomSecret();
        const hash = await passwordHash(password, salt);
        const result = await db.prepare('INSERT INTO customer_users VALUES (?, ?, ?, ?) ON CONFLICT(email) DO NOTHING').bind(id, email, salt, hash).run();
        if (result.meta.changes !== 1) return reply({ error: 'Could not create this account. If you already registered, sign in instead.' }, 409);
        user = { id, email };
      } else {
        user = await db.prepare('SELECT * FROM customer_users WHERE email = ?').bind(email).first();
        const hash = await passwordHash(password, user?.salt || 'oclex-customer-dummy-salt');
        if (!await matches(hash, user?.password_hash || 'invalid') || !user) return reply({ error: 'Incorrect email or password.' }, 401);
      }
      const newToken = randomSecret();
      const sessionHash = await fingerprint(newToken);
      const oldHash = token ? await fingerprint(token) : '';
      await db.batch([
        db.prepare('DELETE FROM customer_sessions WHERE expires <= ? OR hash = ?').bind(now, oldHash),
        db.prepare('INSERT INTO customer_sessions VALUES (?, ?, ?)').bind(sessionHash, user.id, now + sessionSeconds * 1000)
      ]);
      return cookieReply({ customer: { email: user.email } }, newToken, sessionSeconds);
    }

    if (!token) return reply({ error: 'Sign in to manage your saved addresses.' }, 401);
    const sessionHash = await fingerprint(token);
    if (action === 'logout') {
      await db.prepare('DELETE FROM customer_sessions WHERE hash = ?').bind(sessionHash).run();
      return cookieReply({ signedOut: true });
    }
    const user = await db.prepare('SELECT u.id, u.email FROM customer_sessions s JOIN customer_users u ON u.id = s.user_id WHERE s.hash = ? AND s.expires > ?')
      .bind(sessionHash, now).first();
    if (!user) return action === 'state' ? cookieReply({ customer: null, addresses: [] }) : reply({ error: 'Sign in again to continue.' }, 401);
    if (action === 'state') {
      const { results } = await db.prepare('SELECT id, label, address FROM customer_addresses WHERE user_id = ? ORDER BY label COLLATE NOCASE, id').bind(user.id).all();
      return reply({ customer: { email: user.email }, addresses: results });
    }
    if (action === 'save') {
      const label = clean(body.label, 80);
      const address = clean(body.address, 300);
      if (!label || !address) return reply({ error: 'Enter a name and an address for this place.' }, 400);
      if (body.id) {
        const result = await db.prepare('UPDATE customer_addresses SET label = ?, address = ? WHERE id = ? AND user_id = ?').bind(label, address, clean(body.id, 36), user.id).run();
        if (!result.meta.changes) return reply({ error: 'Address not found.' }, 404);
      } else {
        const result = await db.prepare('INSERT INTO customer_addresses SELECT ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM customer_addresses WHERE user_id = ?) < 100')
          .bind(crypto.randomUUID(), user.id, label, address, user.id).run();
        if (!result.meta.changes) return reply({ error: 'You can save up to 100 addresses. Remove one to add another.' }, 409);
      }
      return reply({ saved: true });
    }
    if (action === 'remove') {
      const result = await db.prepare('DELETE FROM customer_addresses WHERE id = ? AND user_id = ?').bind(clean(body.id, 36), user.id).run();
      return result.meta.changes ? reply({ removed: true }) : reply({ error: 'Address not found.' }, 404);
    }
    return reply({ error: 'Invalid account action.' }, 400);
  } catch {
    return reply({ error: 'Customer accounts are temporarily unavailable.' }, 503);
  }
}
