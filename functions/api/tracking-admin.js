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
      const { results } = await env.TRACKING_DB.prepare('SELECT token, reference, status, updated_at FROM deliveries ORDER BY updated_at DESC LIMIT 100').all();
      return reply({ deliveries: results });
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
