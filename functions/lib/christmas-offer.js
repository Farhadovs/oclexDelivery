const offerStart = Date.UTC(2026, 11, 1);
const offerEnd = Date.UTC(2026, 11, 25);
const checkoutLifetime = 31 * 60;
const districts = new Set([
  'Bolton', 'Bury', 'Manchester', 'Oldham', 'Rochdale',
  'Salford', 'Stockport', 'Tameside', 'Trafford', 'Wigan'
]);

export class OfferError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

function mobileNumber(value) {
  const digits = String(value || '').replace(/[^0-9]/g, '').replace(/^(?:0044|44|0)/, '');
  return /^7[0-9]{9}$/.test(digits) ? digits : '';
}

async function checkCollection(pickup) {
  const postcode = pickup.match(/\b[A-Z]{1,2}\d[A-Z\d]?\s?\d[A-Z]{2}\b/i)?.[0];
  if (!postcode) throw new OfferError('Enter the full collection postcode to use XMAS10.');
  const districtResponse = await fetch('https://api.postcodes.io/postcodes/' + encodeURIComponent(postcode.replace(/\s/g, '')), {
    signal: AbortSignal.timeout(5000)
  });
  if (districtResponse.status !== 404 && !districtResponse.ok) {
    throw new OfferError('Could not check the Christmas offer. Try again or remove the code to continue.', 503);
  }
  const district = districtResponse.ok ? (await districtResponse.json()).result?.admin_district : null;
  if (!districts.has(district)) throw new OfferError('XMAS10 is available for collections in Greater Manchester.');
}

async function checkBookingHistory(key, mobile) {
  const query = new URLSearchParams({ status: 'complete', limit: '100' });
  for (let page = 0; page < 10; page++) {
    const response = await fetch('https://api.stripe.com/v1/checkout/sessions?' + query, {
      headers: { Authorization: 'Bearer ' + key },
      signal: AbortSignal.timeout(8000)
    });
    const entries = response.ok ? await response.json() : null;
    if (!Array.isArray(entries?.data)) break;
    if (entries.data.some(session => session.metadata?.booking_ref?.startsWith('OCX-') &&
        mobileNumber(session.metadata.customer_contact) === mobile)) {
      throw new OfferError('XMAS10 is for your first booking. You can remove the code to continue.');
    }
    if (!entries.has_more) return;
    const cursor = entries.data.at(-1)?.id;
    if (!cursor) break;
    query.set('starting_after', cursor);
  }
  throw new OfferError('Could not verify the Christmas offer. Try again or remove the code to continue.', 503);
}

export async function reserveChristmasOffer(env, code, { pickup, vehicleName, customerContact, amountPence, ref }) {
  const now = Date.now();
  if (code !== 'XMAS10' || now < offerStart || now >= offerEnd) {
    throw new OfferError('This offer code is unavailable. Remove it to continue.');
  }
  if (!['Car', 'Small Van'].includes(vehicleName)) {
    throw new OfferError('XMAS10 is available for car and small-van bookings.');
  }
  const mobile = mobileNumber(customerContact);
  if (!mobile) throw new OfferError('Enter a valid UK mobile number to use XMAS10.');
  if (!env.TRACKING_DB) throw new OfferError('The Christmas offer is temporarily unavailable.', 503);

  await checkCollection(pickup);
  await checkBookingHistory(env.STRIPE_SECRET_KEY, mobile);

  // Hold one discounted Checkout session per mobile number while the customer can pay it.
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(mobile));
  const customer = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
  const db = env.TRACKING_DB;
  const expiresAt = Math.floor(Date.now() / 1000) + checkoutLifetime;
  await db.prepare('CREATE TABLE IF NOT EXISTS christmas_checkout (customer TEXT PRIMARY KEY, booking_ref TEXT NOT NULL, expires INTEGER NOT NULL)').run();
  const record = await db.prepare('INSERT INTO christmas_checkout (customer, booking_ref, expires) VALUES (?, ?, ?) ON CONFLICT(customer) DO UPDATE SET booking_ref = excluded.booking_ref, expires = excluded.expires WHERE christmas_checkout.expires < ? RETURNING booking_ref')
    .bind(customer, ref, expiresAt, Math.floor(now / 1000) - 90).first();
  if (!record) throw new OfferError('A discounted checkout is already open for this number. Use that checkout or remove the code to continue.', 409);

  return {
    discount: Math.min(3000, Math.round(amountPence / 10)),
    expiresAt,
    release: () => db.prepare('DELETE FROM christmas_checkout WHERE customer = ? AND booking_ref = ?').bind(customer, ref).run()
  };
}
