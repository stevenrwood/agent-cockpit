import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

/**
 * The set of projects the cockpit can open a tab for.
 *
 * The claude-hub repo already keeps a per-project registry — one
 * `projects/<Name>/conversations/sessions.json` per project, whose `config`
 * block carries the display title, a one-line description, and `repoDir`
 * (written as `${GITHUB}/<name>` so one file serves every machine). That is the
 * authority; the cockpit only READS it, never writes to the hub.
 */

// Where claude-hub lives. Override with COCKPIT_HUB if it isn't beside this repo.
const HUB_ROOT = process.env.COCKPIT_HUB ?? 'c:\\github\\claude-hub';
// The base repo the cockpit falls back to when the hub isn't present (or knows
// nothing about it) — same env var the dispatcher has always used.
const FALLBACK_REPO = process.env.COCKPIT_REPO ?? 'c:\\github\\ioSender';

export interface Project {
  id: string; // hub folder name, sanitized — used in URLs and on disk
  title: string; // display name for the tab
  description: string;
  repoDir: string; // OS-native absolute path to the repo itself
  hasRepo: boolean; // repoDir actually exists on disk
  source: 'hub' | 'fallback' | 'pending';
}

/**
 * The hub's own rule (tools/convo-common.ps1): use $GITHUB when the machine
 * sets it, otherwise the folder the hub repo sits in. Matching it here keeps
 * `${GITHUB}/x` resolving to the same place both tools agree on.
 */
export function githubRoot(): string {
  return process.env.GITHUB || path.dirname(path.resolve(HUB_ROOT));
}

/** Expand ${GITHUB} / $GITHUB / %GITHUB% and normalize to an OS-native path. */
function expandRepoDir(raw: string): string {
  const root = githubRoot();
  const expanded = raw
    .replace(/\$\{GITHUB\}/gi, root)
    .replace(/%GITHUB%/gi, root)
    .replace(/\$GITHUB\b/gi, root);
  return path.resolve(expanded);
}

/** Safe as both a URL segment and a directory name. */
export function sanitizeId(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]/g, '-');
}

function readHubProject(dir: string, name: string): Project | null {
  const manifest = path.join(dir, 'conversations', 'sessions.json');
  if (!existsSync(manifest)) return null; // a stray folder, not a captured project
  let cfg: any;
  try {
    cfg = JSON.parse(readFileSync(manifest, 'utf8'))?.config ?? {};
  } catch {
    return null; // unreadable/half-written manifest — skip rather than crash a boot
  }
  const raw = String(cfg.repoDir ?? '').trim();
  if (!raw) return null; // no repo to open a cockpit against
  const repoDir = expandRepoDir(raw);
  return {
    id: sanitizeId(name),
    title: String(cfg.title || name),
    description: String(cfg.description || ''),
    repoDir,
    hasRepo: existsSync(repoDir),
    source: 'hub',
  };
}

function fallbackProject(): Project {
  const repoDir = path.resolve(FALLBACK_REPO);
  return {
    id: sanitizeId(path.basename(repoDir)),
    title: path.basename(repoDir),
    description: 'COCKPIT_REPO (not registered in claude-hub)',
    repoDir,
    hasRepo: existsSync(repoDir),
    source: 'fallback',
  };
}

// Re-reading 7 small JSON files per request is cheap, but the list is hit on
// every tab open and every SSE reconnect — a short TTL keeps it off the hot path
// while still picking up a newly captured project within seconds.
let cache: { at: number; list: Project[] } | null = null;
const TTL_MS = 5000;

// Cockpit-side only, and deliberately in memory: it is a stand-in for a hub
// manifest that is minutes away, not a second registry to keep in sync. If the
// cockpit restarts mid-onboarding, restoreAll() synthesizes the project from the
// onboarding session's own state file instead.
const pending = new Map<string, Project>();

/** Register a just-created project so it can be opened before the hub lists it. */
export function addPendingProject(p: Omit<Project, 'source'>): Project {
  const entry: Project = { ...p, source: 'pending' };
  pending.set(entry.id, entry);
  cache = null; // the new project must show up in the very next listing
  return entry;
}

export function listProjects(force = false): Project[] {
  if (!force && cache && Date.now() - cache.at < TTL_MS) return cache.list;
  const list: Project[] = [];
  const root = path.join(HUB_ROOT, 'projects');
  try {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const p = readHubProject(path.join(root, entry.name), entry.name);
      if (p) list.push(p);
    }
  } catch {
    /* no hub on this machine — the fallback below still gives a usable cockpit */
  }
  // Projects created through "Add project…" whose hub manifest doesn't exist yet:
  // the onboarding session writes it (playbook §1), and until it does, this is
  // what makes the tab openable. Each drops out the moment the hub knows it.
  for (const [id, p] of pending) {
    if (list.some((x) => x.id === id)) pending.delete(id);
    else list.push({ ...p, hasRepo: existsSync(p.repoDir) });
  }
  list.sort((a, b) => a.title.localeCompare(b.title));
  // Guarantee the default project always resolves, hub or no hub.
  const fb = fallbackProject();
  if (!list.some((p) => samePath(p.repoDir, fb.repoDir))) list.push(fb);
  cache = { at: Date.now(), list };
  return list;
}

/** Windows paths differ in case and separator without differing in meaning. */
export function samePath(a: string, b: string): boolean {
  const norm = (s: string) => path.resolve(s).replace(/[\\/]+$/, '').toLowerCase();
  return !!a && !!b && norm(a) === norm(b);
}

export function getProject(id: string): Project | undefined {
  const want = sanitizeId(id);
  return listProjects().find((p) => p.id === want);
}

/** The project a repo path belongs to, if any (used when filing legacy state). */
export function projectForRepo(repo: string): Project | undefined {
  return listProjects().find((p) => samePath(p.repoDir, repo));
}

/** The project a tab opens by default, and what the unprefixed /api/* routes mean. */
export function defaultProject(): Project {
  const fb = path.resolve(FALLBACK_REPO);
  return listProjects().find((p) => samePath(p.repoDir, fb)) ?? listProjects()[0];
}
