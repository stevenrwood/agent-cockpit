import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderResults } from './resultsView.js';
import type { SessionSnapshot } from './types.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const HISTORY_DIR = path.resolve(here, '..', 'history');

export interface HistoryEntry {
  id: string;
  project?: string; // the cockpit project (tab) this session ran under; absent on pre-tabs records
  goal: string;
  repo: string;
  branch: string;
  baseBranch: string;
  provider: string;
  model?: string;
  status: string; // DriverState.status at the moment it was archived
  error?: string;
  turns: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  createdAt: number;
  finishedAt?: number;
  recordedAt: number; // when this record was written (may be later than finishedAt)
  resultText?: string;
}

function idPath(id: string, ext: 'json' | 'html'): string {
  // Session ids are cockpit-generated (`s<n>-<base36 ts>`), but treat as
  // untrusted anyway since it round-trips through a URL param in server.ts.
  const safe = id.replace(/[^a-zA-Z0-9_-]/g, '');
  return path.join(HISTORY_DIR, `${safe}.${ext}`);
}

/**
 * Freeze a session's final state + diff to disk — the durable record that
 * survives the live session being forgotten (Remove, or a graceful
 * teardown/shutdown). Called right before the worktree that the diff is
 * computed from goes away. Idempotent: re-recording the same id overwrites.
 */
export function recordSession(snap: SessionSnapshot, diffStatus: string, diffPatch: string, project?: string): void {
  try {
    mkdirSync(HISTORY_DIR, { recursive: true });
    const entry: HistoryEntry = {
      id: snap.id,
      project,
      goal: snap.goal,
      repo: snap.repo,
      branch: snap.branch,
      baseBranch: snap.baseBranch,
      provider: snap.provider,
      model: snap.model,
      status: snap.status,
      error: snap.error,
      turns: snap.turns,
      inputTokens: snap.inputTokens,
      outputTokens: snap.outputTokens,
      costUsd: snap.costUsd,
      createdAt: snap.createdAt,
      finishedAt: snap.finishedAt,
      recordedAt: Date.now(),
      resultText: snap.resultText,
    };
    writeFileSync(idPath(snap.id, 'json'), JSON.stringify(entry, null, 2), 'utf8');
    writeFileSync(idPath(snap.id, 'html'), renderResults(snap, diffStatus, diffPatch), 'utf8');
  } catch {
    /* best-effort — losing a history record isn't fatal, the branch is still the source of truth */
  }
}

/**
 * Every archived session, newest first. `match` narrows it to one project's
 * records — the archive itself stays a single flat directory (it must outlive
 * any particular project list), so filtering happens on read.
 */
export function listHistory(match?: (e: HistoryEntry) => boolean): HistoryEntry[] {
  try {
    return readdirSync(HISTORY_DIR)
      .filter((f) => f.endsWith('.json'))
      .map((f) => {
        try {
          return JSON.parse(readFileSync(path.join(HISTORY_DIR, f), 'utf8')) as HistoryEntry;
        } catch {
          return null;
        }
      })
      .filter((e): e is HistoryEntry => !!e && (!match || match(e)))
      .sort((a, b) => (b.finishedAt ?? b.recordedAt) - (a.finishedAt ?? a.recordedAt));
  } catch {
    return []; // no history/ yet — nothing archived
  }
}

/** The frozen Results HTML captured at archive time, or null if never recorded. */
export function readHistoryHtml(id: string): string | null {
  try {
    return readFileSync(idPath(id, 'html'), 'utf8');
  } catch {
    return null;
  }
}
