import { sendZohoMail, zohoConfigured } from '../lib/zoho-mail.js';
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

async function initEmailTables(db) {
  await db.batch([
    db.prepare('CREATE TABLE IF NOT EXISTS customer_verified (user_id TEXT PRIMARY KEY)'),
    db.prepare('CREATE TABLE IF NOT EXISTS customer_email_links (user_id TEXT NOT NULL, purpose TEXT NOT NULL, hash TEXT NOT NULL UNIQUE, expires INTEGER NOT NULL, claim TEXT, PRIMARY KEY(user_id, purpose))')
  ]);
}

const isVerified = (db, id) => db.prepare('SELECT 1 FROM customer_verified WHERE user_id = ?').bind(id).first();
const validPassword = password => typeof password === 'string' && password.length >= 12 && password.length <= 128;

async function emailLink(db, env, user, purpose, now) {
  if (!zohoConfigured(env)) throw new Error('Mail not configured');
  const token = randomSecret();
  const hash = await fingerprint(token);
  const expires = now + (purpose === 'verify' ? 24 * 3600 : 30 * 60) * 1000;
  await db.prepare('INSERT INTO customer_email_links VALUES (?, ?, ?, ?, NULL) ON CONFLICT(user_id, purpose) DO UPDATE SET hash = excluded.hash, expires = excluded.expires, claim = NULL')
    .bind(user.id, purpose, hash, expires).run();
  const url = 'https://oclex.co.uk/account#' + purpose + '=' + token;
  const verify = purpose === 'verify';
  await sendZohoMail(env, {
    to: user.email,
    subject: verify ? 'Verify your OCLEX email address' : 'Reset your OCLEX password',
    text: (verify ? 'Verify your OCLEX account. This link expires in 24 hours.' :
      'Reset your OCLEX password. This link expires in 30 minutes.') +
      '\n\n' + url + '\n\nIf you did not request this, you can ignore this email.'
  });
}

async function permit(request, db, action, email, now) {
  const period = Math.floor(now / 900000);
  const expires = (period + 1) * 900000;
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const buckets = [await fingerprint(period + ':' + action + ':ip:' + ip)];
  if (email) buckets.push(await fingerprint(period + ':' + action + ':email:' + email));
  await db.prepare('DELETE FROM customer_attempts WHERE expires <= ?').bind(now).run();
  const counts = await db.batch(buckets.map(bucket => db.prepare(
    'INSERT INTO customer_attempts VALUES (?, 1, ?) ON CONFLICT(bucket) DO UPDATE SET attempts = attempts + 1 RETURNING attempts'
  ).bind(bucket, expires)));
  return counts.every(({ results }, index) => results[0]?.attempts <= (action === 'forgot' || action === 'resend' ? (index ? 3 : 8) : index ? 12 : action === 'signup' ? 6 : 18));
}

export async function onRequestPost(context) {
  const { request, env } = context;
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
    if (action === 'forgot') {
      const email = clean(body.email, 254).toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return reply({ error: 'Enter a valid email address.' }, 400);
      if (!zohoConfigured(env)) return reply({ error: 'Password reset emails are temporarily unavailable.' }, 503);
      await init(db);
      await initEmailTables(db);
      if (!await permit(request, db, action, email, now)) return reply({ error: 'Too many attempts. Try again in 15 minutes.' }, 429);
      const user = await db.prepare('SELECT id, email FROM customer_users WHERE email = ?').bind(email).first();
      if (user && await isVerified(db, user.id)) {
        const send = emailLink(db, env, user, 'reset', now).catch(() => console.error('Could not send customer password reset email.'));
        if (typeof context.waitUntil === 'function') context.waitUntil(send);
        else await send;
      }
      return reply({ accepted: true });
    }
    if (action === 'verify' || action === 'reset') {
      if (!/^[a-f0-9]{64}$/.test(typeof body.code === 'string' ? body.code : '') || !validPassword(body.password)) {
        return reply({ error: 'Enter a password of 12–128 characters using a valid email link.' }, 400);
      }
      await init(db);
      await initEmailTables(db);
      if (!await permit(request, db, action, '', now)) return reply({ error: 'Too many attempts. Try again in 15 minutes.' }, 429);
      const hash = await fingerprint(body.code);
      const user = await db.prepare('SELECT u.* FROM customer_email_links l JOIN customer_users u ON u.id = l.user_id WHERE l.hash = ? AND l.purpose = ? AND l.expires > ? AND l.claim IS NULL')
        .bind(hash, action, now).first();
      if (!user) return reply({ error: 'This link has expired or was already used. Request a new one.' }, 400);
      if (action === 'verify' && !await matches(await passwordHash(body.password, user.salt), user.password_hash)) {
        return reply({ error: 'Enter the password you chose for this account.' }, 401);
      }
      const claim = randomSecret();
      const guard = 'EXISTS (SELECT 1 FROM customer_email_links WHERE user_id = ? AND purpose = ? AND claim = ?)';
      const statements = [db.prepare('UPDATE customer_email_links SET claim = ? WHERE hash = ? AND purpose = ? AND expires > ? AND claim IS NULL')
        .bind(claim, hash, action, Date.now())];
      if (action === 'verify') {
        statements.push(db.prepare('INSERT INTO customer_verified SELECT ? WHERE ' + guard + ' ON CONFLICT DO NOTHING')
          .bind(user.id, user.id, action, claim));
      } else {
        const salt = randomSecret();
        const password = await passwordHash(body.password, salt);
        statements.push(db.prepare('UPDATE customer_users SET salt = ?, password_hash = ? WHERE id = ? AND ' + guard)
          .bind(salt, password, user.id, user.id, action, claim));
        statements.push(db.prepare('DELETE FROM customer_sessions WHERE user_id = ? AND ' + guard).bind(user.id, user.id, action, claim));
      }
      statements.push(db.prepare('DELETE FROM customer_email_links WHERE hash = ? AND claim = ?').bind(hash, claim));
      const [updated] = await db.batch(statements);
      if (!updated.meta.changes) return reply({ error: 'This link has expired or was already used. Request a new one.' }, 400);
      return action === 'reset' ? cookieReply({ complete: true }) : reply({ complete: true });
    }
    if (action === 'signup' || action === 'login' || action === 'resend') {
      const email = clean(body.email, 254).toLowerCase();
      const password = body.password;
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !validPassword(password)) {
        return reply({ error: 'Enter a valid email and a password of 12–128 characters.' }, 400);
      }
      await init(db);
      await initEmailTables(db);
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
      if (!await isVerified(db, user.id)) {
        if (action === 'signup' || action === 'resend') {
          try { await emailLink(db, env, user, 'verify', now); }
          catch { return reply({ error: 'Verification email could not be sent. Use Resend verification to try again.' }, 503); }
          return reply({ verificationRequired: true, emailSent: true });
        }
        return reply({ verificationRequired: true });
      }
      if (action === 'resend') return reply({ verified: true });
      const newToken = randomSecret();
      const sessionHash = await fingerprint(newToken);
      const oldHash = token ? await fingerprint(token) : '';
      const [, signedIn] = await db.batch([
        db.prepare('DELETE FROM customer_sessions WHERE expires <= ? OR hash = ?').bind(now, oldHash),
        db.prepare('INSERT INTO customer_sessions SELECT ?, id, ? FROM customer_users WHERE id = ? AND password_hash = ?').bind(sessionHash, now + sessionSeconds * 1000, user.id, user.password_hash)
      ]);
      if (!signedIn.meta.changes) return reply({ error: 'Your password changed. Sign in again.' }, 401);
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
    await initEmailTables(db);
    if (!await isVerified(db, user.id)) {
      return action === 'state' ? reply({ customer: null, addresses: [], verificationRequired: true, email: user.email })
        : reply({ error: 'Verify your email address before managing saved addresses.' }, 403);
    }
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
