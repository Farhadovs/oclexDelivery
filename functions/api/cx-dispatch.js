import { currentSession, sameOrigin } from '../lib/dispatch-auth.js';
import { dispatchLegs, RouteError } from '../lib/route-mileage.js';
import { reply } from '../lib/tracking.js';

const day = 86400000;
const minute = 60000;
const outcomes = new Set(['Drafted', 'Sent', 'Won', 'Lost', 'Skipped']);
const postcodeDistrict = /^[A-Z]{1,2}\d[A-Z\d]?$/i;

function location(value) {
  return typeof value === 'string' && value.length <= 180 ? value.trim() : '';
}

function number(value, min, max) {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
}

function shiftSettings(input) {
  const { readyAt, unload, range, emptyLimit, late, minimum, maximum, rate } = input || {};
  const base = location(input?.base);
  const from = location(input?.from);
  if (!base || !from || !number(readyAt, Date.now() - day, Date.now() + 7 * day) ||
      !number(unload, 0, 120) || !number(range, 1, 500) || !number(emptyLimit, 0, 300) ||
      !number(late, 0, 120) || !number(minimum, 1, 5000) || !number(maximum, minimum, 5000) ||
      !number(rate, 0.1, 25)) return null;
  return { base, from, readyAt, unload, range, emptyLimit, late, minimum, maximum, rate };
}

function routeLeg(from, to, departure) {
  return { from: from + ', United Kingdom', to: to + ', United Kingdom', departure };
}

export function assessQuote(settings, load, legs, departure) {
  const [toPickup, carrying, baseToPickup, baseToDelivery] = legs;
  const pickupEta = departure + toPickup.minutes * minute;
  const collectionAt = Math.max(pickupEta, load.opensAt ?? pickupEta);
  const lateMinutes = load.closesAt === null ? 0 : Math.max(0, Math.ceil((pickupEta - load.closesAt) / minute));
  const farthest = Math.max(baseToPickup.miles, baseToDelivery.miles);
  const recommended = Math.round(carrying.miles * settings.rate);
  const quote = Math.round(Math.max(settings.minimum, Math.min(settings.maximum, recommended)) * 100) / 100;
  const issues = [];
  if (toPickup.miles > settings.emptyLimit) issues.push('Pickup is beyond your empty-mile limit.');
  if (farthest > settings.range) issues.push('The route is outside your working radius.');
  if (lateMinutes > (load.strict ? 0 : settings.late)) issues.push('Pickup is later than your allowed window.');
  return {
    pickupEta, collectionAt, lateMinutes, quote: issues.length ? null : quote,
    emptyMiles: toPickup.miles, driveMinutes: toPickup.minutes, loadedMiles: carrying.miles,
    loadedMinutes: carrying.minutes, farthest, issues,
    limited: recommended < settings.minimum || recommended > settings.maximum,
    approximate: [settings.from, settings.base, load.pickup, load.delivery].some(value => postcodeDistrict.test(value))
  };
}

async function readState(db, username) {
  const [shift, log] = await db.batch([
    db.prepare('SELECT settings, active FROM cx_shifts WHERE username = ?').bind(username),
    db.prepare('SELECT id, pickup, delivery, amount, eta, status, created_at FROM cx_quotes WHERE username = ? ORDER BY created_at DESC, id DESC LIMIT 20').bind(username)
  ]);
  const row = shift.results[0];
  return { settings: row ? JSON.parse(row.settings) : null, active: Boolean(row?.active), quotes: log.results };
}

export async function onRequestPost({ request, env }) {
  if (!sameOrigin(request)) return reply({ error: 'Invalid request origin.' }, 403);
  const db = env.TRACKING_DB;
  if (!db) return reply({ error: 'CX Dispatch is unavailable.' }, 503);

  try {
    const user = await currentSession(request, db);
    if (!user) return reply({ error: 'Sign in to Dispatch to continue.' }, 401);
    if (user.role === 'driver') return reply({ error: 'Dispatch staff access required.' }, 403);
    const raw = await request.text();
    if (raw.length > 8000) return reply({ error: 'The request is too large.' }, 413);
    const body = JSON.parse(raw);
    const { username } = user;

    await db.batch([
      db.prepare('CREATE TABLE IF NOT EXISTS cx_shifts (username TEXT PRIMARY KEY, settings TEXT NOT NULL, active INTEGER NOT NULL)'),
      db.prepare('CREATE TABLE IF NOT EXISTS cx_quotes (id TEXT PRIMARY KEY, username TEXT NOT NULL, pickup TEXT NOT NULL, delivery TEXT NOT NULL, amount REAL, eta INTEGER NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL)'),
      db.prepare('CREATE INDEX IF NOT EXISTS cx_quotes_recent ON cx_quotes (username, created_at DESC)')
    ]);
    if (body?.action === 'state') return reply(await readState(db, username));

    if (body?.action === 'start' || body?.action === 'save') {
      const settings = shiftSettings(body.settings);
      if (!settings) return reply({ error: 'Check your shift details, pickup limits and quote range.' }, 400);
      await db.prepare('INSERT INTO cx_shifts VALUES (?, ?, ?) ON CONFLICT(username) DO UPDATE SET settings = excluded.settings, active = MAX(active, excluded.active)')
        .bind(username, JSON.stringify(settings), body.action === 'start' ? 1 : 0).run();
      return reply(await readState(db, username));
    }
    if (body?.action === 'pause') {
      await db.prepare('UPDATE cx_shifts SET active = 0 WHERE username = ?').bind(username).run();
      return reply(await readState(db, username));
    }
    if (body?.action === 'outcome') {
      if (!outcomes.has(body.status) || typeof body.id !== 'string' || !/^[a-f0-9-]{36}$/.test(body.id)) {
        return reply({ error: 'Choose a valid quote and outcome.' }, 400);
      }
      const result = await db.prepare('UPDATE cx_quotes SET status = ? WHERE id = ? AND username = ? AND amount IS NOT NULL')
        .bind(body.status, body.id, username).run();
      if (!result.meta.changes) return reply({ error: 'This draft quote is unavailable.' }, 404);
      return reply(await readState(db, username));
    }
    if (body?.action !== 'check') return reply({ error: 'Unknown action.' }, 400);
    const shift = await db.prepare('SELECT settings, active FROM cx_shifts WHERE username = ?').bind(username).first();
    if (!shift?.active) return reply({ error: 'Start your shift before checking a load.' }, 409);
    const settings = shiftSettings(JSON.parse(shift.settings));
    if (!settings) return reply({ error: 'Update and save your next drop-off before checking a load.' }, 409);
    const pickup = location(body.pickup);
    const delivery = location(body.delivery);
    const opensAt = body.opensAt ?? null;
    const closesAt = body.closesAt ?? null;
    if (!pickup || !delivery ||
        [opensAt, closesAt].some(value => value !== null && !number(value, Date.now() - day, Date.now() + 7 * day)) ||
        (opensAt !== null && closesAt !== null && closesAt < opensAt)) {
      return reply({ error: 'Enter valid pickup and delivery details and a valid collection window.' }, 400);
    }
    const departure = Math.max(Date.now(), settings.readyAt + settings.unload * minute);
    const legs = await dispatchLegs(request, env, [
      routeLeg(settings.from, pickup, departure), routeLeg(pickup, delivery),
      routeLeg(settings.base, pickup), routeLeg(settings.base, delivery)
    ]);
    const result = assessQuote(settings, { pickup, delivery, opensAt, closesAt, strict: body.strict === true }, legs, departure);
    const id = crypto.randomUUID();
    const saved = await db.prepare("INSERT INTO cx_quotes SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM cx_shifts WHERE username = ? AND active = 1 AND settings = ?)")
      .bind(id, username, pickup, delivery, result.quote, result.collectionAt, result.quote === null ? 'Skipped' : 'Drafted', Date.now(), username, shift.settings).run();
    if (!saved.meta.changes) return reply({ error: 'Your shift changed. Check the load again with the new settings.' }, 409);
    return reply({ result, ...(await readState(db, username)) });
  } catch (error) {
    if (error instanceof RouteError) return reply({ error: error.message }, error.status);
    if (error instanceof SyntaxError) return reply({ error: 'The request could not be read.' }, 400);
    return reply({ error: 'CX Dispatch could not complete the request. Try again.' }, 503);
  }
}
