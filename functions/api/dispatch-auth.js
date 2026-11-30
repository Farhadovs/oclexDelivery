import { reply } from '../lib/tracking.js';
import { authReady, createAuthTables, currentSession, matches, passwordHash, randomSecret, sameOrigin, sessionCookie, startSession } from '../lib/dispatch-auth.js';

const publicUser = ({ username, name, role }) => ({ username, name, role });

function withCookie(body, cookie) {
  const response = reply(body);
  response.headers.set('Set-Cookie', cookie);
  return response;
}

export async function onRequestPost({ request, env }) {
  if (!sameOrigin(request)) return reply({ error: 'Invalid request origin.' }, 403);
  const db = env.TRACKING_DB;
  if (!db) return reply({ error: 'Dispatch sign-in is unavailable.' }, 503);
  const body = await request.json().catch(() => null);
  const action = body?.action;
  try {
    const ready = await authReady(db);
    const owner = ready && await db.prepare("SELECT 1 FROM dispatch_users WHERE role = 'owner'").first();
    const session = ready && await currentSession(request, db);
    if (action === 'state') return reply({ user: session ? publicUser(session) : null, setup: !owner });
    if (action === 'logout') {
      if (session) await db.batch([
        db.prepare('DELETE FROM dispatch_sessions WHERE hash = ?').bind(session.hash),
        db.prepare('UPDATE dispatch_users SET last_logout = ? WHERE username = ?').bind(Date.now(), session.username)
      ]);
      return withCookie({ signedOut: true }, sessionCookie());
    }
    if (action === 'staff') {
      if (!session) return reply({ error: 'Please sign in.' }, 401);
      if (session.role === 'driver') return reply({ error: 'Dispatch staff access required.' }, 403);
      const { results } = await db.prepare('SELECT u.username, u.name, u.role, u.last_login, u.last_logout, EXISTS (SELECT 1 FROM dispatch_sessions s WHERE s.username = u.username AND s.expires > ? AND s.seen > ?) AS online FROM dispatch_users u ORDER BY u.name')
        .bind(Date.now(), Date.now() - 180000).all();
      return reply({ staff: results });
    }
    if (action === 'remove') {
      if (session?.role !== 'owner') return reply({ error: 'Owner access required.' }, 403);
      const username = String(body.username || '');
      const profiles = await db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pod_drivers'").first();
      const statements = [
        db.prepare("DELETE FROM dispatch_sessions WHERE username IN (SELECT username FROM dispatch_users WHERE username = ? AND role <> 'owner')").bind(username)
      ];
      if (profiles) statements.push(db.prepare("DELETE FROM pod_drivers WHERE username IN (SELECT username FROM dispatch_users WHERE username = ? AND role <> 'owner')").bind(username));
      statements.push(db.prepare("DELETE FROM dispatch_users WHERE username = ? AND role <> 'owner'").bind(username));
      await db.batch(statements);
      return reply({ removed: true });
    }

    const username = typeof body?.username === 'string' ? body.username.trim().toLowerCase() : '';
    const password = body?.password;
    if (!/^[a-z0-9._-]{3,32}$/.test(username) || typeof password !== 'string' || password.length < 12 || password.length > 128) {
      return reply({ error: 'Use a username of 3–32 letters, numbers, dots, underscores or hyphens and a password of 12–128 characters.' }, 400);
    }
    if (action === 'login') {
      if (!owner) return reply({ error: 'Set up the owner account first.' }, 409);
      const now = Date.now();
      const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
      const window = Math.floor(now / 900000);
      const bucket = window + ':' + ip;
      await db.prepare('DELETE FROM dispatch_attempts WHERE expires <= ?').bind(now).run();
      const attempt = await db.prepare('INSERT INTO dispatch_attempts VALUES (?, 1, ?) ON CONFLICT(bucket) DO UPDATE SET count = count + 1 RETURNING count')
        .bind(bucket, (window + 1) * 900000).first();
      if (attempt.count > 12) return reply({ error: 'Too many sign-in attempts. Try again in 15 minutes.' }, 429);
      const user = await db.prepare('SELECT * FROM dispatch_users WHERE username = ?').bind(username).first();
      const hash = await passwordHash(password, user?.salt || 'oclex-dispatch-dummy-salt');
      if (!await matches(hash, user?.password_hash || 'invalid') || !user) return reply({ error: 'Incorrect username or password.' }, 401);
      return withCookie({ user: publicUser(user) }, await startSession(db, user));
    }

    if (action !== 'setup' && action !== 'create') return reply({ error: 'Invalid action.' }, 400);
    if (action === 'setup') {
      if (owner) return reply({ error: 'The owner account is already set up.' }, 409);
      if (!env.TRACKING_ADMIN_KEY || typeof body.key !== 'string' || body.key.length > 256 ||
          !await matches(body.key, env.TRACKING_ADMIN_KEY)) return reply({ error: 'Incorrect setup key.' }, 401);
      if (!ready) await createAuthTables(db);
    } else if (session?.role !== 'owner') {
      return reply({ error: 'Owner access required.' }, 403);
    }
    const name = typeof body.name === 'string' ? body.name.trim().slice(0, 80) : '';
    if (!name) return reply({ error: 'Enter a display name.' }, 400);
    const user = { username, name, role: action === 'setup' ? 'owner' : body.role === 'driver' ? 'driver' : 'staff' };
    const salt = randomSecret();
    const hash = await passwordHash(password, salt);
    const insert = await db.prepare("INSERT OR IGNORE INTO dispatch_users (username, name, password_hash, salt, role) SELECT ?, ?, ?, ?, ? WHERE ? <> 'owner' OR NOT EXISTS (SELECT 1 FROM dispatch_users WHERE role = 'owner')")
      .bind(username, name, hash, salt, user.role, user.role).run();
    if (insert.meta.changes !== 1) return reply({ error: 'This account already exists or setup has finished.' }, 409);
    if (action === 'setup') return withCookie({ user }, await startSession(db, user));
    return reply({ user });
  } catch {
    return reply({ error: 'Could not access staff accounts.' }, 503);
  }
}
