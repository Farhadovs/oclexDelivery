const dispatchUrl = 'https://oclex.co.uk/tracking-admin';

function shortText(value) {
  return String(value || 'Not provided').replace(/\s+/g, ' ').trim().slice(0, 160);
}

async function deliverOnce(db, token, channel, send) {
  const now = Date.now();
  const lease = now + 60000;
  const claim = await db.prepare(
    'INSERT INTO booking_alerts (token, channel, lease_until, sent) VALUES (?, ?, ?, 0) ON CONFLICT(token, channel) DO UPDATE SET lease_until = excluded.lease_until WHERE sent = 0 AND lease_until <= ? RETURNING token'
  ).bind(token, channel, lease, now).first();
  if (!claim) {
    const row = await db.prepare('SELECT sent FROM booking_alerts WHERE token = ? AND channel = ?').bind(token, channel).first();
    if (!row?.sent) throw new Error('Booking alert is already being sent.');
    return;
  }
  try {
    const response = await send();
    if (!response.ok) throw new Error('Booking alert provider rejected the message.');
  } catch (error) {
    await db.prepare('UPDATE booking_alerts SET lease_until = 0 WHERE token = ? AND channel = ? AND lease_until = ?')
      .bind(token, channel, lease).run();
    throw error;
  }
  await db.prepare('UPDATE booking_alerts SET sent = 1 WHERE token = ? AND channel = ? AND lease_until = ?')
    .bind(token, channel, lease).run();
}

export async function sendBookingAlerts(env, session, token) {
  const emailEnabled = Boolean(env.RESEND_API_KEY && env.BOOKING_ALERT_FROM);
  const whatsappEnabled = Boolean(env.WHATSAPP_ACCESS_TOKEN && env.WHATSAPP_PHONE_NUMBER_ID &&
    env.WHATSAPP_BOOKING_TEMPLATE && /^v\d+\.\d+$/.test(env.WHATSAPP_GRAPH_API_VERSION || ''));
  if (!emailEnabled && !whatsappEnabled) return;

  const db = env.TRACKING_DB;
  await db.prepare('CREATE TABLE IF NOT EXISTS booking_alerts (token TEXT NOT NULL, channel TEXT NOT NULL, lease_until INTEGER NOT NULL, sent INTEGER NOT NULL, PRIMARY KEY (token, channel))').run();
  const m = session.metadata;
  const reference = shortText(m.booking_ref);
  const vehicle = shortText(m.vehicle);
  const collection = shortText(m.collection_time);
  const amount = Number.isSafeInteger(session.amount_total) && session.currency === 'gbp'
    ? '£' + (session.amount_total / 100).toFixed(2) : 'See Dispatch';
  const alerts = [];
  if (emailEnabled) {
    alerts.push(deliverOnce(db, token, 'email', () => fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + env.RESEND_API_KEY,
        'Content-Type': 'application/json',
        'Idempotency-Key': 'oclex/paid-booking/' + token
      },
      body: JSON.stringify({
        from: env.BOOKING_ALERT_FROM, to: ['courier@oclex.co.uk'],
        subject: 'Paid OCLEX booking ' + reference,
        text: ['Booking: ' + reference, 'Vehicle: ' + vehicle, 'Collection time: ' + collection,
          'Amount paid: ' + amount, '', 'Open Dispatch for the full booking: ' + dispatchUrl].join('\n')
      }),
      signal: AbortSignal.timeout(8000)
    })));
  }
  if (whatsappEnabled) {
    const to = env.WHATSAPP_DISPATCH_TO || '447940000420';
    alerts.push(deliverOnce(db, token, 'whatsapp', () => fetch(
      'https://graph.facebook.com/' + env.WHATSAPP_GRAPH_API_VERSION + '/' + encodeURIComponent(env.WHATSAPP_PHONE_NUMBER_ID) + '/messages', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + env.WHATSAPP_ACCESS_TOKEN, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messaging_product: 'whatsapp', to, type: 'template', template: {
            name: env.WHATSAPP_BOOKING_TEMPLATE,
            language: { code: env.WHATSAPP_TEMPLATE_LANGUAGE || 'en_GB' },
            components: [{ type: 'body', parameters: [reference, vehicle, collection, amount].map(text => ({ type: 'text', text })) }]
          }
        }),
        signal: AbortSignal.timeout(8000)
      }
    )));
  }
  const results = await Promise.allSettled(alerts);
  if (results.some(result => result.status === 'rejected')) throw new Error('A booking alert could not be sent.');
}
