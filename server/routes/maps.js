// Floor-plan maps: task 09 legacy single-image endpoints plus the map v2
// model (task 15) — floors, POIs and a node/edge graph routed with Dijkstra.
// Images live on disk under UPLOAD_DIR (a docker volume); the DB stores only
// their relative filename. Magic bytes are re-checked so a renamed payload
// cannot masquerade as an image.
//
// Coordinate conventions: rooms are stored normalized 0..1 (legacy shape),
// while floors' POIs / graph nodes use the 0..100 grid (like event.js rooms).
// The virtual floor "0" covers legacy maps: events without map_floors rows
// but with a task-09 image/rooms still answer map/v2 with floor id "0".
import express, { Router } from 'express';
import multer from 'multer';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, writeFile, unlink } from 'node:fs/promises';
import { join, basename, extname } from 'node:path';
import { requireRole } from '../auth.js';
import { getEventConfig } from '../services/eventConfig.js';

const MAX_BYTES = 5 * 1024 * 1024;

// Resolved at call time (like auth.js reads SESSION_SECRET) so tests can set
// UPLOAD_DIR after importing the module.
export function uploadDir() {
  return process.env.UPLOAD_DIR || join(process.cwd(), 'uploads');
}

const MIME_EXT = new Map([
  ['image/png', '.png'],
  ['image/jpeg', '.jpg'],
  ['image/webp', '.webp'],
]);

// --- image sniffing: real type + pixel size (PNG / JPEG / WebP) ---

function detectImage(buf) {
  if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { mime: 'image/png', width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    let off = 2;
    while (off + 4 < buf.length) {
      if (buf[off] !== 0xff) { off += 1; continue; }
      const marker = buf[off + 1];
      if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd9) || marker === 0x01) { off += 2; continue; }
      const len = buf.readUInt16BE(off + 2);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { mime: 'image/jpeg', height: buf.readUInt16BE(off + 5), width: buf.readUInt16BE(off + 7) };
      }
      off += 2 + len;
    }
    return { mime: 'image/jpeg', width: 0, height: 0 };
  }
  if (buf.length >= 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') {
    const cc = buf.toString('latin1', 12, 16);
    if (cc === 'VP8 ' && buf.length >= 30) return { mime: 'image/webp', width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
    if (cc === 'VP8L' && buf.length >= 25) {
      const bits = buf.readUInt32LE(21);
      return { mime: 'image/webp', width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
    if (cc === 'VP8X' && buf.length >= 30) {
      return { mime: 'image/webp', width: buf.readUIntLE(24, 3) + 1, height: buf.readUIntLE(27, 3) + 1 };
    }
    return { mime: 'image/webp', width: 0, height: 0 };
  }
  return null;
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_BYTES, files: 1 },
  fileFilter: (_req, file, cb) => {
    if (!MIME_EXT.has(file.mimetype)) return cb(new Error('invalid_type'));
    cb(null, true);
  },
});

// Maps multer failures (wrong field, too big, bad type, non-multipart body)
// onto 400 so the generic 500 handler never fires for client mistakes.
// On success the wrapped handler runs — not next(), which would fall through
// to the Express 404 (there is no later route for this path).
function withUpload(handler) {
  return (req, res, next) => {
    upload.single('file')(req, res, (err) => {
      if (err instanceof multer.MulterError) {
        return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'file_too_large' : 'invalid_file' });
      }
      if (err) return res.status(400).json({ error: err.message || 'invalid_file' });
      handler(req, res, next);
    });
  };
}

// Rooms must be [{id,name,x,y,w,h}] with 0 <= x,y and x+w <= 1, y+h <= 1.
// map v2 adds an optional floor_id (floor uuid or the legacy floor "0").
// Returns the cleaned list or null when the input is not a valid rectangle set.
export function normalizeRooms(input) {
  if (!Array.isArray(input)) return null;
  const rooms = [];
  const seen = new Set();
  for (const [i, raw] of input.entries()) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const id = typeof raw.id === 'string' ? raw.id.trim() : '';
    const name = typeof raw.name === 'string' ? raw.name.trim() : '';
    if (!id || id.length > 80 || !name || name.length > 120) return null;
    if (seen.has(id)) return null;
    seen.add(id);
    let floorId = null;
    if (raw.floor_id !== undefined && raw.floor_id !== null && raw.floor_id !== '') {
      if (typeof raw.floor_id !== 'string' || raw.floor_id.length > 80) return null;
      floorId = raw.floor_id;
    }
    const { x, y, w, h } = raw;
    if ([x, y, w, h].some((n) => typeof n !== 'number' || !Number.isFinite(n))) return null;
    if (w <= 0 || h <= 0 || w > 1 || h > 1) return null;
    if (x < 0 || y < 0 || x + w > 1 || y + h > 1) return null;
    const r6 = (n) => Math.round(n * 1e6) / 1e6;
    const room = { id, name, x: r6(x), y: r6(y), w: r6(w), h: r6(h) };
    if (floorId) room.floor_id = floorId;
    rooms.push(room);
  }
  return rooms;
}

/* ====================== map v2 (task 15) ====================== */

export const LEGACY_FLOOR = '0'; // virtual id for task-09 single-image maps
export const POI_KINDS = ['toilet', 'restaurant', 'exit', 'elevator', 'stairs', 'info', 'other'];
export const NODE_KINDS = ['path', 'stairs', 'elevator'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Vertical hops (stairs / elevator between floors) cost a fixed, metres-ish
// length so multi-floor routes stay comparable to plain corridor distance.
export const LEVEL_COST = 8;
// Rooms/POIs/nodes live on a 0..100 grid; 1 unit ≈ 1 metre.
const GRID_MAX = 100;

function isFiniteCoord(n) {
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= GRID_MAX;
}

const r3 = (n) => Math.round(n * 1e3) / 1e3;

function dist(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

// Pure Dijkstra over the v2 graph. nodes: [{id, floor, x, y, kind}], edges:
// [{a, b, accessible}]. anchors: resolved {id, floor, x, y}. accessible=true
// skips edges marked not step-free. Returns {path, total} or null.
export function findRoute(nodes, edges, from, to, accessible) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const start = snapToNode(nodes, from);
  const goal = snapToNode(nodes, to);
  if (!start || !goal) return null;

  const adj = new Map(nodes.map((n) => [n.id, []]));
  for (const e of edges) {
    const a = byId.get(e.a);
    const b = byId.get(e.b);
    if (!a || !b) continue;
    const weight = a.floor === b.floor ? dist(a, b) : LEVEL_COST;
    if (!adj.has(e.a)) adj.set(e.a, []);
    if (!adj.has(e.b)) adj.set(e.b, []);
    if (accessible && !e.accessible) continue;
    adj.get(e.a).push({ to: e.b, w: weight });
    adj.get(e.b).push({ to: e.a, w: weight });
  }

  const distTo = new Map(nodes.map((n) => [n.id, Infinity]));
  const prev = new Map();
  distTo.set(start.id, 0);
  const open = [...nodes.map((n) => n.id)];
  while (open.length) {
    let cur = null;
    let best = Infinity;
    for (const id of open) {
      const d = distTo.get(id);
      if (d < best) { best = d; cur = id; }
    }
    if (cur === null || best === Infinity) break;
    open.splice(open.indexOf(cur), 1);
    if (cur === goal.id) break;
    for (const { to: nb, w } of adj.get(cur) ?? []) {
      if (!open.includes(nb)) continue;
      const nd = best + w;
      if (nd < distTo.get(nb)) {
        distTo.set(nb, nd);
        prev.set(nb, cur);
      }
    }
  }
  if (!Number.isFinite(distTo.get(goal.id))) return null;

  const path = [];
  for (let id = goal.id; id; id = prev.get(id)) {
    path.unshift(byId.get(id));
    if (id === start.id) break;
  }
  return { path, total: distTo.get(goal.id) };
}

// Snaps an anchor (room/POI position) to the nearest graph node on the SAME
// floor — a route never starts mid-air on the wrong level.
export function snapToNode(nodes, anchor) {
  let best = null;
  let bestD = Infinity;
  for (const n of nodes) {
    if (n.floor !== anchor.floor) continue;
    const d = dist(n, anchor);
    if (d < bestD) { bestD = d; best = n; }
  }
  return best;
}

// Turns a node path into per-floor polylines (for the SVG) and human-ish
// steps (walk legs + level changes with their node kind: stairs/elevator).
// `anchors` ({from,to}) are injected as pseudo-nodes so the route starts and
// ends at the exact room/POI centre (and their distances count towards the
// walk legs). Zero-length arrival walks are dropped from the steps unless a
// leg is the only one — the polylines always keep every floor touched.
export function describeRoute(path, floorInfo, anchors = {}) {
  const floors = floorInfo ?? new Map();
  const meta = (id) => floors.get(id) ?? { level: id, name: null };
  const pseudo = (a) => (a ? [{ floor: a.floor, x: a.x, y: a.y, kind: 'anchor' }] : []);
  const walk = [...pseudo(anchors.from), ...path, ...pseudo(anchors.to)];

  const points = [];
  const steps = [];
  let run = null;

  const pushRun = () => {
    if (!run) return;
    points.push({ floor: run.floor, level: meta(run.floor).level, name: meta(run.floor).name, points: run.points });
    const trivial = run.metres < 0.5 && run.points.length <= 2 && steps.length > 0;
    if (!trivial) {
      steps.push({
        type: 'walk',
        floor: run.floor,
        level: meta(run.floor).level,
        metres: r3(run.metres),
        points: run.points,
      });
    }
    run = null;
  };

  for (const [i, node] of walk.entries()) {
    if (!run || run.floor !== node.floor) {
      pushRun();
      run = { floor: node.floor, points: [[r3(node.x), r3(node.y)]], metres: 0 };
    } else {
      const prevNode = walk[i - 1];
      run.metres += dist(prevNode, node);
      run.points.push([r3(node.x), r3(node.y)]);
    }
    const next = walk[i + 1];
    if (next && next.floor !== node.floor) {
      pushRun();
      const kind = [node.kind, next.kind].find((k) => k === 'elevator' || k === 'stairs') ?? 'level';
      steps.push({ type: kind, floor: next.floor, level: meta(next.floor).level, metres: LEVEL_COST });
    }
  }
  pushRun();

  // The displayed total is the sum of the displayed legs (incl. anchor hops
  // and level changes), so steps and total always add up for the attendee.
  return {
    points,
    steps,
    total: Math.round(steps.reduce((sum, s) => sum + s.metres, 0)),
  };
}


export function createMapsRouter(pool) {
  const router = Router();

  async function findEvent(slug) {
    const { rows: [event] } = await pool.query('select id from events where slug = $1', [slug]);
    return event ?? null;
  }

  async function getMapRow(eventId) {
    const { rows: [row] } = await pool.query(
      'select id, image_path, width, height, rooms from maps where event_id = $1',
      [eventId]
    );
    return row ?? null;
  }

  function toPublic(row) {
    return {
      image_url: row?.image_path ? `/uploads/${basename(row.image_path)}` : null,
      width: row?.width ?? null,
      height: row?.height ?? null,
      rooms: row?.rooms ?? [],
    };
  }

  // Public: the floor plan for an event (image URL + rooms). Events without a
  // map still answer 200 with empty rooms so the viewer can render a hint.
  router.get('/:slug/map', async (req, res, next) => {
    try {
      const event = await findEvent(req.params.slug);
      if (!event) return res.status(404).json({ error: 'not_found' });
      res.json(toPublic(await getMapRow(event.id)));
    } catch (err) {
      next(err);
    }
  });

  // Admin: replace the room rectangles for an event's map.
  router.put('/:slug/map/rooms', requireRole('admin'), async (req, res, next) => {
    try {
      const event = await findEvent(req.params.slug);
      if (!event) return res.status(404).json({ error: 'not_found' });
      const rooms = normalizeRooms(req.body);
      if (!rooms) return res.status(400).json({ error: 'invalid_rooms' });
      await pool.query(
        `insert into maps (event_id, rooms) values ($1, $2::jsonb)
         on conflict (event_id) do update set rooms = excluded.rooms, updated_at = now()`,
        [event.id, JSON.stringify(rooms)]
      );
      res.json(toPublic(await getMapRow(event.id)));
    } catch (err) {
      next(err);
    }
  });

  // Admin: upload the floor-plan image (multipart field "file").
  router.post('/:slug/map/image', requireRole('admin'), withUpload(async (req, res, next) => {
    try {
      const event = await findEvent(req.params.slug);
      if (!event) return res.status(404).json({ error: 'not_found' });
      if (!req.file) return res.status(400).json({ error: 'no_file' });

      const sniffed = detectImage(req.file.buffer);
      if (!sniffed || !MIME_EXT.has(sniffed.mime)) {
        return res.status(400).json({ error: 'invalid_file' });
      }

      const dir = uploadDir();
      await mkdir(dir, { recursive: true });
      const filename = `map-${randomBytes(8).toString('hex')}${MIME_EXT.get(sniffed.mime)}`;
      await writeFile(join(dir, filename), req.file.buffer);

      // The previous image path must be read BEFORE the upsert: afterwards
      // the row already holds the new filename, so the old file would never
      // be found and deleted.
      const previous = await getMapRow(event.id);

      const { rows: [row] } = await pool.query(
        `insert into maps (event_id, image_path, width, height)
         values ($1, $2, $3, $4)
         on conflict (event_id) do update
           set image_path = excluded.image_path, width = excluded.width,
               height = excluded.height, updated_at = now()
         returning id, image_path, width, height, rooms, (xmax = 0) as inserted`,
        [event.id, filename, sniffed.width, sniffed.height]
      );

      // Best-effort cleanup of the replaced image (never the new one).
      if (previous?.image_path && previous.image_path !== filename) {
        unlink(join(dir, basename(previous.image_path))).catch(() => {});
      }

      res.status(row.inserted ? 201 : 200).json({ ok: true, ...toPublic(row) });
    } catch (err) {
      next(err);
    }
  }));

  /* ---------------- map v2 (task 15) ---------------- */

  async function getFloors(eventId) {
    const { rows } = await pool.query(
      `select id, level, name, image_path, width, height, ordinal
         from map_floors where event_id = $1
        order by ordinal, level, id`,
      [eventId]
    );
    return rows;
  }

  function floorPublic(row) {
    return {
      id: row.id,
      level: row.level,
      name: row.name,
      image_url: row.image_path ? `/uploads/${basename(row.image_path)}` : null,
      width: row.width ?? null,
      height: row.height ?? null,
      ordinal: row.ordinal,
    };
  }

  // The virtual legacy floor: id "0", shown whenever an event still uses the
  // task-09 single-image model (no map_floors rows yet, but image or rooms).
  function legacyFloor(mapRow, roomsCount) {
    if (mapRow?.image_path || roomsCount > 0) {
      return { id: LEGACY_FLOOR, level: LEGACY_FLOOR, name: null, image_url: mapRow?.image_path ? `/uploads/${basename(mapRow.image_path)}` : null, width: mapRow?.width ?? null, height: mapRow?.height ?? null, ordinal: 0 };
    }
    return null;
  }

  function poiPublic(row) {
    return {
      id: row.id,
      floor_id: row.floor_id ?? LEGACY_FLOOR,
      kind: row.kind,
      name: row.name,
      x: row.x,
      y: row.y,
      accessible: row.accessible,
    };
  }

  function nodePublic(row) {
    return { id: row.id, floor: row.floor_id ?? LEGACY_FLOOR, x: row.x, y: row.y, kind: row.kind };
  }

  // Full v2 payload: floors (or the legacy virtual floor), rooms from
  // maps.rooms (fallback: event config rooms on floor "0"), POIs and graph.
  async function buildV2(event) {
    const [floors, mapRow, config] = await Promise.all([
      getFloors(event.id),
      getMapRow(event.id),
      getEventConfig(pool, event.id),
    ]);
    const floorIds = new Set(floors.map((f) => f.id));

    const mapRooms = (mapRow?.rooms ?? []).map((r) => ({
      id: r.id,
      name: r.name,
      floor_id: r.floor_id && floorIds.has(r.floor_id) ? r.floor_id : LEGACY_FLOOR,
      x: r.x, y: r.y, w: r.w, h: r.h,
      source: 'map',
    }));
    const knownIds = new Set(mapRooms.map((r) => r.id));
    // Config rooms fill the map until the organizer draws real ones, so
    // search / routing work out of the box on a freshly imported event.
    const configRooms = (config?.rooms ?? [])
      .filter((r) => !knownIds.has(r.id))
      .map((r) => ({
        id: r.id,
        name: r.name,
        floor_id: LEGACY_FLOOR,
        x: (r.x ?? 0) / GRID_MAX,
        y: (r.y ?? 0) / GRID_MAX,
        w: (r.w ?? 0) / GRID_MAX,
        h: (r.h ?? 0) / GRID_MAX,
        source: 'config',
      }));

    const [pois, nodes, edges] = await Promise.all([
      pool.query('select * from map_pois where event_id = $1 order by name, id', [event.id]),
      pool.query('select * from map_nodes where event_id = $1 order by x, y, id', [event.id]),
      pool.query('select a, b, accessible from map_edges where event_id = $1', [event.id]),
    ]);

    // The virtual legacy floor only exists while the event has no real
    // floors yet — once the organizer adds map_floors rows, the task-09
    // image/rooms are superseded.
    const legacy = floors.length === 0 ? legacyFloor(mapRow, mapRooms.length) : null;
    return {
      floors: floors.map(floorPublic).concat(legacy ? [legacy] : []),
      rooms: mapRooms.concat(configRooms),
      pois: pois.rows.map(poiPublic),
      graph: {
        nodes: nodes.rows.map(nodePublic),
        edges: edges.rows.map((e) => ({ a: e.a, b: e.b, accessible: e.accessible })),
      },
    };
  }

  // Resolves a route anchor (roomId or poiId) to {id, floor, x, y} on the
  // 0..100 grid. Rooms come from maps.rooms first, then the event config.
  async function resolveAnchor(event, ref) {
    if (typeof ref !== 'string' || !ref.trim() || ref.length > 80) return null;
    const id = ref.trim();

    if (UUID_RE.test(id)) {
      const { rows: [poi] } = await pool.query(
        'select id, floor_id, x, y from map_pois where event_id = $1 and id = $2',
        [event.id, id]
      );
      if (poi) return { id: poi.id, floor: poi.floor_id ?? LEGACY_FLOOR, x: poi.x, y: poi.y };
    }

    const { rows: [mapRow] } = await pool.query(
      'select rooms from maps where event_id = $1',
      [event.id]
    );
    const mapRoom = (mapRow?.rooms ?? []).find((r) => r.id === id);
    if (mapRoom) {
      const floors = await getFloors(event.id);
      const floorIds = new Set(floors.map((f) => f.id));
      return {
        id: mapRoom.id,
        floor: mapRoom.floor_id && floorIds.has(mapRoom.floor_id) ? mapRoom.floor_id : LEGACY_FLOOR,
        x: (mapRoom.x + mapRoom.w / 2) * GRID_MAX,
        y: (mapRoom.y + mapRoom.h / 2) * GRID_MAX,
      };
    }

    const config = await getEventConfig(pool, event.id);
    const cfgRoom = (config?.rooms ?? []).find((r) => r.id === id);
    if (cfgRoom) {
      return {
        id: cfgRoom.id,
        floor: LEGACY_FLOOR,
        x: (cfgRoom.x ?? 0) + (cfgRoom.w ?? 0) / 2,
        y: (cfgRoom.y ?? 0) + (cfgRoom.h ?? 0) / 2,
      };
    }
    return null;
  }

  // Public: floors, rooms, POIs and graph for the map v2 viewer/editor.
  router.get('/:slug/map/v2', async (req, res, next) => {
    try {
      const event = await findEvent(req.params.slug);
      if (!event) return res.status(404).json({ error: 'not_found' });
      res.json(await buildV2(event));
    } catch (err) {
      next(err);
    }
  });

  // Public: a real route between two rooms/POIs (Dijkstra on the graph).
  // accessible=1 restricts the search to step-free edges. 404 no_route when
  // an anchor is unknown or the graph cannot connect the two.
  router.get('/:slug/map/route', async (req, res, next) => {
    try {
      const event = await findEvent(req.params.slug);
      if (!event) return res.status(404).json({ error: 'not_found' });
      const { from, to } = req.query;
      if (!from || !to) return res.status(400).json({ error: 'invalid_query' });
      const accessible = req.query.accessible === '1' || req.query.accessible === 'true';

      const [fromAnchor, toAnchor] = await Promise.all([
        resolveAnchor(event, String(from)),
        resolveAnchor(event, String(to)),
      ]);
      if (!fromAnchor || !toAnchor) return res.status(404).json({ error: 'no_route' });

      const [nodes, edgeRows, floors] = await Promise.all([
        pool.query('select id, floor_id, x, y, kind from map_nodes where event_id = $1', [event.id]),
        pool.query('select a, b, accessible from map_edges where event_id = $1', [event.id]),
        getFloors(event.id),
      ]);
      const graph = {
        nodes: nodes.rows.map(nodePublic),
        edges: edgeRows.rows,
      };
      let found = findRoute(graph.nodes, graph.edges, fromAnchor, toAnchor, accessible);
      if (!found
          && fromAnchor.floor === toAnchor.floor
          && !graph.nodes.some((n) => n.floor === fromAnchor.floor)) {
        // Out-of-the-box routing: while a floor has no corridor graph yet
        // (e.g. a freshly imported event whose rooms come from the event
        // config), same-floor requests fall back to a direct walk. Once
        // nodes exist, Dijkstra is authoritative — a disconnected graph
        // still answers 404 no_route.
        found = { path: [] };
      }
      if (!found) return res.status(404).json({ error: 'no_route' });

      const floorInfo = new Map(floors.map((f) => [f.id, { level: f.level, name: f.name }]));
      const out = describeRoute(found.path, floorInfo, { from: fromAnchor, to: toAnchor });
      res.json({ from: fromAnchor.id, to: toAnchor.id, accessible, ...out });
    } catch (err) {
      next(err);
    }
  });

  // Admin: create a floor.
  router.post('/:slug/map/floors', requireRole('admin'), async (req, res, next) => {
    try {
      const event = await findEvent(req.params.slug);
      if (!event) return res.status(404).json({ error: 'not_found' });
      const level = typeof req.body?.level === 'string' ? req.body.level.trim() : '';
      const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
      if (!level || level.length > 40 || !name || name.length > 120) {
        return res.status(400).json({ error: 'invalid_floor' });
      }
      let ordinal = req.body?.ordinal;
      if (!Number.isInteger(ordinal) || ordinal < 0 || ordinal > 999) {
        const { rows: [maxRow] } = await pool.query(
          'select coalesce(max(ordinal), -1) + 1 as next from map_floors where event_id = $1',
          [event.id]
        );
        ordinal = maxRow.next;
      }
      const { rows: [floor] } = await pool.query(
        `insert into map_floors (event_id, level, name, ordinal)
         values ($1, $2, $3, $4) returning id, level, name, image_path, width, height, ordinal`,
        [event.id, level, name, ordinal]
      );
      res.status(201).json({ ok: true, floor: floorPublic(floor) });
    } catch (err) {
      next(err);
    }
  });

  // Admin: update a floor (rename / re-level / reorder).
  router.put('/:slug/map/floors/:floorId', requireRole('admin'), async (req, res, next) => {
    try {
      const event = await findEvent(req.params.slug);
      if (!event) return res.status(404).json({ error: 'not_found' });
      const updates = [];
      const params = [];
      const body = req.body ?? {};
      if (body.level !== undefined) {
        if (typeof body.level !== 'string' || !body.level.trim() || body.level.trim().length > 40) {
          return res.status(400).json({ error: 'invalid_floor' });
        }
        params.push(body.level.trim());
        updates.push(`level = $${params.length}`);
      }
      if (body.name !== undefined) {
        if (typeof body.name !== 'string' || !body.name.trim() || body.name.trim().length > 120) {
          return res.status(400).json({ error: 'invalid_floor' });
        }
        params.push(body.name.trim());
        updates.push(`name = $${params.length}`);
      }
      if (body.ordinal !== undefined) {
        if (!Number.isInteger(body.ordinal) || body.ordinal < 0 || body.ordinal > 999) {
          return res.status(400).json({ error: 'invalid_floor' });
        }
        params.push(body.ordinal);
        updates.push(`ordinal = $${params.length}`);
      }
      if (!updates.length) return res.status(400).json({ error: 'invalid_floor' });
      params.push(event.id, req.params.floorId);
      const { rows: [floor] } = await pool.query(
        `update map_floors set ${updates.join(', ')}, updated_at = now()
          where event_id = $${params.length - 1} and id = $${params.length}
          returning id, level, name, image_path, width, height, ordinal`,
        params
      );
      if (!floor) return res.status(404).json({ error: 'not_found' });
      res.json({ ok: true, floor: floorPublic(floor) });
    } catch (err) {
      next(err);
    }
  });

  // Admin: delete a floor (its POIs / nodes / edges cascade).
  router.delete('/:slug/map/floors/:floorId', requireRole('admin'), async (req, res, next) => {
    try {
      const event = await findEvent(req.params.slug);
      if (!event) return res.status(404).json({ error: 'not_found' });
      const { rowCount } = await pool.query(
        'delete from map_floors where event_id = $1 and id = $2',
        [event.id, req.params.floorId]
      );
      if (!rowCount) return res.status(404).json({ error: 'not_found' });
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  // Admin: upload a floor-plan image for one floor (multipart field "file").
  router.post('/:slug/map/floors/:floorId/image', requireRole('admin'), withUpload(async (req, res, next) => {
    try {
      const event = await findEvent(req.params.slug);
      if (!event) return res.status(404).json({ error: 'not_found' });
      if (!req.file) return res.status(400).json({ error: 'no_file' });
      const sniffed = detectImage(req.file.buffer);
      if (!sniffed || !MIME_EXT.has(sniffed.mime)) {
        return res.status(400).json({ error: 'invalid_file' });
      }

      const dir = uploadDir();
      await mkdir(dir, { recursive: true });
      const filename = `map-${randomBytes(8).toString('hex')}${MIME_EXT.get(sniffed.mime)}`;
      await writeFile(join(dir, filename), req.file.buffer);

      const { rows: [previous] } = await pool.query(
        'select image_path from map_floors where event_id = $1 and id = $2',
        [event.id, req.params.floorId]
      );
      if (!previous) {
        unlink(join(dir, filename)).catch(() => {});
        return res.status(404).json({ error: 'not_found' });
      }

      const { rows: [floor] } = await pool.query(
        `update map_floors set image_path = $3, width = $4, height = $5, updated_at = now()
          where event_id = $1 and id = $2
          returning id, level, name, image_path, width, height, ordinal`,
        [event.id, req.params.floorId, filename, sniffed.width, sniffed.height]
      );
      if (previous.image_path && previous.image_path !== filename) {
        unlink(join(dir, basename(previous.image_path))).catch(() => {});
      }
      res.json({ ok: true, floor: floorPublic(floor) });
    } catch (err) {
      next(err);
    }
  }));

  // Admin: replace the corridor graph {nodes, edges}. Node ids may be given
  // (stable ids keep editor rounds clean) or generated. Nodes on floor "0"
  // are stored with floor_id = null (legacy map model).
  router.put('/:slug/map/graph', requireRole('admin'), async (req, res, next) => {
    try {
      const event = await findEvent(req.params.slug);
      if (!event) return res.status(404).json({ error: 'not_found' });
      const { nodes, edges } = req.body ?? {};
      if (!Array.isArray(nodes) || !Array.isArray(edges)) {
        return res.status(400).json({ error: 'invalid_graph' });
      }

      const floors = await getFloors(event.id);
      const floorIds = new Set(floors.map((f) => f.id));
      const cleanNodes = [];
      const nodeIds = new Set();
      for (const [i, raw] of nodes.entries()) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          return res.status(400).json({ error: 'invalid_nodes' });
        }
        const id = raw.id === undefined || raw.id === null || raw.id === '' ? randomUUID() : raw.id;
        if (typeof id !== 'string' || !UUID_RE.test(id) || nodeIds.has(id)) {
          return res.status(400).json({ error: 'invalid_nodes' });
        }
        nodeIds.add(id);
        const floor = raw.floor ?? LEGACY_FLOOR;
        if (floor !== LEGACY_FLOOR && (typeof floor !== 'string' || !floorIds.has(floor))) {
          return res.status(400).json({ error: 'invalid_nodes' });
        }
        if (!isFiniteCoord(raw.x) || !isFiniteCoord(raw.y)) {
          return res.status(400).json({ error: 'invalid_nodes' });
        }
        const kind = raw.kind === undefined || raw.kind === null || raw.kind === '' ? 'path' : raw.kind;
        if (!NODE_KINDS.includes(kind)) return res.status(400).json({ error: 'invalid_nodes' });
        cleanNodes.push({ id, floor: floor === LEGACY_FLOOR ? null : floor, x: raw.x, y: raw.y, kind });
      }

      const seen = new Set();
      const cleanEdges = [];
      for (const [i, raw] of edges.entries()) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          return res.status(400).json({ error: 'invalid_edges' });
        }
        const { a, b } = raw;
        if (typeof a !== 'string' || typeof b !== 'string' || !nodeIds.has(a) || !nodeIds.has(b) || a === b) {
          return res.status(400).json({ error: 'invalid_edges' });
        }
        const [x, y] = a < b ? [a, b] : [b, a]; // undirected: store once per pair
        const key = `${x}|${y}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const accessible = raw.accessible === undefined ? true : Boolean(raw.accessible);
        cleanEdges.push({ a: x, b: y, accessible });
      }

      const client = await pool.connect();
      try {
        await client.query('begin');
        await client.query('delete from map_edges where event_id = $1', [event.id]);
        await client.query('delete from map_nodes where event_id = $1', [event.id]);
        for (const n of cleanNodes) {
          await client.query(
            'insert into map_nodes (id, event_id, floor_id, x, y, kind) values ($1, $2, $3, $4, $5, $6)',
            [n.id, event.id, n.floor, n.x, n.y, n.kind]
          );
        }
        for (const e of cleanEdges) {
          await client.query(
            'insert into map_edges (event_id, a, b, accessible) values ($1, $2, $3, $4)',
            [event.id, e.a, e.b, e.accessible]
          );
        }
        await client.query('commit');
      } catch (txErr) {
        await client.query('rollback');
        throw txErr;
      } finally {
        client.release();
      }

      res.json({ ok: true, graph: (await buildV2(event)).graph });
    } catch (err) {
      next(err);
    }
  });

  // Admin: replace all POIs. Accepts a bare array or {pois: [...]}.
  router.put('/:slug/map/pois', requireRole('admin'), async (req, res, next) => {
    try {
      const event = await findEvent(req.params.slug);
      if (!event) return res.status(404).json({ error: 'not_found' });
      const input = Array.isArray(req.body) ? req.body : req.body?.pois;
      if (!Array.isArray(input)) return res.status(400).json({ error: 'invalid_pois' });

      const floors = await getFloors(event.id);
      const floorIds = new Set(floors.map((f) => f.id));
      const clean = [];
      const seen = new Set();
      for (const [i, raw] of input.entries()) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          return res.status(400).json({ error: 'invalid_pois' });
        }
        const id = raw.id === undefined || raw.id === null || raw.id === '' ? randomUUID() : raw.id;
        if (typeof id !== 'string' || !UUID_RE.test(id) || seen.has(id)) {
          return res.status(400).json({ error: 'invalid_pois' });
        }
        seen.add(id);
        const floor = raw.floor_id ?? LEGACY_FLOOR;
        if (floor !== LEGACY_FLOOR && (typeof floor !== 'string' || !floorIds.has(floor))) {
          return res.status(400).json({ error: 'invalid_pois' });
        }
        const name = typeof raw.name === 'string' ? raw.name.trim() : '';
        if (!name || name.length > 120) return res.status(400).json({ error: 'invalid_pois' });
        if (!POI_KINDS.includes(raw.kind)) return res.status(400).json({ error: 'invalid_pois' });
        if (!isFiniteCoord(raw.x) || !isFiniteCoord(raw.y)) {
          return res.status(400).json({ error: 'invalid_pois' });
        }
        clean.push({
          id,
          floor: floor === LEGACY_FLOOR ? null : floor,
          kind: raw.kind,
          name,
          x: raw.x,
          y: raw.y,
          accessible: raw.accessible === undefined ? true : Boolean(raw.accessible),
        });
      }

      const client = await pool.connect();
      try {
        await client.query('begin');
        await client.query('delete from map_pois where event_id = $1', [event.id]);
        for (const p of clean) {
          await client.query(
            `insert into map_pois (id, event_id, floor_id, kind, name, x, y, accessible)
             values ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [p.id, event.id, p.floor, p.kind, p.name, p.x, p.y, p.accessible]
          );
        }
        await client.query('commit');
      } catch (txErr) {
        await client.query('rollback');
        throw txErr;
      } finally {
        client.release();
      }

      const { rows } = await pool.query(
        'select * from map_pois where event_id = $1 order by name, id',
        [event.id]
      );
      res.json({ ok: true, pois: rows.map(poiPublic) });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

// Static serving for uploads at /uploads/<name>. Task 20 reuses this for
// speaker materials: non-images (pdf/pptx/txt/…) download as attachments and
// every response carries nosniff, so an uploaded file is never rendered —
// and never served as text/html.
const INLINE_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp']);

export function uploadsStatic() {
  const serve = express.static(uploadDir(), { fallthrough: false, maxAge: '1h' });
  return (req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (!INLINE_IMAGE_EXTS.has(extname(req.path).toLowerCase())) {
      res.setHeader('Content-Disposition', 'attachment');
    }
    serve(req, res, next);
  };
}
