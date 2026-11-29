// 3D venue map (task 28): a three.js-ready scene description built from the
// map v2 tables (task 15), plus a 3D-enriched route and the per-floor
// elevation admin endpoint. The 2D endpoints in maps.js stay the fallback.
//
// Coordinate convention: the plan lives on the 0..100 grid of task 15 and
// 1 grid unit ≈ 1 metre. Rooms are returned on that grid (task-09 rooms are
// normalized 0..1 and scaled by 100), POIs already use it. A route point is
// [x, y, z] = [gridX, gridY, elevationMetres]; the browser maps that to a
// three.js position (x, elevation, y).
import express, { Router } from 'express';
import { join, dirname, basename } from 'node:path';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { requireRole } from '../auth.js';
import { getEventConfig } from '../services/eventConfig.js';
import { LEGACY_FLOOR, findRoute, describeRoute } from './maps.js';

const GRID = 100;           // plan grid: 0..100 units, 1 unit ≈ 1 m
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONNECTOR_KINDS = ['stairs', 'elevator', 'ramp'];
const LEVEL_STEP = 4;       // default elevation gain per ordinal (metres)
const SLAB_DEFAULT = 3;     // default floor (slab) height in metres

// Deterministic block colours so every room keeps its colour between loads.
const ROOM_PALETTE = [
  '#E20074', '#6C8CFF', '#38BDF8', '#34D399', '#FBBF24', '#F472B6', '#A78BFA', '#FB923C',
];
function roomColor(id) {
  let h = 0;
  for (const c of String(id)) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return ROOM_PALETTE[h % ROOM_PALETTE.length];
}

/* ------------- /vendor/three static (no CDN, no build step) ------------- */

const require = createRequire(import.meta.url);

// Package root of the installed `three` dependency (works with any node_modules
// layout). null when the dep is missing so the app (and the test suite) still
// boots — /vendor/three then simply serves nothing.
export function threePackageRoot() {
  try {
    // three's require entry resolves to <root>/build/three.cjs
    return dirname(dirname(require.resolve('three')));
  } catch {
    return null;
  }
}

// One mount line in app.js: app.use('/vendor/three', threeVendorStatic()).
// Serves the ES module build at the top level (/vendor/three/three.module.js)
// and the addons (/vendor/three/controls/OrbitControls.js, /vendor/three/
// renderers/CSS2DRenderer.js) — the import map in map3d.html wires the bare
// 'three' specifier used inside the addons to the module build.
export function threeVendorStatic() {
  const router = Router();
  const root = threePackageRoot();
  if (!root) return router;
  const build = join(root, 'build');
  const jsm = join(root, 'examples', 'jsm');
  if (existsSync(build)) router.use(express.static(build, { maxAge: '1d' }));
  if (existsSync(jsm)) router.use(express.static(jsm, { maxAge: '1d' }));
  return router;
}

/* ---------------- helpers ---------------- */

function num(v, fallback = null) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

// Table guard: the 3D payload must stay valid (empty) on databases where the
// map v2 migration has not run yet.
async function tableExists(pool, name) {
  const { rows } = await pool.query('select to_regclass($1) is not null as ok', [`public.${name}`]);
  return Boolean(rows[0]?.ok);
}

async function findEvent(pool, slug) {
  const { rows: [event] } = await pool.query('select id from events where slug = $1', [slug]);
  return event ?? null;
}

// Floors with vertical geometry: elevation defaults to ordinal * LEVEL_STEP.
async function getFloors3d(pool, eventId) {
  const { rows } = await pool.query(
    `select id, level, name, image_path, width, height, ordinal, elevation, height_m
       from map_floors where event_id = $1
      order by ordinal, level, id`,
    [eventId]
  );
  return rows.map((f) => ({
    row: f,
    id: f.id,
    level: f.level,
    name: f.name,
    elevation: f.elevation === null ? f.ordinal * LEVEL_STEP : Number(f.elevation),
    slabHeight: num(f.height_m, SLAB_DEFAULT),
    ordinal: f.ordinal,
  }));
}

// Rooms of one event resolved to the 0..100 grid. Task-09 rooms are
// normalized 0..1 and scaled by GRID; event-config rooms (out-of-the-box
// fallback, already 0..100) land on the lowest floor so a freshly imported
// event still renders a full 3D scene.
async function getRooms3d(pool, event, floors) {
  let mapRooms = [];
  if (await tableExists(pool, 'maps')) {
    const { rows: [mapRow] } = await pool.query(
      'select rooms from maps where event_id = $1',
      [event.id]
    );
    mapRooms = mapRow?.rooms ?? [];
  }
  const known = new Set(mapRooms.map((r) => r.id));
  const homeFloor = floors[0]?.id ?? null;
  const floorIds = new Set(floors.map((f) => f.id));

  const resolveFloor = (floorId) =>
    floorId && floorIds.has(floorId) ? floorId : homeFloor; // legacy/dangling → lowest floor

  const rooms = [];
  for (const r of mapRooms) {
    rooms.push({
      id: r.id,
      name: r.name,
      floorId: resolveFloor(r.floor_id),
      x: num(r.x, 0) * GRID,
      y: num(r.y, 0) * GRID,
      w: num(r.w, 0) * GRID,
      h: num(r.h, 0) * GRID,
    });
  }
  const config = await getEventConfig(pool, event.id);
  for (const r of config?.rooms ?? []) {
    if (known.has(r.id)) continue;
    rooms.push({
      id: r.id,
      name: r.name ?? r.id,
      floorId: homeFloor,
      x: num(r.x, 0),
      y: num(r.y, 0),
      w: num(r.w, 0),
      h: num(r.h, 0),
    });
  }
  return rooms;
}

// Route anchor resolution — same semantics as the task-15 router (POI uuid →
// map room → event-config room), kept local so maps.js stays untouched.
async function resolveAnchor(pool, event, ref, floors) {
  if (typeof ref !== 'string' || !ref.trim() || ref.length > 80) return null;
  const id = ref.trim();
  const fallbackFloor = floors[0]?.id ?? LEGACY_FLOOR;
  const knownFloor = (floorId) => floorId && floors.some((f) => f.id === floorId);

  if (UUID_RE.test(id) && (await tableExists(pool, 'map_pois'))) {
    const { rows: [poi] } = await pool.query(
      'select id, floor_id, x, y from map_pois where event_id = $1 and id = $2',
      [event.id, id]
    );
    if (poi) {
      return {
        id: poi.id,
        floor: knownFloor(poi.floor_id) ? poi.floor_id : fallbackFloor,
        x: poi.x,
        y: poi.y,
      };
    }
  }

  if (await tableExists(pool, 'maps')) {
    const { rows: [mapRow] } = await pool.query('select rooms from maps where event_id = $1', [event.id]);
    const room = (mapRow?.rooms ?? []).find((r) => r.id === id);
    if (room) {
      return {
        id: room.id,
        floor: knownFloor(room.floor_id) ? room.floor_id : fallbackFloor,
        x: (num(room.x, 0) + num(room.w, 0) / 2) * GRID,
        y: (num(room.y, 0) + num(room.h, 0) / 2) * GRID,
      };
    }
  }

  const config = await getEventConfig(pool, event.id);
  const cfgRoom = (config?.rooms ?? []).find((r) => r.id === id);
  if (cfgRoom) {
    return {
      id: cfgRoom.id,
      floor: fallbackFloor,
      x: num(cfgRoom.x, 0) + num(cfgRoom.w, 0) / 2,
      y: num(cfgRoom.y, 0) + num(cfgRoom.h, 0) / 2,
    };
  }
  return null;
}

/* ---------------- router ---------------- */

export function createMap3dRouter(pool) {
  const router = Router();

  // Public: the 3D scene description (empty but valid before any floors exist).
  router.get('/:slug/map/3d', async (req, res, next) => {
    try {
      const event = await findEvent(pool, req.params.slug);
      if (!event) return res.status(404).json({ error: 'not_found' });
      if (!(await tableExists(pool, 'map_floors'))) {
        return res.json({ floors: [], connectors: [] });
      }

      const floors = await getFloors3d(pool, event.id);
      const floorIds = floors.map((f) => f.id);
      const [rooms, pois, graphRows] = await Promise.all([
        getRooms3d(pool, event, floors),
        tableExists(pool, 'map_pois')
          ? pool.query('select * from map_pois where event_id = $1 order by name, id', [event.id])
          : Promise.resolve({ rows: [] }),
        tableExists(pool, 'map_nodes')
          ? pool.query(
            `select e.a, e.b, e.kind, e.accessible,
                    na.floor_id as floor_a, na.kind as kind_a,
                    na.x as ax, na.y as ay,
                    nb.floor_id as floor_b, nb.kind as kind_b,
                    nb.x as bx, nb.y as by
               from map_edges e
               join map_nodes na on na.id = e.a and na.event_id = e.event_id
               join map_nodes nb on nb.id = e.b and nb.event_id = e.event_id
              where e.event_id = $1`,
            [event.id]
          )
          : Promise.resolve({ rows: [] }),
      ]);

      const floorById = new Map(floors.map((f) => [f.id, f]));
      // POIs on unknown/null floors fall back to the lowest floor.
      const poiFloor = (p) => (p.floor_id && floorById.has(p.floor_id) ? p.floor_id : floorIds[0] ?? null);

      const floorPayload = floors.map((f) => ({
        id: f.id,
        name: f.name,
        level: f.level,
        ordinal: f.ordinal,
        elevation: f.elevation,
        height: f.slabHeight,
        // The 3D world is the plan grid: the footprint is always 100 x 100
        // (the floor-plan texture stretches across it, like the 2D viewer).
        width: GRID,
        depth: GRID,
        rooms: rooms
          .filter((r) => r.floorId === f.id)
          .map((r) => ({ id: r.id, name: r.name, x: r.x, y: r.y, w: r.w, h: r.h, color: roomColor(r.id) })),
        pois: pois.rows
          .filter((p) => poiFloor(p) === f.id)
          .map((p) => ({
            id: p.id,
            kind: p.kind,
            name: p.name,
            x: p.x,
            y: p.y,
            accessible: p.accessible,
          })),
        image_url: f.row.image_path ? `/uploads/${basename(f.row.image_path)}` : null,
      }));

      // Connectors = cross-floor edges (same-floor corridors are not 3D links).
      // Kind comes from the edge, else from the stairs/elevator node kinds,
      // else 'stairs' as the safe default for a vertical link.
      const connectors = graphRows.rows
        .filter((e) => (e.floor_a ?? null) !== (e.floor_b ?? null))
        .map((e) => ({
          a: e.a,
          b: e.b,
          kind: e.kind
            ?? [e.kind_a, e.kind_b].find((k) => CONNECTOR_KINDS.includes(k))
            ?? 'stairs',
          fromFloor: floorById.has(e.floor_a) ? e.floor_a : floorIds[0] ?? LEGACY_FLOOR,
          toFloor: floorById.has(e.floor_b) ? e.floor_b : floorIds[0] ?? LEGACY_FLOOR,
          accessible: e.accessible !== false,
          // node coordinates (grid) so the 3D view can draw the shaft
          ax: e.ax,
          ay: e.ay,
          bx: e.bx,
          by: e.by,
        }));

      res.json({ floors: floorPayload, connectors });
    } catch (err) {
      next(err);
    }
  });

  // Public: the task-15 route enriched for 3D — points become [x, y, z] and
  // every step gets an action (walk / stairs_up / stairs_down / elevator) so
  // the browser can animate floor changes. accessible=1 never uses stairs.
  router.get('/:slug/map/3d/route', async (req, res, next) => {
    try {
      const event = await findEvent(pool, req.params.slug);
      if (!event) return res.status(404).json({ error: 'not_found' });
      const { from, to } = req.query;
      if (!from || !to) return res.status(400).json({ error: 'invalid_query' });
      const accessible = req.query.accessible === '1' || req.query.accessible === 'true';

      const floors = await getFloors3d(pool, event.id);
      const [fromAnchor, toAnchor] = await Promise.all([
        resolveAnchor(pool, event, String(from), floors),
        resolveAnchor(pool, event, String(to), floors),
      ]);
      if (!fromAnchor || !toAnchor) return res.status(404).json({ error: 'no_route' });

      const hasGraph = await tableExists(pool, 'map_nodes');
      const [nodes, edgeRows] = hasGraph
        ? await Promise.all([
          pool.query('select id, floor_id, x, y, kind from map_nodes where event_id = $1', [event.id]),
          pool.query('select a, b, accessible, kind from map_edges where event_id = $1', [event.id]),
        ])
        : [{ rows: [] }, { rows: [] }];
      const floorIdSet = new Set(floors.map((f) => f.id));
      const nodeById = new Map(
        nodes.rows.map((n) => [n.id, {
          id: n.id,
          floor: n.floor_id && floorIdSet.has(n.floor_id) ? n.floor_id : LEGACY_FLOOR,
          x: n.x, y: n.y, kind: n.kind,
        }])
      );
      // Step-free search skips edges flagged not accessible AND stairs edges
      // (ramps and elevators stay usable).
      const edges = edgeRows.rows
        .filter((e) => !accessible || (e.accessible !== false && effectiveKind(e, nodeById) !== 'stairs'))
        .map((e) => ({ a: e.a, b: e.b, accessible: e.accessible !== false }));

      const graph = { nodes: [...nodeById.values()], edges };
      let found = findRoute(graph.nodes, edges, fromAnchor, toAnchor, accessible);
      if (!found
          && fromAnchor.floor === toAnchor.floor
          && !graph.nodes.some((n) => n.floor === fromAnchor.floor)) {
        // Out-of-the-box routing for floors without a corridor graph (same
        // semantics as the 2D router): direct walk instead of a 404.
        found = { path: [] };
      }
      if (!found) return res.status(404).json({ error: 'no_route' });

      const floorInfo = new Map(floors.map((f) => [f.id, { level: f.level, name: f.name }]));
      const elevationOf = (floorId) => {
        const f = floors.find((x) => x.id === floorId);
        return floorId === LEGACY_FLOOR ? 0 : f?.elevation ?? 0;
      };

      const described = describeRoute(found.path, floorInfo, { from: fromAnchor, to: toAnchor });

      const points = described.points.map((seg) => {
        const z = elevationOf(seg.floor);
        return {
          floor: seg.floor,
          level: seg.level,
          name: seg.name,
          points: seg.points.map(([x, y]) => [x, y, z]),
        };
      });

      let prevFloor = fromAnchor.floor;
      const steps = described.steps.map((s) => {
        let action = 'walk';
        if (s.type === 'elevator') action = 'elevator';
        else if (s.type === 'stairs' || s.type === 'level') {
          action = elevationOf(s.floor) >= elevationOf(prevFloor) ? 'stairs_up' : 'stairs_down';
        }
        const destName = floors.find((x) => x.id === s.floor)?.name || s.level || s.floor;
        let text;
        if (action === 'walk') text = `Walk ${Math.round(s.metres)} m`;
        else if (action === 'stairs_up') text = `Take the stairs up to ${destName}`;
        else if (action === 'stairs_down') text = `Take the stairs down to ${destName}`;
        else text = `Take the elevator to ${destName}`;
        prevFloor = s.floor;
        return { floor: s.floor, level: s.level, action, metres: s.metres, text };
      });

      res.json({ from: fromAnchor.id, to: toAnchor.id, accessible, total: described.total, points, steps });
    } catch (err) {
      next(err);
    }
  });

  // Admin: set the vertical geometry of one floor. elevation=null returns the
  // floor to the automatic ordinal * 4 m placement.
  router.put('/:slug/map/floors/:floorId/elevation', requireRole('admin'), async (req, res, next) => {
    try {
      const event = await findEvent(pool, req.params.slug);
      if (!event) return res.status(404).json({ error: 'not_found' });
      if (!(await tableExists(pool, 'map_floors'))) {
        return res.status(404).json({ error: 'not_found' });
      }
      const body = req.body ?? {};
      const updates = [];
      const params = [];
      if (body.elevation !== undefined) {
        if (body.elevation === null) {
          params.push(null); // back to automatic placement (ordinal * 4)
        } else {
          const e = Number(body.elevation);
          if (!Number.isFinite(e) || e < -200 || e > 2000) {
            return res.status(400).json({ error: 'invalid_elevation' });
          }
          params.push(e);
        }
        updates.push(`elevation = $${params.length}`);
      }
      if (body.height !== undefined) {
        const h = Number(body.height);
        if (!Number.isFinite(h) || h < 0.5 || h > 100) {
          return res.status(400).json({ error: 'invalid_elevation' });
        }
        params.push(h);
        updates.push(`height_m = $${params.length}`);
      }
      if (!updates.length) return res.status(400).json({ error: 'invalid_elevation' });

      params.push(event.id, req.params.floorId);
      const { rows: [floor] } = await pool.query(
        `update map_floors set ${updates.join(', ')}, updated_at = now()
          where event_id = $${params.length - 1} and id = $${params.length}
          returning id, level, name, ordinal, elevation, height_m`,
        params
      );
      if (!floor) return res.status(404).json({ error: 'not_found' });
      res.json({
        ok: true,
        floor: {
          id: floor.id,
          level: floor.level,
          name: floor.name,
          ordinal: floor.ordinal,
          elevation: floor.elevation === null ? floor.ordinal * LEVEL_STEP : Number(floor.elevation),
          height: num(floor.height_m, SLAB_DEFAULT),
        },
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

// Edge kind incl. legacy graphs that only mark the NODES as stairs/elevator.
function effectiveKind(edge, nodeById) {
  if (CONNECTOR_KINDS.includes(edge.kind)) return edge.kind;
  const a = nodeById.get(edge.a)?.kind;
  const b = nodeById.get(edge.b)?.kind;
  return [a, b].find((k) => k === 'stairs' || k === 'elevator') ?? null;
}
