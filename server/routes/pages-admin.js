// Page management for organizers (task 19), mounted at /api/admin/events
// (one line in app.js). Reads here are admin/staff; writes are admin/staff
// (matches the task-08 AI page builder). The public read of a page lives in
// ai.js (GET /api/events/:slug/pages/:page) and is NOT touched — this router
// only writes. Draft protection for public reads comes from the task-19
// guard on the events router.
//
// Block types: heading | text | list | faq | sponsors
//   { type:'heading', text }
//   { type:'text',    text }
//   { type:'list',    items:[string] }
//   { type:'faq',     items:[{ q, a }] }
//   { type:'sponsors', items:[{ name, tier, url, logo }] }
import { Router } from 'express';
import { requireRole } from '../auth.js';

const PAGE_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
// Same URL policies as the task-08 normalizer: no executable targets.
const SAFE_HREF_RE = /^(?:https?:|mailto:|#|\/)/;
const SAFE_SRC_RE = /^(?:https?:\/\/|\/|data:image\/)/;

function str(value, max) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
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
    } else if (raw.type === 'list') {
      const items = (Array.isArray(raw.items) ? raw.items : [])
        .slice(0, 20)
        .map((item) => str(item, 300))
        .filter(Boolean);
      if (items.length) blocks.push({ type: 'list', items });
    } else if (raw.type === 'faq') {
      const items = (Array.isArray(raw.items) ? raw.items : [])
        .slice(0, 30)
        .map((item) => ({ q: str(item?.q, 300), a: str(item?.a, 2000) }))
        .filter((item) => item.q && item.a);
      if (items.length) blocks.push({ type: 'faq', items });
    } else if (raw.type === 'sponsors') {
      const items = (Array.isArray(raw.items) ? raw.items : [])
        .slice(0, 50)
        .map((item) => ({
          name: str(item?.name, 200),
          tier: str(item?.tier, 80),
          url: str(item?.url, 500),
          logo: str(item?.logo, 500),
        }))
        .filter((item) => item.name && SAFE_HREF_RE.test(item.url) && SAFE_SRC_RE.test(item.logo || '/'));
      if (items.length) blocks.push({ type: 'sponsors', items });
    }
  }
  return blocks;
}

export function createPagesAdminRouter(pool) {
  const router = Router();
  router.use(requireRole('admin', 'staff'));

  const loadEvent = async (req, res, next) => {
    try {
      const { rows: [event] } = await pool.query('select id from events where slug = $1', [req.params.slug]);
      if (!event) return res.status(404).json({ error: 'not_found' });
      req.event = event;
      next();
    } catch (err) {
      next(err);
    }
  };

  const loadPage = async (req, res, next) => {
    if (typeof req.params.page !== 'string' || !PAGE_SLUG_RE.test(req.params.page) || req.params.page.length > 120) {
      return res.status(400).json({ error: 'invalid_page_slug' });
    }
    try {
      const { rows: [page] } = await pool.query(
        'select slug, title, blocks, created_at from pages where event_id = $1 and slug = $2',
        [req.event.id, req.params.page]
      );
      if (!page) return res.status(404).json({ error: 'not_found' });
      req.page = page;
      next();
    } catch (err) {
      next(err);
    }
  };

  router.get('/:slug/pages', loadEvent, async (req, res, next) => {
    try {
      const { rows } = await pool.query(
        'select slug, title, blocks, created_at from pages where event_id = $1 order by created_at, slug',
        [req.event.id]
      );
      res.json(rows);
    } catch (err) {
      next(err);
    }
  });

  router.get('/:slug/pages/:page', loadEvent, loadPage, (req, res) => {
    res.json(req.page);
  });

  // PUT — create or replace one page ({title, blocks}).
  router.put('/:slug/pages/:page', loadEvent, async (req, res, next) => {
    try {
      const pageSlug = req.params.page;
      if (typeof pageSlug !== 'string' || !PAGE_SLUG_RE.test(pageSlug) || pageSlug.length > 120) {
        return res.status(400).json({ error: 'invalid_page_slug' });
      }
      const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
      if (!title || title.length > 200) return res.status(400).json({ error: 'invalid_title' });
      const blocks = normalizeBlocks(req.body?.blocks);
      if (blocks.length === 0) return res.status(400).json({ error: 'invalid_blocks' });

      const { rows: [page] } = await pool.query(
        `insert into pages (event_id, slug, title, blocks)
         values ($1, $2, $3, $4::jsonb)
         on conflict (event_id, slug) do update set title = excluded.title, blocks = excluded.blocks
         returning slug, title, blocks, created_at, (xmax = 0) as inserted`,
        [req.event.id, pageSlug, title, JSON.stringify(blocks)]
      );
      const { inserted, ...out } = page;
      res.status(inserted ? 201 : 200).json(out);
    } catch (err) {
      next(err);
    }
  });

  router.delete('/:slug/pages/:page', loadEvent, loadPage, async (req, res, next) => {
    try {
      await pool.query('delete from pages where event_id = $1 and slug = $2', [req.event.id, req.params.page]);
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
