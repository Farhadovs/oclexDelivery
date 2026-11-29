import { reply, statuses } from '../lib/tracking.js';

export async function onRequestPost({ request, env }) {
  if (!env.TRACKING_DB || !env.TRACKING_ADMIN_KEY) return reply({ error: 'Tracking admin is unavailable.' }, 503);
  const supplied = request.headers.get('Authorization') || '';
  const encoder = new TextEncoder();
  const digest = (value) => crypto.subtle.digest('SHA-256', encoder.encode(value));
  const [actual, expected] = await Promise.all([digest(supplied), digest('Bearer ' + env.TRACKING_ADMIN_KEY)]);
  if (!crypto.subtle.timingSafeEqual(actual, expected)) return reply({ error: 'Incorrect admin key.' }, 401);
  const body = await request.json().catch(() => null);
  try {
    if (body?.action === 'list') {
      const reference = typeof body.reference === 'string' ? body.reference.trim().toUpperCase().slice(0, 32) : '';
      const stage = Number.isInteger(body.stage) && statuses[body.stage] ? body.stage : null;
      const page = Number.isSafeInteger(body.page) && body.page >= 0 && body.page <= 1000000 ? body.page : 0;
      const size = 25;
      const where = 'WHERE (? IS NULL OR status = ?) AND instr(reference, ?) > 0';
      const db = env.TRACKING_DB;
      const [aggregate, matching, jobs] = await db.batch([
        db.prepare('SELECT status, COUNT(*) AS count FROM deliveries GROUP BY status'),
        db.prepare('SELECT COUNT(*) AS count FROM deliveries ' + where).bind(stage, stage, reference),
        db.prepare('SELECT token, reference, status, updated_at FROM deliveries ' + where +
          ' ORDER BY updated_at DESC, token DESC LIMIT ? OFFSET ?').bind(stage, stage, reference, size, page * size)
      ]);
      const counts = statuses.map((_, index) => aggregate.results.find(row => row.status === index)?.count ?? 0);
      return reply({ deliveries: jobs.results, counts, matching: matching.results[0].count, page, size });
    }
    if (body?.action === 'details') {
      if (typeof body.token !== 'string' || !/^[0-9a-f-]{36}$/.test(body.token)) return reply({ error: 'Invalid delivery.' }, 400);
      if (!env.STRIPE_SECRET_KEY) return reply({ error: 'Booking details are temporarily unavailable.' }, 503);
      const table = await env.TRACKING_DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'delivery_sessions'").first();
      const row = table && await env.TRACKING_DB.prepare('SELECT session_id FROM delivery_sessions WHERE token = ?').bind(body.token).first();
      if (!row) return reply({ error: 'This delivery has no linked payment details.' }, 404);
      const response = await fetch('https://api.stripe.com/v1/checkout/sessions/' + encodeURIComponent(row.session_id), {
        headers: { Authorization: 'Bearer ' + env.STRIPE_SECRET_KEY }
      });
      if (!response.ok) return reply({ error: 'Could not load booking details from Stripe.' }, 502);
      const session = await response.json();
      if (session.payment_status !== 'paid' || session.metadata?.tracking_token !== body.token) {
        return reply({ error: 'Payment details could not be verified.' }, 409);
      }
      const m = session.metadata;
      return reply({ details: {
        'Customer': m.customer_name, 'Collection contact': m.customer_contact,
        'Delivery phone': m.delivery_contact_phone, 'Collection address': m.pickup_address,
        'Delivery address': m.dropoff_address, 'Collection time': m.collection_time,
        'Vehicle': m.vehicle, 'Service': m.urgency, 'Parcel': m.parcel_details,
        'Notes': m.notes, 'Amount paid': Number.isInteger(session.amount_total)
          ? new Intl.NumberFormat('en-GB', { style: 'currency', currency: session.currency }).format(session.amount_total / 100) : ''
      } });
    }
    if (body?.action !== 'update' || typeof body.token !== 'string' ||
        !Number.isInteger(body.stage) || !statuses[body.stage] ||
        !Number.isInteger(body.previousStage)) return reply({ error: 'Invalid update.' }, 400);
    const result = await env.TRACKING_DB.prepare('UPDATE deliveries SET status = ?, updated_at = ? WHERE token = ? AND status = ?')
      .bind(body.stage, new Date().toISOString(), body.token, body.previousStage).run();
    return result.meta.changes === 1 ? reply({ saved: true }) : reply({ error: 'This delivery changed. Reload the list and try again.' }, 409);
  } catch {
    return reply({ error: 'Could not access deliveries.' }, 503);
  }
}
