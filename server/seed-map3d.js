// 3D demo seed (task 28): makes the multi-floor venue demonstrable out of the
// box. If the default event has fewer than two map floors (and the organizer
// has not drawn rooms yet), it creates a 2-floor demo — ground floor with the
// entrance, Congress Hall and G.0.31, a workshop level above — plus stairs
// (not step-free) and elevator (step-free) connectors, so a 3D route across
// floors works immediately. Runs on every start but is idempotent: it never
// touches events that already have floors/rooms.
import { randomUUID } from 'node:crypto';
import { DEFAULT_SEED_SLUG } from './seed.js';

const SEED_LOCK_ID = 280281; // task 28, map 3D — advisory lock against races

// Ground-floor rooms mirror the event config ids where they exist (congress,
// g031, …) so room sheets keep showing the sessions; the entrance is a new
// map-only room used as the default "you are here". The list tracks the
// event.js demo rooms (task 32) so the 3D scene and the agenda agree.
const GROUND_ROOMS = [
  { id: 'entrance', name: 'Entrance', x: 0.4, y: 0.44, w: 0.2, h: 0.12 },
  { id: 'aurel', name: 'Aurel Main Hall', x: 0.06, y: 0.1, w: 0.44, h: 0.34 },
  { id: 'congress', name: 'Congress Hall', x: 0.56, y: 0.1, w: 0.38, h: 0.22 },
  { id: 'g031', name: 'G.0.31 Meeting Room', x: 0.56, y: 0.36, w: 0.2, h: 0.14 },
  { id: 'foyer', name: 'BCT1 Foyer & Registration', x: 0.06, y: 0.46, w: 0.44, h: 0.08 },
  { id: 'canteen', name: 'BCT2 Canteen Platz', x: 0.06, y: 0.62, w: 0.4, h: 0.26 },
  { id: 'lounge', name: 'Skyline Lounge', x: 0.5, y: 0.62, w: 0.2, h: 0.26 },
  { id: 'expo', name: 'Expo & Partner Booths', x: 0.74, y: 0.62, w: 0.2, h: 0.26 },
];
const WORKSHOP_ROOMS = [
  { id: 'w101', name: 'Workshop W.1.01', x: 0.08, y: 0.15, w: 0.38, h: 0.25 },
  { id: 'w102', name: 'Workshop W.1.02', x: 0.54, y: 0.15, w: 0.38, h: 0.25 },
];

// Corridor graph: two stacked floors, connected by stairs + elevator. Stairs
// edges are accessible=false so the step-free router switches to the elevator.
const NODES = [
  // ground
  { key: 'n_ent', x: 50, y: 50, kind: 'path' },
  { key: 'n_aurel', x: 28, y: 27, kind: 'path' },
  { key: 'n_congress', x: 75, y: 21, kind: 'path' },
  { key: 'n_g031', x: 66, y: 43, kind: 'path' },
  { key: 'n_stairs', x: 88, y: 48, kind: 'stairs' },
  { key: 'n_lift', x: 93, y: 55, kind: 'elevator' },
  // workshop level
  { key: 'm_w101', x: 27, y: 27, kind: 'path' },
  { key: 'm_hall', x: 50, y: 27, kind: 'path' },
  { key: 'm_w102', x: 73, y: 27, kind: 'path' },
  { key: 'm_stairs', x: 88, y: 48, kind: 'stairs' },
  { key: 'm_lift', x: 93, y: 55, kind: 'elevator' },
];
const EDGES = [
  // ground corridors
  { a: 'n_ent', b: 'n_aurel', accessible: true },
  { a: 'n_ent', b: 'n_congress', accessible: true },
  { a: 'n_congress', b: 'n_g031', accessible: true },
  { a: 'n_ent', b: 'n_stairs', accessible: true },
  { a: 'n_ent', b: 'n_lift', accessible: true },
  // workshop corridors
  { a: 'm_w101', b: 'm_hall', accessible: true },
  { a: 'm_hall', b: 'm_w102', accessible: true },
  { a: 'm_hall', b: 'm_stairs', accessible: true },
  { a: 'm_hall', b: 'm_lift', accessible: true },
  // vertical connectors
  { a: 'n_stairs', b: 'm_stairs', accessible: false, kind: 'stairs' },
  { a: 'n_lift', b: 'm_lift', accessible: true, kind: 'elevator' },
];

const POIS = [
  { floor: 'ground', kind: 'info', name: 'Info point', x: 46, y: 56, accessible: true },
  { floor: 'ground', kind: 'exit', name: 'Main exit', x: 50, y: 61, accessible: true },
  { floor: 'ground', kind: 'toilet', name: 'WC Ground', x: 12, y: 55, accessible: true },
  { floor: 'ground', kind: 'stairs', name: 'Stairs', x: 88, y: 52, accessible: false },
  { floor: 'ground', kind: 'elevator', name: 'Elevator', x: 93, y: 59, accessible: true },
  { floor: 'upper', kind: 'toilet', name: 'WC Level 1', x: 12, y: 45, accessible: true },
  { floor: 'upper', kind: 'info', name: 'Workshop info', x: 50, y: 35, accessible: true },
];

export async function seedMap3d(pool, { slug = DEFAULT_SEED_SLUG } = {}) {
  // The v2 tables must exist (they come with 150_map_v2.sql).
  const { rows: [{ ok }] } = await pool.query(
    `select to_regclass('public.map_floors') is not null and to_regclass('public.maps') is not null as ok`
  );
  if (!ok) return { seeded: false, reason: 'map v2 tables missing' };

  const { rows: [event] } = await pool.query(
    'select id from events where slug = $1 limit 1',
    [slug]
  );
  if (!event) return { seeded: false, reason: `event "${slug}" not found` };

  const client = await pool.connect();
  try {
    await client.query('begin');
    // Never race a concurrent app start (or the organizer) into a mess.
    await client.query('select pg_advisory_xact_lock($1)', [SEED_LOCK_ID]);

    const { rows: [{ count }] } = await client.query(
      'select count(*)::int as count from map_floors where event_id = $1',
      [event.id]
    );
    if (count >= 2) {
      await client.query('rollback');
      return { seeded: false, reason: 'event already has 2+ floors' };
    }
    // Never overwrite rooms the organizer drew in the map editor.
    const { rows: [mapRow] } = await client.query(
      'select rooms from maps where event_id = $1',
      [event.id]
    );
    if ((mapRow?.rooms ?? []).length > 0) {
      await client.query('rollback');
      return { seeded: false, reason: 'map already has rooms' };
    }

    const { rows: [ground] } = await client.query(
      `insert into map_floors (event_id, level, name, ordinal)
       values ($1, '0', 'Ground floor', 0) returning id`,
      [event.id]
    );
    const { rows: [upper] } = await client.query(
      `insert into map_floors (event_id, level, name, ordinal)
       values ($1, '1', 'Workshop level', 1) returning id`,
      [event.id]
    );

    const rooms = [
      ...GROUND_ROOMS.map((r) => ({ ...r, floor_id: ground.id })),
      ...WORKSHOP_ROOMS.map((r) => ({ ...r, floor_id: upper.id })),
    ];
    await client.query(
      `insert into maps (event_id, rooms) values ($1, $2::jsonb)
       on conflict (event_id) do update set rooms = excluded.rooms, updated_at = now()`,
      [event.id, JSON.stringify(rooms)]
    );

    const nodeIds = {};
    for (const n of NODES) {
      const id = randomUUID();
      nodeIds[n.key] = id;
      await client.query(
        `insert into map_nodes (id, event_id, floor_id, x, y, kind)
         values ($1, $2, $3, $4, $5, $6)`,
        [id, event.id, n.key.startsWith('m_') ? upper.id : ground.id, n.x, n.y, n.kind]
      );
    }
    for (const e of EDGES) {
      await client.query(
        `insert into map_edges (event_id, a, b, accessible, kind)
         values ($1, $2, $3, $4, $5)`,
        [event.id, nodeIds[e.a], nodeIds[e.b], e.accessible, e.kind ?? null]
      );
    }
    for (const p of POIS) {
      await client.query(
        `insert into map_pois (event_id, floor_id, kind, name, x, y, accessible)
         values ($1, $2, $3, $4, $5, $6, $7)`,
        [event.id, p.floor === 'upper' ? upper.id : ground.id, p.kind, p.name, p.x, p.y, p.accessible]
      );
    }

    await client.query('commit');
    return { seeded: true, slug, floors: 2 };
  } catch (err) {
    await client.query('rollback').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
