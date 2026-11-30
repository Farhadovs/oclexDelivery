import { getStopProgress, completeNextStop } from '../lib/stop-progress.js';
import { sendZohoMail, zohoConfigured } from '../lib/zoho-mail.js';
import { currentSession, sameOrigin } from '../lib/dispatch-auth.js';
import { etaTableExists, reply, statuses } from '../lib/tracking.js';

export async function onRequestPost({ request, env }) {
  if (!env.TRACKING_DB) return reply({ error: 'Tracking admin is unavailable.' }, 503);
  if (!sameOrigin(request)) return reply({ error: 'Invalid request origin.' }, 403);
  let session;
  try {
    session = await currentSession(request, env.TRACKING_DB);
    if (!session) return reply({ error: 'Please sign in.' }, 401);
    if (session.role === 'driver') return reply({ error: 'Dispatch staff access required.' }, 403);
  } catch {
    return reply({ error: 'Dispatch sign-in is unavailable.' }, 503);
  }
  const body = await request.json().catch(() => null);
  try {
    if (body?.action === 'test-email') {
      if (session.role !== 'owner') return reply({ error: 'Owner access required.' }, 403);
      if (!zohoConfigured(env)) return reply({ sent: false, error: 'Zoho Mail credentials are not configured.' });
      try {
        await sendZohoMail(env, { to: 'courier@oclex.co.uk', subject: 'OCLEX email connection test',
          text: 'Your website can now send dispatch alerts through Zoho Mail.' });
        return reply({ sent: true });
      } catch (error) {
        return reply({ sent: false, error: typeof error?.message === 'string' &&
          (error.message.startsWith('Zoho ') || error.message.startsWith('The authorized Zoho'))
          ? error.message : 'Could not connect to Zoho Mail.' });
      }
    }
    if (body?.action === 'list') {
      const reference = typeof body.reference === 'string' ? body.reference.trim().toUpperCase().slice(0, 32) : '';
      const stage = Number.isInteger(body.stage) && statuses[body.stage] ? body.stage : null;
      const page = Number.isSafeInteger(body.page) && body.page >= 0 && body.page <= 1000000 ? body.page : 0;
      const size = 25;
      const where = 'WHERE (? IS NULL OR status = ?) AND instr(reference, ?) > 0';
      const db = env.TRACKING_DB;
      const etaFields = await etaTableExists(db)
        ? ', (SELECT starts FROM delivery_eta WHERE token = deliveries.token) AS eta_start, (SELECT ends FROM delivery_eta WHERE token = deliveries.token) AS eta_end' : '';
      const [aggregate, matching, jobs] = await db.batch([
        db.prepare('SELECT status, COUNT(*) AS count FROM deliveries GROUP BY status'),
        db.prepare('SELECT COUNT(*) AS count FROM deliveries ' + where).bind(stage, stage, reference),
        db.prepare('SELECT token, reference, status, updated_at' + etaFields + ' FROM deliveries ' + where +
          ' ORDER BY updated_at DESC, token DESC LIMIT ? OFFSET ?').bind(stage, stage, reference, size, page * size)
      ]);
      const counts = statuses.map((_, index) => aggregate.results.find(row => row.status === index)?.count ?? 0);
      return reply({ deliveries: jobs.results, counts, matching: matching.results[0].count, page, size });
    }
    if (body?.action === 'eta') {
      const { token, start, end } = body;
      if (typeof token !== 'string' || !/^[0-9a-f-]{36}$/.test(token)) return reply({ error: 'Invalid delivery.' }, 400);
      const clear = start === '' && end === '';
      const valid = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value) &&
        Number.isFinite(Date.parse(value + 'Z')) && new Date(value + 'Z').toISOString().slice(0, 16) === value;
      if (!clear && (!valid(start) || !valid(end) || end <= start)) {
        return reply({ error: 'Enter a valid start and a later end time in UK time.' }, 400);
      }
      const db = env.TRACKING_DB;
      await db.prepare('CREATE TABLE IF NOT EXISTS delivery_eta (token TEXT PRIMARY KEY, starts TEXT NOT NULL, ends TEXT NOT NULL, updated_at TEXT NOT NULL)').run();
      const job = await db.prepare('SELECT status FROM deliveries WHERE token = ?').bind(token).first();
      if (!job || job.status === 4) return reply({ error: 'ETA can only be updated for an active booking.' }, 409);
      if (clear) {
        await db.prepare('DELETE FROM delivery_eta WHERE token = ?').bind(token).run();
      } else {
        await db.prepare('INSERT INTO delivery_eta VALUES (?, ?, ?, ?) ON CONFLICT(token) DO UPDATE SET starts = excluded.starts, ends = excluded.ends, updated_at = excluded.updated_at')
          .bind(token, start, end, new Date().toISOString()).run();
      }
      return reply({ saved: true });
    }
    if (body?.action === 'complete-stop') {
      if (typeof body.token !== 'string' || !/^[0-9a-f-]{36}$/.test(body.token) ||
          !Number.isSafeInteger(body.completed) || body.completed < 0) return reply({ error: 'Invalid stop update.' }, 400);
      const db = env.TRACKING_DB;
      const job = await db.prepare('SELECT status FROM deliveries WHERE token = ?').bind(body.token).first();
      if (!job) return reply({ error: 'Booking not found.' }, 404);
      const progress = await getStopProgress(db, body.token, job.status);
      if (!await completeNextStop(db, body.token, body.completed, progress)) {
        return reply({ error: 'Stop progress changed. Refresh the booking before trying again.' }, 409);
      }
      return reply({ saved: true });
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
      let itinerary = '';
      if (Number(m.extra_stop_count) > 0) {
        const route = await env.TRACKING_DB.prepare('SELECT stops FROM booking_itineraries WHERE token = ?').bind(body.token).first();
        if (!route) return reply({ error: 'The stop list could not be loaded.' }, 503);
        const labels = { collection: 'Collect', delivery: 'Deliver', both: 'Collect and deliver' };
        itinerary = JSON.parse(route.stops).map((stop, index) =>
          (index + 1) + '. ' + labels[stop.type] + ': ' + stop.address + (stop.notes ? ' · ' + stop.notes : '')).join('\n');
      }
      const job = await env.TRACKING_DB.prepare('SELECT status FROM deliveries WHERE token = ?').bind(body.token).first();
      const progress = job ? await getStopProgress(env.TRACKING_DB, body.token, job.status, true) : null;
      if (progress) {
        progress.steps[0].address = m.pickup_address;
        progress.steps.at(-1).address = m.dropoff_address;
      }
      return reply({ progress, details: {
        'Customer': m.customer_name, 'Collection contact': m.customer_contact,
        'Delivery phone': m.delivery_contact_phone, 'Collection address': m.pickup_address,
        'Extra stops in route order': itinerary, 'Final delivery address': m.dropoff_address, 'Collection time': m.collection_time,
        'Vehicle': m.vehicle, 'Service': m.urgency, 'Parcel': m.parcel_details,
        'Notes': m.notes, 'Amount paid': Number.isInteger(session.amount_total)
          ? new Intl.NumberFormat('en-GB', { style: 'currency', currency: session.currency }).format(session.amount_total / 100) : ''
      } });
    }
    if (body?.action !== 'update' || typeof body.token !== 'string' ||
        !Number.isInteger(body.stage) || !statuses[body.stage] ||
        !Number.isInteger(body.previousStage)) return reply({ error: 'Invalid update.' }, 400);
    if (body.stage === 4 && body.previousStage !== 4 && await getStopProgress(env.TRACKING_DB, body.token, body.previousStage)) {
      return reply({ error: 'Mark off each stop in route order. Completing the final delivery marks the job Delivered.' }, 409);
    }
    if (body.previousStage === 4 && body.stage !== 4) {
      const progress = await getStopProgress(env.TRACKING_DB, body.token, 4);
      if (progress) return reply({ error: 'A completed multi-stop booking cannot be reopened here.' }, 409);
    }
    const result = await env.TRACKING_DB.prepare('UPDATE deliveries SET status = ?, updated_at = ? WHERE token = ? AND status = ?')
      .bind(body.stage, new Date().toISOString(), body.token, body.previousStage).run();
    return result.meta.changes === 1 ? reply({ saved: true }) : reply({ error: 'This delivery changed. Reload the list and try again.' }, 409);
  } catch {
    return reply({ error: 'Could not access deliveries.' }, 503);
  }
}
