const metersPerMile = 1609.344;
const legsPerRequest = 10;

export class RouteError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

export function routeAddresses(pickup, stops, dropoff) {
  const addresses = [pickup, ...(Array.isArray(stops) ? stops : []), dropoff];
  if (!Array.isArray(stops) || addresses.some(address =>
    typeof address !== 'string' || !address.trim() || address.length > 350)) {
    throw new RouteError('Enter a valid address for collection, delivery and every stop.', 400);
  }
  return addresses.map(address => address.trim());
}

async function reserveRequests(request, db, count) {
  if (!db) throw new RouteError('Road mileage is temporarily unavailable.', 503);
  const now = Math.floor(Date.now() / 1000);
  const period = Math.floor(now / 600);
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const bucket = period + ':' + ip;
  await db.prepare('CREATE TABLE IF NOT EXISTS route_quote_limits (bucket TEXT PRIMARY KEY, calls INTEGER NOT NULL, expires INTEGER NOT NULL)').run();
  await db.prepare('DELETE FROM route_quote_limits WHERE expires <= ?').bind(now).run();
  const row = await db.prepare('INSERT INTO route_quote_limits VALUES (?, ?, ?) ON CONFLICT(bucket) DO UPDATE SET calls = calls + excluded.calls WHERE calls + excluded.calls <= 60 RETURNING calls')
    .bind(bucket, count, (period + 1) * 600).first();
  if (!row) throw new RouteError('Too many route checks. Try again in a few minutes or contact dispatch.', 429);
}

export async function drivingMiles(request, env, addresses) {
  const count = Math.ceil((addresses.length - 1) / legsPerRequest);
  if (count > 60) throw new RouteError('Contact dispatch for a quote on this itinerary.', 400);
  await reserveRequests(request, env.TRACKING_DB, count);
  let meters = 0;
  for (let index = 0; index < addresses.length - 1; index += legsPerRequest) {
    const group = addresses.slice(index, index + legsPerRequest + 1);
    const { distanceMeters: distance } = await requestRoute(env, group, 'routes.distanceMeters', { routingPreference: 'TRAFFIC_UNAWARE' });
    meters += distance;
  }
  return Math.max(1, Math.round(meters / metersPerMile));
}

async function requestRoute(env, group, fields, routing) {
  const waypoint = address => ({ address });
  const response = await fetch('https://routes.googleapis.com/directions/v2:computeRoutes', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Goog-Api-Key': env.GOOGLE_ROUTES_API_KEY,
      'X-Goog-FieldMask': fields
    },
    body: JSON.stringify({
      origin: waypoint(group[0]), destination: waypoint(group.at(-1)),
      intermediates: group.slice(1, -1).map(waypoint), travelMode: 'DRIVE',
      regionCode: 'GB', ...routing
    }),
    signal: AbortSignal.timeout(8000)
  });
  if (!response.ok) {
    if (response.status === 400 || response.status === 404) {
      throw new RouteError('Google could not route these addresses. Check the route or contact dispatch.', 422);
    }
    throw new RouteError('Road mileage is temporarily unavailable. Please try again or contact dispatch.', 503);
  }
  const route = (await response.json()).routes?.[0];
  if (!Number.isSafeInteger(route?.distanceMeters) || route.distanceMeters < 0) {
    throw new RouteError('No driving route was found. Check the addresses or contact dispatch.', 422);
  }
  return route;
}

// A dispatch check requests several independent legs and accounts for them in the existing route budget.
export async function dispatchLegs(request, env, legs) {
  if (!env.GOOGLE_ROUTES_API_KEY) throw new RouteError('Road routing is unavailable. Contact dispatch support.', 503);
  const same = ({ from, to }) => from.toLowerCase() === to.toLowerCase();
  const requests = legs.filter(leg => !same(leg));
  if (requests.length) await reserveRequests(request, env.TRACKING_DB, requests.length);
  return Promise.all(legs.map(async ({ from, to, departure }) => {
    if (same({ from, to })) {
      return /^[a-z]{1,2}\d[a-z\d]?, United Kingdom$/i.test(from) ? { miles: 1, minutes: 5 } : { miles: 0, minutes: 0 };
    }
    const routing = departure
      ? { routingPreference: 'TRAFFIC_AWARE', departureTime: new Date(Math.max(Date.now() + 5000, departure)).toISOString() }
      : { routingPreference: 'TRAFFIC_UNAWARE' };
    const route = await requestRoute(env, [from, to], 'routes.distanceMeters,routes.duration', routing);
    const seconds = Number(/^([0-9]+(?:\.[0-9]+)?)s$/.exec(route.duration)?.[1]);
    if (!Number.isFinite(seconds)) throw new RouteError('No driving time was found for this route.', 422);
    return { miles: route.distanceMeters / metersPerMile, minutes: Math.ceil(seconds / 60) };
  }));
}
