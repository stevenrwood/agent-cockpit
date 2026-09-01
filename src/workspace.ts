import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Dispatcher } from './dispatcher.js';
import { defaultProject, getProject, projectForRepo, type Project } from './projects.js';
import { SessionManager, STATE_BASENAME, WORKTREES_ROOT, stateFileFor } from './sessionManager.js';
import { TerminalManager } from './terminal.js';

/**
 * One project tab's cockpit: its own SessionManager (worktrees + merge
 * sequencing), its own dispatcher chat bound to that project's repo, and its
 * own terminals. Everything the single-project cockpit used to hold as a
 * module-level singleton now hangs off one of these, keyed by project id.
 *
 * Created lazily — a project costs nothing until its tab is opened.
 */
export class ProjectWorkspace {
  readonly manager: SessionManager;
  readonly terminals = new TerminalManager();
  readonly chatListeners = new Set<() => void>();
  private dispatcher: Dispatcher | null = null;

  constructor(readonly project: Project) {
    this.manager = new SessionManager(project.id);
  }

  /** The chat is spawned on first use, so opening a tab doesn't cost a session. */
  getDispatcher(): Dispatcher {
    if (!this.dispatcher) {
      this.dispatcher = new Dispatcher(
        this.project.repoDir,
        () => {
          for (const cb of this.chatListeners) cb();
        },
        undefined,
        this.project.title,
      );
    }
    return this.dispatcher;
  }

  /** 'base' = this project's own repo; anything else = that session's worktree. */
  terminalCwd(id: string): string | undefined {
    return id === 'base' ? this.project.repoDir : this.manager.getCwd(id);
  }

  hasChat(): boolean {
    return !!this.dispatcher;
  }

  disposeChatAndTerminals(): void {
    try {
      this.dispatcher?.dispose();
      this.terminals.disposeAll();
    } catch {
      /* ignore */
    }
  }
}

const open = new Map<string, ProjectWorkspace>();

/** Get-or-create the workspace for a project id; undefined if no such project. */
export function getWorkspace(id: string): ProjectWorkspace | undefined {
  const existing = open.get(id);
  if (existing) return existing;
  const project = getProject(id);
  if (!project) return undefined;
  const ws = new ProjectWorkspace(project);
  open.set(id, ws);
  return ws;
}

/** Workspaces that actually exist right now (a tab was opened, or state restored). */
export function openWorkspaces(): ProjectWorkspace[] {
  return [...open.values()];
}

export function isOpen(id: string): boolean {
  return open.has(id);
}

/** The workspace the unprefixed /api/* routes address (back-compat, docs, curl checks). */
export function defaultWorkspace(): ProjectWorkspace {
  const p = defaultProject();
  return getWorkspace(p.id) ?? adopt(p);
}

function adopt(project: Project): ProjectWorkspace {
  const ws = new ProjectWorkspace(project);
  open.set(project.id, ws);
  return ws;
}

// ---------------------------------------------------------------------------
// Boot: migrate pre-tabs state, then reattach every project that has any.
// ---------------------------------------------------------------------------

interface RawState {
  counter?: number;
  sessions?: Array<{ id: string; repo: string; [k: string]: unknown }>;
}

function readState(file: string): RawState | null {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Pre-tabs, all sessions lived in ONE state file at the root of worktrees/
 * (`_state.<PORT>.json`, or `_state.json` before ports were scoped). File each
 * of its sessions under the project whose repo it was working in, so upgrading
 * to tabs never strands a live session — the same invariant the port-scoping
 * migration had to preserve.
 *
 * Consumed, not fallen back to: leaving the old file in place would let every
 * project that has no state file yet adopt it, which is exactly the
 * cross-instance leakage the scoped names exist to prevent.
 */
function migratePreTabsState(): void {
  const portScoped = path.join(WORKTREES_ROOT, STATE_BASENAME);
  const preScoping = path.join(WORKTREES_ROOT, '_state.json');
  // Same precedence the port-scoping migration used, deliberately: the port-scoped
  // file is THIS instance's, so it is always safe to take; the pre-port one is a
  // fallback ONLY when there is no scoped file at all, and only on the true default
  // port (COCKPIT_PORT unset) — a throwaway instance on another port must never
  // consume the real instance's data. Reading both would also resurrect a stale
  // pre-port file that the scoped file had already superseded.
  const sources = existsSync(portScoped)
    ? [portScoped]
    : process.env.COCKPIT_PORT
      ? []
      : [preScoping];
  for (const src of sources) {
    const data = readState(src);
    if (!data) continue;
    const byProject = new Map<string, RawState['sessions']>();
    for (const s of data.sessions ?? []) {
      const pid = (projectForRepo(String(s.repo)) ?? defaultProject()).id;
      const list = byProject.get(pid) ?? [];
      list.push(s);
      byProject.set(pid, list);
    }
    for (const [pid, sessions] of byProject) {
      const target = stateFileFor(pid);
      const existing = readState(target) ?? { counter: 0, sessions: [] };
      const have = new Set((existing.sessions ?? []).map((x) => x.id));
      const merged = [...(existing.sessions ?? []), ...(sessions ?? []).filter((x) => !have.has(x.id))];
      try {
        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(
          target,
          JSON.stringify({ counter: Math.max(existing.counter ?? 0, data.counter ?? 0), sessions: merged }),
          'utf8',
        );
        console.log(`migrated ${sessions?.length ?? 0} session(s) from ${path.basename(src)} into project '${pid}'`);
      } catch (err) {
        console.error(`could not migrate ${src} into project '${pid}':`, err);
        return; // leave the source in place so the next boot can retry
      }
    }
    try {
      unlinkSync(src);
    } catch {
      /* best-effort; worst case it re-migrates harmlessly (entries merge by id) */
    }
  }
}

/** Project ids that have a state file on disk from a prior run of this port. */
function projectsWithState(): string[] {
  try {
    return readdirSync(WORKTREES_ROOT, { withFileTypes: true })
      .filter((e) => e.isDirectory() && existsSync(path.join(WORKTREES_ROOT, e.name, STATE_BASENAME)))
      .map((e) => e.name);
  } catch {
    return []; // no worktrees/ yet — fresh checkout
  }
}

/**
 * Reattach every project that has leftover sessions from a crash/kill. Called
 * once at boot, before the server listens, so the first request already sees
 * them. Returns the ids that came back, for the shell to auto-open as tabs.
 */
export function restoreAll(): string[] {
  migratePreTabsState();
  const restored: string[] = [];
  for (const id of projectsWithState()) {
    // A project can outlive its hub entry (renamed/removed); synthesize one from
    // the sessions' own repo rather than orphaning live worktrees.
    let ws = getWorkspace(id);
    if (!ws) {
      const data = readState(path.join(WORKTREES_ROOT, id, STATE_BASENAME));
      const repo = String(data?.sessions?.[0]?.repo ?? '');
      if (!repo) continue; // nothing to reattach and no repo to bind a tab to
      ws = adopt({
        id,
        title: id,
        description: 'not registered in claude-hub (restored from an earlier run)',
        repoDir: repo,
        hasRepo: existsSync(repo),
        source: 'fallback',
      });
    }
    try {
      ws.manager.restore();
      if (ws.manager.snapshots().length) restored.push(id);
    } catch (err) {
      console.error(`restore: project '${id}' failed to reattach (others still attempted):`, err);
    }
  }
  return restored;
}

/** Graceful shutdown across every open project. */
export async function teardownAll(): Promise<void> {
  for (const ws of open.values()) {
    ws.disposeChatAndTerminals();
    try {
      await ws.manager.teardown();
    } catch (err) {
      console.error(`teardown error in project '${ws.project.id}':`, err);
    }
  }
}
