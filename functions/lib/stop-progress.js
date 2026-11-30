async function hasTable(db, name) {
  return Boolean(await db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").bind(name).first());
}

const labels = { collection: 'Extra collection', delivery: 'Extra delivery', both: 'Collection and delivery' };

export async function getStopProgress(db, token, status, includeAddresses = false) {
  if (!await hasTable(db, 'booking_itineraries')) return null;
  const route = await db.prepare('SELECT stops FROM booking_itineraries WHERE token = ?').bind(token).first();
  if (!route) return null;
  const stops = JSON.parse(route.stops);
  if (!stops.length) return null;
  const steps = [
    { label: 'Collection' },
    ...stops.map((stop, index) => ({ label: 'Stop ' + (index + 1) + ' · ' + labels[stop.type],
      ...(includeAddresses ? { address: stop.address, notes: stop.notes } : {}) })),
    { label: 'Final delivery' }
  ];
  const row = await hasTable(db, 'booking_stop_progress')
    ? await db.prepare('SELECT completed, updated_at FROM booking_stop_progress WHERE token = ?').bind(token).first() : null;
  const completed = status === 4 ? steps.length : (row?.completed ?? 0);
  return { steps, completed, updatedAt: row?.updated_at ?? null };
}

export async function completeNextStop(db, token, expected, progress) {
  if (!progress || expected !== progress.completed || expected >= progress.steps.length) return false;
  const next = expected + 1;
  const stamp = new Date().toISOString();
  const operation = crypto.randomUUID();
  const stage = next === progress.steps.length ? 4 : next === 1 ? 2 : 3;
  await db.prepare('CREATE TABLE IF NOT EXISTS booking_stop_progress (token TEXT PRIMARY KEY, completed INTEGER NOT NULL, updated_at TEXT NOT NULL, operation TEXT NOT NULL)').run();
  const [changed] = await db.batch([
    db.prepare(`INSERT INTO booking_stop_progress (token, completed, updated_at, operation)
      SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM deliveries WHERE token = ? AND status <> 4)
      AND (? = 0 OR EXISTS (SELECT 1 FROM booking_stop_progress WHERE token = ? AND completed = ?))
      ON CONFLICT(token) DO UPDATE SET completed = excluded.completed, updated_at = excluded.updated_at,
      operation = excluded.operation WHERE completed = ?`)
      .bind(token, next, stamp, operation, token, expected, token, expected, expected),
    db.prepare(`UPDATE deliveries SET status = MAX(status, ?), updated_at = ? WHERE token = ?
      AND EXISTS (SELECT 1 FROM booking_stop_progress WHERE token = ? AND operation = ?)`)
      .bind(stage, stamp, token, token, operation)
  ]);
  return changed.meta.changes === 1;
}
