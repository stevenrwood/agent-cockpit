# Agent Cockpit — guide for Claude

You are being asked to deploy, run, or extend **Agent Cockpit**. This file is your operating
manual. Read it first, then `README.md` for the full HTTP API and design rationale.

## What this is

A local, single-operator **mission-control web app** for running several Claude Code sessions
in parallel. A human dispatches work; each session runs in its **own git worktree**, and the
cockpit shows a live card per session (status, tokens, cost, a color-coded context meter) that
**flashes when a session needs a permission decision**. It also sequences merging the parallel
branches back together through an isolated integration branch.

The top level is a **full-screen tabbed shell** (`public/shell.html`, served at `/`): one tab
per **claude-hub project**, each tab the ordinary cockpit UI in an iframe at `/p/<project>/`,
with its own sessions, dispatcher chat, terminals and merge sequencing. See "Projects and
tabs" below — it is the first thing to understand before changing anything server-side.

The top area is a persistent **dispatcher chat** — a conversational Claude session the operator
talks to (plan/decompose/track; it drafts briefs but does **not** spawn workers itself). The
chat input's **↑ / Ctrl+Enter always sends as typed**; a separate **↺** button (a Haiku
clean-only pass) optionally fixes typos first — the two are independent, not a gated flow. A
**flyout terminal** (Ctrl+`) gives a manual shell in the base repo. See `README.md` for the
full behavior of all three.

It is built on the **Claude Agent SDK** (`@anthropic-ai/claude-agent-sdk`), TypeScript, run with
`tsx` (no build step). It is **not** the Messages API and not Managed Agents.

## Projects and tabs

A **project** is one entry in the claude-hub registry. `src/projects.ts` reads
`<hub>/projects/<Name>/conversations/sessions.json` and takes `config.title`,
`config.description` and `config.repoDir` (expanding `${GITHUB}` the way the hub's own
tooling does: `$GITHUB`, else the folder the hub sits in). The hub is READ ONLY from here —
never write to it. `COCKPIT_HUB` overrides its location; with no hub at all the cockpit falls
back to a single project over `COCKPIT_REPO`, so it still runs standalone.

**Adding a project** (`＋ Add project…` in the picker → `POST /api/projects` → `src/newProject.ts`)
does only what the onboarding playbook does NOT: `gh repo view`/`gh repo create` under
`stevenrwood`, clone to `%GITHUB%/<name>` (through `gh` — no git credential helper is configured
here, so a private repo over https would prompt and hang; every child also gets
`GIT_TERMINAL_PROMPT=0`) or `git pull --ff-only`, and an initial commit for a brand-new empty repo
because **a session is a worktree cut from HEAD and an unborn HEAD can host none**. It then
registers a `pending` project (in memory — a stand-in for the hub manifest the onboarding session
is about to write) and spawns ONE session briefed to follow
`claude-hub/playbooks/onboard_a_project.md` end to end. **Do not reimplement steps of that playbook
here** — it is 347 lines that move with the hub, and a copy in TypeScript would drift silently. The
brief tells that session to work in the REAL checkout, not its worktree: `install-turn-hooks` writes
a gitignored `settings.local.json` that only matters where sessions actually start, and the manifest
belongs to claude-hub.

`src/workspace.ts` holds one `ProjectWorkspace` per open project — its `SessionManager`,
its `Dispatcher` (bound to that project's repo), its `TerminalManager` — created lazily on
first request. Nothing in the server is a singleton any more except the project list itself.

What is scoped per project, and why:

| | Path / route | Why it must be scoped |
|---|---|---|
| worktrees | `worktrees/<project>/<id>` | `teardown()` rmSync's its own directory; unscoped, one tab's shutdown would delete every other tab's worktrees |
| resume state | `worktrees/<project>/_state.<PORT>.json` | port keeps two instances apart, project keeps two tabs apart |
| routes | `/p/<project>/api/…` | one tab's SSE/permissions/merges must not address another's |
| history | one flat `history/`, records tagged `project` | the archive outlives any project list, so it filters on read |

The **unprefixed** `/api/…` routes still work and address the DEFAULT project (`COCKPIT_REPO`,
else the first project found). Keep it that way: the documented `curl` checks, `cockpit.ps1`
and any old bookmark rely on it.

## Prerequisites

- **Node 22+** and npm.
- **Claude Code authentication present** on the machine (the Agent SDK uses ambient auth — the
  same login `claude` uses). If `claude` runs interactively here, the cockpit can spawn sessions.
- **git 2.x** (2.34+ is fine; the merge preflight does not require 2.38 `merge-tree`).
- A code editor on PATH for the "Open in VS Code" button — `code` by default (`COCKPIT_EDITOR`
  overrides). Optional.

## Deploy / run

```sh
npm install
npm start            # → http://127.0.0.1:8770   (set COCKPIT_PORT to change)
```

That's it — there is no build, no database, no external service. It binds to `127.0.0.1` only
and has **no auth** — a deliberate call for a single-operator setup on a trusted LAN (it briefly
had a shared-secret token; removed at the user's request as more friction than the threat model
justified — see git history if it's ever needed again).

To check on it from your phone, `.\cockpit.ps1 -Tailscale` binds to this PC's Tailscale IP
instead (needs a one-time firewall rule scoped to the Tailscale adapter — see README.md). Never
bind to a real LAN/public interface: there is still no login.

To verify it's up without a browser:

```sh
curl -s http://127.0.0.1:8770/api/state      # → []  (empty session list)
```

## How to use it

Open `http://127.0.0.1:8770`, or drive the HTTP API directly (see `README.md` for the full
table). The core loop, all of it inside ONE project tab (＋ Project opens another):

0. **Chat with the dispatcher** (top area) to plan; it drafts briefs to paste into Spawn. **↑ /
   Ctrl+Enter always sends as typed**; **↺** is a separate, optional Haiku typo-fix that refills
   the box in place and turns yellow when the draft hasn't been through it yet. **Ctrl+`** opens
   a manual terminal.
1. **Spawn a session** — give a *goal*; the repo defaults to the tab's own project and can be
   overridden with a *repo path in OS-native form* (e.g. `C:/github/ioSender` on Windows,
   `/home/me/proj` on Unix). The cockpit creates a worktree on a new branch `cockpit/<id>` off
   the repo's current HEAD and starts a Claude session in it.
   `POST /p/<project>/api/sessions {goal, repo?, model?, baseURL?}`.
2. **Answer permission flashes** — when a session's card turns red and shows a tool + input, the
   agent is blocked waiting on you. Allow or Deny.
   `POST /api/sessions/:id/permission {permissionId, allow, message?}`.
3. **Follow up / interrupt / take over** — send more messages, interrupt, or **⧉ VS Code** to
   open that worktree and work by hand. **⟳ Term** opens a terminal scoped to that worktree.
   If the repo commits a `.cockpit.json` (an arbitrary `{label: command}` map, e.g.
   `{"Test (Debug)": "..."}`), the card shows one button per entry — the cockpit has no
   built-in notion of build/run/test and never guesses a command.
3a. **Workers must commit everything** — the system prompt directs it, and the cockpit flags
   a session `uncommitted` (and nudges once) if a turn ends with a dirty worktree. Specs/design
   docs belong in the repo, never a temp folder.
4. **Merge sequencing** — **↻ Check all merges** computes each branch's status vs the base
   (ahead/behind, dirty, and a real conflict preflight). **Merge → \<integration\>** merges a
   branch into a cockpit-owned integration branch `cockpit/int/<base>` (in its own worktree —
   your main checkout is never touched), then recomputes every sibling so downstream conflicts
   surface. Resolve conflicts via **⧉ Open integration** + **Abort merge**. **Promote → \<base\>**
   fast-forwards the real base up to the reviewed integration branch.
5. **Shutdown** — **⏻ Shutdown** (or `POST /api/shutdown`, or Ctrl+C) tears down all cockpit
   worktrees but **keeps all branches** (work survives). A crash or `taskkill` (anything that
   skips this) does NOT lose sessions either — see "Restart survival" below.

## Restart survival

`SessionManager` writes `worktrees/<project>/_state.<PORT>.json` on every change (goal, worktree,
model, policy, the SDK's resumable session id, transcript, and the telemetry the Results page
needs) for every session that has a `providerSessionId`. **Both halves of that name were paid for
the hard way**: without `<PORT>` (= `COCKPIT_PORT`, default 8770) a second cockpit instance on
another port silently reattaches to the FIRST instance's live sessions on boot, two drivers
owning one real worktree/branch; without `<project>` one tab's `teardown()` would rmSync every
other tab's worktrees.

`workspace.ts`'s `restoreAll()` runs once at boot, before `server.listen`: it scans
`worktrees/*/` for a state file, creates that project's workspace (synthesizing a project entry
if the hub no longer lists it, rather than orphaning live worktrees) and calls
`SessionManager.restore()`, which reattaches each entry via `resume: providerSessionId` in the
driver's `query()` call — the model-side history reloads, so a reattached agent genuinely
remembers prior turns. It also passes `seedStats` (turns, tokens, cost, `resultText`,
`finishedAt`) so a reattached session's stats/results don't silently reset to zero/empty;
`persist()` captures these on every change too. A session whose worktree no longer exists on disk
is silently skipped (logged via `console.warn`) — nothing to reattach into, and no diff to archive
to `history/` either (that needs a live worktree). Each entry's reattach is wrapped in its own
try/catch so one bad entry can't abort the rest of the list. A reattached session always comes
back `idle` (an in-flight turn or blocked permission can't be replayed); send it a follow-up to
continue. The shell auto-opens a tab for every project that came back with sessions.

The state file is deliberately INSIDE the project's worktree directory so a graceful `teardown()`
clears it along with everything else — see the gotcha below about that not always working on
Windows.

**One-time migrations (both consume their source, neither is a permanent fallback):**
- A pre-tabs state file at the ROOT of `worktrees/` (`_state.<PORT>.json`) is split by repo into
  per-project files; a session whose repo matches no project goes to the default project.
- If there is no port-scoped file at all AND `COCKPIT_PORT` is unset (i.e. this really is the
  default-port instance, not a throwaway test on some other port), the pre-port `worktrees/_state.json`
  is used instead, once. A permanent fallback would let every brand-new port silently adopt whatever
  that legacy file had — confirmed the hard way, twice.

## Session history

Restart survival protects a LIVE session from a crash; it does nothing for a FINISHED one — once
`remove()` deletes it from `this.sessions` (via ✕ Remove, or every session still live when
`teardown()` runs), the in-memory record is gone, branch aside. `SessionManager.archive(s)`
(private helper, calls `history.ts`'s `recordSession`) freezes goal/stats/transcript-summary +
a `git diff` vs base to `history/<id>.json` + `history/<id>.html` (the exact `renderResults()`
output), tagging the record with the project it ran under. It's called at the START of both
`remove()` and each iteration of `teardown()`'s loop — BEFORE the `git worktree remove`, since the
diff needs the worktree. `GET /p/<project>/history` lists that project's archived sessions
(`historyView.ts`) — one flat `history/` directory filtered on read, since the archive must
outlive any particular project list; pre-tabs records carry no project and are matched by repo
path instead (via `samePath`, because the same repo appears in the archive both as
`C:/github/ioSender` and `c:\github\ioSender`). `GET /history/:id` serves the frozen HTML. Unlike
the per-project state files, `history/` is NEVER cleared by teardown — it's meant to outlive
everything else.

## Provider-agnostic (Tier-1 model swap)

To route a session to a non-default or local model **without changing anything else**, pass a
per-session `baseURL` (and `apiKey` if the gateway needs one). The Claude Code harness speaks the
**Anthropic** API shape, so point `baseURL` at a translating gateway:

- **Local LLM** (Ollama / LM Studio, which are OpenAI-shaped): run a **LiteLLM** proxy with an
  Anthropic `/v1/messages` passthrough → your local model, and set `baseURL` to the LiteLLM URL.
- All cockpit features (telemetry, permission flash, worktrees, merge) keep working because the
  harness is unchanged — only the model endpoint moves.

Native non-Anthropic agents (a real GPT/Gemini agent, or CLI agents like aider) would be a
**Tier-2 driver** — a new class implementing `SessionDriver`. None ship yet.

## Code map

- `src/types.ts` — the **`SessionDriver` interface** and state/snapshot types. The whole app
  talks to this; nothing in the shell is Claude-specific.
- `src/drivers/claudeAgent.ts` — the Claude Agent SDK driver: streaming input queue (kept open so
  `canUseTool` can fire), permission routing, telemetry, context meter, transcript accumulation.
- `src/projects.ts` — reads the claude-hub project registry (title/description/repoDir), resolves
  the default project, and holds the in-memory `pending` projects. Read-only w.r.t. the hub.
- `src/newProject.ts` — `＋ Add project…`: GitHub repo create/lookup, clone-or-pull, the initial
  commit for an empty repo, and the onboarding session's brief.
- `src/workspace.ts` — one `ProjectWorkspace` per open project (its SessionManager + Dispatcher +
  TerminalManager), the lazy registry of them, boot-time `restoreAll()` (including the pre-tabs
  state migration) and `teardownAll()`.
- `src/dispatcher.ts` — one persistent conversational dispatcher session PER PROJECT (wraps a
  driver), rooted in that project's repo: custom role prompt, transcript, and context
  auto-recycle at the threshold.
- `src/autocorrect.ts` — the one-shot Haiku clean-only pass behind the chat's ↺ button.
- `src/terminal.ts` — `Terminal` (one piped shell, cmd/bash/powershell) + `TerminalManager`
  (keyed by id: `base` or a session id) behind the base and per-session flyout terminals.
- `src/manifest.ts` — reads/validates a repo's `.cockpit.json` as an arbitrary
  `{label: command}` map (up to 8 entries); no cockpit-side knowledge of what the labels mean.
- `src/sessionManager.ts` — worktree lifecycle, session registry, SSE fan-out, all merge
  sequencing (integration worktree, merge/abort/promote, teardown), restart survival
  (`persist()`/`restore()` against `worktrees/_state.<PORT>.json`), and archiving to `history/`
  (`archive()`, called from `remove()`/`teardown()` before the worktree goes).
- `src/history.ts` / `src/historyView.ts` — durable per-session archive (`history/<id>.json` +
  a frozen `<id>.html` results page) and the `GET /history` list page.
- `src/git.ts` — non-throwing git helpers (ahead/behind, trial-merge conflict preflight,
  merge/ff/abort, worktree discovery).
- `src/server.ts` — `node:http` server: the shell, the project list, and `handleProjectRoute()`
  (REST + SSE) mounted BOTH at `/p/<project>/…` and unprefixed against the default project.
  Shutdown/signals. No auth. SSE writes are non-throwing (a disconnect can't crash it).
- `public/shell.html` — the tabbed shell: project picker, tabs whose iframes stay alive when
  hidden, per-tab ⚑ badge driven by that project's own SSE stream.
- `public/index.html` — the single-file vanilla-JS UI for ONE project (dispatcher chat, cards,
  flyout terminal, flash, meters, merge controls). Derives its project from the URL into `B` and
  prefixes every cockpit URL with it.

## Extending: add a provider driver

Implement `SessionDriver` (see `src/types.ts`) in `src/drivers/<name>.ts`: `start(opts)`,
`sendMessage`, `answerPermission`, `interrupt`, `dispose`, `getState()`, calling the constructor's
`onChange` whenever state changes. Then branch on `provider` in `SessionManager.create`. Keep the
shell untouched — it already renders any `DriverState`.

## Gotchas (read before debugging)

- **Repo paths must be OS-native** (`C:/github/x`, not MSYS `/c/github/x`) — git is invoked with
  the path verbatim.
- **`canUseTool` needs streaming input** — the driver feeds the prompt through an open async
  queue; a plain string prompt would close the stream before the permission callback could fire.
- **Merges never touch the main checkout** — they land on `cockpit/int/<base>` in a dedicated
  worktree. **Promote** is the only step that moves the real base, and it's a guarded
  fast-forward (main must be clean and on base).
- **Windows file locks** — a worktree open in an editor may resist deletion on shutdown; the git
  worktree is unregistered regardless, and the empty dir clears once the editor releases it. A
  locked file anywhere under that project's `worktrees/<project>/` aborts its whole-directory
  `rmSync` in `teardown()` as one unit (Node's recursive rm), which would otherwise leave a stale
  state file behind for the next boot to wrongly try to reattach — `teardown()` explicitly rewrites
  it to empty in that failure path so a graceful shutdown never resurrects an already-torn-down
  session.
- **If sessions immediately error**, the machine likely isn't logged into Claude Code — the
  Agent SDK uses ambient auth (the same login `claude` uses), not the cockpit's own (there is none).
- **Anything that counts sessions must count them ACROSS projects.** `/api/state` is the default
  project only — `cockpit.ps1`'s "refuse to restart while sessions are live" guard read it and
  would have killed every other tab's sessions silently; it sums `/api/projects` now.
- **`localStorage` is per-origin, not per-iframe** — every tab shares it. Anything per-project
  (the remembered spawn repo, say) must include the project in its key.

## Self-verify a change

Don't claim a change works from a clean typecheck. Drive it: `npm start`, then via `curl` create
a session against a throwaway `git init` repo with a goal that forces a tool (e.g. "Run the shell
command `cat README.md`"), watch it reach `awaiting-input`, POST the permission allow, and confirm
it completes — through a project route (`/p/<project>/api/…`), and for anything touching scoping,
in TWO projects at once so isolation is actually exercised. For merge changes, script two sessions
with conflicting commits and check that merging one flips the other to `conflict`. Run git
verification with `git -C <path>` — never `cd` into a worktree.

**Front-end changes must be EXECUTED, not parse-checked** — a top-level `ReferenceError` once
killed the whole card UI for two commits. Headless Edge over CDP does this without a human:
launch `msedge --headless=new --remote-debugging-port=<port> --user-data-dir=<tmp>`, connect to
the target's `webSocketDebuggerUrl` with Node's built-in `WebSocket`, `Runtime.enable` +
`Page.navigate`, then collect `Runtime.exceptionThrown` / `consoleAPICalled` and run a
`Runtime.evaluate` probe against the rendered DOM. (`--dump-dom` alone returns nothing here.)
