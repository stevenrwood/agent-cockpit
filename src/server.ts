import http from 'node:http';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { autocorrect } from './autocorrect.js';
import { renderHelp } from './helpPage.js';
import { listHistory, readHistoryHtml, type HistoryEntry } from './history.js';
import { renderHistoryList } from './historyView.js';
import { createProject, onboardingGoal } from './newProject.js';
import { listProjects, samePath } from './projects.js';
import { normalizeShell } from './terminal.js';
import {
  defaultWorkspace,
  getWorkspace,
  isOpen,
  openWorkspaces,
  restoreAll,
  teardownAll,
  type ProjectWorkspace,
} from './workspace.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.COCKPIT_PORT ?? 8770);
// Default stays loopback-only (single local operator). Set COCKPIT_HOST=0.0.0.0
// (or a specific interface IP, e.g. the Tailscale address) to reach the cockpit
// from another of YOUR OWN devices on your LAN/tailnet. There is no auth — it
// trusts whoever can reach the port, by design (single local operator).
const HOST = process.env.COCKPIT_HOST ?? '127.0.0.1';

function page(name: string): Buffer {
  return readFileSync(path.resolve(here, '..', 'public', name));
}

function send(res: http.ServerResponse, code: number, body: unknown) {
  const json = JSON.stringify(body);
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(json);
}

function sendHtml(res: http.ServerResponse, html: string | Buffer) {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(html);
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

/**
 * Everything a project tab does, under /p/<project>/… — and, unprefixed,
 * against the default project so the documented `curl /api/state` checks and
 * any older bookmark keep working.
 *
 * Returns false if nothing matched, so the caller can 404.
 */
async function handleProjectRoute(
  ws: ProjectWorkspace,
  parts: string[],
  req: http.IncomingMessage,
  res: http.ServerResponse,
  method: string,
): Promise<boolean> {
  const manager = ws.manager;
  const p = parts.join('/');

  // --- this project's slice of the durable session archive ---
  if (method === 'GET' && p === 'history') {
    const mine = (e: HistoryEntry) =>
      e.project === ws.project.id ||
      // Pre-tabs records carry no project — file them by the repo they ran in.
      // Via samePath, since those were written with whatever separators and case
      // the operator typed ('C:/github/ioSender' and 'c:\github\ioSender' both occur).
      (!e.project && samePath(e.repo, ws.project.repoDir));
    sendHtml(res, renderHistoryList(listHistory(mine), ws.project.title));
    return true;
  }
  if (method === 'GET' && parts[0] === 'history' && parts[1]) {
    const html = readHistoryHtml(parts[1]);
    if (html == null) {
      send(res, 404, { error: 'not found' });
      return true;
    }
    sendHtml(res, html);
    return true;
  }

  if (parts[0] !== 'api') return false;
  const seg = parts.slice(1); // after 'api'

  // --- SSE live state stream ---
  if (method === 'GET' && seg[0] === 'events' && !seg[1]) {
    const write = openSSE(res);
    const push = () => write(manager.snapshots());
    push();
    const unsub = manager.onChange(push);
    const ka = setInterval(() => write(': keep-alive\n\n'), 15000);
    req.on('close', () => {
      clearInterval(ka);
      unsub();
    });
    return true;
  }

  if (method === 'GET' && seg[0] === 'state' && !seg[1]) {
    send(res, 200, manager.snapshots());
    return true;
  }

  // What this tab is bound to — the UI shows it and defaults the spawn form's repo.
  if (method === 'GET' && seg[0] === 'project' && !seg[1]) {
    send(res, 200, ws.project);
    return true;
  }

  // --- dispatcher chat ---
  if (seg[0] === 'chat') {
    if (method === 'GET' && seg[1] === 'events') {
      const d = ws.getDispatcher(); // resolve BEFORE opening the stream (may construct)
      const write = openSSE(res);
      const push = () => write({ state: d.getState(), transcript: d.getTranscript() });
      push();
      ws.chatListeners.add(push);
      const ka = setInterval(() => write(': keep-alive\n\n'), 15000);
      req.on('close', () => {
        clearInterval(ka);
        ws.chatListeners.delete(push);
      });
      return true;
    }
    if (method === 'POST' && seg[1] === 'message') {
      const body = await readBody(req);
      ws.getDispatcher().sendMessage(String(body.text ?? ''));
      send(res, 200, { ok: true });
      return true;
    }
    if (method === 'POST' && seg[1] === 'autocorrect') {
      const body = await readBody(req);
      const cleaned = await autocorrect(String(body.text ?? ''));
      send(res, 200, { cleaned });
      return true;
    }
    if (method === 'POST' && seg[1] === 'reset') {
      ws.getDispatcher().reset();
      send(res, 200, { ok: true });
      return true;
    }
  }

  // --- terminals: api/terminal/:id/(events|input|reset) — id 'base' or a session id ---
  if (seg[0] === 'terminal' && seg[1]) {
    const tid = seg[1];
    const action = seg[2];
    const cwd = ws.terminalCwd(tid);
    if (!cwd) {
      send(res, 404, { error: 'no such terminal target' });
      return true;
    }

    if (method === 'GET' && action === 'events') {
      const term = ws.terminals.get(tid, cwd); // resolve BEFORE opening the stream (may spawn shell)
      const write = openSSE(res);
      const unsub = term.subscribe((chunk) => write({ chunk }));
      const ka = setInterval(() => write(': keep-alive\n\n'), 15000);
      req.on('close', () => {
        clearInterval(ka);
        unsub();
      });
      return true;
    }
    if (method === 'POST' && action === 'input') {
      const body = await readBody(req);
      ws.terminals.get(tid, cwd).write(String(body.data ?? ''));
      send(res, 200, { ok: true });
      return true;
    }
    if (method === 'POST' && action === 'reset') {
      const body = await readBody(req);
      const term = ws.terminals.get(tid, cwd);
      term.reset(body.shell ? normalizeShell(body.shell) : undefined);
      send(res, 200, { ok: true, shell: term.getShell() });
      return true;
    }
  }

  // --- recompute merge status for all sessions in this project ---
  if (method === 'POST' && seg[0] === 'refresh-merge' && !seg[1]) {
    await manager.refreshAllMergeStatus();
    send(res, 200, { ok: true });
    return true;
  }

  // --- create a session ---
  if (method === 'POST' && seg[0] === 'sessions' && !seg[1]) {
    const body = await readBody(req);
    // The tab knows its own repo — the operator only has to give a goal.
    const repo = body.repo || ws.project.repoDir;
    if (!repo || !body.goal) {
      send(res, 400, { error: 'repo and goal are required' });
      return true;
    }
    const snap = await manager.create({ ...body, repo });
    send(res, 201, snap);
    return true;
  }

  // --- per-session actions: api/sessions/:id/<action> ---
  if (seg[0] === 'sessions' && seg[1]) {
    const id = seg[1];
    const action = seg[2];

    if (method === 'POST' && action === 'permission') {
      const body = await readBody(req);
      const ok = manager.answerPermission(id, body.permissionId, {
        allow: !!body.allow,
        message: body.message,
      });
      send(res, ok ? 200 : 404, { ok });
      return true;
    }
    if (method === 'POST' && action === 'message') {
      const body = await readBody(req);
      const ok = manager.sendMessage(id, String(body.text ?? ''));
      send(res, ok ? 200 : 404, { ok });
      return true;
    }
    if (method === 'POST' && action === 'policy') {
      const body = await readBody(req);
      const policy = body.policy;
      if (policy !== 'ask' && policy !== 'acceptEdits' && policy !== 'bypass') {
        send(res, 400, { error: 'policy must be ask | acceptEdits | bypass' });
        return true;
      }
      const ok = manager.setPolicy(id, policy);
      send(res, ok ? 200 : 404, { ok });
      return true;
    }
    if (method === 'POST' && action === 'interrupt') {
      const ok = await manager.interrupt(id);
      send(res, ok ? 200 : 404, { ok });
      return true;
    }
    if (method === 'POST' && action === 'open-vscode') {
      const ok = manager.openInEditor(id);
      send(res, ok ? 200 : 404, { ok });
      return true;
    }
    // Results page (HTML) for a finished session — goal, stats, result, diff.
    if (method === 'GET' && action === 'results') {
      const html = await manager.resultsHtml(id);
      if (html == null) {
        send(res, 404, { error: 'not found' });
        return true;
      }
      sendHtml(res, html);
      return true;
    }
    if (method === 'POST' && action === 'refresh-merge') {
      const ok = await manager.refreshMergeStatus(id);
      send(res, ok ? 200 : 404, { ok });
      return true;
    }
    if (method === 'POST' && action === 'merge') {
      const { ok, result } = await manager.merge(id);
      send(res, 200, { ok, result });
      return true;
    }
    if (method === 'POST' && action === 'abort-merge') {
      const ok = await manager.abortMerge(id);
      send(res, ok ? 200 : 404, { ok });
      return true;
    }
    if (method === 'POST' && action === 'promote') {
      const { ok, result } = await manager.promote(id);
      send(res, 200, { ok, result });
      return true;
    }
    // Open the integration worktree (where a conflict lives) to resolve it.
    if (method === 'POST' && action === 'open-integration') {
      const ok = await manager.openIntegrationInEditor(id);
      send(res, ok ? 200 : 404, { ok });
      return true;
    }
    if (method === 'DELETE' && !action) {
      ws.terminals.dispose(id); // kill this session's terminal before its worktree goes
      const ok = await manager.remove(id);
      send(res, ok ? 200 : 404, { ok });
      return true;
    }
  }

  return false;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://localhost:${PORT}`);
  const raw = url.pathname.split('/').filter(Boolean); // e.g. ['p','ioSender','api','sessions']
  const method = req.method ?? 'GET';

  try {
    // --- the tabbed shell: one tab per open project ---
    if (method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      sendHtml(res, page('shell.html'));
      return;
    }

    // --- help / manual page ---
    if (method === 'GET' && (url.pathname === '/help' || url.pathname === '/help.html')) {
      sendHtml(res, renderHelp());
      return;
    }

    // --- the projects the shell can open a tab for ---
    if (method === 'GET' && url.pathname === '/api/projects') {
      const live = new Map(openWorkspaces().map((w) => [w.project.id, w.manager.snapshots().length]));
      send(
        res,
        200,
        listProjects(true).map((p) => ({ ...p, open: isOpen(p.id), sessions: live.get(p.id) ?? 0 })),
      );
      return;
    }

    // --- stand up a brand-new project: GitHub repo + clone, then onboard it ---
    if (method === 'POST' && url.pathname === '/api/projects') {
      const body = await readBody(req);
      const result = await createProject({
        name: String(body.name ?? ''),
        title: body.title,
        description: body.description,
        visibility: body.visibility,
      });
      if (!result.ok || !result.project) return send(res, 400, result);

      // The playbook itself is run by a session IN the new project — the cockpit
      // never reimplements it, so it cannot drift from it.
      let session: string | undefined;
      const ws = getWorkspace(result.project.id);
      if (ws && body.onboard !== false) {
        try {
          const snap = await ws.manager.create({
            repo: result.project.repoDir,
            goal: onboardingGoal(result.project),
          });
          session = snap.id;
          result.steps.push({ label: 'spawned the onboarding session', ok: true, detail: snap.id });
        } catch (err: any) {
          // The repo is real and the tab works; only the session failed to start,
          // so report it as a step instead of failing the whole creation.
          result.steps.push({
            label: 'spawn the onboarding session',
            ok: false,
            detail: String(err?.message ?? err),
          });
        }
      }
      return send(res, 201, { ...result, session });
    }

    // --- graceful shutdown: teardown every project's worktrees then exit ---
    if (method === 'POST' && url.pathname === '/api/shutdown') {
      send(res, 200, { ok: true });
      setImmediate(() => void shutdown('api'));
      return;
    }

    // --- one project's cockpit ---
    if (raw[0] === 'p' && raw[1]) {
      const ws = getWorkspace(raw[1]);
      if (!ws) return send(res, 404, { error: `no such project: ${raw[1]}` });
      // The UI itself, scoped to this project (it reads its id back out of the URL).
      if (method === 'GET' && !raw[2]) {
        if (!url.pathname.endsWith('/')) {
          res.writeHead(302, { Location: `/p/${ws.project.id}/` });
          res.end();
          return;
        }
        sendHtml(res, page('index.html'));
        return;
      }
      if (await handleProjectRoute(ws, raw.slice(2), req, res, method)) return;
      return send(res, 404, { error: 'not found' });
    }

    // --- unprefixed /api/* and /history: the default project (back-compat) ---
    if (raw[0] === 'api' || raw[0] === 'history') {
      if (await handleProjectRoute(defaultWorkspace(), raw, req, res, method)) return;
    }

    send(res, 404, { error: 'not found' });
  } catch (err: any) {
    send(res, 500, { error: String(err?.message ?? err) });
  }
});

// Reattach to any sessions left over from a non-graceful exit (crash/kill),
// across every project, before accepting requests — so the first /api/state a
// client sees already has them.
const restored = restoreAll();
if (restored.length) console.log(`reattached sessions in project(s): ${restored.join(', ')}`);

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
    await teardownAll();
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
