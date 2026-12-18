#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Modified for SwiftBrowse; includes BareBrowse code. Attribution and changes: NOTICE.
/**
 * cli.js -- swiftbrowse CLI entry point.
 *
 * See `swiftbrowse` (no args) for full command reference.
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync, copyFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir, platform } from 'node:os';
import { fileURLToPath } from 'node:url';
import { parseAllowHosts } from './src/site-lock.js';
import { env } from './src/env.js';

const args = process.argv.slice(2);
const cmd = args[0];

// Hidden internal flag: --daemon-internal
if (args.includes('--daemon-internal')) {
  await runDaemonInternal();
} else if (cmd === 'mcp') {
  // Explicitly start the JSON-RPC loop — relying on the previous "isMain
  // auto-start" guard inside mcp-server.js would silently hang here because
  // process.argv[1] is cli.js, not mcp-server.js.
  const { runStdio } = await import('./mcp-server.js');
  runStdio();
} else if (cmd === 'install') {
  install();
} else if (cmd === 'doctor') {
  await doctor();
} else if (cmd === 'browse' && args[1]) {
  await oneShot();
} else if (cmd === 'open') {
  await cmdOpen();
} else if (cmd === 'close') {
  await cmdProxy('close');
} else if (cmd === 'status') {
  await cmdStatus();
} else if (cmd === 'goto' && args[1]) {
  await cmdProxy('goto', { url: args[1], timeout: parseFlag('--timeout') });
} else if (cmd === 'snapshot') {
  const within = parseFlagAll('--within');
  await cmdProxy('snapshot', {
    mode: parseFlag('--mode'), links: hasFlag('--links') || undefined,
    within: within && (within.length === 1 ? within[0] : within),
    map: hasFlag('--map') || undefined, full: hasFlag('--full') || undefined,
    maxChars: parseFlag('--max-chars') && Number(parseFlag('--max-chars')),
    settle: hasFlag('--no-settle') ? false : undefined,
    diff: hasFlag('--diff') || undefined,
  });
} else if (cmd === 'text') {
  await cmdProxy('text', { maxChars: parseFlag('--max-chars') });
} else if (cmd === 'extract' && args[1]) {
  await cmdProxy('extract', { selector: args[1], all: hasFlag('--all'), attr: parseFlag('--attr') });
} else if (cmd === 'links') {
  await cmdProxy('links');
} else if (cmd === 'table') {
  await cmdProxy('table', { selector: args[1] && !args[1].startsWith('--') ? args[1] : undefined });
} else if (cmd === 'browse-batch') {
  await cmdBrowseBatch();
} else if (cmd === 'scrape' && args[1]) {
  await cmdProxy('scrape', { schema: readJsonArg(args[1], 'schema') });
} else if (cmd === 'record' && (args[1] === 'start' || args[1] === 'stop')) {
  await cmdProxy(args[1] === 'start' ? 'recordStart' : 'recordStop', { out: parseFlag('--out') });
} else if (cmd === 'replay' && args[1]) {
  await cmdReplay();
} else if (cmd === 'watch' && args[1]) {
  await cmdWatch();
} else if (cmd === 'readable') {
  await cmdProxy('readable');
} else if (cmd === 'screenshot') {
  await cmdProxy('screenshot', { format: parseFlag('--format'), selector: parseFlag('--selector') });
} else if (cmd === 'click' && args[1]) {
  await cmdProxy('click', { ref: args[1] });
} else if (cmd === 'type' && args[1] && args[2]) {
  await cmdProxy('type', { ref: args[1], text: args.slice(2).filter(a => !a.startsWith('--')).join(' '), clear: hasFlag('--clear') });
} else if (cmd === 'fill' && args[1] && args[2]) {
  await cmdProxy('fill', { ref: args[1], text: args.slice(2).filter(a => !a.startsWith('--')).join(' ') });
} else if (cmd === 'press' && args[1]) {
  await cmdProxy('press', { key: args[1] });
} else if (cmd === 'scroll' && args[1]) {
  await cmdProxy('scroll', { deltaY: Number(args[1]) });
} else if (cmd === 'hover' && args[1]) {
  await cmdProxy('hover', { ref: args[1] });
} else if (cmd === 'hold' && args[1]) {
  await cmdProxy('hold', { ref: args[1], ms: args[2] ? Number(args[2]) : undefined });
} else if (cmd === 'select' && args[1] && args[2]) {
  await cmdProxy('select', { ref: args[1], value: args[2] });
} else if (cmd === 'eval' && args[1]) {
  await cmdProxy('eval', { expression: args.slice(1).join(' ') });
} else if (cmd === 'wait-idle') {
  await cmdProxy('wait-idle', { timeout: parseFlag('--timeout') });
} else if (cmd === 'console-logs') {
  await cmdProxy('console-logs', { level: parseFlag('--level'), clear: hasFlag('--clear') });
} else if (cmd === 'network-log') {
  await cmdProxy('network-log', { failed: hasFlag('--failed') });
} else if (cmd === 'back') {
  await cmdProxy('back');
} else if (cmd === 'forward') {
  await cmdProxy('forward');
} else if (cmd === 'reload') {
  await cmdProxy('reload', { ignoreCache: hasFlag('--no-cache') });
} else if (cmd === 'downloads') {
  await cmdProxy('downloads');
} else if (cmd === 'drag' && args[1] && args[2]) {
  await cmdProxy('drag', { fromRef: args[1], toRef: args[2] });
} else if (cmd === 'upload' && args[1] && args[2]) {
  await cmdProxy('upload', { ref: args[1], files: args.slice(2).filter(a => !a.startsWith('--')).map(f => resolve(f)) });
} else if (cmd === 'pdf') {
  await cmdProxy('pdf', { landscape: hasFlag('--landscape') });
} else if (cmd === 'tabs') {
  await cmdProxy('tabs');
} else if (cmd === 'tab' && args[1]) {
  await cmdProxy('tab', { index: Number(args[1]) });
} else if (cmd === 'wait-for') {
  await cmdProxy('wait-for', { text: parseFlag('--text'), selector: parseFlag('--selector'), timeout: parseFlag('--timeout') });
} else if (cmd === 'save-state') {
  await cmdProxy('save-state');
} else if (cmd === 'dialog-log') {
  await cmdProxy('dialog-log');
} else if (cmd === 'switch-engine' && args[1]) {
  await cmdProxy('switch-engine', { engine: args[1] });
} else {
  printUsage();
}


// --- Command implementations ---

async function cmdOpen() {
  const { startDaemon } = await import('./src/daemon.js');
  const { isAlive } = await import('./src/session-client.js');
  const outputDir = resolve('.swiftbrowse');

  // Check for existing session
  if (await isAlive(outputDir)) {
    process.stdout.write('Session already running. Use `swiftbrowse close` first.\n');
    process.exit(1);
  }

  const url = args[1] && !args[1].startsWith('--') ? args[1] : undefined;
  const opts = {
    engine: parseFlag('--engine'),
    mode: parseFlag('--mode') || 'headless',
    port: parseFlag('--port'),
    cookies: !hasFlag('--no-cookies'),
    incognito: hasFlag('--incognito') || undefined,
    browser: parseFlag('--browser'),
    timeout: parseFlag('--timeout'),
    pruneMode: parseFlag('--prune-mode') || 'act',
    consent: !hasFlag('--no-consent'),
    proxy: parseFlag('--proxy'),
    viewport: parseFlag('--viewport'),
    storageState: parseFlag('--storage-state'),
    downloadPath: parseFlag('--download-path'),
    blockAds: hasFlag('--no-block-ads') ? false : undefined,
    blockUrls: parseFlagAll('--block-urls'),
    blockPrivateNetwork: hasFlag('--block-private-network') || undefined,
    uploadDir: parseFlag('--upload-dir') ? resolve(parseFlag('--upload-dir')) : undefined,
    allowHosts: parseAllowHostsFlag(),
  };

  try {
    const session = await startDaemon(opts, outputDir, url);
    process.stdout.write(`Session started (pid ${session.pid}, port ${session.port})\n`);
    if (url) process.stdout.write(`Navigated to ${url}\n`);
    process.stdout.write(`Output dir: ${outputDir}\n`);
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n`);
    process.exit(1);
  }
}

async function cmdStatus() {
  const { readSession, isAlive } = await import('./src/session-client.js');
  const outputDir = resolve('.swiftbrowse');
  const session = readSession(outputDir);

  if (!session) {
    process.stdout.write('No session found.\n');
    process.exit(1);
  }

  const alive = await isAlive(outputDir);
  if (alive) {
    process.stdout.write(`Session running (pid ${session.pid}, port ${session.port}, started ${session.startedAt})\n`);
  } else {
    process.stdout.write(`Session stale (pid ${session.pid} not responding). Run \`swiftbrowse close\` to clean up.\n`);
    process.exit(1);
  }
}

async function cmdProxy(command, cmdArgs) {
  const { sendCommand, readSession } = await import('./src/session-client.js');
  const { unlinkSync } = await import('node:fs');
  const outputDir = resolve('.swiftbrowse');

  try {
    const result = await sendCommand(command, cmdArgs, outputDir);

    if (!result.ok) {
      process.stderr.write(`Error: ${result.error}\n`);
      process.exit(1);
    }

    // Print result
    if (result.file && result.count !== undefined) {
      process.stdout.write(`${result.file} (${result.count} entries)\n`);
    } else if (result.file && result.map) {
      process.stdout.write(`${result.file}\nOver --max-chars, so here is the map of the page; zoom with: snapshot --within=<ref or name> (repeat the flag for several boxes), or --full for the path alone.\n${result.map}\n`);
    } else if (result.file && result.note) {
      process.stdout.write(`${result.file}\n${result.note}\n`);
    } else if (result.file) {
      process.stdout.write(`${result.file}\n`);
    } else if (result.text !== undefined) {
      process.stdout.write(result.text + '\n');
    } else if (result.value !== undefined) {
      process.stdout.write(JSON.stringify(result.value) + '\n');
    } else if (command === 'close') {
      // Clean up session.json in case daemon didn't
      const sessionPath = join(outputDir, 'session.json');
      try { unlinkSync(sessionPath); } catch { /* already gone */ }
      process.stdout.write('Session closed.\n');
    } else {
      process.stdout.write(result.status ? `ok (HTTP ${result.status})\n` : 'ok\n');
    }
  } catch (err) {
    if (command === 'close') {
      // Daemon may have exited before responding — that's fine
      const sessionPath = join(outputDir, 'session.json');
      try { unlinkSync(sessionPath); } catch { /* already gone */ }
      process.stdout.write('Session closed.\n');
    } else {
      process.stderr.write(`Error: ${err.message}\n`);
      process.exit(1);
    }
  }
}

function browseOptions() {
  return {
    engine: parseFlag('--engine'), mode: parseFlag('--mode') || 'headless',
    incognito: hasFlag('--incognito'), cookies: !hasFlag('--no-cookies'),
    consent: !hasFlag('--no-consent'), browser: parseFlag('--browser'),
    timeout: parseFlag('--timeout') ? Number(parseFlag('--timeout')) : undefined,
    proxy: parseFlag('--proxy'), viewport: parseFlag('--viewport'),
    pruneMode: parseFlag('--prune-mode') || 'act',
    blockAds: !hasFlag('--no-block-ads'), blockUrls: parseFlagAll('--block-urls'),
    blockPrivateNetwork: hasFlag('--block-private-network'),
    links: hasFlag('--links') || undefined, allowHosts: parseAllowHostsFlag(),
  };
}

async function oneShot() {
  const { browse } = await import('./src/index.js');
  const url = args[1];
  const options = browseOptions();
  if (args[2] && !args[2].startsWith('--')) options.mode = args[2];
  try {
    const snapshot = await browse(url, options);
    process.stdout.write(snapshot + '\n');
    process.exit(0);
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n`);
    process.exit(1);
  }
}

/**
 * A JSON argument given inline ('{"title":"h1"}') or as a file path.
 * @param {string} arg
 * @param {string} what - for the error message
 */
function readJsonArg(arg, what) {
  const text = arg.trim().startsWith('{') ? arg : readFileSync(arg, 'utf8');
  try { return JSON.parse(text); } catch (err) {
    process.stderr.write(`Error: ${what} is not valid JSON: ${err.message}\n`);
    process.exit(1);
  }
}

/** --var=name=value (repeatable) → { name: value }. */
function parseVars() {
  /** @type {Record<string, string>} */
  const vars = {};
  for (const v of parseFlagAll('--var') || []) {
    const eq = v.indexOf('=');
    if (eq < 1) { process.stderr.write(`Error: --var expects name=value (got "${v}")\n`); process.exit(1); }
    vars[v.slice(0, eq)] = v.slice(eq + 1);
  }
  return vars;
}

/**
 * Replay a recorded flow: in the open session if there is one, otherwise in a
 * browser of its own that is closed afterwards (deterministic, no daemon, cron-friendly).
 */
async function cmdReplay() {
  const flow = readJsonArg(args[1], 'flow');
  const vars = parseVars();
  if (existsSync(join(resolve('.swiftbrowse'), 'session.json'))) {
    await cmdProxy('replay', { flow, vars });
    return;
  }
  const { connect } = await import('./src/index.js');
  const page = await connect(browseOptions());
  try {
    const result = await page.replay(flow, { vars });
    const { flow: healed, ...summary } = result;
    process.stdout.write(JSON.stringify(summary) + '\n');
    if (healed && hasFlag('--heal') && !args[1].trim().startsWith('{')) {
      writeFileSync(args[1], JSON.stringify(healed, null, 2) + '\n');
      process.stderr.write(`healed ${result.healed.length} step(s) in ${args[1]}\n`);
    }
    if (hasFlag('--snapshot')) process.stdout.write(await page.snapshot() + '\n');
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n`);
    process.exitCode = 1;
  } finally {
    await page.close();
  }
}

/**
 * Watch a page for changes. Prints one JSON line per check (or only changes
 * with --quiet); --once checks a single time (cron), --exit-code exits 1 when
 * it changed. Baselines live in .swiftbrowse/watch-*.json (or --state).
 */
async function cmdWatch() {
  const { connect } = await import('./src/index.js');
  const { checkPage, watchLoop, postWebhook, defaultStatePath } = await import('./src/watch.js');
  const url = args[1];
  const schemaArg = parseFlag('--schema');
  const opts = {
    url,
    schema: schemaArg ? readJsonArg(schemaArg, 'schema') : undefined,
    key: parseFlag('--key'),
    ignore: parseFlagAll('--ignore'),
    every: parseFlag('--every') || '10m',
  };
  const outputDir = resolve('.swiftbrowse');
  opts.statePath = parseFlag('--state') ? resolve(parseFlag('--state')) : defaultStatePath(outputDir, opts);
  const webhook = parseFlag('--webhook');
  const quiet = hasFlag('--quiet');
  const connectOpts = browseOptions();
  // Logged-in pages: bring the user's cookies, as `open` and `browse` do.
  const open = async (/** @type {object} */ o) => {
    const page = await connect(o);
    if (!connectOpts.incognito && connectOpts.cookies !== false) {
      try { await page.injectCookies(url, { browser: connectOpts.browser }); } catch { /* public page */ }
    }
    return page;
  };
  const report = async (/** @type {any} */ r) => {
    const { value, ...line } = r;
    if (hasFlag('--print-value')) line.value = value;
    if (!quiet || r.changed) process.stdout.write(JSON.stringify(line) + '\n');
    if (r.changed && webhook) {
      try { await postWebhook(webhook, r); } catch (err) { process.stderr.write(`webhook: ${err.message}\n`); }
    }
  };

  if (hasFlag('--once')) {
    const page = await open(connectOpts);
    try {
      const r = await checkPage(page, opts);
      await report(r);
      if (r.changed && hasFlag('--exit-code')) process.exitCode = 1;
    } catch (err) {
      process.stderr.write(`Error: ${err.message}\n`);
      process.exitCode = 2;
    } finally {
      await page.close();
    }
    return;
  }
  const stop = new AbortController();
  for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => stop.abort());
  await watchLoop(open, {
    ...opts, connect: connectOpts, signal: stop.signal,
    onCheck: report,
    onError: (err) => process.stderr.write(`watch: ${err.message} (retrying next interval)\n`),
  });
}

async function cmdBrowseBatch() {
  const { browse } = await import('./src/index.js');

  // Collect URLs from positional args and/or --file=urls.txt
  const valuedFlags = new Set(['--file', '--mode', '--engine', '--timeout', '--browser', '--proxy', '--viewport', '--prune-mode', '--block-urls']);
  const urls = [];
  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith('--')) {
      if (!arg.includes('=') && valuedFlags.has(arg)) i++;
    } else urls.push(arg);
  }
  const filePath = parseFlag('--file');
  if (filePath) {
    const lines = readFileSync(filePath, 'utf8').split('\n').map((l) => l.trim()).filter(Boolean);
    urls.push(...lines);
  }

  if (urls.length === 0) {
    process.stderr.write('Error: no URLs provided\nUsage: swiftbrowse browse-batch url1 url2 ... [--file=urls.txt]\n');
    process.exit(1);
  }

  const outputDir = resolve('.swiftbrowse');
  mkdirSync(outputDir, { recursive: true, mode: 0o700 });
  const options = browseOptions();

  let ok = 0;
  for (const url of urls) {
    try {
      const snapshot = await browse(url, options);
      const ts = new Date().toISOString().replace(/[:.]/g, '-');
      const outFile = join(outputDir, `batch-${ts}.yml`);
      writeFileSync(outFile, snapshot, { mode: 0o600 });
      ok++;
      process.stdout.write(`ok  ${url}\n    ${outFile}\n`);
    } catch (err) {
      process.stderr.write(`err ${url}\n    ${err.message}\n`);
    }
  }
  process.stdout.write(`\n${ok}/${urls.length} succeeded\n`);
  if (ok !== urls.length) process.exitCode = 1;
}

async function runDaemonInternal() {
  const { runDaemon } = await import('./src/daemon.js');
  const opts = {
    engine: parseFlag('--engine'),
    mode: parseFlag('--mode') || 'headless',
    port: parseFlag('--port'),
    cookies: !hasFlag('--no-cookies'),
    incognito: hasFlag('--incognito') || undefined,
    browser: parseFlag('--browser'),
    timeout: parseFlag('--timeout'),
    pruneMode: parseFlag('--prune-mode') || 'act',
    consent: !hasFlag('--no-consent'),
    proxy: parseFlag('--proxy'),
    viewport: parseFlag('--viewport'),
    storageState: parseFlag('--storage-state'),
    downloadPath: parseFlag('--download-path'),
    blockAds: hasFlag('--no-block-ads') ? false : undefined,
    blockUrls: parseFlagAll('--block-urls'),
    blockPrivateNetwork: hasFlag('--block-private-network') || undefined,
    uploadDir: parseFlag('--upload-dir'),
    allowHosts: parseAllowHostsFlag(),
  };
  const outputDir = parseFlag('--output-dir') || resolve('.swiftbrowse');
  const url = parseFlag('--url');
  await runDaemon(opts, outputDir, url || undefined);
}


// --- Flag parsing helpers ---

function parseFlag(name) {
  // --name=value or --name value
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith(name + '=')) return args[i].slice(name.length + 1);
    if (args[i] === name && args[i + 1] && !args[i + 1].startsWith('--')) return args[i + 1];
  }
  return undefined;
}

// --allow-hosts=a.com,*.b.org → validated array (site lock), or undefined when
// absent. A bad entry exits here, before any browser or daemon is started.
function parseAllowHostsFlag() {
  const raw = parseFlag('--allow-hosts');
  if (raw === undefined) return undefined;
  try { return parseAllowHosts(raw.split(',')); }
  catch (err) {
    process.stderr.write(`Error: --allow-hosts: ${err.message}\n`);
    process.exit(1);
  }
}

function hasFlag(name) {
  return args.includes(name);
}

// Collects every occurrence of a repeatable flag (--name=val or --name val).
// Returns undefined when absent so the opts object stays sparse and callers
// can distinguish "not provided" from "provided but empty".
function parseFlagAll(name) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith(name + '=')) out.push(args[i].slice(name.length + 1));
    else if (args[i] === name && args[i + 1] && !args[i + 1].startsWith('--')) {
      out.push(args[i + 1]); i++;
    }
  }
  return out.length ? out : undefined;
}


// --- MCP auto-installer ---

function install() {
  // Handle --skill flag
  if (hasFlag('--skill')) {
    installSkill();
    return;
  }

  const mcpEntry = {
    command: 'npx',
    args: ['swiftbrowse', 'mcp'],
  };

  const targets = detectTargets();

  if (targets.length === 0) {
    console.log('No MCP clients detected.\n');
  }

  let installed = 0;

  for (const target of targets) {
    try {
      const config = readJsonOrEmpty(target.path);
      if (!config.mcpServers) config.mcpServers = {};

      if (config.mcpServers.swiftbrowse) {
        // Detect a stale entry pointing at a different location/command —
        // common when a contributor has both a global install (`npx`) and
        // a worktree-local entry (`node /abs/path/mcp-server.js`). OAuth
        // tokens are stored per endpoint, so leaving the stale one means
        // auth from one path silently won't carry over to the other.
        const existing = config.mcpServers.swiftbrowse;
        const sameEndpoint =
          existing.command === mcpEntry.command &&
          JSON.stringify(existing.args || []) === JSON.stringify(mcpEntry.args);
        if (!sameEndpoint) {
          if (hasFlag('--force')) {
            config.mcpServers.swiftbrowse = mcpEntry;
            writeFileSync(target.path, JSON.stringify(config, null, 2) + '\n');
            console.log(`  ${target.name}: REPLACED stale entry`);
            console.log(`    was: ${existing.command} ${(existing.args || []).join(' ')}`);
            console.log(`    now: ${mcpEntry.command} ${mcpEntry.args.join(' ')}`);
            installed++;
          } else {
            console.log(`  ${target.name}: CONFLICT — different endpoint already registered`);
            console.log(`    existing: ${existing.command} ${(existing.args || []).join(' ')}`);
            console.log(`    new:      ${mcpEntry.command} ${mcpEntry.args.join(' ')}`);
            console.log(`    Pass --force to overwrite, or edit ${target.path} by hand.`);
          }
        } else {
          console.log(`  ${target.name}: already configured`);
          installed++;
        }
        continue;
      }

      config.mcpServers.swiftbrowse = mcpEntry;

      const dir = join(target.path, '..');
      mkdirSync(dir, { recursive: true });

      writeFileSync(target.path, JSON.stringify(config, null, 2) + '\n');
      console.log(`  ${target.name}: installed -> ${target.path}`);
      installed++;
    } catch (err) {
      console.log(`  ${target.name}: failed (${err.message})`);
    }
  }

  if (installed > 0) {
    console.log(`\nDone. Restart your MCP client to pick up the new server.`);
  }

  // Always print Claude Code hint (it uses `claude mcp add`, not JSON config)
  console.log(`\nClaude Code: run this instead of install:`);
  console.log(`  claude mcp add swiftbrowse -- npx swiftbrowse mcp\n`);
}

function installSkill() {
  const thisDir = fileURLToPath(new URL('.', import.meta.url));
  const src = join(thisDir, 'commands', 'swiftbrowse', 'SKILL.md');

  if (!existsSync(src)) {
    console.error('SKILL.md not found in package. Reinstall swiftbrowse.');
    process.exit(1);
  }

  const dest = join(homedir(), '.config', 'claude', 'skills', 'swiftbrowse', 'SKILL.md');
  const destDir = join(dest, '..');
  mkdirSync(destDir, { recursive: true });
  copyFileSync(src, dest);
  console.log(`Skill installed: ${dest}`);
  console.log('Claude Code will now see swiftbrowse as an available skill.');
}

function detectTargets() {
  const home = homedir();
  const os = platform();
  const targets = [];

  // Claude Desktop
  let claudeDesktop;
  if (os === 'darwin') {
    claudeDesktop = join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
  } else if (os === 'linux') {
    claudeDesktop = join(home, '.config', 'Claude', 'claude_desktop_config.json');
  } else if (os === 'win32') {
    claudeDesktop = join(home, 'AppData', 'Roaming', 'Claude', 'claude_desktop_config.json');
  }
  if (claudeDesktop) {
    const dir = join(claudeDesktop, '..');
    if (existsSync(dir)) {
      targets.push({ name: 'Claude Desktop', path: claudeDesktop });
    }
  }

  // Cursor
  const cursorDir = join(home, '.cursor');
  if (existsSync(cursorDir)) {
    targets.push({ name: 'Cursor', path: join(cursorDir, 'mcp.json') });
  }

  return targets;
}

function readJsonOrEmpty(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return {};
  }
}

/**
 * Scan every known MCP config location for a `swiftbrowse` entry and print
 * what's there. Built for the Claude Code "Conflicting scopes" warning,
 * which is generated when the same MCP server name resolves to different
 * absolute endpoints across scopes — OAuth tokens are stored per-endpoint
 * so a split silently breaks auth.
 */
async function doctor() {
  await doctorEnvironment();
  doctorMcpConfig();
}

/**
 * Report the runtime environment: which engine/mode a session would use, which
 * browsers and cookie sources are actually installed, and whether a session is
 * live in this directory. This is the "which engine am I on and what can it do?"
 * answer — the gap that led a peer session to conclude Firefox wasn't supported
 * when it is (selected via SWIFTBROWSE_ENGINE / --engine, not a per-tool flag).
 */
async function doctorEnvironment() {
  const { findBrowser } = await import('./src/chromium.js');
  const { findFirefox } = await import('./src/firefox.js');
  const { findChromiumCookieDb, findFirefoxCookieDb } = await import('./src/auth.js');

  console.log('swiftbrowse doctor — runtime environment:\n');
  console.log(`  Node ${process.version} on ${platform()}`);

  // Configured engine/mode/incognito. MCP selects the engine at server launch
  // via these env vars (mcp-server.js), which a running session can't see —
  // surfacing them here is the whole point.
  const engine = env('ENGINE') === 'firefox' ? 'firefox' : 'chromium';
  const modeEnv = env('MODE');
  const incognito = env('INCOGNITO') === '1';
  console.log(`  Default engine: ${engine}  (override: SWIFTBROWSE_ENGINE=firefox | --engine firefox | connect({engine}))`);
  // Mode default differs by surface: CLI `open` → headless, MCP → hybrid.
  // SWIFTBROWSE_MODE overrides both, so report it directly when set.
  console.log(`  Default mode:   ${modeEnv ? `${modeEnv}  (SWIFTBROWSE_MODE)` : 'headless (CLI open) / hybrid (MCP)'}`);
  console.log(`  Incognito:      ${incognito ? 'on (SWIFTBROWSE_INCOGNITO=1) — no cookie injection' : 'off'}`);

  // Installed browsers — both engines. A missing one explains why an --engine
  // choice would fail before it launches.
  console.log('\n  Installed browsers:');
  let chromiumPath = null, firefoxPath = null;
  try { chromiumPath = findBrowser(); } catch { /* none */ }
  try { firefoxPath = findFirefox(); } catch { /* none */ }
  console.log(`    Chromium/CDP:  ${chromiumPath || 'NOT FOUND — install chrome/chromium/brave/edge'}`);
  console.log(`    Firefox/BiDi:  ${firefoxPath || 'NOT FOUND — install firefox (>= 121 for stable BiDi)'}`);

  // Cookie sources — where authenticated sessions come from (skipped in incognito).
  console.log('\n  Cookie sources:');
  const chromiumCookies = findChromiumCookieDb();
  const firefoxCookies = findFirefoxCookieDb();
  console.log(`    Chromium:  ${chromiumCookies ? `${chromiumCookies.browser} (${chromiumCookies.path})` : 'none found'}`);
  console.log(`    Firefox:   ${firefoxCookies || 'none found'}`);

  // Live session in this directory, if any — reports its actual engine +
  // capabilities (persisted into session.json by the daemon).
  const { readSession, isAlive } = await import('./src/session-client.js');
  const outputDir = resolve('.swiftbrowse');
  const session = readSession(outputDir);
  console.log('\n  Active session (this directory):');
  if (!session) {
    console.log('    none — run `swiftbrowse open [url]` to start one');
  } else if (!(await isAlive(outputDir))) {
    console.log(`    stale (pid ${session.pid} not responding) — run \`swiftbrowse close\` to clean up`);
  } else {
    console.log(`    running (pid ${session.pid}, port ${session.port}, engine ${session.engine || 'chromium'})`);
    if (session.capabilities) {
      const c = session.capabilities;
      console.log(`      mode=${c.mode} attach=${c.attach} downloads=${c.downloads} stealth=${c.stealth} cookies=${c.cookieInjection} reloadIgnoreCache=${c.reloadIgnoreCache}`);
    }
  }
  console.log('');
}

function doctorMcpConfig() {
  const home = homedir();
  const cwd = process.cwd();
  const os = platform();

  // (label, file path, key) — `key` is the top-level config key that holds
  // the servers map. Claude Code / Desktop / Cursor use `mcpServers`; VS
  // Code's .vscode/mcp.json uses `servers`.
  const locations = [
    ['Claude Code (user)',    join(home, '.claude.json'),      'mcpServers'],
    ['Claude Code (project)', join(cwd, '.mcp.json'),          'mcpServers'],
    ['Claude Code (local)',   join(cwd, '.claude.json'),       'mcpServers'],
    ['VS Code (project)',     join(cwd, '.vscode', 'mcp.json'), 'servers'],
    ['Cursor (user)',         join(home, '.cursor', 'mcp.json'), 'mcpServers'],
  ];
  // Claude Desktop varies by OS
  if (os === 'darwin') {
    locations.push(['Claude Desktop', join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json'), 'mcpServers']);
  } else if (os === 'linux') {
    locations.push(['Claude Desktop', join(home, '.config', 'Claude', 'claude_desktop_config.json'), 'mcpServers']);
  } else if (os === 'win32') {
    locations.push(['Claude Desktop', join(home, 'AppData', 'Roaming', 'Claude', 'claude_desktop_config.json'), 'mcpServers']);
  }

  console.log('swiftbrowse doctor — scanning known MCP config locations:\n');
  const findings = [];
  for (const [label, path, key] of locations) {
    if (!existsSync(path)) {
      console.log(`  - ${label.padEnd(22)} ${path}  (not present)`);
      continue;
    }
    const cfg = readJsonOrEmpty(path);
    const entry = cfg[key]?.swiftbrowse;
    if (!entry) {
      console.log(`  - ${label.padEnd(22)} ${path}  (no swiftbrowse entry)`);
      continue;
    }
    const sig = `${entry.command || '?'} ${(entry.args || []).join(' ')}`;
    console.log(`  ✓ ${label.padEnd(22)} ${path}`);
    console.log(`      endpoint: ${sig}`);
    findings.push({ label, path, sig });
  }

  if (findings.length <= 1) {
    console.log(`\n${findings.length} registration${findings.length === 1 ? '' : 's'} found. No scope conflict.`);
  } else {
    const unique = new Set(findings.map((f) => f.sig));
    if (unique.size === 1) {
      console.log(`\n${findings.length} registrations found, all pointing at the same endpoint. No conflict.`);
    } else {
      console.log(`\n⚠ CONFLICT: ${findings.length} registrations across ${unique.size} different endpoints.`);
      console.log(`  Claude Code stores OAuth tokens per endpoint — authenticating in one scope`);
      console.log(`  will not carry over to the other. Recommended fix: keep one, remove the rest.\n`);
      console.log(`  Claude Code: claude mcp remove swiftbrowse -s user   (or -s project / -s local)`);
      console.log(`  Other clients: edit the JSON file shown above and delete the swiftbrowse key.\n`);
      console.log(`  Tip: run \`swiftbrowse mcp\` directly to see the startup banner —`);
      console.log(`  the absolute serving path it prints to stderr is the one currently in use.`);
    }
  }
}


// --- Usage ---

function printUsage() {
  process.stdout.write(`swiftbrowse -- CDP-direct browsing for autonomous agents

Session:
  swiftbrowse open [url] [flags]     Open browser session
  swiftbrowse close                  Close session
  swiftbrowse status                 Check session status

  Open flags:
    --engine=chromium|firefox       Browser engine (default: chromium/CDP;
                                    firefox drives over WebDriver BiDi)
    --mode=headless|headed|hybrid   Browser mode (default: headless;
                                    hybrid works on both engines)
    --port=N                        CDP port for headed mode
    --no-cookies                    Skip cookie injection
    --incognito                     Clean, unauthenticated session (skip all auth injection)
    --browser=firefox|chromium      Cookie source browser
    --timeout=N                     Navigation timeout in ms
    --prune-mode=act|read|data      Default pruning mode (data: one line per record — tables with headers,
                                    repeated items grouped; for data pages, not articles;
                                    output starts with a one-line legend)
    --no-consent                    Skip consent dismissal
    --proxy=URL                     HTTP/SOCKS proxy server
    --viewport=WxH                  Viewport size (e.g. 1280x720)
    --storage-state=FILE            Load cookies/localStorage from JSON file
    --download-path=DIR             Directory for downloaded files (default: per-session temp dir)
    --no-block-ads                  Disable the built-in ad/tracker blocklist (~120 patterns).
                                    Default: enabled in owned-browser modes, disabled in attach mode.
    --block-urls=PATTERN            Extra URL glob to block (repeatable, e.g. --block-urls='*://*.foo.com/*').
                                    Use the =VALUE form when the pattern could be mistaken for a flag.
    --block-private-network         SSRF guard: refuse to navigate to loopback / RFC-1918 / link-local /
                                    cloud-metadata hosts. Off by default so localhost browsing works.
    --upload-dir=DIR                Sandbox uploads: reject files outside DIR (symlinks resolved).
                                    Default: no restriction. (file:/chrome: schemes are always blocked.)
    --allow-hosts=a.com,*.b.org     Site lock: top-level navigation (goto, redirects, links, popups) only to these
                                    hosts; others fail with NAV_BLOCKED. *.host = subdomains only. Subresources and
                                    iframes are not locked. Also accepted by browse. Not allowed with --port.

Navigation:
  swiftbrowse goto <url>             Navigate to URL
  swiftbrowse back                   Go back in history
  swiftbrowse forward                Go forward in history
  swiftbrowse reload [--no-cache]    Reload current page
  swiftbrowse snapshot [--mode=M] [--links]  ARIA snapshot -> .swiftbrowse/page-*.yml (--links: link URLs)
    --map                           Outline of the page's big boxes (ref + size) instead of content
    --within=<box>                  Zoom to one box, as if it were the page: a ref from the map, a role (table),
                                    role "name" (--within='list "Issues"'), or role after "heading". Repeat the flag
                                    for several boxes (page order). Works with --mode and --links.
    --full                          Skip the auto map. A snapshot over --max-chars (default 30000) is saved
                                    in full and the map is printed after the path, to zoom from.
    --no-settle                     Don't wait for the network to go quiet (up to 3s) before the first snapshot after a goto
    --diff                          Print only what changed since the last snapshot with the same options
  swiftbrowse readable               Clean article text -> .swiftbrowse/article-*.txt
  swiftbrowse screenshot [--format]  Screenshot -> .swiftbrowse/screenshot-*.png
  swiftbrowse pdf [--landscape]      PDF export -> .swiftbrowse/page-*.pdf

Interaction:
  swiftbrowse click <ref>            Click element
  swiftbrowse type <ref> <text>      Type text (--clear to replace)
  swiftbrowse fill <ref> <text>      Clear + type
  swiftbrowse press <key>            Press key (Enter, Tab, Escape, ...)
  swiftbrowse scroll <deltaY>        Scroll (positive=down)
  swiftbrowse hover <ref>            Hover element
  swiftbrowse hold <ref> [ms]        Press and hold (default 10000, max 30000) for Press & Hold challenges
  swiftbrowse select <ref> <value>   Select dropdown value
  swiftbrowse drag <from> <to>       Drag element to another
  swiftbrowse upload <ref> <files..> Upload files to file input

Extraction:
  swiftbrowse text [--max-chars=N]   Main text of the page
  swiftbrowse extract <selector> [--all] [--attr=NAME]
  swiftbrowse links | table [selector]
  swiftbrowse scrape <schema.json | '{...}'>  Structured JSON from a declarative schema (one round trip)

Flows (record once, replay without an agent):
  swiftbrowse record start           Record actions by element role + name (secrets become {{placeholders}})
  swiftbrowse record stop [--out=F]  Save the flow -> .swiftbrowse/flow-*.json (never auto-cleaned)
  swiftbrowse replay <flow.json> [--var=name=value]...  In the open session, or a browser of its own
                                    (one-shot takes browse flags: --engine, --mode, --incognito; --snapshot prints the end state)
                                    --heal saves the flow back when renamed elements were matched

Watch (page-change monitoring; runs its own browser):
  swiftbrowse watch <url> [--schema=F|'{...}'] [--every=10m]  One JSON line per check; changes by field path
    --once [--exit-code]            Check once (cron); --exit-code exits 1 when the page changed
    --key=FIELD                     Match list records by this field (reorders are not changes)
    --ignore=PATH                   Leave a field out of the comparison (repeatable, e.g. items[].updatedAt)
    --webhook=URL                   POST changes as JSON (with a Slack/Discord-friendly "text")
    --state=FILE                    Baseline file (default .swiftbrowse/watch-<hash>.json)
    --quiet / --print-value         Only print changes / include the full reading

Tabs:
  swiftbrowse tabs                   List open tabs
  swiftbrowse tab <index>            Switch to tab by index

Debugging:
  swiftbrowse eval <expression>      Run JS in page context
  swiftbrowse wait-idle [--timeout]  Wait for network idle
  swiftbrowse wait-for [opts]        Wait for text/selector to appear
    --text=STRING                   Wait for text in page body
    --selector=CSS                  Wait for CSS selector to match
    --timeout=N                     Max wait time in ms (default: 30000)
  swiftbrowse console-logs           Console logs -> .swiftbrowse/console-*.json
  swiftbrowse network-log            Network log -> .swiftbrowse/network-*.json
  swiftbrowse dialog-log             JS dialog log -> .swiftbrowse/dialogs-*.json
  swiftbrowse downloads              List Content-Disposition downloads + savedPath (JSON)
  swiftbrowse save-state             Cookies + localStorage -> .swiftbrowse/state-*.json
  swiftbrowse switch-engine <chromium|firefox>  Swap the browser in place (page, tabs, refs are lost)

One-shot:
  swiftbrowse browse <url> [mode] [--links] [--allow-hosts=...]  Browse + print snapshot to stdout

MCP:
  swiftbrowse mcp                    Start MCP server (JSON-RPC over stdio)
  swiftbrowse install [--force]      Add swiftbrowse to detected MCP clients (--force replaces stale entries)
  swiftbrowse install --skill        Install Claude Code skill file
  swiftbrowse doctor                 Report engine/mode/browsers/cookie sources + active session,
                                    then scan MCP config locations + flag scope conflicts

As a library:
  import { browse, connect } from 'swiftbrowse';

Batch: swiftbrowse browse-batch <url>... [--file=urls.txt] [--engine=firefox]
Screenshots: --selector=CSS crops to the matching element
More: see README.md or commands/swiftbrowse.md
`);
}
