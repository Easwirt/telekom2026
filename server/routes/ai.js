// AI routes (task 08): attendee Q&A assistant, admin "describe your event"
// draft config, AI quiz questions and AI-generated block pages. All LLM
// calls happen here on the server via server/llm.js — the API key never
// reaches the browser. The events router is path-scoped (assistant, quiz ai,
// pages) and must be mounted before live.js, which guards all /:slug paths.
import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { requireAuth, requireRole } from '../auth.js';
import { chat, chatJson, checkLimit, LlmError } from '../llm.js';
import { getEventConfig } from '../services/eventConfig.js';

function str(value, max) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function compact(obj) {
  const out = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined && value !== null) out[key] = value;
  }
  return out;
}

function slugify(text) {
  const slug = String(text)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug.slice(0, 100);
}

async function uniquePageSlug(pool, eventId, base) {
  let slug = base || 'page';
  for (let n = 2; n <= 60; n++) {
    const { rowCount } = await pool.query(
      'select 1 from pages where event_id = $1 and slug = $2',
      [eventId, slug]
    );
    if (!rowCount) return slug;
    slug = `${base}-${n}`;
  }
  return `${base || 'page'}-${randomUUID().slice(0, 8)}`;
}

// Maps LLM client failures to HTTP: not configured -> 503 `llm_unavailable`
// (task 21 contract), usage cap hit -> 429 `ai_limit_reached`, everything else
// (timeout, upstream HTTP error, unparsable JSON, empty answer) -> 502.
export function handleAiError(err, req, res, next) {
  if (err instanceof LlmError) {
    if (err.code === 'ai_limit_reached') return res.status(429).json({ error: 'ai_limit_reached' });
    const status = err.code === 'llm_not_configured' ? 503 : 502;
    const code = err.code === 'llm_not_configured' ? 'llm_unavailable' : err.code;
    return res.status(status).json({ error: code });
  }
  next(err);
}

// ---- Prompt builders ------------------------------------------------------

function draftMessages(description) {
  return [
    {
      role: 'system',
      content:
        'You draft event configs for Evvy, an event companion app. From the description, ' +
        'produce a realistic one-day schedule. Reply with ONLY a JSON object, no markdown:\n' +
        '{\n' +
        '  "event": { "name": string, "date": string },\n' +
        '  "rooms": [ { "id": "r1", "name": string, "capacity": number } ],\n' +
        '  "speakers": [ { "id": "sp1", "name": string, "role": string } ],\n' +
        '  "sessions": [ { "id": "s1", "title": string, "start": "HH:MM", "end": "HH:MM", "room": "r1", "speakers": ["sp1"], "tags": ["string"], "desc": string } ],\n' +
        '  "announcements": [ { "at": "HH:MM", "text": string } ]\n' +
        '}\n' +
        'Rules: consecutive ids (r1, r2, ...; sp1, ...; s1, ...); every session references a room id; ' +
        'sessions must not overlap within the same room; include at least one session; ' +
        'times as 24h HH:MM; texts in English. Event date "" if unknown.\n\n' +
        `DESCRIPTION:\n${description}`,
    },
  ];
}

// ---- Assistant v2 (task 21) -------------------------------------------------
// Grounded + validated: the model must answer from real event data and return
// candidate references; the server drops every id it cannot verify against the
// DB and builds deep links ONLY from an allow-list. Trivial questions (Wi-Fi,
// help desk) are answered straight from the config — no LLM call, no metering —
// and identical questions hit a 10-minute cache ("AI only when needed").

const ASSISTANT_CACHE_TTL_MS = 10 * 60 * 1000;
const assistantCache = new Map(); // key -> { at, payload }

const FALLBACK_ANSWERS = {
  en: "I don't have that information — please ask at the help desk.",
  sk: 'Túto informáciu nemám — opýtajte sa na infopulte.',
  de: 'Diese Information habe ich nicht — fragen Sie am Infopoint.',
};

const LANG_HINTS = {
  sk: ['ako', 'kde', 'kedy', 'co', 'čo', 'aky', 'aký', 'aka', 'aká', 'prosim', 'prosím', 'dakujem', 'ďakujem', 'kolko', 'koľko', 'kde', 'je', 'sa', 'na', 'moje', 'moj', '.session'],
  de: ['wie', 'wo', 'wann', 'was', 'ist', 'sind', 'der', 'die', 'das', 'und', 'bitte', 'danke', 'gibt', 'mein', 'meine', 'fur', 'für', 'koennen', 'können', 'ich'],
  en: ['what', 'where', 'when', 'how', 'which', 'who', 'please', 'thanks', 'can', 'does', 'the', 'and', 'need', 'show', 'tell', 'are', 'room', 'session'],
};

// user.lang unless the question is clearly written in another language:
// Slovak/German diacritics win outright, else keyword votes must clearly beat
// the fallback language.
export function detectQuestionLang(question, fallback = 'en') {
  const q = ` ${String(question).toLowerCase()} `;
  if (/[ľšťžôňŕĺ]/.test(q)) return 'sk';
  if (/[äöüß]/.test(q)) return 'de';
  const counts = { en: 0, sk: 0, de: 0 };
  for (const [lang, words] of Object.entries(LANG_HINTS)) {
    for (const w of words) if (q.includes(` ${w} `)) counts[lang] += 1;
  }
  let best = fallback;
  for (const lang of Object.keys(counts)) {
    if (lang !== fallback && counts[lang] >= 2 && counts[lang] > counts[fallback]) best = lang;
  }
  return best;
}

// Trivial questions answered from the config without any LLM call.
const WIFI_RE = /wi[\s-]?fi|wlan|ssid|password|passwort|heslo/;
const HELP_RE = /help[\s-]?desk|infopoint|info point|infopult|hotline|support/;
const TRIVIAL_TEXT = {
  en: {
    wifi: (w) => `Wi-Fi network: ${w.ssid ?? '—'}, password: ${w.password ?? '—'}.`,
    help: (h) => `Help desk: ${h}.`,
  },
  sk: {
    wifi: (w) => `Wi-Fi sieť: ${w.ssid ?? '—'}, heslo: ${w.password ?? '—'}.`,
    help: (h) => `Infopult (pomoc): ${h}.`,
  },
  de: {
    wifi: (w) => `WLAN-Netzwerk: ${w.ssid ?? '—'}, Passwort: ${w.password ?? '—'}.`,
    help: (h) => `Helpdesk: ${h}.`,
  },
};

export function trivialAnswer(question, config, lang) {
  const q = ` ${String(question).toLowerCase()} `;
  const t = TRIVIAL_TEXT[lang] ?? TRIVIAL_TEXT.en;
  const wifi = config?.event?.wifi ?? null;
  const helpdesk = config?.event?.helpdesk ?? null;
  const parts = [];
  if (WIFI_RE.test(q) && wifi && (wifi.ssid || wifi.password)) parts.push(t.wifi(wifi));
  if (HELP_RE.test(q) && helpdesk) parts.push(t.help(helpdesk));
  if (!parts.length) return null;
  return { answer: parts.join(' '), lang, sources: { sessions: [], rooms: [] }, links: [] };
}

function normalizeQuestionKey(question) {
  return String(question).toLowerCase().replace(/\s+/g, ' ').trim();
}

function assistantMessages(eventName, eventSlug, contextJson) {
  return [
    {
      role: 'system',
      content:
        `You are the Evvy event assistant for the event "${eventName}". ` +
        'Answer the attendee using ONLY the event data below. Be concise and concrete. ' +
        'Reply in the language of the question (English, Slovak or German). ' +
        'If the answer is not in the data, say you do not know and point to the help desk.\n\n' +
        'Also suggest tappable deep links. Reply with ONLY a JSON object, no markdown:\n' +
        '{ "answer": string, "sessionIds": [string], "roomIds": [string], "links": [ { "label": string, "href": string } ] }\n' +
        'Rules: "answer" is the reply text; sessionIds/roomIds are ids from the EVENT DATA you actually ' +
        'used (empty arrays when none); links are optional helpers. Allowed link hrefs ONLY:\n' +
        `"/?s=<sessionId>", "/map.html?e=${eventSlug}&to=<roomId>", "/map3d.html?e=${eventSlug}&to=<roomId>", "/trip.html?event=${eventSlug}", "/register.html?event=${eventSlug}", "/live.html?event=${eventSlug}", "/play.html?event=${eventSlug}".\n` +
        'When the attendee asks how to get to the event / plans their journey, suggest /trip.html?event=' + eventSlug + '; ' +
        'when they ask where a room is, also suggest the 3D walk-through /map3d.html?e=' + eventSlug + '&to=<roomId>.\n\n' +
        `EVENT DATA (JSON):\n${contextJson}`,
    },
  ];
}

// Lenient parse of the model reply: prefers the JSON contract, falls back to
// treating the whole text as the answer (so plain-text replies still work).
export function parseAssistantReply(text) {
  const raw = String(text ?? '').trim();
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
  const body = fenced ? fenced[1] : raw;
  const start = body.indexOf('{');
  if (start >= 0) {
    for (let end = body.lastIndexOf('}'); end > start; end--) {
      try {
        const parsed = JSON.parse(body.slice(start, end + 1));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof parsed.answer === 'string') {
          const ids = (v) =>
            Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()) : [];
          return {
            answer: parsed.answer,
            sessionIds: ids(parsed.sessionIds),
            roomIds: ids(parsed.roomIds),
            links: Array.isArray(parsed.links) ? parsed.links : [],
          };
        }
      } catch {
        /* shrink the window and retry */
      }
    }
  }
  return { answer: body, sessionIds: [], roomIds: [], links: [] };
}

// Only these link shapes may ever reach the browser (the href is rebuilt
// server-side from validated ids, so query noise in the model output is fine).
// Order matters: the deep-link patterns must be tried before any bare-path one.
const LINK_PATTERNS = [
  { re: /^\/\?(?:[^#]*&)?s=([A-Za-z0-9_-]{1,80})(?:&[^#]*)?$/, kind: 'session' },
  { re: /^\/map\.html(?:\?[^#]*)?$/, kind: 'room' },
  { re: /^\/map3d\.html(?:\?[^#]*)?$/, kind: 'room3d' },
  { re: /^\/trip\.html(?:\?[^#]*)?$/, kind: 'trip' },
  { re: /^\/register\.html(?:\?[^#]*)?$/, kind: 'register' },
  { re: /^\/live\.html(?:\?[^#]*)?$/, kind: 'live' },
  { re: /^\/play\.html(?:\?[^#]*)?$/, kind: 'play' },
];

const LINK_DEFAULT_LABEL = { session: 'Open session', room: 'Show route', room3d: '3D view', trip: 'Plan my trip', register: 'Register', live: 'Live', play: 'Quiz' };

// Builds deep links from the model's suggestions: only allow-listed paths,
// ids re-checked against the validated reference sets, hrefs rebuilt here.
export function buildAssistantLinks(rawLinks, eventSlug, valid) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(rawLinks) ? rawLinks.slice(0, 6) : []) {
    const href = String(typeof raw === 'object' && raw !== null ? raw?.href ?? '' : raw ?? '').trim();
    const label = String(typeof raw === 'object' && raw !== null ? raw?.label ?? '' : '').trim().slice(0, 60);
    if (!href || href.length > 500) continue;
    let kind = null;
    let id = null;
    for (const p of LINK_PATTERNS) {
      const m = href.match(p.re);
      if (m) {
        kind = p.kind;
        id = m[1] ?? null;
        break;
      }
    }
    if (!kind) continue; // not on the allow-list → dropped
    let finalHref = null;
    if (kind === 'session') {
      if (!valid.sessions.includes(id)) continue;
      finalHref = `/?s=${encodeURIComponent(id)}`;
    } else if (kind === 'room' || kind === 'room3d') {
      const to = href.match(/[?&]to=([A-Za-z0-9_-]{1,80})/)?.[1];
      if (!to || !valid.rooms.includes(to)) continue;
      const page = kind === 'room3d' ? 'map3d.html' : 'map.html';
      finalHref = `/${page}?e=${encodeURIComponent(eventSlug)}&to=${encodeURIComponent(to)}`;
    } else {
      finalHref = `/${kind}.html?event=${encodeURIComponent(eventSlug)}`;
    }
    if (seen.has(finalHref)) continue;
    seen.add(finalHref);
    out.push({ label: label || LINK_DEFAULT_LABEL[kind], href: finalHref });
  }
  return out;
}

function quizMessages(eventName, topic, count) {
  return [
    {
      role: 'system',
      content:
        'You write live-quiz questions for event audiences. Reply with ONLY a JSON object, no markdown:\n' +
        '{ "title": string, "questions": [ { "text": string, "options": [string, string, string, string], "correct": 0 } ] }\n' +
        `Rules: exactly ${count} question(s) about "${topic}" for the event "${eventName}". ` +
        'Each question has 4 short options; "correct" is the 0-based index of the single right answer. ' +
        'Only one option may be correct. Keep texts short and friendly.\n',
    },
  ];
}

function pageMessages(eventName, prompt) {
  return [
    {
      role: 'system',
      content:
        'You are the Evvy page builder. Compose a simple event page. Reply with ONLY a JSON object, no markdown:\n' +
        '{\n' +
        '  "title": string,\n' +
        '  "blocks": [\n' +
        '    { "type": "heading", "text": string },\n' +
        '    { "type": "text", "text": string },\n' +
        '    { "type": "image", "src": string, "alt": string },\n' +
        '    { "type": "list", "items": [string] },\n' +
        '    { "type": "button", "label": string, "href": string }\n' +
        '  ]\n' +
        '}\n' +
        `Rules: 4-8 blocks making a useful page about "${prompt}" for the event "${eventName}". ` +
        'Image src must be an https:// URL (https://picsum.photos/seed/<word>/800/500 works as a placeholder). ' +
        'Button href must be an https://, mailto: or # URL. No other block types.\n',
    },
  ];
}

// LLM output normalizers (the model is untrusted input) ----------------------
// Button/image hrefs and srcs must never be executable URLs (javascript: …).

// Only web, mail, in-page and same-origin targets are allowed.
export const SAFE_HREF_RE = /^(?:https?:|mailto:|#|\/)/;
// Image sources: web or same-origin/data URLs.
const SAFE_SRC_RE = /^(?:https?:\/\/|\/|data:image\/)/;

export function normalizeQuizQuestions(rawQuestions) {
  if (!Array.isArray(rawQuestions)) return [];
  const clean = [];
  for (const raw of rawQuestions.slice(0, 50)) {
    const text = str(raw?.text, 1000);
    if (!text) continue;
    const options = [
      ...new Set(
        (Array.isArray(raw?.options) ? raw.options : [])
          .slice(0, 6)
          .map((o) => str(o, 200))
          .filter(Boolean)
      ),
    ];
    if (options.length < 2) continue;
    const correct = raw?.correct;
    if (!Number.isInteger(correct) || correct < 0 || correct >= options.length) continue;
    clean.push({ text, options, correct });
  }
  return clean;
}

export function normalizeBlocks(rawBlocks) {
  if (!Array.isArray(rawBlocks)) return [];
  const blocks = [];
  for (const raw of rawBlocks.slice(0, 60)) {
    if (!raw || typeof raw !== 'object') continue;
    if (raw.type === 'heading') {
      const text = str(raw.text, 200);
      if (text) blocks.push({ type: 'heading', text });
    } else if (raw.type === 'text') {
      const text = str(raw.text, 2000);
      if (text) blocks.push({ type: 'text', text });
    } else if (raw.type === 'image') {
      const src = str(raw.src, 1000);
      if (SAFE_SRC_RE.test(src)) {
        blocks.push({ type: 'image', src, alt: str(raw.alt, 300) });
      }
    } else if (raw.type === 'list') {
      const items = (Array.isArray(raw.items) ? raw.items : [])
        .slice(0, 20)
        .map((item) => str(item, 300))
        .filter(Boolean);
      if (items.length) blocks.push({ type: 'list', items });
    } else if (raw.type === 'button') {
      const label = str(raw.label, 100);
      const href = str(raw.href, 1000);
      if (label && href && SAFE_HREF_RE.test(href)) blocks.push({ type: 'button', label, href });
    }
  }
  return blocks;
}

function normalizeEventDraft(parsed) {
  if (!parsed || typeof parsed !== 'object') return null;
  const sessionsIn = Array.isArray(parsed.sessions) ? parsed.sessions : [];
  if (sessionsIn.length === 0) return null;

  const rooms = (Array.isArray(parsed.rooms) ? parsed.rooms : []).slice(0, 20).map((raw, i) =>
    compact({
      id: str(raw?.id, 80) || `r${i + 1}`,
      name: str(raw?.name, 200) || `Room ${i + 1}`,
      capacity: Number.isFinite(raw?.capacity) ? Math.max(0, Math.round(raw.capacity)) : undefined,
    })
  );
  const roomIds = new Set(rooms.map((r) => r.id));

  const speakers = [];
  for (const [i, raw] of (Array.isArray(parsed.speakers) ? parsed.speakers : []).slice(0, 50).entries()) {
    const name = str(raw?.name, 200);
    if (!name) continue;
    speakers.push(compact({ id: str(raw?.id, 80) || `sp${i + 1}`, name, role: str(raw?.role, 200) || undefined }));
  }
  const speakerIds = new Set(speakers.map((s) => s.id));

  const sessions = [];
  for (const [i, raw] of sessionsIn.slice(0, 50).entries()) {
    const room = str(raw?.room, 80);
    const speakersRef = (Array.isArray(raw?.speakers) ? raw.speakers : [])
      .slice(0, 10)
      .map((s) => str(s, 80))
      .filter((s) => speakerIds.has(s));
    sessions.push(
      compact({
        id: str(raw?.id, 80) || `s${i + 1}`,
        title: str(raw?.title, 200) || `Session ${i + 1}`,
        start: str(raw?.start, 20),
        end: str(raw?.end, 20),
        room: room && roomIds.has(room) ? room : room || undefined,
        speakers: speakersRef.length ? speakersRef : undefined,
        tags: (Array.isArray(raw?.tags) ? raw.tags : []).slice(0, 8).map((t) => str(t, 40)).filter(Boolean),
        desc: str(raw?.desc, 1000) || undefined,
      })
    );
  }

  const announcements = (Array.isArray(parsed.announcements) ? parsed.announcements : [])
    .slice(0, 20)
    .map((raw) => compact({ at: str(raw?.at, 20), text: str(raw?.text, 500) || undefined }))
    .filter((a) => a.text);

  const people = (Array.isArray(parsed.people) ? parsed.people : []).slice(0, 50).map((raw) =>
    compact({
      name: str(raw?.name, 200) || undefined,
      from: str(raw?.from, 200) || undefined,
      role: str(raw?.role, 200) || undefined,
      tags: (Array.isArray(raw?.tags) ? raw.tags : []).slice(0, 8).map((t) => str(t, 40)).filter(Boolean),
      langs: (Array.isArray(raw?.langs) ? raw.langs : []).slice(0, 8).map((l) => str(l, 8)).filter(Boolean),
    })
  ).filter((p) => p.name);

  const draft = compact({
    event: compact({
      name: str(parsed.event?.name, 200) || 'Untitled event',
      date: str(parsed.event?.date, 40) || undefined,
    }),
    rooms: rooms.length ? rooms : undefined,
    speakers: speakers.length ? speakers : undefined,
    sessions,
    announcements: announcements.length ? announcements : undefined,
    people: people.length ? people : undefined,
  });
  return draft;
}

// ---- Routers ---------------------------------------------------------------

export function createAiEventsRouter(pool) {
  const router = Router();

  async function loadEvent(req, res, next) {
    try {
      const { rows } = await pool.query(
        'select id, slug, name, updated_at from events where slug = $1 limit 1',
        [req.params.slug]
      );
      if (!rows[0]) return res.status(404).json({ error: 'not_found' });
      req.event = rows[0];
      next();
    } catch (err) {
      next(err);
    }
  }

  // Attendee assistant v2 (task 21): grounded in config + the user's agenda +
  // map POIs; validates the model's references, allow-lists links, caches
  // identical questions for 10 min, answers trivial questions from config
  // without the LLM, and meters/caps every real LLM call (429 when capped).
  router.post('/:slug/assistant', requireAuth, loadEvent, async (req, res, next) => {
    try {
      const question = str(req.body?.question, 2000);
      if (question.length < 1) return res.status(400).json({ error: 'invalid_question' });

      const config = await getEventConfig(pool, req.event.slug);
      if (!config) return res.status(404).json({ error: 'not_found' });

      // Language: the user's profile language unless the question clearly
      // differs; an explicit ?lang body value wins when valid.
      const fallbackLang = ['en', 'sk', 'de'].includes(req.body?.lang) ? req.body.lang : req.user.lang;
      const lang = detectQuestionLang(question, fallbackLang);

      // "AI only when needed": trivial config questions and cached questions
      // never reach the LLM (and never touch ai_usage).
      const trivial = trivialAnswer(question, config, lang);
      if (trivial) return res.json(trivial);

      const version = new Date(req.event.updated_at ?? 0).getTime();
      const cacheKey = `${req.event.slug}|${lang}|${version}|${normalizeQuestionKey(question)}`;
      const cached = assistantCache.get(cacheKey);
      if (cached && Date.now() - cached.at < ASSISTANT_CACHE_TTL_MS) {
        return res.json(cached.payload);
      }

      // Context = config + the user's agenda + map POIs (tables checked via
      // to_regclass so a partial deployment still works).
      const agenda = [];
      const pois = [];
      if (req.user?.id) {
        const hasAgenda = await pool.query(`select to_regclass('agenda_items') as reg`);
        if (hasAgenda.rows[0]?.reg) {
          const { rows } = await pool.query(
            `select session_id from agenda_items where user_id = $1 and event_id = $2 limit 50`,
            [req.user.id, req.event.id]
          );
          agenda.push(...rows.map((r) => r.session_id));
        }
      }
      const hasPois = await pool.query(`select to_regclass('map_pois') as reg`);
      if (hasPois.rows[0]?.reg) {
        const { rows } = await pool.query(
          `select kind, name from map_pois where event_id = $1 limit 60`,
          [req.event.id]
        );
        pois.push(...rows.map((p) => ({ kind: p.kind, name: p.name })));
      }
      const context = JSON.stringify({
        event: config.event,
        rooms: config.rooms,
        sessions: config.sessions,
        announcements: config.announcements,
        people: config.people,
        myAgenda: agenda,
        mapPois: pois,
      });

      await checkLimit(pool, { userId: req.user.id });
      const reply = await chat({
        messages: [
          ...assistantMessages(req.event.name, req.event.slug, context),
          { role: 'user', content: question },
        ],
        meter: { pool, eventId: req.event.id, userId: req.user.id, feature: 'assistant' },
      });
      const parsed = parseAssistantReply(reply);
      const answer = parsed.answer.trim().slice(0, 4000);
      if (!answer) throw new LlmError('llm_bad_response');

      // Validate every candidate id against the DB; unknown ids are dropped.
      const wanted = (arr) =>
        [...new Set(arr.map((s) => String(s).trim().slice(0, 80)).filter((s) => /^[A-Za-z0-9_-]{1,80}$/.test(s)))].slice(0, 20);
      const sIds = wanted(parsed.sessionIds);
      const rIds = wanted(parsed.roomIds);
      const [sRows, rRows] = await Promise.all([
        sIds.length
          ? pool.query(`select id from sessions where event_id = $1 and id = any($2::text[])`, [req.event.id, sIds])
          : Promise.resolve({ rows: [] }),
        rIds.length
          ? pool.query(`select id from rooms where event_id = $1 and id = any($2::text[])`, [req.event.id, rIds])
          : Promise.resolve({ rows: [] }),
      ]);
      const valid = { sessions: sRows.rows.map((r) => r.id), rooms: rRows.rows.map((r) => r.id) };
      const links = buildAssistantLinks(parsed.links, req.event.slug, valid);

      // The model claimed facts (ids/links) but none survived validation:
      // the answer may be hallucinated — fall back to the safe reply.
      const claimed = parsed.sessionIds.length + parsed.roomIds.length + (Array.isArray(parsed.links) ? parsed.links.length : 0);
      if (claimed > 0 && valid.sessions.length === 0 && valid.rooms.length === 0 && links.length === 0) {
        const payload = {
          answer: FALLBACK_ANSWERS[lang] ?? FALLBACK_ANSWERS.en,
          lang,
          sources: { sessions: [], rooms: [] },
          links: [],
        };
        assistantCache.set(cacheKey, { at: Date.now(), payload });
        return res.json(payload);
      }

      const payload = {
        answer,
        lang,
        sources: { sessions: valid.sessions, rooms: valid.rooms },
        links,
      };
      assistantCache.set(cacheKey, { at: Date.now(), payload });
      if (assistantCache.size > 500) {
        // keep the cache bounded: drop the oldest quarter
        const keys = [...assistantCache.keys()].slice(0, Math.ceil(assistantCache.size / 4));
        for (const k of keys) assistantCache.delete(k);
      }
      res.json(payload);
    } catch (err) {
      next(err);
    }
  });

  // Recommendations (task 21): top 3 sessions by tag overlap with the user's
  // agenda, scored in JS; the LLM only writes a one-line reason and any LLM
  // failure degrades to empty reasons — the list itself is always real data.
  router.get('/:slug/recommendations', requireAuth, loadEvent, async (req, res, next) => {
    try {
      const config = await getEventConfig(pool, req.event.slug);
      if (!config) return res.status(404).json({ error: 'not_found' });
      const sessions = Array.isArray(config.sessions) ? config.sessions : [];

      // The user's agenda (when the table exists) drives the tag weights.
      let agendaIds = [];
      const hasAgenda = await pool.query(`select to_regclass('agenda_items') as reg`);
      if (hasAgenda.rows[0]?.reg) {
        const { rows } = await pool.query(
          `select session_id from agenda_items where user_id = $1 and event_id = $2 limit 50`,
          [req.user.id, req.event.id]
        );
        agendaIds = rows.map((r) => r.session_id);
      }
      const agendaSet = new Set(agendaIds);

      // Tag overlap score: tags of the sessions on the user's agenda.
      const tagWeight = new Map();
      for (const s of sessions) {
        if (!agendaSet.has(s.id)) continue;
        for (const tag of Array.isArray(s.tags) ? s.tags : []) {
          tagWeight.set(tag, (tagWeight.get(tag) ?? 0) + 1);
        }
      }
      const scored = sessions
        .filter((s) => !agendaSet.has(s.id))
        .map((s) => {
          const tags = Array.isArray(s.tags) ? s.tags : [];
          const score = tags.reduce((sum, tag) => sum + (tagWeight.get(tag) ?? 0), 0);
          return { session: s, score };
        });
      // With agenda overlap: score first; without: schedule order.
      scored.sort((a, b) => b.score - a.score);
      const top = scored.slice(0, 3);

      const items = top.map(({ session }) => ({
        sessionId: session.id,
        title: session.title,
        start: session.start,
        end: session.end,
        room: session.room ?? null,
        roomName: config.rooms?.find((r) => r.id === session.room)?.name ?? null,
        tags: Array.isArray(session.tags) ? session.tags : [],
        reason: '',
      }));

      // One LLM call writes the one-line reasons; failure = empty reasons.
      if (items.length) {
        try {
          await checkLimit(pool, { userId: req.user.id });
          const parsed = await chatJson({
            messages: [
              {
                role: 'system',
                content:
                  `You write one-line recommendations for attendees of the event "${req.event.name}". ` +
                  'Reply with ONLY a JSON object, no markdown:\n' +
                  '{ "reasons": [ { "sessionId": string, "reason": string } ] }\n' +
                  'Rules: exactly one entry per given session, "reason" <= 120 chars, in English, ' +
                  'grounded ONLY in the session data given (no invented facts).',
              },
              {
                role: 'user',
                content: JSON.stringify({ agenda: agendaIds, sessions: items }),
              },
            ],
            meter: { pool, eventId: req.event.id, userId: req.user.id, feature: 'recommendations' },
          });
          const reasons = new Map(
            (Array.isArray(parsed?.reasons) ? parsed.reasons : [])
              .filter((r) => r && typeof r.sessionId === 'string')
              .map((r) => [r.sessionId, String(r.reason ?? '').trim().slice(0, 140)])
          );
          for (const item of items) item.reason = reasons.get(item.sessionId) ?? '';
        } catch {
          /* LLM unavailable or capped — recommendations still work */
        }
      }

      res.json(items);
    } catch (err) {
      next(err);
    }
  });

  // AI quiz questions -> a real task-07 quiz (draft state), same tables.
  router.post('/:slug/quizzes/ai', requireRole('admin', 'staff'), loadEvent, async (req, res, next) => {
    try {
      const topic = str(req.body?.topic, 200);
      if (topic.length < 1) return res.status(400).json({ error: 'invalid_topic' });
      const count = req.body?.count ?? 5;
      if (!Number.isInteger(count) || count < 1 || count > 20) {
        return res.status(400).json({ error: 'invalid_count' });
      }

      const parsed = await chatJson({ messages: quizMessages(req.event.name, topic, count) });
      const questions = normalizeQuizQuestions(parsed?.questions).slice(0, count);
      if (questions.length < count) return res.status(502).json({ error: 'ai_bad_response' });

      const client = await pool.connect();
      try {
        await client.query('begin');
        const title = str(parsed?.title, 200) || `${topic} quiz`;
        const { rows: [quiz] } = await client.query(
          `insert into quizzes (event_id, title, kind) values ($1, $2, 'quiz') returning *`,
          [req.event.id, title]
        );
        const out = [];
        for (const [position, q] of questions.entries()) {
          const { rows: [row] } = await client.query(
            `insert into quiz_questions (quiz_id, "text", options, correct, position)
             values ($1, $2, $3::jsonb, $4, $5) returning *`,
            [quiz.id, q.text, JSON.stringify(q.options), q.correct, position]
          );
          out.push({
            id: row.id,
            quiz_id: row.quiz_id,
            text: row.text,
            options: row.options,
            correct: row.correct,
            position: row.position,
          });
        }
        await client.query('commit');
        res.status(201).json({
          id: quiz.id,
          event_id: quiz.event_id,
          title: quiz.title,
          kind: quiz.kind,
          state: quiz.state,
          current_question_id: quiz.current_question_id,
          created_at: quiz.created_at,
          questions: out,
        });
      } catch (err) {
        await client.query('rollback');
        throw err;
      } finally {
        client.release();
      }
    } catch (err) {
      next(err);
    }
  });

  // AI page builder: stores a block page and returns it (with its slug).
  router.post('/:slug/pages/ai', requireRole('admin', 'staff'), loadEvent, async (req, res, next) => {
    try {
      const prompt = str(req.body?.prompt, 1000);
      if (prompt.length < 1) return res.status(400).json({ error: 'invalid_prompt' });

      const parsed = await chatJson({ messages: pageMessages(req.event.name, prompt) });
      const blocks = normalizeBlocks(parsed?.blocks);
      if (blocks.length === 0) return res.status(502).json({ error: 'ai_bad_response' });
      const title = str(parsed?.title, 200) || prompt.slice(0, 80);

      const slug = await uniquePageSlug(pool, req.event.id, slugify(title));
      const { rows: [page] } = await pool.query(
        `insert into pages (event_id, slug, title, blocks)
         values ($1, $2, $3, $4::jsonb)
         returning id, event_id, slug, title, blocks, created_at`,
        [req.event.id, slug, title, JSON.stringify(blocks)]
      );
      res.status(201).json(page);
    } catch (err) {
      next(err);
    }
  });

  // Public page read — no login (visitors follow a QR/link).
  // Task 22: pages flagged staff_only (e.g. the staff instructions) answer
  // 404 here for everyone except signed-in admin/staff.
  router.get('/:slug/pages/:page', loadEvent, async (req, res, next) => {
    try {
      const { rows: [page] } = await pool.query(
        `select slug, title, blocks, staff_only, created_at
           from pages
          where event_id = $1 and slug = $2
          limit 1`,
        [req.event.id, req.params.page]
      );
      if (!page) return res.status(404).json({ error: 'not_found' });
      const isStaffish = req.user && (req.user.role === 'admin' || req.user.role === 'staff');
      if (page.staff_only && !isStaffish) return res.status(404).json({ error: 'not_found' });
      const { staff_only, ...out } = page;
      res.json(out);
    } catch (err) {
      next(err);
    }
  });

  router.use(handleAiError);
  return router;
}

// Admin/staff AI helpers mounted at /api/admin/ai. Nothing is saved here:
// the draft config is returned for review and can be applied through the
// task-04 PUT /api/admin/events/:slug/config.
export function createAdminAiRouter(pool) {
  const router = Router();
  router.use(requireRole('admin', 'staff'));

  router.post('/event-draft', async (req, res, next) => {
    try {
      const description = str(req.body?.description, 4000);
      if (description.length < 1) return res.status(400).json({ error: 'invalid_description' });
      const parsed = await chatJson({ messages: draftMessages(description) });
      const draft = normalizeEventDraft(parsed);
      if (!draft) return res.status(502).json({ error: 'ai_bad_response' });
      res.json(draft);
    } catch (err) {
      next(err);
    }
  });

  router.use(handleAiError);
  return router;
}
