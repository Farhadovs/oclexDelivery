export const legacyReference = /^OCX-\d{4}$/;
export const privateReference = /^OCX-[A-F0-9]{20}$/;

export const statuses = ['Booking received', 'Driver assigned', 'Collected', 'Out for delivery', 'Delivered'];

export function reply(body, status = 200) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
}

export async function recordPaidBooking(db, session) {
  const token = session.metadata?.tracking_token;
  const reference = session.metadata?.booking_ref;
  if (session.mode !== 'payment' || session.payment_status !== 'paid' ||
      !(legacyReference.test(reference || '') || privateReference.test(reference || '')) || !/^[0-9a-f-]{36}$/.test(token || '')) return null;
  if (!/^cs_(test|live)_[A-Za-z0-9]+$/.test(session.id || '')) return null;
  await db.prepare('CREATE TABLE IF NOT EXISTS delivery_sessions (token TEXT PRIMARY KEY, session_id TEXT NOT NULL)').run();
  await db.batch([
    db.prepare('INSERT INTO deliveries (token, reference, status, updated_at) VALUES (?, ?, 0, ?) ON CONFLICT(token) DO NOTHING')
    .bind(token, reference, new Date().toISOString()),
    db.prepare('INSERT INTO delivery_sessions (token, session_id) VALUES (?, ?) ON CONFLICT(token) DO NOTHING').bind(token, session.id)
  ]);
  return token;
}

export async function etaTableExists(db) {
  return Boolean(await db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'delivery_eta'").first());
}
