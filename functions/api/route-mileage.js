import { drivingMiles, routeAddresses, RouteError } from '../lib/route-mileage.js';
import { reply } from '../lib/tracking.js';

export async function onRequestPost({ request, env }) {
  if (!env.GOOGLE_ROUTES_API_KEY) return reply({ enabled: false });
  try {
    const raw = await request.text();
    if (raw.length > 256000) return reply({ error: 'Contact dispatch for a quote on this itinerary.' }, 413);
    const body = JSON.parse(raw);
    const addresses = routeAddresses(body.pickup, body.stops, body.dropoff);
    return reply({ enabled: true, miles: await drivingMiles(request, env, addresses) });
  } catch (error) {
    if (error instanceof RouteError) return reply({ error: error.message }, error.status);
    return reply({ error: 'Road mileage is temporarily unavailable. Please try again or contact dispatch.' }, 503);
  }
}
