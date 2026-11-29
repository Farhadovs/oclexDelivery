export const statuses = ['Booking received', 'Driver assigned', 'Collected', 'Out for delivery', 'Delivered'];

export function reply(body, status = 200) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
}

export async function recordPaidBooking(db, session) {
  const token = session.metadata?.tracking_token;
  const reference = session.metadata?.booking_ref;
  if (session.mode !== 'payment' || session.payment_status !== 'paid' ||
      !/^OCX-\d{4}$/.test(reference || '') || !/^[0-9a-f-]{36}$/.test(token || '')) return null;
  await db.prepare('INSERT INTO deliveries (token, reference, status, updated_at) VALUES (?, ?, 0, ?) ON CONFLICT(token) DO NOTHING')
    .bind(token, reference, new Date().toISOString()).run();
  return token;
}
