// Shared realtime layer (task 06): a cookie-authenticated `ws` server on the
// /ws upgrade path, with named rooms ("event:<slug>"). Other features push
// messages with broadcast(room, type, payload) and can react to client
// messages via onMessage(type, handler) — both are process-level singletons
// so routers can import them without passing anything around. Tasks 07/08
// build on this API; keep it stable.
import { WebSocketServer } from 'ws';
import { COOKIE_NAME, hashSecret } from './auth.js';

const COOKIE_RE = new RegExp(`(?:^|;\\s*)${COOKIE_NAME}=([^;]+)`);
const ROOM_RE = /^[a-z0-9][a-z0-9:_-]{0,127}$/i;
const HEARTBEAT_MS = 30_000;

// room name -> Set of open sockets; message type -> Set of handlers.
const rooms = new Map();
const handlers = new Map();

// Registers a handler for client messages of `type`. The handler receives
// (ws, msg) where msg is the parsed client message. Returns an unsubscribe
// function. A throwing handler never kills the socket.
export function onMessage(type, handler) {
  if (typeof handler !== 'function') throw new TypeError('handler must be a function');
  if (!handlers.has(type)) handlers.set(type, new Set());
  handlers.get(type).add(handler);
  return () => handlers.get(type)?.delete(handler);
}

// Sends {type, payload} to every socket in `room`. Returns the number of
// sockets the frame was handed to (safe to call before/without any server).
export function broadcast(room, type, payload = {}) {
  const set = rooms.get(room);
  if (!set || set.size === 0) return 0;
  const data = JSON.stringify({ type, payload });
  let sent = 0;
  for (const ws of set) {
    if (ws.readyState === ws.OPEN) {
      ws.send(data);
      sent++;
    }
  }
  return sent;
}

function join(ws, room) {
  if (!rooms.has(room)) rooms.set(room, new Set());
  rooms.get(room).add(ws);
  ws.rooms.add(room);
}

function leave(ws, room) {
  rooms.get(room)?.delete(ws);
  if (rooms.get(room)?.size === 0) rooms.delete(room);
  ws.rooms.delete(room);
}

function sendTo(ws, type, payload = {}) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type, payload }));
}

async function lookupUser(pool, sid) {
  const { rows } = await pool.query(
    `select u.id, u.email::text as email, u.name, u.role
       from auth_sessions s join users u on u.id = s.user_id
      where s.id_hash = $1 and s.expires_at > now()
      limit 1`,
    [hashSecret(String(sid))]
  );
  return rows[0] ?? null;
}

function rejectUpgrade(socket, code) {
  const status = { 401: 'Unauthorized', 500: 'Internal Server Error' }[code] ?? 'Bad Request';
  socket.write(`HTTP/1.1 ${code} ${status}\r\nConnection: close\r\n\r\n`);
  socket.destroy();
}

// Hooks the /ws upgrade path onto an http.Server (the one Express listens
// on). Upgrades without a valid session cookie are rejected with 401.
export function attachWs(server, { pool, path = '/ws' } = {}) {
  const socketServer = new WebSocketServer({ noServer: true });

  const heartbeat = setInterval(() => {
    for (const ws of socketServer.clients) {
      if (ws.isAlive === false) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, HEARTBEAT_MS);
  heartbeat.unref?.();

  server.on('upgrade', async (req, socket, head) => {
    let url;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      return rejectUpgrade(socket, 400);
    }
    if (url.pathname !== path) return rejectUpgrade(socket, 404);

    try {
      const sid = req.headers.cookie?.match(COOKIE_RE)?.[1];
      const user = sid ? await lookupUser(pool, sid) : null;
      if (!user) return rejectUpgrade(socket, 401);
      socketServer.handleUpgrade(req, socket, head, (ws) => {
        ws.user = user;
        ws.rooms = new Set();
        ws.isAlive = true;
        ws.on('pong', () => {
          ws.isAlive = true;
        });
        socketServer.emit('connection', ws, req);
      });
    } catch {
      rejectUpgrade(socket, 500);
    }
  });

  socketServer.on('connection', (ws) => {
    sendTo(ws, 'hello', { user: { id: ws.user.id, name: ws.user.name, role: ws.user.role } });

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return sendTo(ws, 'error', { error: 'bad_json' });
      }
      if (!msg || typeof msg.type !== 'string') return sendTo(ws, 'error', { error: 'bad_message' });

      if (msg.type === 'join' || msg.type === 'leave') {
        const room = String(msg.room ?? '');
        if (!ROOM_RE.test(room)) return sendTo(ws, 'error', { error: 'bad_room', room });
        if (msg.type === 'join') join(ws, room);
        else leave(ws, room);
        return sendTo(ws, msg.type === 'join' ? 'joined' : 'left', { room });
      }

      for (const handler of handlers.get(msg.type) ?? []) {
        try {
          handler(ws, msg);
        } catch (err) {
          console.error(`[evvy] ws handler for "${msg.type}" failed:`, err.message);
        }
      }
    });

    ws.on('close', () => {
      for (const room of ws.rooms) leave(ws, room);
    });
    ws.on('error', () => ws.terminate());
  });

  // Tear down with the http server (SIGTERM, test teardown).
  server.on('close', () => {
    clearInterval(heartbeat);
    for (const client of socketServer.clients) client.terminate();
    rooms.clear();
  });

  return socketServer;
}
