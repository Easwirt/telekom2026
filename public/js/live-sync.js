/* Evvy live-sync (task 13) — tiny realtime helper for pages that must react
   to organizer edits. Connects to the shared /ws endpoint, joins the event's
   room and invokes `onChanged` for every {type:'config_changed'} broadcast
   (sent by the builder API on every write). Reconnects automatically.

   Usage:
     import { liveSync } from '/js/live-sync.js';
     const sync = liveSync('tech-forward', () => reloadConfig(), {
       onStatus: (online) => …,   // optional connection indicator
     });
     sync.close();                 // stop listening (leaves the socket)      */

export function liveSync(slug, onChanged, { onStatus } = {}) {
  let ws = null;
  let closed = false;
  let timer = null;

  function connect() {
    if (closed) return;
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    try {
      ws = new WebSocket(`${proto}://${location.host}/ws`);
    } catch {
      timer = setTimeout(connect, 3000);
      return;
    }
    ws.addEventListener('open', () => {
      if (closed) return;
      ws.send(JSON.stringify({ type: 'join', room: `event:${slug}` }));
      onStatus?.(true);
    });
    ws.addEventListener('message', (ev) => {
      let msg = null;
      try { msg = JSON.parse(String(ev.data)); } catch { return; }
      if (msg?.type === 'config_changed') onChanged?.(msg.payload ?? { slug });
    });
    ws.addEventListener('close', () => {
      onStatus?.(false);
      if (!closed) timer = setTimeout(connect, 3000);
    });
    ws.addEventListener('error', () => ws?.close());
  }

  connect();

  return {
    close() {
      closed = true;
      clearTimeout(timer);
      ws?.close();
    },
  };
}
