import { OfferError, reserveChristmasOffer } from '../lib/christmas-offer.js';
import { drivingMiles, routeAddresses, RouteError } from '../lib/route-mileage.js';

const rates = new Map([
  ['Car', [3500, 164, 5]], ['Small Van', [4500, 164, 5]], ['SWB Van', [5500, 180]],
  ['LWB Van', [7000, 200]], ['Luton Van', [9500, 230]]
]);

function normalizeStops(value) {
  if (!Array.isArray(value)) return null;
  const stops = [];
  for (const stop of value) {
    if (!['collection', 'delivery', 'both'].includes(stop?.type) ||
        typeof stop.address !== 'string' || !stop.address.trim() || stop.address.length > 300 ||
        typeof stop.notes !== 'string' || stop.notes.length > 250) return null;
    stops.push({ type: stop.type, address: stop.address.trim(), notes: stop.notes.trim() });
  }
  return stops;
}

export async function onRequestPost(context) {
  const { request, env } = context;

  const jsonHeaders = {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store'
  };

  let offer;
  try {
    if (!env.STRIPE_SECRET_KEY) {
      return new Response(
        JSON.stringify({ error: 'Stripe is not configured on the server.' }),
        { status: 500, headers: jsonHeaders }
      );
    }

    const raw = await request.text();
    if (raw.length > 256000) return Response.json({ error: 'This itinerary is too large for online checkout. Contact dispatch for a quote.' }, { status: 413, headers: jsonHeaders });
    const body = JSON.parse(raw);
    const {
      pickup,
      pickupPostcode,
      dropoff,
      dropoffPostcode,
      vehicleName,
      miles,
      urgencyLabel,
      parcelDetails,
      bookingNotes,
      customerName,
      customerContact,
      totalPrice
    } = body;

    const stops = normalizeStops(body.stops ?? []);
    const rate = rates.get(vehicleName);
    if (!rate || !stops || ![pickup, dropoff, customerName, customerContact, parcelDetails].every(value => typeof value === 'string' && value.trim())) {
      return Response.json({ error: 'Missing or invalid booking details.' }, { status: 400, headers: jsonHeaders });
    }

    const routeMiles = env.GOOGLE_ROUTES_API_KEY
      ? await drivingMiles(request, env, routeAddresses(pickup, stops.map(stop => stop.address), dropoff))
      : Number(miles);
    const [startingPence, perMilePence, includedMiles = 0] = rate;
    const billableMiles = Math.max(0, routeMiles - includedMiles);
    const amountPence = startingPence + perMilePence * billableMiles + 1000 * stops.length;
    if (!Number.isSafeInteger(routeMiles) || routeMiles < 1 || !Number.isSafeInteger(amountPence)) {
      return Response.json({ error: 'Invalid route mileage.' }, { status: 400, headers: jsonHeaders });
    }
    if (amountPence !== Math.round(Number(totalPrice) * 100)) {
      return Response.json({ error: 'The route price has changed. Check the refreshed quote before paying.', routeChanged: true }, { status: 409, headers: jsonHeaders });
    }

    const random = crypto.getRandomValues(new Uint8Array(10));
    const ref = 'OCX-' + Array.from(random, byte => byte.toString(16).padStart(2, '0')).join('').toUpperCase();
    const origin = new URL(request.url).origin;
    const isEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerContact.trim());

    const trackingToken = crypto.randomUUID();
    const params = new URLSearchParams();
    params.append('mode', 'payment');
    params.append('success_url', `${origin}/?paid=1&ref=${encodeURIComponent(ref)}&session_id={CHECKOUT_SESSION_ID}`);
    params.append('cancel_url', `${origin}/?cancelled=1`);

    // Avoid asking for email twice: pre-fill if user entered email, otherwise let Stripe collect email for receipt
    if (isEmail) {
      params.append('customer_email', customerContact.trim());
    }

    const code = String(body.promoCode || '').trim().toUpperCase();
    if (code) {
      offer = await reserveChristmasOffer(env, code, { pickup, vehicleName, customerContact, amountPence, ref,
        previousCheckoutId: body.previousCheckoutId, previousBookingRef: body.previousBookingRef });
      params.append('expires_at', String(offer.expiresAt));
    }
    const payable = amountPence - (offer?.discount || 0);

    params.append('line_items[0][price_data][currency]', 'gbp');
    params.append('line_items[0][price_data][unit_amount]', String(payable));
    params.append(
      'line_items[0][price_data][product_data][name]',
      `OCLEX Dedicated Courier — ${vehicleName} (${pickupPostcode} to ${dropoffPostcode})`
    );
    params.append(
      'line_items[0][price_data][product_data][description]',
      `Ref: ${ref} | ${urgencyLabel} | ~${routeMiles} mi${stops.length ? ` | ${stops.length} extra stops` : ""} | Parcel: ${parcelDetails.slice(0, 120)}${offer ? ` | XMAS10: £${(offer.discount / 100).toFixed(2)} off` : ""}`
    );
    params.append('line_items[0][quantity]', '1');

    // Full booking metadata for dispatch in Stripe Dashboard & webhooks
    const metadata = {
      booking_ref: ref,
      tracking_token: trackingToken,
      extra_stop_count: String(stops.length),
      customer_name: customerName.slice(0, 200),
      customer_contact: customerContact.slice(0, 200),
      collection_time: String(body.collectionLabel || '').slice(0, 100),
      delivery_contact_phone: String(body.deliveryPhone || '').slice(0, 100),
      pickup_postcode: pickupPostcode || '',
      pickup_address: pickup.slice(0, 250),
      dropoff_postcode: dropoffPostcode || '',
      dropoff_address: dropoff.slice(0, 250),
      vehicle: vehicleName || '',
      est_miles: String(routeMiles),
      urgency: urgencyLabel || '',
      parcel_details: parcelDetails.slice(0, 400),
      notes: (bookingNotes || '').slice(0, 400),
      terms_accepted: 'true'
    };

    if (offer) {
      metadata.promo_code = code;
      metadata.promo_discount_pence = String(offer.discount);
    }

    for (const [key, value] of Object.entries(metadata)) {
      params.append(`metadata[${key}]`, value);
      params.append(`payment_intent_data[metadata][${key}]`, value);
    }

    if (stops.length) {
      if (!env.TRACKING_DB) return Response.json({ error: 'Multi-stop checkout is temporarily unavailable. Contact dispatch.' }, { status: 503, headers: jsonHeaders });
      // Save the complete itinerary before offering payment.
      await env.TRACKING_DB.prepare('CREATE TABLE IF NOT EXISTS booking_itineraries (token TEXT PRIMARY KEY, stops TEXT NOT NULL)').run();
      await env.TRACKING_DB.prepare('INSERT INTO booking_itineraries (token, stops) VALUES (?, ?)')
        .bind(trackingToken, JSON.stringify(stops)).run();
    }

    const stripeRes = await fetch('https://api.stripe.com/v1/checkout/sessions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`,
        'Content-Type': 'application/x-www-form-urlencoded'
      }, 
      body: params.toString()
    });

    const stripeData = await stripeRes.json();

    if (!stripeRes.ok) {
      if (offer) await offer.release().catch(() => {});
      return new Response(
        JSON.stringify({ error: stripeData.error?.message || 'Stripe Checkout error.' }),
        { status: stripeRes.status, headers: jsonHeaders }
      );
    }

    return new Response(
      JSON.stringify({ url: stripeData.url, id: stripeData.id, ref, totalPrice: payable / 100 }),
      { status: 200, headers: jsonHeaders }
    );
  } catch (err) {
    if (offer) await offer.release().catch(() => {});
    if (err instanceof RouteError || err instanceof OfferError) return Response.json({ error: err.message }, { status: err.status, headers: jsonHeaders });
    return new Response(
      JSON.stringify({ error: err.message || 'Server error creating checkout session.' }),
      { status: 500, headers: jsonHeaders }
    );
  }
}