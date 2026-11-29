// Engagement: chat channels (task 07). One #general channel per event plus
// one channel per session ("session-<session id>"). Both routes need a
// signed-in user; new messages are broadcast over server/ws.js on the event
// room ("event:<slug>") so every open client filters by its channel.
// Channels are validated by shape only and spring into existence on first
// message: the PoC host may open a session channel before the program lists
// it, and the UI builds its switcher from the event config.
// Task 22 (live ops): the internal 'staff' channel — readable/writable by
// staff and admin only (attendees and speakers get 403 on both routes).
import { Router } from 'express';
import { requireAuth } from '../auth.js';
import { broadcast } from '../ws.js';

const SESSION_CHANNEL_RE = /^session-([A-Za-z0-9_-]{1,64})$/;
const STAFF_CHANNEL = 'staff';

function room(slug) {
  return `event:${slug}`;
}

function publicMessage(row) {
  return {
    id: row.id,
    event_id: row.event_id,
    channel: row.channel,
    user_id: row.user_id,
    author: row.author_name || (row.author_email ? row.author_email.split('@')[0] : ''),
    text: row.text,
    created_at: row.created_at,
  };
}

// Accepts "general", "staff" or "session-<id>".
function parseChannel(raw) {
  const channel = String(raw ?? '');
  if (channel === 'general' || channel === STAFF_CHANNEL || SESSION_CHANNEL_RE.test(channel)) return channel;
  return null;
}

// The staff-only channel is for the ops team (task 22).
function isOrganizer(user) {
  return !!user && (user.role === 'admin' || user.role === 'staff');
}

export function createChatRouter(pool) {
  const router = Router();

  router.use('/:slug/channels', requireAuth, async (req, res, next) => {
    try {
      const { rows } = await pool.query(
        'select id, slug from events where slug = $1 limit 1',
        [req.params.slug]
      );
      if (!rows[0]) return res.status(404).json({ error: 'not_found' });
      req.event = rows[0];
      next();
    } catch (err) {
      next(err);
    }
  });

  router.get('/:slug/channels/:channel/messages', async (req, res, next) => {
    try {
      const channel = parseChannel(req.params.channel);
      if (!channel) return res.status(400).json({ error: 'invalid_channel' });
      if (channel === STAFF_CHANNEL && !isOrganizer(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      const { rows } = await pool.query(
        `select * from (
           select m.*, u.name as author_name, u.email::text as author_email
             from messages m join users u on u.id = m.user_id
            where m.event_id = $1 and m.channel = $2
            order by m.created_at desc, m.id desc
            limit 200
         ) recent
         order by created_at asc, id asc`,
        [req.event.id, channel]
      );
      res.json(rows.map(publicMessage));
    } catch (err) {
      next(err);
    }
  });

  router.post('/:slug/channels/:channel/messages', async (req, res, next) => {
    try {
      const channel = parseChannel(req.params.channel);
      if (!channel) return res.status(400).json({ error: 'invalid_channel' });
      if (channel === STAFF_CHANNEL && !isOrganizer(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
      if (text.length < 1 || text.length > 2000) {
        return res.status(400).json({ error: 'invalid_text' });
      }
      const { rows } = await pool.query(
        `insert into messages (event_id, channel, user_id, "text")
         values ($1, $2, $3, $4)
         returning id, event_id, channel, user_id, "text", created_at`,
        [req.event.id, channel, req.user.id, text]
      );
      const message = publicMessage({
        ...rows[0],
        author_name: req.user.name,
        author_email: req.user.email,
      });
      broadcast(room(req.event.slug), 'chat:message', { message });
      res.status(201).json(message);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
