import type { HistoryEntry } from './history.js';

function esc(s: unknown): string {
  return String(s ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]!));
}

function fmt(n?: number): string {
  if (n == null) return '—';
  if (n >= 1000) return (n / 1000).toFixed(1) + 'k';
  return String(n);
}

function fmtDate(ms?: number): string {
  if (!ms) return '—';
  return new Date(ms).toLocaleString();
}

/** Durable list of archived sessions — outlives the live cockpit registry. */
export function renderHistoryList(entries: HistoryEntry[], projectTitle?: string): string {
  const rows = entries.length
    ? entries
        .map((e) => {
          const badge = e.error ? 'err' : e.status === 'done' || e.status === 'idle' ? 'ok' : 'other';
          return `<tr>
            <td class="mono dim">${esc(fmtDate(e.finishedAt ?? e.recordedAt))}</td>
            <td><a href="/history/${esc(e.id)}" target="_blank" rel="noopener">${esc(e.goal).slice(0, 90)}</a></td>
            <td class="mono dim">${esc(e.repo.split(/[\\/]/).pop())} · ${esc(e.branch)}</td>
            <td class="mono">${esc(e.model || '—')}</td>
            <td class="mono">${e.turns}</td>
            <td class="mono">$${(e.costUsd || 0).toFixed(4)}</td>
            <td><span class="badge ${badge}">${esc(e.error || e.status)}</span></td>
          </tr>`;
        })
        .join('')
    : `<tr><td colspan="7" class="empty">No archived sessions yet — a session is archived when it's Removed or the cockpit shuts down while it's live.</td></tr>`;

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"/>
<title>Session History${projectTitle ? ' — ' + esc(projectTitle) : ''} — Agent Cockpit</title>
<style>
  :root { --bg:#f5f6f8; --panel:#fff; --border:#d0d7de; --text:#000; --dim:#2b2f33;
          --ok:#1a7f37; --err:#cf222e; --other:#6e7781; --claude:#d97757; }
  * { box-sizing:border-box; }
  body { margin:0; background:var(--bg); color:var(--text);
         font:14px/1.5 -apple-system,"Segoe UI",system-ui,sans-serif; }
  .wrap { max-width:1200px; margin:0 auto; padding:24px; }
  h1 { font-size:20px; margin:0 0 4px; color:var(--claude); }
  .sub { color:var(--dim); font-size:13px; margin-bottom:18px; }
  .mono { font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; }
  .dim { color:var(--dim); }
  table { width:100%; border-collapse:collapse; background:var(--panel); border:1px solid var(--border);
          border-radius:8px; overflow:hidden; }
  th, td { text-align:left; padding:8px 12px; border-bottom:1px solid var(--border); font-size:13px; vertical-align:top; }
  th { background:#eef1f4; font-size:11px; text-transform:uppercase; letter-spacing:.4px; color:var(--dim); }
  tr:last-child td { border-bottom:none; }
  a { color:#0969da; }
  .badge { display:inline-block; padding:2px 8px; border-radius:10px; font-size:11px; font-weight:600; }
  .badge.ok { background:#dafbe1; color:var(--ok); }
  .badge.err { background:#ffebe9; color:var(--err); }
  .badge.other { background:#eef1f4; color:var(--other); }
  .empty { text-align:center; color:var(--dim); padding:32px; }
</style></head>
<body><div class="wrap">
  <h1>🗂 Session History${projectTitle ? ' · ' + esc(projectTitle) : ''}</h1>
  <div class="sub">Every session archived when it's Removed or the cockpit shuts down while it's still live — this list survives cockpit restarts, unlike the live cards. ${entries.length} record${entries.length === 1 ? '' : 's'}.</div>
  <table>
    <thead><tr><th>Finished</th><th>Goal</th><th>Repo · branch</th><th>Model</th><th>Turns</th><th>Cost</th><th>Status</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>
</div></body></html>`;
}
