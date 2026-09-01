import { execFile } from 'node:child_process';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { addPendingProject, githubRoot, sanitizeId, type Project } from './projects.js';

const exec = promisify(execFile);

/**
 * Standing up a brand-new project: everything that happens BEFORE the onboarding
 * playbook, and nothing that is in it.
 *
 * The split is deliberate. `claude-hub/playbooks/onboard_a_project.md` is 347
 * lines that change as the hub changes, and it says "run from a session in the
 * target project" — so a cockpit session runs it, and this file only does what
 * it assumes has already happened: the repo exists on GitHub and is cloned to
 * `%GITHUB%/<name>`. Nothing here writes to claude-hub.
 */

// The GitHub account new repos are created under.
const OWNER = process.env.COCKPIT_GH_OWNER ?? 'stevenrwood';
// `gh` is normally on PATH; COCKPIT_GH points at it when it isn't.
const GH = process.env.COCKPIT_GH ?? 'gh';

export interface NewProjectInput {
  name: string;
  title?: string;
  description?: string;
  visibility?: 'private' | 'public';
}

export interface Step {
  label: string;
  ok: boolean;
  detail: string;
}

export interface NewProjectResult {
  ok: boolean;
  project?: Project;
  steps: Step[];
  error?: string;
}

/**
 * A repo/folder name, not a path: the playbook requires the folder name, the
 * `-Project` value and the GitHub repo name to be identical, so anything that
 * can't be all three is rejected here rather than sanitized into something the
 * operator didn't ask for.
 */
export function validateName(raw: string): string | null {
  const name = raw.trim();
  if (!name) return 'a project name is required';
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name))
    return 'use letters, digits, dot, dash or underscore, starting with a letter or digit';
  if (name.length > 64) return 'name is too long (64 characters max)';
  if (name === '.' || name === '..') return 'not a usable folder name';
  if (name !== sanitizeId(name)) return 'name contains characters that are not safe in a URL or path';
  return null;
}

async function run(cmd: string, args: string[], cwd?: string): Promise<{ ok: boolean; out: string }> {
  try {
    const { stdout, stderr } = await exec(cmd, args, {
      cwd,
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
      // No credential prompt may ever appear: this runs in a child process with no
      // console, so a prompt would hang the HTTP request instead of failing.
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    // git writes normal progress ("Cloning into…", "[new branch]") to stderr — it
    // is not an error, so both streams are kept and neither one decides success.
    return { ok: true, out: [stdout, stderr].filter(Boolean).join('').trim() };
  } catch (err: any) {
    return { ok: false, out: [err?.stdout, err?.stderr, err?.message].filter(Boolean).join('').trim() };
  }
}

function isEmptyDir(dir: string): boolean {
  try {
    return readdirSync(dir).length === 0;
  } catch {
    return false;
  }
}

/**
 * Create (if needed) and clone the repo, and register the project so a tab can
 * open on it. Returns a step log either way — on failure it is the diagnosis.
 */
export async function createProject(input: NewProjectInput): Promise<NewProjectResult> {
  const steps: Step[] = [];
  const fail = (error: string): NewProjectResult => ({ ok: false, steps, error });

  const name = input.name.trim();
  const bad = validateName(name);
  if (bad) return fail(bad);

  const title = (input.title ?? '').trim() || name;
  let description = (input.description ?? '').trim();
  const visibility = input.visibility === 'public' ? 'public' : 'private';
  const repoDir = path.join(githubRoot(), name);
  const slug = `${OWNER}/${name}`;

  // --- 1. does the repo exist on GitHub? ---
  const view = await run(GH, ['repo', 'view', slug, '--json', 'name,description,defaultBranchRef']);
  let created = false;
  if (view.ok) {
    // Adding an EXISTING repo should need nothing but its name: if the operator
    // left the description blank, the repo already has one worth reusing.
    if (!description) {
      try {
        description = String(JSON.parse(view.out).description ?? '').trim();
      } catch {
        /* keep it blank — the onboarding session will write one */
      }
    }
    steps.push({ label: `${slug} already exists on GitHub`, ok: true, detail: view.out });
  } else if (/could not resolve to a Repository|Could not resolve|not found/i.test(view.out)) {
    const args = ['repo', 'create', slug, `--${visibility}`];
    if (description) args.push('--description', description);
    const create = await run(GH, args);
    steps.push({ label: `create ${slug} (${visibility})`, ok: create.ok, detail: create.out });
    if (!create.ok) return fail(`could not create ${slug}: ${create.out}`);
    created = true;
  } else {
    // An auth or network failure must not be mistaken for "repo missing" — that
    // would try to create a repo that already exists and fail confusingly.
    steps.push({ label: `check ${slug} on GitHub`, ok: false, detail: view.out });
    return fail(`could not query GitHub for ${slug} (is gh on PATH and authenticated?): ${view.out}`);
  }

  // --- 2. clone it, or pull if it is already here ---
  if (existsSync(path.join(repoDir, '.git'))) {
    const pull = await run('git', ['-C', repoDir, 'pull', '--ff-only']);
    // A repo with no commits yet (or no upstream) has nothing to pull; that is
    // not a failure of this flow, so it is reported rather than fatal.
    steps.push({ label: `already cloned — git pull --ff-only`, ok: true, detail: pull.out });
  } else if (existsSync(repoDir) && !isEmptyDir(repoDir)) {
    steps.push({ label: `clone into ${repoDir}`, ok: false, detail: 'directory exists and is not a git repo' });
    return fail(`${repoDir} already exists and is not a git clone — move it aside first`);
  } else {
    // Through gh, not `git clone`: there is no git credential helper configured
    // here, so a private repo over https would prompt (and hang) — gh injects the
    // same token it authenticated with.
    const clone = await run(GH, ['repo', 'clone', slug, repoDir]);
    steps.push({ label: `clone ${slug} → ${repoDir}`, ok: clone.ok, detail: clone.out });
    if (!clone.ok) return fail(`clone failed: ${clone.out}`);
  }

  // --- 3. a repo with no commits cannot host a session ---
  // Every cockpit session is a worktree cut from HEAD, and a freshly created repo
  // has an unborn HEAD — so the onboarding session itself could never start. Give
  // it the minimum real commit: the repo-standard LF setting and a README naming
  // the project (publish_standalone_repo.md's hygiene list, minus what only the
  // project itself can decide).
  const head = await run('git', ['-C', repoDir, 'rev-parse', '--verify', 'HEAD']);
  if (!head.ok) {
    writeFileSync(path.join(repoDir, '.gitattributes'), '* text=auto eol=lf\n', 'utf8');
    writeFileSync(
      path.join(repoDir, 'README.md'),
      `# ${title}\n\n${description || 'TODO: one line on what this project is.'}\n`,
      'utf8',
    );
    const seed = await run('git', ['-C', repoDir, 'add', '-A']);
    const commit = seed.ok
      ? await run('git', ['-C', repoDir, 'commit', '-m', 'Initial commit: repo hygiene + README'])
      : seed;
    const branch = commit.ok ? await run('git', ['-C', repoDir, 'branch', '-M', 'master']) : commit;
    const push = branch.ok ? await run('git', ['-C', repoDir, 'push', '-u', 'origin', 'master']) : branch;
    steps.push({
      label: 'seed the empty repo (a session needs a HEAD to branch a worktree from)',
      ok: push.ok,
      detail: [commit.out, push.out].filter(Boolean).join('\n'),
    });
    if (!push.ok) return fail(`could not push the initial commit: ${push.out}`);
  } else if (created) {
    steps.push({ label: 'repo already has commits — nothing seeded', ok: true, detail: head.out });
  }

  // --- 4. make it openable now; the hub manifest is the playbook's §1 ---
  const project = addPendingProject({
    id: sanitizeId(name),
    title,
    description,
    repoDir,
    hasRepo: existsSync(repoDir),
  });
  steps.push({
    label: 'registered for a tab (hub manifest comes from the onboarding session)',
    ok: true,
    detail: repoDir,
  });

  return { ok: true, project, steps };
}

/** The brief the onboarding session starts with. */
export function onboardingGoal(p: Project): string {
  const name = p.id;
  return [
    `Onboard this repository for Claude sessions by following the playbook at`,
    `c:\\github\\claude-hub\\playbooks\\onboard_a_project.md END TO END, starting at §0.`,
    ``,
    `- Project name: ${name}  (the folder name, the -Project value and the GitHub repo name are all this)`,
    `- Title: ${p.title}`,
    `- Description: ${p.description || '(none given — write one line that fits the repo)'}`,
    `- GitHub repo: ${OWNER}/${name}`,
    `- Repo directory: ${p.repoDir}`,
    ``,
    `The repo was just created and/or cloned by the cockpit, so the hub manifest (§1) does NOT`,
    `exist yet — create it exactly as the playbook specifies (LF, no BOM, repoDir as \${GITHUB}/${name},`,
    `and do NOT write projectDir).`,
    ``,
    `WHERE the work goes: do all of it directly in ${p.repoDir} — the real checkout — NOT in your`,
    `cockpit worktree. Onboarding is machine/project setup, not feature work: install-turn-hooks`,
    `writes a gitignored settings.local.json that only has any effect in the real checkout, and the`,
    `hub manifest lives in the claude-hub repo. So pass ${p.repoDir} as the project root everywhere,`,
    `commit the tracked files there (§7) and the manifest in claude-hub, and push NEITHER repo.`,
    `Your own worktree stays empty and clean — that is expected here, and the cockpit's usual rule`,
    `about committing your worktree does not apply to this one task.`,
    ``,
    `Work through every step in order, including §2 hooks, §2a memory link, §2b workspace, §3 the`,
    `real turn-config.json (not the stub — read the repo and decide what actually counts as source`,
    `here, and what a verification run is), §5 .gitignore, §6 all three verifications, and §7 the`,
    `commits in BOTH repos. Report what each step reported; do not call onboarding done from an`,
    `installer's output alone. If a step genuinely cannot be completed, say so plainly rather than`,
    `working around it.`,
  ].join('\n');
}
