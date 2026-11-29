import { etaTableExists, recordPaidBooking, reply, statuses } from '../lib/tracking.js';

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
    if (typeof body.token !== 'string' || !/^[0-9a-f-]{36}$/.test(body.token)) {
      return reply({ error: 'Open the private tracking link from your booking confirmation.' }, 400);
    }
    const row = await env.TRACKING_DB.prepare('SELECT reference, status, updated_at FROM deliveries WHERE token = ?')
      .bind(body.token).first();
    if (!row) return reply({ error: 'Delivery not found. Check your tracking link or contact dispatch.' }, 404);
    const eta = row.status !== 4 && await etaTableExists(env.TRACKING_DB)
      ? await env.TRACKING_DB.prepare('SELECT starts, ends, updated_at FROM delivery_eta WHERE token = ?').bind(body.token).first() : null;
    return reply({ eta: eta ?? null, reference: row.reference, stage: row.status, status: statuses[row.status], updatedAt: row.updated_at });
  } catch {
    return reply({ error: 'Tracking is temporarily unavailable.' }, 503);
  }
}
