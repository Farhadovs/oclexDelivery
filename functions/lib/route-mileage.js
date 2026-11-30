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
  const waypoint = address => ({ address });
  for (let index = 0; index < addresses.length - 1; index += legsPerRequest) {
    const group = addresses.slice(index, index + legsPerRequest + 1);
    const response = await fetch('https://routes.googleapis.com/directions/v2:computeRoutes', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': env.GOOGLE_ROUTES_API_KEY,
        'X-Goog-FieldMask': 'routes.distanceMeters'
      },
      body: JSON.stringify({
        origin: waypoint(group[0]), destination: waypoint(group.at(-1)),
        intermediates: group.slice(1, -1).map(waypoint), travelMode: 'DRIVE',
        routingPreference: 'TRAFFIC_UNAWARE', regionCode: 'GB'
      }),
      signal: AbortSignal.timeout(8000)
    });
    if (!response.ok) {
      if (response.status === 400 || response.status === 404) {
        throw new RouteError('Google could not route these addresses. Check the route or contact dispatch.', 422);
      }
      throw new RouteError('Road mileage is temporarily unavailable. Please try again or contact dispatch.', 503);
    }
    const distance = (await response.json()).routes?.[0]?.distanceMeters;
    if (!Number.isSafeInteger(distance) || distance < 0) {
      throw new RouteError('No driving route was found. Check the addresses or contact dispatch.', 422);
    }
    meters += distance;
  }
  return Math.max(1, Math.round(meters / metersPerMile));
}
