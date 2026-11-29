/* Evvy — 3D venue map (task 28): three.js scene built from /map/3d.
   ES module, no build step; three comes from /vendor/three (see the import
   map in map3d.html), the addons resolve the bare 'three' specifier via it.

   Attendee mode: stacked floor slabs (floor-plan image as texture), extruded
   room blocks with labels, POI markers, "explode floors" slider, floor
   isolate chips, search, room sheets with sessions, glowing route tube with
   an animated "you" dot whose camera follows floor changes, translated step
   list, step-free toggle. prefers-reduced-motion disables every animation.

   Organizer mode (?edit=1, admins): per-floor elevation/height inputs.

   Mocked, like the 2D map: "you are here" is the room from the QR/link
   (?from=…) or the entrance — no real indoor positioning. If WebGL is
   unavailable the page renders a fallback card with a link to the 2D map;
   if the three module graph itself fails, the watchdog in map3d.html
   redirects to the 2D map. */
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { CSS2DRenderer, CSS2DObject } from 'three/addons/renderers/CSS2DRenderer.js';
import { getLang, setLang, nextLang, api } from './i18n.js';
import { MAP3D_I18N } from './i18n/map3d.js';
import { MAP_I18N, POI_ICONS } from './i18n/map.js';
import { getSession } from './auth.js';

window.__evvy3dBooted = true; // cancels the 2D watchdog in map3d.html

const EXPLODE_GAP = 60;  // metres of extra vertical separation per floor at 100%
const ROOM_H = 2.2;      // extruded room height (m)
const DOT_SPEED = 14;    // route dot speed (m/s)
const GRID = 100;

const params = new URLSearchParams(location.search);
const state = {
  lang: getLang(),
  me: null,
  slug: params.get('e') || '',
  urlFrom: params.get('from') || '',
  urlTo: params.get('to') || '',
  editFlag: params.get('edit') === '1',
  timeParam: params.get('t'),
  data: null,      // { floors, connectors } from /map/3d
  cfg: null,       // event config (sessions for room sheets)
  origin: '',
  dest: '',
  route: null,     // 3D route payload (points [x,y,z], steps with action)
  accessible: false,
  search: '',
  isolate: '',     // floor id or '' = all floors
  explode: 0,      // 0..1
  sheet: null,     // { type: 'room'|'poi', id } | null
  busy: false,
  notice: '',
  reduced: matchMedia('(prefers-reduced-motion: reduce)').matches,
};

const $main = document.getElementById('main');
const $status = document.getElementById('status');
const $sheetRoot = document.getElementById('sheetRoot');
const $langBtn = document.getElementById('langBtn');
const $title = document.getElementById('pageTitle');

// t() returns the merged table (current language over EN); every call site
// uses `t().key`. Rebuilt when the language changes (see the lang button).
let t = () => ({ ...MAP3D_I18N.en, ...MAP3D_I18N[state.lang] });
const esc = (s) => String(s == null ? '' : s)
  .replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const r2 = (n) => Math.round(n * 100) / 100;
const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

function toMin(hhmm) {
  const [h, m] = String(hhmm ?? '').split(':').map(Number);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return -1;
  return h * 60 + m;
}

function nowMin() {
  if (state.timeParam && /^\d{1,2}:\d{2}$/.test(state.timeParam)) return toMin(state.timeParam);
  const d = new Date();
  return d.getHours() * 60 + d.getMinutes();
}

/* ---------- lookups ---------- */

const floors = () => state.data?.floors ?? [];
const floorById = (id) => floors().find((f) => f.id === id) ?? null;

function floorLabel(id) {
  const f = floorById(id);
  if (f) return f.name || t().floorName.replace('{n}', f.level);
  return t().floorName.replace('{n}', id ?? '?');
}

// Everything searchable/routable: rooms and POIs with grid positions.
function anchors() {
  const out = [];
  for (const f of floors()) {
    for (const r of f.rooms ?? []) {
      out.push({ id: r.id, type: 'room', name: r.name, floorId: f.id, x: r.x + r.w / 2, y: r.y + r.h / 2 });
    }
    for (const p of f.pois ?? []) {
      out.push({ id: p.id, type: 'poi', name: p.name, kind: p.kind, floorId: f.id, x: p.x, y: p.y });
    }
  }
  return out;
}

const anchor = (id) => anchors().find((a) => a.id === id) ?? null;

function roomSessions(roomId) {
  return (state.cfg?.sessions ?? [])
    .filter((s) => s.room === roomId)
    .map((s) => ({ ...s, sMin: toMin(s.start), eMin: toMin(s.end) }))
    .filter((s) => s.sMin >= 0 && s.eMin > s.sMin)
    .sort((a, b) => a.sMin - b.sMin);
}

/* ---------- fallback (no WebGL) ---------- */

function renderFallback(reason) {
  $status?.remove();
  $title.textContent = t().title;
  $main.innerHTML = `
    <div class="card stack">
      <strong>${esc(t().webglTitle)}</strong>
      <p class="muted">${esc(t().webglHint)}</p>
      ${reason ? `<p class="small muted">${esc(reason)}</p>` : ''}
      <a class="btn primary block" href="/map.html?e=${encodeURIComponent(state.slug)}">${esc(t().view2d)}</a>
    </div>
    <p class="muted" style="text-align:center">${esc(t().poweredBy)}</p>`;
}

function webglOk() {
  try {
    const c = document.createElement('canvas');
    return Boolean(c.getContext('webgl2') || c.getContext('webgl'));
  } catch {
    return false;
  }
}

/* ---------- three.js scene ---------- */

let renderer = null;
let labelRenderer = null;
let scene = null;
let camera = null;
let controls = null;
let venueGroup = null;       // slabs + rooms + labels (rebuilt on data change)
let dynGroup = null;         // connectors, route tube, "you" dot, origin pin
const floorGroups = new Map(); // floorId -> THREE.Group
let roomMeshes = [];
let raycaster = null;

let routeCurve = null;       // CatmullRomCurve3 of the active route
let routeFloorAt = null;     // { cum: lengths, floors: floorId per point }
let routeLen = 0;
let dotMesh = null;
let dotU = 0;
let lastDotFloor = '';
let desiredTargetY = null;   // camera follow goal while crossing floors
let camGoal = null;          // search/fly-to goal
let camGoalActive = false;

// Vertical placement of a floor with the explode offset applied.
function floorBaseY(f) {
  const ord = Number.isFinite(f.ordinal) ? f.ordinal : floors().indexOf(f);
  return f.elevation + state.explode * ord * EXPLODE_GAP;
}

function resize() {
  const wrap = document.getElementById('glwrap');
  if (!wrap || !renderer) return;
  const w = wrap.clientWidth;
  const h = wrap.clientHeight;
  if (!w || !h) return;
  renderer.setSize(w, h, false);
  labelRenderer?.setSize(w, h);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
}

function initScene() {
  const wrap = document.getElementById('glwrap');
  renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 2));
  renderer.setSize(wrap.clientWidth, wrap.clientHeight);
  wrap.appendChild(renderer.domElement);

  labelRenderer = new CSS2DRenderer();
  labelRenderer.setSize(wrap.clientWidth, wrap.clientHeight);
  const le = labelRenderer.domElement;
  le.style.position = 'absolute';
  le.style.inset = '0';
  le.style.pointerEvents = 'none';
  wrap.appendChild(le);

  scene = new THREE.Scene();
  scene.background = new THREE.Color(cssVar('--bg') || '#0d0d12');

  camera = new THREE.PerspectiveCamera(50, wrap.clientWidth / wrap.clientHeight, 0.1, 4000);
  camera.position.set(-70, 120, 170);

  controls = new OrbitControls(camera, renderer.domElement);
  controls.target.set(50, 10, 50);
  controls.enableDamping = !state.reduced;
  controls.dampingFactor = 0.08;
  controls.maxPolarAngle = Math.PI / 2 - 0.04;
  controls.minDistance = 15;
  controls.maxDistance = 600;

  scene.add(new THREE.HemisphereLight(0xffffff, 0x333344, 1.15));
  const sun = new THREE.DirectionalLight(0xffffff, 1.6);
  sun.position.set(-60, 160, 90);
  scene.add(sun);

  venueGroup = new THREE.Group();
  dynGroup = new THREE.Group();
  scene.add(venueGroup, dynGroup);
  raycaster = new THREE.Raycaster();
  camGoal = new THREE.Vector3();

  new ResizeObserver(resize).observe(wrap);
}

// Disposes geometries/materials and — crucially for CSS2DObject — detaches
// the label DOM nodes, which the renderer never removes on its own.
function disposeGroup(group) {
  group.traverse((o) => {
    if (o.isCSS2DObject && o.element?.parentNode) o.element.remove();
    o.geometry?.dispose?.();
    const mats = Array.isArray(o.material) ? o.material : o.material ? [o.material] : [];
    for (const m of mats) m.dispose?.();
  });
  group.clear();
}

function lineEdges(geometry, color, opacity = 0.9) {
  return new THREE.LineSegments(
    new THREE.EdgesGeometry(geometry),
    new THREE.LineBasicMaterial({ color, transparent: true, opacity })
  );
}

function makeLabel(cls, text) {
  const el = document.createElement('div');
  el.className = cls;
  el.textContent = text;
  return new CSS2DObject(el);
}

function buildVenue() {
  disposeGroup(venueGroup);
  disposeGroup(dynGroup);
  floorGroups.clear();
  roomMeshes = [];

  const lineColor = new THREE.Color(cssVar('--line2') || '#888');
  const inkColor = new THREE.Color(cssVar('--ink') || '#eee');

  for (const f of floors()) {
    const g = new THREE.Group();
    g.position.y = floorBaseY(f);
    floorGroups.set(f.id, g);
    venueGroup.add(g);

    // translucent slab
    const slabGeo = new THREE.BoxGeometry(GRID, f.height, GRID);
    const slab = new THREE.Mesh(slabGeo, new THREE.MeshStandardMaterial({
      color: inkColor,
      transparent: true,
      opacity: 0.1,
      roughness: 1,
      metalness: 0,
      depthWrite: false,
    }));
    slab.position.set(GRID / 2, f.height / 2, GRID / 2);
    slab.renderOrder = 1;
    const slabEdges = lineEdges(slabGeo, lineColor, 0.5);
    slabEdges.position.copy(slab.position);
    g.add(slab, slabEdges);

    // floor-plan image as texture on top of the slab
    if (f.image_url) {
      const tex = new THREE.TextureLoader().load(f.image_url);
      tex.colorSpace = THREE.SRGBColorSpace;
      const plane = new THREE.Mesh(
        new THREE.PlaneGeometry(GRID, GRID),
        new THREE.MeshBasicMaterial({ map: tex, transparent: true, opacity: 0.82 })
      );
      plane.rotation.x = -Math.PI / 2;
      plane.position.set(GRID / 2, f.height + 0.08, GRID / 2);
      plane.renderOrder = 2;
      g.add(plane);
    }

    // extruded rooms with labels
    for (const r of f.rooms ?? []) {
      const geo = new THREE.BoxGeometry(Math.max(r.w, 1), ROOM_H, Math.max(r.h, 1));
      const color = new THREE.Color(r.color || '#6C8CFF');
      const mesh = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({
        color,
        transparent: true,
        opacity: 0.82,
        roughness: 0.55,
        metalness: 0.05,
        emissive: color,
        emissiveIntensity: 0.12,
      }));
      mesh.position.set(r.x + r.w / 2, f.height + ROOM_H / 2, r.y + r.h / 2);
      mesh.userData.roomId = r.id;
      mesh.renderOrder = 3;
      const edges = lineEdges(geo, color, 0.8);
      edges.position.copy(mesh.position);
      g.add(mesh, edges);
      roomMeshes.push(mesh);

      const label = makeLabel('r3label', r.name);
      label.position.set(r.x + r.w / 2, f.height + ROOM_H + 1.4, r.y + r.h / 2);
      g.add(label);
    }

    // POI markers (CSS2D so the emoji icons stay crisp and tappable)
    for (const p of f.pois ?? []) {
      const el = document.createElement('div');
      el.className = 'p3label';
      el.textContent = POI_ICONS[p.kind] ?? POI_ICONS.other;
      el.title = p.name;
      el.dataset.poi = p.id;
      const marker = new CSS2DObject(el);
      marker.position.set(p.x, f.height + 1.6, p.y);
      g.add(marker);
    }
  }

  applyIsolate();
  rebuildDynamic();
}

/* connectors (vertical shafts), origin pin, route tube + "you" dot */
function rebuildDynamic() {
  disposeGroup(dynGroup);
  const accent = new THREE.Color(cssVar('--accent') || '#E20074');

  // connector shafts between the linked floors
  for (const c of state.data?.connectors ?? []) {
    const fa = floorById(c.fromFloor);
    const fb = floorById(c.toFloor);
    if (!fa || !fb) continue;
    const shaft = new THREE.Mesh(
      new THREE.CylinderGeometry(0.9, 0.9, 1, 10),
      new THREE.MeshStandardMaterial({
        color: c.kind === 'elevator' ? 0x38bdf8 : 0xfbbf24,
        transparent: true,
        opacity: 0.55,
        emissive: c.kind === 'elevator' ? 0x38bdf8 : 0xfbbf24,
        emissiveIntensity: 0.4,
      })
    );
    const y0 = floorBaseY(fa) + fa.height;
    const y1 = floorBaseY(fb);
    shaft.scale.y = Math.max(y1 - y0, 0.5);
    shaft.position.set(c.ax ?? GRID / 2, (y0 + y1) / 2, c.ay ?? GRID / 2);
    shaft.visible = !state.isolate || c.fromFloor === state.isolate || c.toFloor === state.isolate;
    dynGroup.add(shaft);
  }

  // origin ("you are here") pin
  const origin = anchor(state.origin);
  const of = origin && floorById(origin.floorId);
  if (origin && of) {
    const pin = new THREE.Mesh(
      new THREE.CylinderGeometry(1.1, 1.1, 0.7, 14),
      new THREE.MeshStandardMaterial({ color: accent, emissive: accent, emissiveIntensity: 0.7 })
    );
    pin.position.set(origin.x, floorBaseY(of) + of.height + 0.4, origin.y);
    pin.visible = !state.isolate || origin.floorId === state.isolate;
    const label = makeLabel('r3label here', t().youAreHere);
    label.position.set(origin.x, floorBaseY(of) + of.height + 2.4, origin.y);
    label.visible = pin.visible;
    dynGroup.add(pin, label);
  }

  // route tube + "you" dot
  routeCurve = null;
  routeFloorAt = null;
  routeLen = 0;
  dotU = state.reduced ? 1 : 0;
  lastDotFloor = '';
  dotMesh = null;
  if (state.route) {
    const pts = [];
    const seq = [];
    for (const seg of state.route.points ?? []) {
      if (state.isolate && seg.floor !== state.isolate) continue;
      const f = floorById(seg.floor);
      if (!f) continue;
      const baseY = floorBaseY(f) + f.height + 0.35;
      // payload point = [x, planY, z=elevation] → three.js (x, up, planY as z)
      for (const [x, planY] of seg.points ?? []) {
        pts.push({ v: new THREE.Vector3(x, baseY, planY), floor: seg.floor });
        seq.push(seg.floor);
      }
    }
    if (pts.length >= 2) {
      const curve = new THREE.CatmullRomCurve3(pts.map((p) => p.v), false, 'catmullrom', 0.05);
      const tube = new THREE.Mesh(
        new THREE.TubeGeometry(curve, Math.min(pts.length * 12, 400), 0.5, 8, false),
        new THREE.MeshStandardMaterial({
          color: accent, emissive: accent, emissiveIntensity: 1.1, transparent: true, opacity: 0.95,
        })
      );
      dynGroup.add(tube);

      // cumulative polyline length → floor under a given progress u
      const cum = [0];
      for (let i = 1; i < pts.length; i++) {
        cum.push(cum[i - 1] + pts[i].v.distanceTo(pts[i - 1].v));
      }
      routeCurve = curve;
      routeLen = cum[cum.length - 1] || 1;
      routeFloorAt = { cum, floors: seq };

      dotMesh = new THREE.Mesh(
        new THREE.SphereGeometry(1.25, 16, 12),
        new THREE.MeshStandardMaterial({ color: 0xffffff, emissive: accent, emissiveIntensity: 0.9 })
      );
      dotMesh.position.copy(curve.getPointAt(0));
      dynGroup.add(dotMesh);
    }
  }
}

function floorAtProgress(u) {
  if (!routeFloorAt || !routeFloorAt.floors.length) return '';
  const { cum, floors: seq } = routeFloorAt;
  const s = Math.max(0, Math.min(1, u)) * cum[cum.length - 1];
  for (let i = 1; i < cum.length; i++) {
    if (s <= cum[i]) return seq[i];
  }
  return seq[seq.length - 1];
}

function updateDot(dt) {
  if (!routeCurve || !dotMesh) return;
  if (!state.reduced && routeLen > 0) {
    dotU = Math.min(1, dotU + (dt * DOT_SPEED) / routeLen);
  }
  dotMesh.position.copy(routeCurve.getPointAt(Math.max(0.0001, Math.min(1, dotU))));

  const current = floorAtProgress(dotU);
  if (current && current !== lastDotFloor) {
    lastDotFloor = current;
    const f = floorById(current);
    if (f) desiredTargetY = floorBaseY(f) + f.height + 6;
  }
}

function applyIsolate() {
  for (const [id, g] of floorGroups) g.visible = !state.isolate || id === state.isolate;
}

function flyTo(a) {
  const f = a && floorById(a.floorId);
  if (!f || !camGoal) return;
  camGoal.set(a.x, floorBaseY(f) + f.height, a.y);
  camGoalActive = true;
  if (state.reduced) { // no animation: jump straight to the goal
    controls.target.copy(camGoal);
    camGoalActive = false;
  }
}

let prevTs = 0;
function animate(ts) {
  requestAnimationFrame(animate);
  const dt = Math.min((ts - prevTs) / 1000, 0.1);
  prevTs = ts;
  if (!renderer) return;
  updateDot(dt);
  if (camGoalActive && camGoal) {
    controls.target.lerp(camGoal, 0.08);
    if (controls.target.distanceTo(camGoal) < 0.5) camGoalActive = false;
  }
  if (desiredTargetY !== null) {
    const ty = desiredTargetY;
    if (state.reduced) { // no animation: jump
      const d = ty - controls.target.y;
      controls.target.y = ty;
      camera.position.y += d;
      desiredTargetY = null;
    } else {
      const next = controls.target.y + (ty - controls.target.y) * 0.06;
      camera.position.y += next - controls.target.y;
      controls.target.y = next;
      if (Math.abs(ty - next) < 0.3) desiredTargetY = null;
    }
  }
  controls.update();
  renderer.render(scene, camera);
  labelRenderer.render(scene, camera);
}

/* ---------- tap → raycast rooms ---------- */

function wireCanvasTaps() {
  const canvas = renderer.domElement;
  let down = null;
  canvas.addEventListener('pointerdown', (e) => { down = { x: e.clientX, y: e.clientY, t: Date.now() }; });
  canvas.addEventListener('pointerup', (e) => {
    if (!down) return;
    const moved = Math.hypot(e.clientX - down.x, e.clientY - down.y);
    const held = Date.now() - down.t;
    down = null;
    if (moved > 8 || held > 600) return; // drag/long-press = camera control
    const rect = canvas.getBoundingClientRect();
    raycaster.setFromCamera(new THREE.Vector2(
      ((e.clientX - rect.left) / rect.width) * 2 - 1,
      -((e.clientY - rect.top) / rect.height) * 2 + 1
    ), camera);
    const hit = raycaster.intersectObjects(roomMeshes.filter((m) => m.visible && m.parent?.visible), false)[0];
    if (hit) openSheet('room', hit.object.userData.roomId);
  });
}

/* ---------- panels ---------- */

function searchResults() {
  const q = state.search.trim().toLowerCase();
  if (!q) return '';
  const hits = anchors().filter((a) => a.name.toLowerCase().includes(q)).slice(0, 12);
  if (!hits.length) return `<p class="muted">${esc(t().noResults)}</p>`;
  return `<div class="stack">${hits.map((a) => `
    <button class="item" data-open="${esc(a.id)}" data-otype="${a.type}">
      <strong>${a.type === 'poi' ? `${POI_ICONS[a.kind] ?? ''} ` : ''}${esc(a.name)}</strong>
      <span class="muted">${esc(floorLabel(a.floorId))}${a.type === 'poi' ? ` · ${esc(MAP_I18N[state.lang]?.poi ?? 'POI')}` : ''}</span>
    </button>`).join('')}</div>`;
}

function stepIcon(action) {
  return action === 'elevator' ? '🛗' : action === 'walk' ? '🚶' : '🪜';
}

function stepText(s) {
  if (s.action === 'walk') return `${esc(t().walk)} · ${Math.round(s.metres ?? 0)} m`;
  const key = s.action === 'stairs_up' ? 'stairsUp' : s.action === 'stairs_down' ? 'stairsDown' : 'elevator';
  return esc(t()[key].replace('{floor}', floorLabel(s.floor)));
}

function routeCard() {
  if (!state.route) return '';
  const from = anchor(state.route.from);
  const to = anchor(state.route.to);
  return `
    <div class="card hero" id="routeCard">
      <div class="row between wrap">
        <strong>${esc(t().routeFromTo
          .replace('{from}', from?.name ?? state.route.from)
          .replace('{to}', to?.name ?? state.route.to))}</strong>
        <span class="tag acc">${esc(t().totalMetres.replace('{n}', state.route.total ?? 0))}</span>
      </div>
      <div class="row wrap">
        <button class="chip ${state.accessible ? 'on' : ''}" id="accToggle" aria-pressed="${state.accessible}">♿ ${esc(t().stepFree)}</button>
        <button class="chip" id="clearRoute">${esc(t().clearRoute)}</button>
      </div>
      <div class="stack" id="stepList">
        <span class="eyebrow">${esc(t().steps)}</span>
        ${(state.route.steps ?? []).map((s, i) => `
          <div class="row steprow" data-action="${esc(s.action)}">
            <span class="num muted">${i + 1}.</span><span>${stepIcon(s.action)}</span>
            <span class="small">${stepText(s)}</span>
          </div>`).join('') || `<p class="muted">${esc(t().youAreHere)}</p>`}
      </div>
    </div>`;
}

function controlsCard() {
  return `
    <div class="card">
      <div class="sugg" role="tablist" id="floorChips">
        <button class="chip ${!state.isolate ? 'on' : ''}" data-floor="">🗼 ${esc(t().allFloors)}</button>
        ${floors().map((f) => `
          <button class="chip ${state.isolate === f.id ? 'on' : ''}" data-floor="${esc(f.id)}">${esc(floorLabel(f.id))}</button>`).join('')}
      </div>
      <label class="frow-label" for="m3explode">${esc(t().explode)}</label>
      <input type="range" id="m3explode" min="0" max="100" value="${Math.round(state.explode * 100)}">
    </div>`;
}

function editCard() {
  if (!(state.me?.role === 'admin' && state.editFlag)) return '';
  return `
    <div class="card stack" id="editCard">
      <strong>🛠️ ${esc(t().editMode)}</strong>
      <span class="small muted">${esc(t().editHint)}</span>
      ${floors().map((f) => `
        <div class="stack" data-floor-edit="${esc(f.id)}">
          <span class="small"><strong>${esc(floorLabel(f.id))}</strong></span>
          <div class="row wrap">
            <label class="small">${esc(t().elevation)}
              <input type="number" step="0.5" min="-200" max="2000" value="${r2(f.elevation)}" data-el="${esc(f.id)}">
            </label>
            <label class="small">${esc(t().floorHeight)}
              <input type="number" step="0.5" min="0.5" max="100" value="${r2(f.height)}" data-ht="${esc(f.id)}">
            </label>
          </div>
        </div>`).join('')}
      <button class="btn primary block" id="saveElevationBtn" ${state.busy ? 'disabled' : ''}>${state.busy ? esc(t().saving) : esc(t().save)}</button>
    </div>`;
}

function renderPanels() {
  const T = t();
  $title.textContent = T.title;
  $langBtn.textContent = state.lang.toUpperCase();
  const panels = document.getElementById('panels');
  if (!panels) return;
  panels.innerHTML = `
    ${state.notice ? `<div class="card" id="notice" style="border-color:var(--accent)"><p>${esc(state.notice)}</p></div>` : ''}
    <div class="card flat">
      <input type="search" id="m3search" placeholder="${esc(T.search)}" value="${esc(state.search)}" aria-label="${esc(T.search)}">
      <div id="m3results">${searchResults()}</div>
    </div>
    ${controlsCard()}
    ${routeCard()}
    ${editCard()}
    ${!state.route ? `<p class="muted small">${esc(T.tapHint)}</p>` : ''}
    <p class="muted" style="text-align:center">${esc(T.poweredBy)}</p>`;
  wirePanels();
}

let noticeTimer;
function flash(msg) {
  state.notice = msg;
  renderPanels();
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { state.notice = ''; renderPanels(); }, 3000);
}

function wirePanels() {
  const search = document.getElementById('m3search');
  if (search) {
    search.oninput = () => {
      state.search = search.value;
      document.getElementById('m3results').innerHTML = searchResults();
      wireResultButtons();
    };
  }
  wireResultButtons();

  for (const chip of document.querySelectorAll('#floorChips [data-floor]')) {
    chip.onclick = () => {
      state.isolate = chip.dataset.floor;
      applyIsolate();
      rebuildDynamic();
      renderPanels();
    };
  }

  const explode = document.getElementById('m3explode');
  if (explode) {
    explode.oninput = () => {
      state.explode = Number(explode.value) / 100;
      for (const [id, g] of floorGroups) {
        const f = floorById(id);
        if (f) g.position.y = floorBaseY(f);
      }
      rebuildDynamic();
    };
  }

  const acc = document.getElementById('accToggle');
  if (acc) acc.onclick = async () => {
    state.accessible = !state.accessible;
    if (state.dest) await computeRoute(state.dest);
    else renderPanels();
  };
  const clear = document.getElementById('clearRoute');
  if (clear) clear.onclick = () => {
    state.route = null;
    state.dest = '';
    desiredTargetY = null;
    rebuildDynamic();
    renderPanels();
  };

  const saveBtn = document.getElementById('saveElevationBtn');
  if (saveBtn) saveBtn.onclick = () => saveElevation();
}

function wireResultButtons() {
  for (const btn of document.querySelectorAll('#m3results [data-open]')) {
    btn.onclick = () => {
      const id = btn.dataset.open;
      const a = anchor(id);
      state.isolate = ''; // show the target floor even if one was isolated
      applyIsolate();
      if (a) flyTo(a);
      state.search = '';
      openSheet(btn.dataset.otype, id);
      renderPanels();
    };
  }
}

/* ---------- sheet (room / poi details) ---------- */

function sheetHtml() {
  if (!state.sheet) return '';
  const a = anchor(state.sheet.id);
  if (!a) return '';
  const isRoom = a.type === 'room';
  const sessions = isRoom ? roomSessions(a.id) : [];
  const now = nowMin();
  const nextId = sessions.find((s) => s.sMin > now)?.id;
  const back = MAP_I18N[state.lang]?.back ?? MAP_I18N.en.back;
  return `
    <div class="overlay" id="sheetOverlay">
      <div class="sheet" role="dialog" aria-label="${esc(a.name)}">
        <div class="row between wrap">
          <h2 style="margin:0">${isRoom ? '' : `${POI_ICONS[a.kind] ?? ''} `}${esc(a.name)}</h2>
          <span class="tag">${esc(floorLabel(a.floorId))}</span>
        </div>
        ${isRoom ? `
          <span class="eyebrow">${esc(t().sessionsHere)}</span>
          ${sessions.length ? sessions.map((s) => `
            <div class="item ${s.sMin <= now && now < s.eMin ? 'now' : ''}">
              <span class="row between wrap">
                <strong>${esc(s.title)}</strong>
                ${s.sMin <= now && now < s.eMin ? `<span class="tag acc">${esc(t().nowOn)}</span>` : s.id === nextId ? `<span class="tag">${esc(t().nextUp)}</span>` : ''}
              </span>
              <span class="muted num">${esc(s.start)}–${esc(s.end)}</span>
            </div>`).join('') : `<p class="muted">${esc(t().noSessions)}</p>`}
        ` : ''}
        <div class="row wrap">
          <button class="btn primary" id="sheetRouteBtn" style="flex:1">🧭 ${esc(t().routeHere)}</button>
          ${isRoom ? `<button class="btn" id="sheetHereBtn" style="flex:1">📍 ${esc(t().setHere)}</button>` : ''}
        </div>
        <button class="btn ghost block" id="sheetCloseBtn">${esc(back)}</button>
      </div>
    </div>`;
}

function openSheet(type, id) {
  state.sheet = { type, id };
  $sheetRoot.innerHTML = sheetHtml();
  wireSheet();
}

function closeSheet() {
  state.sheet = null;
  $sheetRoot.innerHTML = '';
}

function wireSheet() {
  const overlay = document.getElementById('sheetOverlay');
  if (!overlay) return;
  overlay.addEventListener('click', (e) => { if (e.target === overlay) closeSheet(); });
  document.getElementById('sheetCloseBtn')?.addEventListener('click', closeSheet);
  document.getElementById('sheetRouteBtn')?.addEventListener('click', async () => {
    const target = state.sheet?.id;
    closeSheet();
    await computeRoute(target);
  });
  document.getElementById('sheetHereBtn')?.addEventListener('click', () => {
    state.origin = state.sheet.id;
    state.route = null;
    state.dest = '';
    desiredTargetY = null;
    closeSheet();
    rebuildDynamic();
    renderPanels();
  });
}

/* POI markers are DOM (CSS2D): one delegated listener covers them all. */
document.addEventListener('click', (e) => {
  const poiEl = e.target.closest?.('.p3label[data-poi]');
  if (poiEl) openSheet('poi', poiEl.dataset.poi);
});

/* ---------- route actions ---------- */

async function computeRoute(destId) {
  if (!destId || !state.origin) return;
  if (destId === state.origin) { flash(t().youAreHere); return; }
  state.busy = true;
  renderPanels();
  try {
    const q = new URLSearchParams({ from: state.origin, to: destId, accessible: state.accessible ? '1' : '0' });
    state.route = await api(`/api/events/${encodeURIComponent(state.slug)}/map/3d/route?${q}`);
    state.dest = destId;
    rebuildDynamic();
    const dest = anchor(destId);
    if (dest) flyTo(dest);
  } catch (err) {
    console.error('[map3d] route error:', err?.stack || err);
    state.route = null;
    state.dest = '';
    rebuildDynamic();
    flash(err?.status === 404 ? t().noRoute : t().noRouteShort);
  } finally {
    state.busy = false;
  }
  renderPanels();
}

/* ---------- organizer: floor elevation/height ---------- */

async function saveElevation() {
  if (state.busy) return;
  // Capture the inputs BEFORE the busy re-render replaces them.
  const edits = [];
  for (const f of floors()) {
    const el = document.querySelector(`[data-el="${f.id}"]`);
    const ht = document.querySelector(`[data-ht="${f.id}"]`);
    if (!el && !ht) continue;
    const body = {};
    if (el) body.elevation = el.value.trim() === '' ? null : Number(el.value);
    if (ht) body.height = Number(ht.value);
    edits.push({ f, body });
  }
  state.busy = true;
  renderPanels();
  try {
    for (const { f, body } of edits) {
      const res = await api(`/api/events/${encodeURIComponent(state.slug)}/map/floors/${encodeURIComponent(f.id)}/elevation`, {
        method: 'PUT', body,
      });
      f.elevation = res.floor.elevation;
      f.height = res.floor.height;
    }
    buildVenue();
    flash(t().saved);
  } catch {
    flash(t().saveError);
  } finally {
    state.busy = false;
  }
  renderPanels();
}

/* ---------- boot ---------- */

async function loadEvents() {
  const events = await api('/api/events');
  if (!Array.isArray(events) || events.length === 0) return false;
  if (!state.slug) state.slug = events[0].slug;
  return true;
}

async function main() {
  document.getElementById('map2dLink').href =
    `/map.html${state.slug ? `?e=${encodeURIComponent(state.slug)}` : ''}`;
  $langBtn.onclick = () => {
    state.lang = nextLang(state.lang);
    setLang(state.lang);
    t = () => ({ ...MAP3D_I18N.en, ...MAP3D_I18N[state.lang] });
    $title.textContent = t().title;
    renderPanels();
  };

  if (!webglOk()) {
    renderFallback('');
    return;
  }

  state.me = await getSession().catch(() => null);
  $main.innerHTML = `
    <div class="glwrap" id="glwrap" aria-label="${esc(t().title)}"></div>
    <div id="panels" class="stack"></div>`;

  try {
    const ok = await loadEvents();
    if (!ok) {
      renderFallback(t().noResults);
      return;
    }
    state.cfg = await api(`/api/events/${encodeURIComponent(state.slug)}/config`);
    state.data = await api(`/api/events/${encodeURIComponent(state.slug)}/map/3d`);
  } catch (err) {
    renderFallback(err?.message ?? 'load failed');
    return;
  }

  // "You are here": QR/link room (?from=…), else the entrance, else first room.
  const ids = new Set(anchors().map((a) => a.id));
  state.origin = state.urlFrom && ids.has(state.urlFrom)
    ? state.urlFrom
    : (ids.has('entrance') ? 'entrance' : [...ids][0] ?? '');

  $status?.remove();
  initScene();
  buildVenue();
  wireCanvasTaps();
  renderPanels();
  requestAnimationFrame(animate);

  if (state.urlTo && ids.has(state.urlTo)) await computeRoute(state.urlTo);
}

main();
