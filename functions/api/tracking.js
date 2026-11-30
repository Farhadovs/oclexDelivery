import { getStopProgress } from '../lib/stop-progress.js';
import { legacyReference, privateReference, etaTableExists, recordPaidBooking, reply, statuses } from '../lib/tracking.js';

function phoneDigits(value) {
  if (typeof value !== 'string' || !/^[+0-9 ()-]{7,40}$/.test(value)) return '';
  let digits = value.replace(/\D/g, '').replace(/^00/, '');
  if (/^44\d{10}$/.test(digits)) digits = digits.slice(2);
  if (/^0\d{10}$/.test(digits)) digits = digits.slice(1);
  return /^\d{10,15}$/.test(digits) ? digits : '';
}

async function findBooking(request, env, body) {
  const reference = typeof body.reference === 'string' ? body.reference.trim().toUpperCase() : '';
  const db = env.TRACKING_DB;
  const noMatch = () => reply({ error: 'We couldn’t match those details. Check your booking reference or contact dispatch.' }, 404);
  if (privateReference.test(reference)) {
    const { results } = await db.prepare('SELECT token FROM deliveries WHERE reference = ? LIMIT 2').bind(reference).all();
    return results.length === 1 ? deliveryStatus(db, results[0].token) : noMatch();
  }
  const phone = phoneDigits(body.phone);
  if (!legacyReference.test(reference) || !phone) return reply({ error: 'Enter your OCX booking reference and the mobile number on the booking.' }, 400);
  if (!env.STRIPE_SECRET_KEY) return reply({ error: 'Tracking is temporarily unavailable.' }, 503);
  const now = Math.floor(Date.now() / 1000);
  const period = Math.floor(now / 900);
  const bucket = period + ':' + (request.headers.get('CF-Connecting-IP') || 'unknown');
  await db.prepare('CREATE TABLE IF NOT EXISTS tracking_lookup_limits (bucket TEXT PRIMARY KEY, attempts INTEGER NOT NULL, expires INTEGER NOT NULL)').run();
  await db.prepare('DELETE FROM tracking_lookup_limits WHERE expires <= ?').bind(now).run();
  const limit = await db.prepare('INSERT INTO tracking_lookup_limits VALUES (?, 1, ?) ON CONFLICT(bucket) DO UPDATE SET attempts = attempts + 1 RETURNING attempts')
    .bind(bucket, (period + 1) * 900).first();
  if (limit.attempts > 10) return reply({ error: 'Too many attempts. Try again in 15 minutes or use your private tracking link.' }, 429);

  const table = await db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'delivery_sessions'").first();
  const candidates = table ? (await db.prepare('SELECT d.token, s.session_id FROM deliveries d JOIN delivery_sessions s ON s.token = d.token WHERE d.reference = ? LIMIT 11')
    .bind(reference).all()).results : [];
  if (!candidates.length || candidates.length > 10) return noMatch();
  const verified = await Promise.all(candidates.map(async ({ token, session_id }) => {
    const res = await fetch('https://api.stripe.com/v1/checkout/sessions/' + encodeURIComponent(session_id), {
      headers: { Authorization: 'Bearer ' + env.STRIPE_SECRET_KEY }
    });
    if (!res.ok) {
      if (res.status === 404) return null;
      throw new Error('Stripe lookup unavailable.');
    }
    const session = await res.json();
    const meta = session.metadata;
    return session.payment_status === 'paid' && meta?.tracking_token === token &&
      [meta.customer_contact, meta.delivery_contact_phone].some(value => phoneDigits(value) === phone) ? token : null;
  }));
  const matches = verified.filter(Boolean);
  return matches.length === 1 ? deliveryStatus(db, matches[0]) : noMatch();
}

async function deliveryStatus(db, token) {
  const row = await db.prepare('SELECT reference, status, updated_at FROM deliveries WHERE token = ?').bind(token).first();
  if (!row) return reply({ error: 'Delivery not found. Check your tracking link or contact dispatch.' }, 404);
  const eta = row.status !== 4 && await etaTableExists(db)
    ? await db.prepare('SELECT starts, ends, updated_at FROM delivery_eta WHERE token = ?').bind(token).first() : null;
  const stops = await getStopProgress(db, token, row.status);
  return reply({ stops, eta: eta ?? null, reference: row.reference, stage: row.status, status: statuses[row.status], updatedAt: row.updated_at });
}

export async function onRequestPost({ request, env }) {
  if (!env.TRACKING_DB) return reply({ error: 'Tracking is temporarily unavailable.' }, 503);
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== 'object') return reply({ error: 'Invalid request.' }, 400);
  try {
    if (typeof body.sessionId === 'string' && /^cs_(test|live)_[A-Za-z0-9]+$/.test(body.sessionId)) {
      if (!env.STRIPE_SECRET_KEY) return reply({ error: 'Tracking is temporarily unavailable.' }, 503);
      const res = await fetch('https://api.stripe.com/v1/checkout/sessions/' + body.sessionId, {
        headers: { Authorization: 'Bearer ' + env.STRIPE_SECRET_KEY }
      });
      if (!res.ok) return reply({ error: 'Could not verify payment.' }, res.status === 404 ? 404 : 502);
      const token = await recordPaidBooking(env.TRACKING_DB, await res.json());
      return token ? reply({ token }) : reply({ error: 'Tracking is not available for this payment yet.' }, 404);
    }
    if (body.action === 'lookup') return await findBooking(request, env, body);
    if (typeof body.token !== 'string' || !/^[0-9a-f-]{36}$/.test(body.token)) {
      return reply({ error: 'Open the private tracking link from your booking confirmation.' }, 400);
    }
    return await deliveryStatus(env.TRACKING_DB, body.token);
  } catch {
    return reply({ error: 'Tracking is temporarily unavailable.' }, 503);
  }
}
