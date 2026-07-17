import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ClaudeAgentDriver } from './drivers/claudeAgent.js';
import * as g from './git.js';
import { recordSession } from './history.js';
import { readManifest } from './manifest.js';
import { renderResults } from './resultsView.js';
import type { ChatEntry, MergeStatus, PermissionDecision, RepoManifest, SessionDriver, SessionSnapshot } from './types.js';

const exec = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const WORKTREES_DIR = path.resolve(here, '..', 'worktrees');
// Lives INSIDE worktrees/ on purpose: a graceful shutdown (teardown()) rmSync's
// the whole directory, which correctly wipes this too — "cleanly shut down"
// means nothing left to resume. A crash/force-kill never reaches teardown, so
// the file survives and the next boot restores from it.
// Scoped by COCKPIT_PORT: without this, a second cockpit instance on a different
// port (e.g. a throwaway test run) silently reattaches to the FIRST instance's
// live sessions on boot — same real worktree, same real git branch, two
// independent drivers both believing they own it. Confirmed the hard way.
const STATE_FILE = path.join(WORKTREES_DIR, `_state.${process.env.COCKPIT_PORT ?? 8770}.json`);
// Pre-port-scoping legacy path. restore() falls back to this once if the scoped
// file doesn't exist yet, so upgrading to the scoped scheme doesn't silently
// strand whatever a prior unscoped run had already persisted (found the hard
// way: a real live session's record was orphaned by this exact transition).
const LEGACY_STATE_FILE = path.join(WORKTREES_DIR, '_state.json');

interface Session {
  id: string;
  goal: string;
  repo: string;
  branch: string;
  baseBranch: string;
  cwd: string;
  baseURL?: string;
  createdAt: number;
  driver: SessionDriver;
  testserverPort: number; // this session's pre-assigned -testserver port (see testserverDirective)
  merge?: MergeStatus; // cached; recomputed on demand + after merges
  uncommitted?: boolean; // last turn finished with a dirty worktree
  commitNudged?: boolean; // we already told it to commit since the last user message
  manifest?: RepoManifest; // read once at spawn time from the worktree's .cockpit.json
}

/** What gets written to STATE_FILE — just enough to reattach after a restart. */
interface PersistedSession {
  id: string;
  goal: string;
  repo: string;
  branch: string;
  baseBranch: string;
  cwd: string;
  baseURL?: string;
  createdAt: number;
  model?: string;
  permissionPolicy: 'ask' | 'acceptEdits' | 'bypass';
  providerSessionId: string;
  testserverPort: number;
  transcript: ChatEntry[];
  // Telemetry/results — without these a reattached session's Results page and
  // stats silently reset to zero/undefined even though the work is real.
  turns: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  contextWindow?: number;
  contextUsed?: number;
  resultText?: string;
  finishedAt?: number;
}

// Appended to every worker's system prompt (keeps the claude_code preset +
// CLAUDE.md, adds the cockpit's session rules).
const WORKER_DIRECTIVE =
  '\n\n## Agent Cockpit session rules\n' +
  '- When you finish the requested work, COMMIT ALL of it to the current git branch with a clear message. ' +
  'Leave NO uncommitted changes — the cockpit flags the session as failed if the worktree is dirty when you stop.\n' +
  '- Any spec, design doc, plan, or notes you produce must be written INTO the repository (e.g. a docs/ folder), ' +
  'never into a temp/scratch directory.';

// First port offered for a session's own -testserver instance; kept clear of
// ioSender's own default (8760) and the cockpit's own port (8770).
const TESTSERVER_PORT_BASE = 8761;

// How many recent transcript entries (tool calls + narration) ride along in
// every snapshot for the card's scrolling activity log.
const ACTIVITY_TAIL = 25;

// One line telling THIS worker its pre-assigned, collision-free port for
// ioSender's UI test server, since another sibling worker may be building and
// launching ioSender with -testserver at the same time in its own worktree —
// the bare flag defaults to 8760 and would collide.
function testserverDirective(port: number): string {
  return (
    '\n- If this task involves building/launching ioSender with the UI test server, ' +
    `use an EXPLICIT port so you never collide with a sibling cockpit session doing the same: \`-testserver=${port}\` ` +
    '(or `IOSENDER_TESTSERVER=' +
    port +
    '`), never the bare `-testserver` flag (it defaults to 8760, shared by every session).'
  );
}

// Auto-nudge sent once when a session stops with a dirty worktree.
const COMMIT_NUDGE =
  'You stopped with uncommitted changes in this worktree. Commit ALL your work to the current branch now ' +
  'with a clear message (and make sure any spec/design docs live in the repo, not a temp folder). Then you are done.';

export interface CreateSessionInput {
  repo: string;
  goal: string;
  provider?: string; // only 'claude' implemented; the seam is here for more
  model?: string;
  baseURL?: string;
  apiKey?: string;
  permissionMode?: 'default' | 'acceptEdits' | 'plan';
  permissionPolicy?: 'ask' | 'acceptEdits' | 'bypass';
}

/** Owns worktrees + the session registry, and fans out change events (SSE). */
export class SessionManager {
  private sessions = new Map<string, Session>();
  private listeners = new Set<() => void>();
  private counter = 0;

  onChange(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  private emit() {
    for (const cb of this.listeners) cb();
    this.persist();
  }

  // Best-effort snapshot of every resumable session to disk, so a crash/kill
  // (anything that skips teardown()) can reattach on next boot. Cheap enough
  // (a handful of small sessions, local disk) to just do inline on every change
  // rather than debounce.
  private persist(): void {
    try {
      mkdirSync(WORKTREES_DIR, { recursive: true });
      const entries: PersistedSession[] = [];
      for (const s of this.sessions.values()) {
        const st = s.driver.getState();
        if (!st.providerSessionId) continue; // nothing to reattach to yet
        entries.push({
          id: s.id,
          goal: s.goal,
          repo: s.repo,
          branch: s.branch,
          baseBranch: s.baseBranch,
          cwd: s.cwd,
          baseURL: s.baseURL,
          createdAt: s.createdAt,
          model: st.model,
          permissionPolicy: st.permissionPolicy ?? 'ask',
          providerSessionId: st.providerSessionId,
          testserverPort: s.testserverPort,
          transcript: s.driver.getTranscript(),
          turns: st.turns,
          inputTokens: st.inputTokens,
          outputTokens: st.outputTokens,
          costUsd: st.costUsd,
          contextWindow: st.contextWindow,
          contextUsed: st.contextUsed,
          resultText: st.resultText,
          finishedAt: st.finishedAt,
        });
      }
      writeFileSync(STATE_FILE, JSON.stringify({ counter: this.counter, sessions: entries }), 'utf8');
    } catch {
      /* best-effort — a failed write just means a crash won't resume that session */
    }
  }

  /**
   * Reattach to every session left over from a prior, non-graceful exit (its
   * worktree still on disk + a resumable provider session id). Call once at
   * boot, before the server starts listening. A session whose worktree is gone
   * (e.g. manually deleted) is silently skipped — nothing to reattach into.
   */
  restore(): void {
    let data: { counter?: number; sessions?: PersistedSession[] };
    try {
      data = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
    } catch {
      // Only migrate on the true default port (COCKPIT_PORT unset). A throwaway
      // instance on an explicit alternate port has no business touching the
      // legacy file at all — restricting it this way, not just the delete-after-
      // read below, closes the race where a test instance boots first and steals
      // the real default-port instance's not-yet-migrated data outright.
      if (process.env.COCKPIT_PORT) return;
      try {
        data = JSON.parse(readFileSync(LEGACY_STATE_FILE, 'utf8'));
        // Consume it: a ONE-TIME migration, not a permanent fallback. Left in
        // place, EVERY brand-new port (which never has its own scoped file yet)
        // would adopt it forever — reintroducing the exact cross-instance
        // leakage the scoped filename was meant to fix, just via this path
        // instead. Confirmed the hard way: a second throwaway test instance on
        // a never-used port picked up the user's real live session again.
        try {
          unlinkSync(LEGACY_STATE_FILE);
        } catch {
          /* best-effort; worst case it gets re-migrated (harmlessly) next boot */
        }
      } catch {
        return; // no prior state at all — normal on a fresh checkout or after a clean teardown
      }
    }
    this.counter = Math.max(this.counter, data.counter ?? 0);
    for (const p of data.sessions ?? []) {
      // One bad entry (a throw from readManifest/driver.start) must not abort the
      // whole loop and silently drop every session after it in the list.
      try {
        if (!existsSync(p.cwd)) {
          // Its own worktree is gone (removed while the cockpit was down) — nothing
          // to reattach into, and no diff to archive to history/ either (that needs
          // a live worktree). The branch itself, if it has commits, still survives
          // in git regardless; only the cockpit's OWN record of the session is lost.
          console.warn(`restore: session ${p.id}'s worktree is gone (${p.cwd}) — skipping, not reattached`);
          continue;
        }
        const manifest = readManifest(p.cwd);
        const driver = new ClaudeAgentDriver(() => this.onDriverChange(session));
        const session: Session = {
          id: p.id,
          goal: p.goal,
          repo: p.repo,
          branch: p.branch,
          baseBranch: p.baseBranch,
          cwd: p.cwd,
          baseURL: p.baseURL,
          createdAt: p.createdAt,
          driver,
          manifest,
          testserverPort: p.testserverPort,
        };
        this.sessions.set(p.id, session);
        driver.start({
          cwd: p.cwd,
          model: p.model,
          baseURL: p.baseURL,
          resume: p.providerSessionId,
          seedTranscript: p.transcript,
          seedStats: {
            turns: p.turns,
            inputTokens: p.inputTokens,
            outputTokens: p.outputTokens,
            costUsd: p.costUsd,
            contextWindow: p.contextWindow,
            contextUsed: p.contextUsed,
            resultText: p.resultText,
            finishedAt: p.finishedAt,
          },
          systemPromptAppend: WORKER_DIRECTIVE + testserverDirective(p.testserverPort),
          permissionPolicy: p.permissionPolicy,
        });
      } catch (err) {
        console.error(`restore: failed to reattach session ${p.id}, skipping it (others still attempted):`, err);
      }
    }
  }

  /** Worktree cwd for a session (used to scope a per-session terminal). */
  getCwd(id: string): string | undefined {
    return this.sessions.get(id)?.cwd;
  }

  // Per-session driver change: fan out, and when a turn finishes, enforce the
  // "commit all your work" rule — a dirty worktree at rest flags the session and
  // (once) nudges the agent to commit.
  private onDriverChange(s: Session): void {
    this.emit();
    const st = s.driver.getState();
    if (st.status === 'idle' || st.status === 'done') void this.checkCommitted(s);
  }

  private async checkCommitted(s: Session): Promise<void> {
    try {
      const dirty = !(await g.isClean(s.cwd));
      // No state change and nothing left to do → skip.
      if (dirty === !!s.uncommitted && (!dirty || s.commitNudged)) return;
      s.uncommitted = dirty;
      if (dirty && !s.commitNudged) {
        s.commitNudged = true;
        s.driver.sendMessage(COMMIT_NUDGE); // one-shot self-correct
      }
      this.emit();
    } catch {
      /* ignore */
    }
  }

  private snapshotOf(s: Session): SessionSnapshot {
    // Bounded tail, not the full transcript: this rides along on every SSE
    // snapshot (frequent), and the card only needs a recent scrolling log, not
    // a full history — that's what Results/History are for.
    const transcript = s.driver.getTranscript();
    return {
      id: s.id,
      goal: s.goal,
      repo: s.repo,
      branch: s.branch,
      baseBranch: s.baseBranch,
      cwd: s.cwd,
      baseURL: s.baseURL,
      createdAt: s.createdAt,
      merge: s.merge,
      uncommitted: s.uncommitted,
      manifest: s.manifest,
      activity: transcript.slice(-ACTIVITY_TAIL),
      ...s.driver.getState(),
    };
  }

  snapshots(): SessionSnapshot[] {
    return [...this.sessions.values()].map((s) => this.snapshotOf(s));
  }

  // Freeze the session's final state + diff to history/ before its worktree
  // disappears — the durable record that outlives Remove or a shutdown. The
  // diff needs the worktree, so this MUST run before `git worktree remove`.
  private async archive(s: Session): Promise<void> {
    try {
      const { status, patch } = await g.resultsDiff(s.cwd, s.baseBranch);
      recordSession(this.snapshotOf(s), status, patch);
    } catch {
      /* best-effort — a failed archive isn't fatal, the branch is still the source of truth */
    }
  }

  async create(input: CreateSessionInput): Promise<SessionSnapshot> {
    const provider = input.provider ?? 'claude';
    if (provider !== 'claude') {
      throw new Error(`Provider '${provider}' has no driver yet (only 'claude').`);
    }

    const id = `s${++this.counter}-${Date.now().toString(36)}`;
    const branch = `cockpit/${id}`;
    const cwd = path.join(WORKTREES_DIR, id);
    mkdirSync(WORKTREES_DIR, { recursive: true });

    // The base branch this session will merge back into = the repo's HEAD branch
    // at spawn time.
    const baseBranch = (await g.currentBranch(input.repo)) || 'HEAD';

    // Isolate the session on its own worktree + branch off the repo's HEAD.
    await exec('git', ['-C', input.repo, 'worktree', 'add', '-b', branch, cwd, 'HEAD']);

    // The repo's own build/run/test commands, if it defines any (.cockpit.json).
    // Read from the worktree so a branch that edits the manifest is honored.
    const manifest = readManifest(cwd);

    const testserverPort = TESTSERVER_PORT_BASE + this.counter;
    const driver = new ClaudeAgentDriver(() => this.onDriverChange(session));
    const session: Session = {
      id,
      goal: input.goal,
      repo: input.repo,
      branch,
      baseBranch,
      cwd,
      baseURL: input.baseURL,
      createdAt: Date.now(),
      driver,
      manifest,
      testserverPort,
    };
    this.sessions.set(id, session);

    driver.start({
      goal: input.goal,
      cwd,
      model: input.model,
      baseURL: input.baseURL,
      apiKey: input.apiKey,
      systemPromptAppend: WORKER_DIRECTIVE + testserverDirective(testserverPort),
      permissionMode: input.permissionMode,
      permissionPolicy: input.permissionPolicy,
    });

    this.emit();
    return this.snapshots().find((s) => s.id === id)!;
  }

  /** Rendered HTML results page for a finished session (goal, stats, result, diff). */
  async resultsHtml(id: string): Promise<string | null> {
    const s = this.sessions.get(id);
    if (!s) return null;
    const snap = this.snapshots().find((x) => x.id === id)!;
    const { status, patch } = await g.resultsDiff(s.cwd, s.baseBranch);
    return renderResults(snap, status, patch);
  }

  answerPermission(id: string, permissionId: string, decision: PermissionDecision): boolean {
    const s = this.sessions.get(id);
    if (!s) return false;
    return s.driver.answerPermission(permissionId, decision);
  }

  setPolicy(id: string, policy: 'ask' | 'acceptEdits' | 'bypass'): boolean {
    const s = this.sessions.get(id);
    if (!s) return false;
    s.driver.setPolicy(policy);
    return true;
  }

  sendMessage(id: string, text: string): boolean {
    const s = this.sessions.get(id);
    if (!s) return false;
    s.commitNudged = false; // a fresh instruction re-arms the commit nudge
    s.driver.sendMessage(text);
    return true;
  }

  /** Open the session's worktree in a new editor window (take over manually). */
  openInEditor(id: string): boolean {
    const s = this.sessions.get(id);
    if (!s) return false;
    return this.launchEditor(s.cwd);
  }

  /** Open the base repo's main tree in an editor (e.g. to resolve a conflict). */
  openRepoInEditor(id: string): boolean {
    const s = this.sessions.get(id);
    if (!s) return false;
    return this.launchEditor(s.repo);
  }

  private launchEditor(dir: string): boolean {
    const editor = process.env.COCKPIT_EDITOR ?? 'code';
    // shell:true resolves `code` -> code.cmd on Windows. Pass ONE quoted command
    // string (not an args array) to avoid DEP0190; the path is cockpit-controlled
    // and we strip quotes defensively.
    const safe = dir.replace(/"/g, '');
    const child = spawn(`${editor} -n "${safe}"`, {
      shell: true,
      detached: true,
      stdio: 'ignore',
    });
    child.on('error', () => {
      /* editor not on PATH */
    });
    child.unref();
    return true;
  }

  async interrupt(id: string): Promise<boolean> {
    const s = this.sessions.get(id);
    if (!s) return false;
    await s.driver.interrupt();
    return true;
  }

  // ---- merge sequencing ----

  /** Recompute one session's merge status (ahead/behind, dirty, conflict preflight). */
  async refreshMergeStatus(id: string): Promise<boolean> {
    const s = this.sessions.get(id);
    if (!s) return false;
    await this.computeMerge(s);
    this.emit();
    return true;
  }

  /** Recompute merge status for every session (e.g. after a merge lands). */
  async refreshAllMergeStatus(): Promise<void> {
    await Promise.all([...this.sessions.values()].map((s) => this.computeMerge(s)));
    this.emit();
  }

  // Merges land on a cockpit-owned integration branch in its OWN worktree, so
  // the user's main checkout is never touched. Keyed by repo+base.
  private integrations = new Map<string, { path: string; branch: string }>();
  private mergingBranch: string | null = null;

  private intBranchName(base: string): string {
    return `cockpit/int/${base}`;
  }

  /** Create-or-reuse the integration worktree for (repo, base). */
  private async ensureIntegration(repo: string, base: string): Promise<{ path: string; branch: string }> {
    const key = `${repo}::${base}`;
    const cached = this.integrations.get(key);
    if (cached) return cached;

    const branch = this.intBranchName(base);
    await exec('git', ['-C', repo, 'worktree', 'prune']).catch(() => {});

    let wtPath = await g.findWorktreeForBranch(repo, branch);
    if (!wtPath) {
      const safe = key.replace(/[^a-zA-Z0-9]+/g, '_').slice(0, 60);
      wtPath = path.join(WORKTREES_DIR, '_int', safe);
      mkdirSync(path.join(WORKTREES_DIR, '_int'), { recursive: true });
      if (await g.refExists(repo, branch)) {
        await exec('git', ['-C', repo, 'worktree', 'add', wtPath, branch]);
      } else {
        // New integration branch starting at the base tip.
        await exec('git', ['-C', repo, 'worktree', 'add', '-b', branch, wtPath, base]);
      }
    }
    const rec = { path: wtPath, branch };
    this.integrations.set(key, rec);
    return rec;
  }

  private async computeMerge(s: Session): Promise<void> {
    try {
      const intBranch = this.intBranchName(s.baseBranch);
      const intPath = await g.findWorktreeForBranch(s.repo, intBranch);
      // Preflight/counts are vs the integration branch once it exists (so
      // sequencing shows through); until then, vs the base.
      const target = intPath ? intBranch : s.baseBranch;
      const [{ ahead, behind }, dirty, preview, promotable] = await Promise.all([
        g.aheadBehind(s.repo, target, s.branch),
        g.isClean(s.cwd).then((c) => !c),
        g.mergePreview(s.repo, target, s.branch),
        // Is there actually anything for Promote to move? Only meaningful once an
        // integration branch exists; false (nothing to do) otherwise — a Promote
        // right after itself, or before any merge has landed, is a genuine no-op.
        intPath ? g.aheadBehind(s.repo, s.baseBranch, intBranch).then((r) => r.ahead > 0) : Promise.resolve(false),
      ]);
      const merging = intPath ? (await g.mergeInProgress(intPath)) && this.mergingBranch === s.branch : false;
      s.merge = {
        baseBranch: s.baseBranch,
        targetBranch: target,
        ahead,
        behind,
        dirty,
        preview: preview.preview,
        conflictFiles: preview.conflictFiles,
        checkedAt: Date.now(),
        merging,
        promotable,
      };
    } catch {
      s.merge = {
        baseBranch: s.baseBranch,
        targetBranch: s.baseBranch,
        ahead: 0,
        behind: 0,
        dirty: false,
        preview: 'unknown',
        conflictFiles: [],
        checkedAt: Date.now(),
        merging: false,
        promotable: false,
      };
    }
  }

  /** Merge a session's branch into the integration worktree (main tree untouched). */
  async merge(id: string): Promise<{ ok: boolean; result: any }> {
    const s = this.sessions.get(id);
    if (!s) return { ok: false, result: { status: 'error', reason: 'no such session' } };
    const int = await this.ensureIntegration(s.repo, s.baseBranch);
    if (await g.mergeInProgress(int.path)) {
      return { ok: false, result: { status: 'refused', reason: 'integration has an unresolved conflict — resolve or abort it first' } };
    }
    const result = await g.mergeInWorktree(int.path, s.branch);
    if (result.status === 'conflict') this.mergingBranch = s.branch;
    if (result.status === 'merged') this.mergingBranch = null;
    // Landing a merge advances the integration branch — recompute every sibling.
    await this.refreshAllMergeStatus();
    return { ok: result.status === 'merged' || result.status === 'conflict', result };
  }

  /** Abort an in-progress conflicted merge in the integration worktree. */
  async abortMerge(id: string): Promise<boolean> {
    const s = this.sessions.get(id);
    if (!s) return false;
    const int = await this.ensureIntegration(s.repo, s.baseBranch);
    const ok = await g.abortMerge(int.path);
    this.mergingBranch = null;
    await this.refreshAllMergeStatus();
    return ok;
  }

  /** Fast-forward the real base up to the accumulated integration branch. */
  async promote(id: string): Promise<{ ok: boolean; result: any }> {
    const s = this.sessions.get(id);
    if (!s) return { ok: false, result: { status: 'error', reason: 'no such session' } };
    const branch = this.intBranchName(s.baseBranch);
    if (!(await g.refExists(s.repo, branch))) {
      return { ok: false, result: { status: 'error', reason: 'no integration branch yet' } };
    }
    const result = await g.fastForward(s.repo, s.baseBranch, branch);
    await this.refreshAllMergeStatus();
    return { ok: result.status === 'merged', result };
  }

  /** Open the integration worktree (where a conflict lives) in an editor. */
  async openIntegrationInEditor(id: string): Promise<boolean> {
    const s = this.sessions.get(id);
    if (!s) return false;
    const int = await this.ensureIntegration(s.repo, s.baseBranch);
    return this.launchEditor(int.path);
  }

  /**
   * Graceful shutdown: dispose every driver and remove all cockpit worktrees
   * (session + integration). Branches are KEPT — the work and any accumulated
   * integration merges survive, so a later run can re-attach or promote.
   */
  async teardown(): Promise<void> {
    const repos = new Set<string>();
    for (const s of this.sessions.values()) {
      repos.add(s.repo);
      await this.archive(s);
      try {
        s.driver.dispose();
      } catch {
        /* ignore */
      }
      await exec('git', ['-C', s.repo, 'worktree', 'remove', '--force', s.cwd]).catch(() => {});
    }
    for (const [key, int] of this.integrations) {
      const repo = key.split('::')[0];
      repos.add(repo);
      await exec('git', ['-C', repo, 'worktree', 'remove', '--force', int.path]).catch(() => {});
    }
    for (const repo of repos) {
      await exec('git', ['-C', repo, 'worktree', 'prune']).catch(() => {});
    }
    // Everything under worktrees/ is cockpit-owned and now unregistered from git;
    // remove the empty directory shells git leaves behind.
    try {
      rmSync(WORKTREES_DIR, { recursive: true, force: true });
    } catch {
      // A stray locked file (e.g. a leftover process holding a handle inside
      // some OTHER worktree) can abort the whole recursive delete. Clear the
      // state file on its own regardless — a graceful teardown must never
      // leave a resumable session behind for the next boot's restore() to
      // reattach to, even if the directory cleanup itself is incomplete.
      try {
        writeFileSync(STATE_FILE, JSON.stringify({ counter: this.counter, sessions: [] }), 'utf8');
      } catch {
        /* ignore */
      }
    }
    this.sessions.clear();
    this.integrations.clear();
  }

  /** Dispose the driver and remove the worktree (branch is kept for merging). */
  async remove(id: string, dropWorktree = true): Promise<boolean> {
    const s = this.sessions.get(id);
    if (!s) return false;
    await this.archive(s);
    s.driver.dispose();
    this.sessions.delete(id);
    if (dropWorktree) {
      try {
        await exec('git', ['-C', s.repo, 'worktree', 'remove', '--force', s.cwd]);
      } catch {
        /* leave it; user can prune manually */
      }
    }
    this.emit();
    return true;
  }
}
