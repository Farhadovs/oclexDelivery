import { currentSession, sameOrigin } from '../lib/dispatch-auth.js';
import { reply } from '../lib/tracking.js';

const ukDate = () => new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', dateStyle: 'short' }).format(new Date());
const clean = (value, max) => typeof value === 'string' && value.trim().length <= max ? value.trim() : '';
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;

export async function onRequestPost({ request, env }) {
  if (!sameOrigin(request)) return reply({ error: 'Invalid origin.' }, 403);
  const db = env.TRACKING_DB;
  if (!db) return reply({ error: 'Delivery notes are unavailable.' }, 503);
  const length = Number(request.headers.get('Content-Length'));
  if (length > 240000) return reply({ error: 'Signature is too large.' }, 413);
  try {
    const user = await currentSession(request, db);
    if (!user) return reply({ error: 'Please sign in.' }, 401);
    const raw = await request.text();
    if (raw.length > 240000) return reply({ error: 'Signature is too large.' }, 413);
    const body = JSON.parse(raw);
    await db.batch([
      db.prepare('CREATE TABLE IF NOT EXISTS pod_drivers (username TEXT PRIMARY KEY, id TEXT NOT NULL UNIQUE, reference TEXT NOT NULL)'),
      db.prepare('CREATE TABLE IF NOT EXISTS pod_notes (id INTEGER PRIMARY KEY AUTOINCREMENT, driver_id TEXT NOT NULL, driver_ref TEXT NOT NULL, driver_name TEXT NOT NULL, job_date TEXT NOT NULL, sender TEXT NOT NULL, address TEXT NOT NULL, signature TEXT NOT NULL, finished INTEGER NOT NULL DEFAULT 0, request_id TEXT NOT NULL UNIQUE)'),
      db.prepare('CREATE TABLE IF NOT EXISTS pod_drops (id INTEGER PRIMARY KEY AUTOINCREMENT, note_id INTEGER NOT NULL, receiver TEXT NOT NULL, address TEXT NOT NULL, signature TEXT NOT NULL, received_at TEXT NOT NULL, request_id TEXT NOT NULL UNIQUE)')
    ]);
    if (body.action === 'assign' || body.action === 'accounts') {
      if (user.role !== 'owner') return reply({ error: 'Owner access required.' }, 403);
      if (body.action === 'accounts') {
        const { results } = await db.prepare('SELECT u.username, u.name, d.reference FROM dispatch_users u LEFT JOIN pod_drivers d ON d.username = u.username ORDER BY u.name').all();
        return reply({ accounts: results });
      }
      const username = clean(body.username, 32);
      const reference = clean(body.reference, 40);
      if (!username || !/^[a-z\d][a-z\d ._/-]{0,39}$/i.test(reference)) return reply({ error: 'Enter a valid driver reference.' }, 400);
      const result = await db.prepare('INSERT INTO pod_drivers SELECT username, ?, ? FROM dispatch_users WHERE username = ? ON CONFLICT(username) DO UPDATE SET reference = excluded.reference')
        .bind(crypto.randomUUID(), reference, username).run();
      return result.meta.changes ? reply({ saved: true }) : reply({ error: 'Account not found.' }, 404);
    }
    const profile = await db.prepare('SELECT id, reference FROM pod_drivers WHERE username = ?').bind(user.username).first();
    if (body.action === 'list') {
      const before = Number.isSafeInteger(body.before) && body.before > 0 ? body.before : Number.MAX_SAFE_INTEGER;
      const { results } = await db.prepare('SELECT id, job_date, sender, finished FROM pod_notes WHERE driver_id = ? AND id < ? ORDER BY id DESC LIMIT 26')
        .bind(profile?.id || '', before).all();
      return reply({ user: user.name, owner: user.role === 'owner', reference: profile?.reference, date: ukDate(), notes: results.slice(0, 25), next: results.length > 25 ? results[24].id : null });
    }
    if (!profile) return reply({ error: 'Ask the owner to assign your driver reference.' }, 403);
    const signed = ['create', 'edit', 'drop'].includes(body.action);
    const name = clean(typeof body.name === 'string' ? body.name.toUpperCase() : body.name, 120);
    const address = clean(typeof body.address === 'string' ? body.address.toUpperCase() : body.address, 400);
    const signature = body.signature;
    if (signed && (!name || !address || typeof signature !== 'string' || signature.length > 225000 ||
        !/^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/]+={0,2}$/.test(signature))) {
      return reply({ error: 'Enter the name and address and capture a signature.' }, 400);
    }
    if (body.action === 'create') {
      if (!uuid.test(body.requestId || '')) return reply({ error: 'Invalid save request.' }, 400);
      await db.prepare('INSERT INTO pod_notes (driver_id, driver_ref, driver_name, job_date, sender, address, signature, request_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(request_id) DO NOTHING')
        .bind(profile.id, profile.reference, user.name, ukDate(), name, address, signature, body.requestId).run();
      const row = await db.prepare('SELECT id FROM pod_notes WHERE request_id = ? AND driver_id = ?').bind(body.requestId, profile.id).first();
      return row ? reply({ id: row.id }) : reply({ error: 'Could not create note.' }, 409);
    }
    if (!Number.isSafeInteger(body.id) || body.id < 1) return reply({ error: 'Invalid note number.' }, 400);
    const note = await db.prepare('SELECT id, driver_ref, driver_name, job_date, sender, address, signature, finished FROM pod_notes WHERE id = ? AND driver_id = ?')
      .bind(body.id, profile.id).first();
    if (!note) return reply({ error: 'Delivery note not found.' }, 404);
    if (body.action === 'open') {
      const { results } = await db.prepare('SELECT receiver, address, signature, received_at FROM pod_drops WHERE note_id = ? ORDER BY id').bind(note.id).all();
      return reply({ note, drops: results });
    }
    if (note.finished && body.action !== 'finish') return reply({ error: 'This note is already complete.' }, 409);
    if (body.action === 'edit') {
      const result = await db.prepare('UPDATE pod_notes SET sender = ?, address = ?, signature = ? WHERE id = ? AND finished = 0')
        .bind(name, address, signature, note.id).run();
      if (!result.meta.changes) return reply({ error: 'This note is already complete.' }, 409);
    } else if (body.action === 'drop') {
      if (body.good !== true || !uuid.test(body.requestId || '')) return reply({ error: 'Confirm the goods condition before signing.' }, 400);
      await db.prepare('INSERT INTO pod_drops (note_id, receiver, address, signature, received_at, request_id) SELECT id, ?, ?, ?, ?, ? FROM pod_notes WHERE id = ? AND finished = 0 ON CONFLICT(request_id) DO NOTHING')
        .bind(name, address, signature, new Date().toISOString(), body.requestId, note.id).run();
      const row = await db.prepare('SELECT id FROM pod_drops WHERE request_id = ? AND note_id = ?').bind(body.requestId, note.id).first();
      if (!row) return reply({ error: 'The stop could not be saved. Reopen the note to check its status.' }, 409);
    } else if (body.action === 'finish') {
      const result = await db.prepare('UPDATE pod_notes SET finished = 1 WHERE id = ? AND EXISTS (SELECT 1 FROM pod_drops WHERE note_id = ?)')
        .bind(note.id, note.id).run();
      if (!result.meta.changes) return reply({ error: 'Save a delivery signature before completing the note.' }, 409);
    } else return reply({ error: 'Invalid action.' }, 400);
    return reply({ saved: true });
  } catch {
    return reply({ error: 'Could not save or load the delivery note. Please try again.' }, 503);
  }
}
