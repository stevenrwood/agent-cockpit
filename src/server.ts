import http from 'node:http';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SessionManager } from './sessionManager.js';
import { Dispatcher, BASE_REPO } from './dispatcher.js';
import { TerminalManager, normalizeShell } from './terminal.js';
import { autocorrect } from './autocorrect.js';
import { renderHelp } from './helpPage.js';
import { listHistory, readHistoryHtml } from './history.js';
import { renderHistoryList } from './historyView.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.COCKPIT_PORT ?? 8770);
// Default stays loopback-only (single local operator, no auth). Set
// COCKPIT_HOST=0.0.0.0 (or a specific interface IP, e.g. the Tailscale address)
// to reach the cockpit from another of YOUR OWN devices — e.g. over a Tailscale
// tailnet, which is authenticated device-to-device and never public internet.
// Do not set this to expose the cockpit to an untrusted network: there is still
// no login, and anyone who can reach the port can drive real agent sessions.
const HOST = process.env.COCKPIT_HOST ?? '127.0.0.1';

// Shared-secret token gating every /api/* route (and /help). The document
// itself (GET / and static assets under /public) stays open so the page can
// load and prompt the operator for the token — it has no data on it. Set
// COCKPIT_TOKEN yourself, or one is generated and printed here each run.
const TOKEN = process.env.COCKPIT_TOKEN ?? crypto.randomBytes(24).toString('base64url');
if (!process.env.COCKPIT_TOKEN) {
  console.log(`\nNo COCKPIT_TOKEN set — generated one for this run:\n\n  ${TOKEN}\n`);
}
function isAuthed(req: http.IncomingMessage, url: URL): boolean {
  const header = req.headers.authorization;
  if (header && header === `Bearer ${TOKEN}`) return true;
  return url.searchParams.get('token') === TOKEN;
}

// Full-page routes reached by a plain browser navigation (an <a href>, not a
// fetch()/EventSource call) — Help, History, and a History detail page. A
// stale/wrong token here can't self-heal the way fetch() does (the patched
// window.fetch in index.html clears localStorage + reloads on a 401; a raw
// navigation has no such handler and would otherwise just show bare JSON).
function isPageRoute(pathname: string, parts: string[]): boolean {
  return pathname === '/help' || pathname === '/help.html' || pathname === '/history' || (parts[0] === 'history' && !!parts[1]);
}

// Auto-recovery landing for a page-route hit with a stale/missing token: clear
// it and bounce to `/`, where the SPA prompts fresh — same effect as the
// fetch() 401 handler, just reachable from a plain link click.
function sendStaleTokenPage(res: http.ServerResponse) {
  res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><html><head><meta charset="utf-8"><title>Re-authenticating…</title></head>
<body style="font:14px -apple-system,'Segoe UI',system-ui,sans-serif;padding:40px;color:#1f2328">
  <p>Your saved token is out of date — clearing it and sending you back to re-enter it…</p>
  <script>
    try { localStorage.removeItem('cockpit.token'); } catch (e) {}
    location.href = '/';
  </script>
</body></html>`);
}

const manager = new SessionManager();

// The dispatcher chat + a shared base-repo terminal. Both are singletons that
// live for the whole cockpit run; the dispatcher is created lazily on first use
// so a boot with no chat costs nothing.
let dispatcher: Dispatcher | null = null;
const chatListeners = new Set<() => void>();
function getDispatcher(): Dispatcher {
  if (!dispatcher) dispatcher = new Dispatcher(() => { for (const cb of chatListeners) cb(); });
  return dispatcher;
}
// Terminals keyed by id: 'base' (base repo) + one per session (its worktree).
const terminals = new TerminalManager();
function terminalCwd(id: string): string | undefined {
  return id === 'base' ? BASE_REPO : manager.getCwd(id);
}

function send(res: http.ServerResponse, code: number, body: unknown) {
  const json = JSON.stringify(body);
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(json);
}

// Open an SSE stream and return a non-throwing writer. Writes after the client
// disconnects are swallowed (they must never bubble into the request handler's
// catch, which would try to writeHead again on an already-headed response).
function openSSE(res: http.ServerResponse): (data: unknown) => void {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  return (data: unknown) => {
    if (res.writableEnded) return;
    try {
      res.write(typeof data === 'string' ? data : `data: ${JSON.stringify(data)}\n\n`);
    } catch {
      /* client went away mid-write */
    }
  };
}

async function readBody(req: http.IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return {};
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://localhost:${PORT}`);
  const parts = url.pathname.split('/').filter(Boolean); // e.g. ['api','sessions','s1','permission']
  const method = req.method ?? 'GET';

  try {
    // --- static UI (unauthenticated: just the shell, no data) ---
    if (method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      const html = readFileSync(path.resolve(here, '..', 'public', 'index.html'));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }

    // --- everything past here talks to real sessions/data: require the token ---
    if (!isAuthed(req, url)) {
      if (method === 'GET' && isPageRoute(url.pathname, parts)) return sendStaleTokenPage(res);
      return send(res, 401, { error: 'unauthorized' });
    }

    // --- help / manual page ---
    if (method === 'GET' && (url.pathname === '/help' || url.pathname === '/help.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(renderHelp());
      return;
    }

    // --- session history: durable, outlives the live registry (see history.ts) ---
    if (method === 'GET' && url.pathname === '/history') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(renderHistoryList(listHistory(), TOKEN));
      return;
    }
    if (method === 'GET' && parts[0] === 'history' && parts[1]) {
      const html = readHistoryHtml(parts[1]);
      if (html == null) return send(res, 404, { error: 'not found' });
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }

    // --- SSE live state stream ---
    if (method === 'GET' && url.pathname === '/api/events') {
      const write = openSSE(res);
      const push = () => write(manager.snapshots());
      push();
      const unsub = manager.onChange(push);
      const ka = setInterval(() => write(': keep-alive\n\n'), 15000);
      req.on('close', () => {
        clearInterval(ka);
        unsub();
      });
      return;
    }

    if (method === 'GET' && url.pathname === '/api/state') {
      return send(res, 200, manager.snapshots());
    }

    // --- dispatcher chat ---
    if (method === 'GET' && url.pathname === '/api/chat/events') {
      const d = getDispatcher(); // resolve BEFORE opening the stream (may construct)
      const write = openSSE(res);
      const push = () => write({ state: d.getState(), transcript: d.getTranscript() });
      push();
      chatListeners.add(push);
      const ka = setInterval(() => write(': keep-alive\n\n'), 15000);
      req.on('close', () => {
        clearInterval(ka);
        chatListeners.delete(push);
      });
      return;
    }
    if (method === 'POST' && url.pathname === '/api/chat/message') {
      const body = await readBody(req);
      getDispatcher().sendMessage(String(body.text ?? ''));
      return send(res, 200, { ok: true });
    }
    if (method === 'POST' && url.pathname === '/api/chat/autocorrect') {
      const body = await readBody(req);
      const cleaned = await autocorrect(String(body.text ?? ''));
      return send(res, 200, { cleaned });
    }
    if (method === 'POST' && url.pathname === '/api/chat/reset') {
      getDispatcher().reset();
      return send(res, 200, { ok: true });
    }

    // --- terminals: /api/terminal/:id/(events|input|reset) — id 'base' or a session id ---
    if (parts[0] === 'api' && parts[1] === 'terminal' && parts[2]) {
      const tid = parts[2];
      const action = parts[3];
      const cwd = terminalCwd(tid);
      if (!cwd) return send(res, 404, { error: 'no such terminal target' });

      if (method === 'GET' && action === 'events') {
        const term = terminals.get(tid, cwd); // resolve BEFORE opening the stream (may spawn shell)
        const write = openSSE(res);
        const unsub = term.subscribe((chunk) => write({ chunk }));
        const ka = setInterval(() => write(': keep-alive\n\n'), 15000);
        req.on('close', () => {
          clearInterval(ka);
          unsub();
        });
        return;
      }
      if (method === 'POST' && action === 'input') {
        const body = await readBody(req);
        terminals.get(tid, cwd).write(String(body.data ?? ''));
        return send(res, 200, { ok: true });
      }
      if (method === 'POST' && action === 'reset') {
        const body = await readBody(req);
        const term = terminals.get(tid, cwd);
        term.reset(body.shell ? normalizeShell(body.shell) : undefined);
        return send(res, 200, { ok: true, shell: term.getShell() });
      }
    }

    // --- recompute merge status for all sessions ---
    if (method === 'POST' && url.pathname === '/api/refresh-merge') {
      await manager.refreshAllMergeStatus();
      return send(res, 200, { ok: true });
    }

    // --- graceful shutdown: teardown worktrees then exit ---
    if (method === 'POST' && url.pathname === '/api/shutdown') {
      send(res, 200, { ok: true });
      setImmediate(() => void shutdown('api'));
      return;
    }

    // --- create a session ---
    if (method === 'POST' && url.pathname === '/api/sessions') {
      const body = await readBody(req);
      if (!body.repo || !body.goal) return send(res, 400, { error: 'repo and goal are required' });
      const snap = await manager.create(body);
      return send(res, 201, snap);
    }

    // --- per-session actions: /api/sessions/:id/<action> ---
    if (parts[0] === 'api' && parts[1] === 'sessions' && parts[2]) {
      const id = parts[2];
      const action = parts[3];

      if (method === 'POST' && action === 'permission') {
        const body = await readBody(req);
        const ok = manager.answerPermission(id, body.permissionId, {
          allow: !!body.allow,
          message: body.message,
        });
        return send(res, ok ? 200 : 404, { ok });
      }
      if (method === 'POST' && action === 'message') {
        const body = await readBody(req);
        const ok = manager.sendMessage(id, String(body.text ?? ''));
        return send(res, ok ? 200 : 404, { ok });
      }
      if (method === 'POST' && action === 'policy') {
        const body = await readBody(req);
        const policy = body.policy;
        if (policy !== 'ask' && policy !== 'acceptEdits' && policy !== 'bypass')
          return send(res, 400, { error: 'policy must be ask | acceptEdits | bypass' });
        const ok = manager.setPolicy(id, policy);
        return send(res, ok ? 200 : 404, { ok });
      }
      if (method === 'POST' && action === 'interrupt') {
        const ok = await manager.interrupt(id);
        return send(res, ok ? 200 : 404, { ok });
      }
      if (method === 'POST' && action === 'open-vscode') {
        const ok = manager.openInEditor(id);
        return send(res, ok ? 200 : 404, { ok });
      }
      // Results page (HTML) for a finished session — goal, stats, result, diff.
      if (method === 'GET' && action === 'results') {
        const html = await manager.resultsHtml(id);
        if (html == null) return send(res, 404, { error: 'not found' });
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html);
        return;
      }
      if (method === 'POST' && action === 'refresh-merge') {
        const ok = await manager.refreshMergeStatus(id);
        return send(res, ok ? 200 : 404, { ok });
      }
      if (method === 'POST' && action === 'merge') {
        const { ok, result } = await manager.merge(id);
        return send(res, 200, { ok, result });
      }
      if (method === 'POST' && action === 'abort-merge') {
        const ok = await manager.abortMerge(id);
        return send(res, ok ? 200 : 404, { ok });
      }
      if (method === 'POST' && action === 'promote') {
        const { ok, result } = await manager.promote(id);
        return send(res, 200, { ok, result });
      }
      // Open the integration worktree (where a conflict lives) to resolve it.
      if (method === 'POST' && action === 'open-integration') {
        const ok = await manager.openIntegrationInEditor(id);
        return send(res, ok ? 200 : 404, { ok });
      }
      if (method === 'DELETE' && !action) {
        terminals.dispose(id); // kill this session's terminal before its worktree goes
        const ok = await manager.remove(id);
        return send(res, ok ? 200 : 404, { ok });
      }
    }

    send(res, 404, { error: 'not found' });
  } catch (err: any) {
    send(res, 500, { error: String(err?.message ?? err) });
  }
});

// Reattach to any sessions left over from a non-graceful exit (crash/kill)
// before accepting requests, so the first /api/state a client sees already
// has them.
manager.restore();

server.listen(PORT, HOST, () => {
  console.log(`agent-cockpit → http://${HOST}:${PORT}`);
});

// Graceful teardown: on Ctrl+C / kill, dispose sessions and remove all cockpit
// worktrees (branches kept) before exiting.
let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n${signal} → tearing down worktrees…`);
  try {
    dispatcher?.dispose();
    terminals.disposeAll();
  } catch {
    /* ignore */
  }
  try {
    await manager.teardown();
  } catch (err) {
    console.error('teardown error:', err);
  }
  server.close(() => process.exit(0));
  // Failsafe if server.close hangs on open SSE connections.
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

// The cockpit hosts LIVE agent sessions — one stray error (e.g. an SSE write
// racing a client disconnect) must not take them all down. Log and stay up.
process.on('uncaughtException', (err) => console.error('uncaughtException:', err));
process.on('unhandledRejection', (err) => console.error('unhandledRejection:', err));
