import { sendBookingAlerts } from '../lib/booking-alerts.js';
import { recordPaidBooking, reply } from '../lib/tracking.js';

export async function onRequestPost({ request, env }) {
  if (!env.TRACKING_DB || !env.TRACKING_WEBHOOK_SECRET) return reply({ error: 'Tracking webhook is unavailable.' }, 503);
  const raw = await request.text();
  const parts = (request.headers.get('Stripe-Signature') || '').split(',').map(part => part.trim());
  const timestamp = parts.find(part => part.startsWith('t='))?.slice(2);
  if (!/^\d+$/.test(timestamp || '') || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) {
    return reply({ error: 'Invalid signature timestamp.' }, 400);
  }
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', encoder.encode(env.TRACKING_WEBHOOK_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  const signed = encoder.encode(timestamp + '.' + raw);
  let verified = false;
  for (const part of parts) {
    const signature = /^v1=([a-f0-9]{64})$/i.exec(part)?.[1];
    if (!signature) continue;
    const bytes = Uint8Array.from(signature.match(/../g), hex => parseInt(hex, 16));
    if (await crypto.subtle.verify('HMAC', key, bytes, signed)) {
      verified = true;
      break;
    }
  }
  if (!verified) return reply({ error: 'Invalid signature.' }, 400);
  try {
    const event = JSON.parse(raw);
    if (['checkout.session.completed', 'checkout.session.async_payment_succeeded'].includes(event.type)) {
      const token = await recordPaidBooking(env.TRACKING_DB, event.data.object);
      if (token) await sendBookingAlerts(env, event.data.object, token);
    }
    return reply({ received: true });
  } catch {
    return reply({ error: 'Could not process booking event.' }, 500);
  }
}
