import express from 'express';
import cors from 'cors';
import { createServer, type Server } from 'node:http';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { WebSocketServer, WebSocket } from 'ws';
import { STREAM_PATH, type MarketsResponse, type StreamMessage } from '@shared';
import type { DataSource } from './datasource/index.js';
import type { SnapshotStore } from './store/index.js';
import { registerSnapshotApi } from './api.js';
import { config } from './config.js';
import { venueMeta } from './venues/registry.js';

/** Unsent bytes a stream client may accumulate before we cut it. ~20 quote
 *  ticks of backlog — generous for a real browser on a slow link, reached only
 *  by a peer that has stopped draining. */
export const MAX_BACKLOG_BYTES = 1_000_000;
/** Ping cadence; one unanswered round (≥ this long) terminates the client. */
export const HEARTBEAT_MS = 30_000;

/** What to do with one stream client on a broadcast. Pure so the backpressure
 *  policy is unit-tested — a wrong 'cut' here would disconnect real users, and
 *  a missing one leaks the heap (see the OOM note on the broadcast loop). */
export function streamAction(readyState: number, bufferedAmount: number): 'send' | 'drop' | 'cut' {
  if (readyState !== WebSocket.OPEN) return 'drop';           // closing/closed — forget it
  return bufferedAmount > MAX_BACKLOG_BYTES ? 'cut' : 'send'; // hopeless vs healthy
}

/**
 * Thin transport: the snapshot REST API (api.ts — what the dashboard reads,
 * straight from the store) plus the DataSource's developer telemetry
 * (/api/markets: state + notes) and, only with LIVE_STREAM=1, the 5-second
 * quote stream. The frontend never touches the chain or CEX feeds directly.
 */
export function startServer(source: DataSource, store: SnapshotStore): Server {
  const app = express();
  app.use(cors());

  // HSTS (production only): once a browser has seen this over HTTPS, it forces
  // HTTPS for a year — including subdomains (www.*) — so there's no plain-http
  // hop to cache as "not secure". Guarded by NODE_ENV so it never pins localhost
  // in dev; TLS is terminated at Render's edge, which only serves us over HTTPS.
  // No `preload` directive — that's a separate, hard-to-reverse hstspreload.org opt-in.
  if (process.env.NODE_ENV === 'production') {
    app.use((_req, res, next) => {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
      next();
    });
  }

  app.get('/api/health', async (_req, res) => {
    const chains = source.getState().chains.map((c) => ({ id: c.id, block: c.block }));
    // the store being unreachable must not fail the healthcheck's shape — it
    // reports null and the dashboard's data-age tile raises the alarm.
    const last = await store.latestCompleteTick().catch(() => null);
    res.json({ ok: true, source: source.mode, chains, lastCompleteTick: last ? new Date(last.tickTs).toISOString() : null });
  });

  registerSnapshotApi(app, source, store);

  app.get('/api/markets', (_req, res) => {
    const body: MarketsResponse = {
      state: source.getState(),
      quotes: source.getQuotes(),
    };
    res.json(body);
  });

  // the venue registry (adapters + CEX reference) — id/name/color/kind/role.
  // The frontend also gets this inside /api/markets state.venues; this is a
  // standalone endpoint for external consumers.
  app.get('/api/venues', (_req, res) => res.json(venueMeta()));

  app.get('/api/quotes', (_req, res) => res.json(source.getQuotes()));
  // the last ~60s of real quote ticks for one (market, size) — seeds the
  // Execution chart on load / pair-switch so it never fabricates flat history.
  app.get('/api/quotes/history', (req, res) => {
    const market = typeof req.query.market === 'string' ? req.query.market : '';
    const size = positiveNumberParam(req.query.size);
    if (!market || size === undefined) return res.status(400).json({ error: 'market and size query params required' });
    res.json(source.quoteHistory(market, size));
  });
  // Production single-service: serve the built frontend same-origin (so the
  // relative /api + /stream URLs just work). Skipped in dev (Vite serves it).
  if (config.webDist && existsSync(config.webDist)) {
    app.use(express.static(config.webDist));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api') || req.path === STREAM_PATH) return next();
      res.sendFile(join(config.webDist, 'index.html'));
    });
    console.log(`[mpamm] serving frontend from ${config.webDist}`);
  }

  const httpServer = createServer(app);
  const wss = new WebSocketServer({ server: httpServer, path: STREAM_PATH });

  const clients = new Set<WebSocket>();
  // Clients that owe us a pong from the last heartbeat round.
  const awaitingPong = new Set<WebSocket>();
  wss.on('connection', (ws) => {
    clients.add(ws);
    // hello with current state so a client can render before the next tick
    safeSend(ws, { ch: 'state', data: source.getState() });
    safeSend(ws, { ch: 'quotes', data: source.getQuotes() });
    ws.on('pong', () => awaitingPong.delete(ws));
    ws.on('close', () => drop(ws));
    ws.on('error', () => drop(ws));
  });
  const drop = (ws: WebSocket) => { clients.delete(ws); awaitingPong.delete(ws); };
  const cut = (ws: WebSocket) => { drop(ws); try { ws.terminate(); } catch { /* already gone */ } };

  const onMessage = (m: StreamMessage) => {
    const payload = JSON.stringify(m);
    for (const ws of clients) {
      // BACKPRESSURE: a stalled peer (sleeping laptop, backgrounded phone,
      // half-dead TCP) never closes, so every frame we push queues in OUR
      // heap — the quote tick alone is ~46KB at 2/s, ~330MB per stalled
      // client per hour. That OOM-killed prod (heap 311MB after 18h uptime,
      // 2026-07-29). A live dashboard gains nothing from replaying a stale
      // backlog, so cut anyone who falls this far behind; their browser
      // reconnects and gets a fresh hello.
      const action = streamAction(ws.readyState, ws.bufferedAmount);
      if (action === 'drop') { drop(ws); continue; }
      if (action === 'cut') { cut(ws); continue; }
      ws.send(payload);
    }
  };
  source.on('message', onMessage);

  // HEARTBEAT: a peer that vanished without a close frame keeps readyState
  // OPEN forever, so it would otherwise sit in `clients` buffering for the
  // process lifetime. One missed pong round (≥30s) is enough to cut it.
  const heartbeat = setInterval(() => {
    for (const ws of clients) {
      if (awaitingPong.has(ws)) { cut(ws); continue; }
      awaitingPong.add(ws);
      try { ws.ping(); } catch { cut(ws); }
    }
  }, HEARTBEAT_MS);
  heartbeat.unref();

  // Fail cleanly on a listen error (e.g. another instance already on this port)
  // instead of crashing with an unhandled 'error' event.
  const onFatal = (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`[mpamm] API_PORT ${config.port} is already in use — another instance is running, or set API_PORT to a free port.`);
    } else {
      console.error('[mpamm] server error:', err.message);
    }
    process.exit(1);
  };
  httpServer.on('error', onFatal);
  wss.on('error', onFatal);

  httpServer.listen(config.port, () => {
    console.log(`[mpamm] ${source.mode} source · http://localhost:${config.port} · ws ${STREAM_PATH}`);
  });

  httpServer.on('close', () => { clearInterval(heartbeat); source.off('message', onMessage); });
  return httpServer;
}

function safeSend(ws: WebSocket, m: StreamMessage): void {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m));
}

function positiveNumberParam(v: unknown): number | undefined {
  const raw = Array.isArray(v) ? v[0] : v;
  if (typeof raw !== 'string' || raw.trim() === '') return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}
