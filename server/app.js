import express from 'express';
import { fileURLToPath } from 'node:url';
import pkg from '../package.json' with { type: 'json' };
import { createPool } from './db.js';

const publicDir = fileURLToPath(new URL('../public', import.meta.url));

// Express app factory. Separated from index.js so tests can start it on an
// ephemeral port with their own pool.
export function createApp({ pool } = {}) {
  const db = pool ?? createPool();
  const app = express();

  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));

  app.get('/api/health', async (req, res) => {
    try {
      await db.query('select 1');
      res.status(200).json({ ok: true, db: true, version: pkg.version });
    } catch {
      res.status(503).json({ ok: false, db: false });
    }
  });

  app.use(express.static(publicDir));

  return app;
}
