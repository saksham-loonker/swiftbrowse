#!/usr/bin/env node
/**
 * upstream-sync.mjs — track and merge BareBrowse, the project SwiftBrowse forked from.
 *
 *   node scripts/upstream-sync.mjs status [--json]   commits/releases upstream has that we lack
 *   node scripts/upstream-sync.mjs report            Markdown summary (used by the upstream-watch workflow)
 *   node scripts/upstream-sync.mjs merge             rename-aware three-way merge into the work tree
 *
 * A plain `git merge` conflicts on nearly every upstream change, because SwiftBrowse
 * renamed the product (paths, strings, env vars). `merge` instead applies the same
 * renames to both the merge base and the upstream tip, then three-way merges each
 * changed file against ours with `git merge-file`. The merge is recorded against the
 * real upstream commit (MERGE_HEAD), so history stays linked and the next sync starts
 * from the right base. Files listed in MANUAL are reported, never touched.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export const UPSTREAM_URL = 'https://github.com/hamr0/barebrowse.git';
export const UPSTREAM_REF = 'upstream/main';

/** Upstream path → SwiftBrowse path, for files the fork moved. */
export const PATH_MAP = {
  'barebrowse.context.md': 'swiftbrowse.context.md',
  'commands/barebrowse.md': 'commands/swiftbrowse.md',
  'commands/barebrowse/SKILL.md': 'commands/swiftbrowse/SKILL.md',
  // Upstream's adapter lives in swiftagent.js; bareagent.js is our compat re-export.
  'src/bareagent.js': 'src/swiftagent.js',
};

/** Files whose upstream changes need a human (release metadata, product docs). */
export const MANUAL = new Set(['package.json', 'package-lock.json', 'CHANGELOG.md', 'README.md', 'NOTICE', 'LICENSE']);

/** Apply the fork's product rename to upstream text. Order matters. */
export function renameText(s) {
  return s
    // Legacy env names stay readable through env() in src/env.js.
    .replace(/process\.env\.BAREBROWSE_(\w+)/g, "env('$1')")
    .replaceAll('hamr0/barebrowse', 'saksham-loonker/swiftbrowse')
    .replaceAll('BAREBROWSE_', 'SWIFTBROWSE_')
    .replaceAll('barebrowse', 'swiftbrowse')
    .replaceAll('BareBrowse', 'SwiftBrowse');
}

export const mapPath = (p) => PATH_MAP[p] ?? renameText(p);

const git = (args, opts = {}) =>
  execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'pipe'], ...opts });

function show(rev, path) {
  try { return git(['show', `${rev}:${path}`]); } catch { return null; }
}

function ensureUpstream() {
  const remotes = git(['remote']).split('\n');
  if (!remotes.includes('upstream')) git(['remote', 'add', 'upstream', UPSTREAM_URL]);
  git(['fetch', '--quiet', '--tags', 'upstream']);
}

export function status() {
  ensureUpstream();
  const base = git(['merge-base', 'HEAD', UPSTREAM_REF]).trim();
  const tip = git(['rev-parse', UPSTREAM_REF]).trim();
  const log = git(['log', '--format=%H%x09%s', `${base}..${tip}`]).trim();
  const commits = log ? log.split('\n').map((l) => { const [sha, subject] = l.split('\t'); return { sha, subject }; }) : [];
  const releases = commits.filter((c) => /^release:/i.test(c.subject)).map((c) => c.subject.replace(/^release:\s*/i, ''));
  const files = base === tip ? [] : git(['diff', '--name-status', base, tip]).trim().split('\n').filter(Boolean);
  return { base, tip, behind: commits.length, releases, commits, files };
}

/**
 * Markdown report of what upstream has that we lack.
 * @param {ReturnType<typeof status>} s
 */
export function report(s) {
  const web = 'https://github.com/hamr0/barebrowse';
  const lines = [
    `BareBrowse \`main\` is **${s.behind} commit(s)** ahead of our last merge (${s.base.slice(0, 7)} → [${s.tip.slice(0, 7)}](${web}/commit/${s.tip})).`,
    '',
  ];
  if (s.releases.length) lines.push('### Releases', '', ...s.releases.map((r) => `- ${r}`), '');
  const manual = s.files.map((f) => f.split('\t').pop()).filter((f) => MANUAL.has(f));
  lines.push(
    '### Merge',
    '',
    '```sh',
    'git checkout -b merge/barebrowse-$(date +%Y%m%d) && node scripts/upstream-sync.mjs merge',
    '```',
    '',
    `Resolve the listed conflicts${manual.length ? ` and hand-merge ${manual.map((f) => `\`${f}\``).join(', ')}` : ''}, then run the full verification (typecheck, tests, lockfile, pack).`,
    '',
    `<details><summary>${s.commits.length} commit(s), ${s.files.length} file(s)</summary>`,
    '',
    ...s.commits.slice(0, 200).map((c) => `- [\`${c.sha.slice(0, 7)}\`](${web}/commit/${c.sha}) ${c.subject.replace(/[<>]/g, '')}`),
    '',
    '</details>',
  );
  return lines.join('\n');
}

export function merge() {
  if (git(['status', '--porcelain', '--untracked-files=no']).trim()) throw new Error('work tree has changes; commit or stash first');
  const { base, tip, behind } = status();
  if (!behind) return { merged: [], conflicts: [], manual: [], removed: [] };
  // Record the merge parent without letting git touch any file; we merge files ourselves.
  git(['merge', '-s', 'ours', '--no-commit', '--no-ff', tip]);
  const tmp = mkdtempSync(join(tmpdir(), 'swiftbrowse-sync-'));
  const out = { merged: [], conflicts: [], manual: [], removed: [] };
  try {
    for (const line of git(['diff', '--name-status', '--no-renames', base, tip]).trim().split('\n')) {
      const [st, src] = line.split('\t');
      const dest = mapPath(src);
      if (MANUAL.has(src)) { out.manual.push(src); continue; }
      const b = show(base, src), t = show(tip, src);
      const baseText = b == null ? '' : renameText(b);
      const theirs = t == null ? null : renameText(t);
      const ours = existsSync(dest) ? readFileSync(dest, 'utf8').replace(/\r\n/g, '\n') : null;
      if (st === 'D') {
        if (ours === null) continue;
        if (ours === baseText) { unlinkSync(dest); out.removed.push(dest); } else out.conflicts.push(`${dest} (deleted upstream, changed here)`);
        continue;
      }
      if (ours === null || ours === baseText) { write(dest, theirs); out.merged.push(dest); continue; }
      if (ours === theirs) continue;
      const [fo, fb, ft] = ['ours', 'base', 'theirs'].map((n) => join(tmp, n));
      writeFileSync(fo, ours); writeFileSync(fb, baseText); writeFileSync(ft, theirs);
      let merged, clean = true;
      try { merged = execFileSync('git', ['merge-file', '-p', '-L', 'swiftbrowse', '-L', 'base', '-L', 'barebrowse', fo, fb, ft], { encoding: 'utf8', maxBuffer: 64 << 20 }); }
      catch (e) { merged = e.stdout; clean = false; }
      write(dest, merged);
      (clean ? out.merged : out.conflicts).push(dest);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return out;
}

function write(path, text) {
  mkdirSync(dirname(path) || '.', { recursive: true });
  writeFileSync(path, text);
}

if (import.meta.url === `file://${process.argv[1].replace(/\\/g, '/').replace(/^(?=[A-Za-z]:)/, '/')}`) {
  const [cmd = 'status', ...flags] = process.argv.slice(2);
  try {
    if (cmd === 'status') {
      const s = status();
      if (flags.includes('--json')) console.log(JSON.stringify(s, null, 2));
      else {
        console.log(`upstream ${s.tip.slice(0, 7)}, merge base ${s.base.slice(0, 7)}: ${s.behind} commit(s) behind`);
        for (const r of s.releases) console.log(`  release ${r}`);
      }
    } else if (cmd === 'report') {
      console.log(report(status()));
    } else if (cmd === 'merge') {
      const r = merge();
      for (const [k, v] of Object.entries(r)) if (v.length) console.log(`${k}:\n  ${v.join('\n  ')}`);
      if (r.conflicts.length || r.manual.length) process.exitCode = 1;
    } else {
      console.error('usage: upstream-sync.mjs status [--json] | report | merge');
      process.exitCode = 2;
    }
  } catch (e) {
    console.error(`upstream-sync: ${e.message}`);
    process.exitCode = 1;
  }
}
