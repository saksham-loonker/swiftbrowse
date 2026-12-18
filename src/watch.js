// SPDX-License-Identifier: Apache-2.0
/**
 * watch.js — Know when a page changes, and exactly what changed.
 *
 * A watch reads a page the same way every time — with a scrape schema
 * (structured values) or, without one, as a read-mode snapshot — and compares
 * the reading with the previous one. The baseline is kept in a small JSON
 * state file, so a check survives restarts and works from cron as well as
 * from a long-running loop:
 *
 *     const result = await checkPage(page, {
 *       url: 'https://shop.test/widget',
 *       schema: { price: { selector: '.price', type: 'number' }, stock: '.stock' },
 *       statePath: '.swiftbrowse/watch-widget.json',
 *     });
 *     // { changed: true, changes: [{ path: 'price', kind: 'changed', before: 19.99, after: 17.49 }], … }
 *
 * Changes are reported per field path (`products[url=https://…].price`), not
 * as a page diff, so an alert can say what moved. Lists of records can be
 * matched by a key field, so a reordered list is not reported as changed.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { formatSnapshotDiff } from './snapshot-diff.js';
import { compileSchema } from './schema.js';

/**
 * @typedef {object} Change
 * @property {string} path - where: `price`, `items[2].name`, `items[sku=A1].price`, or `` for the whole value
 * @property {'added'|'removed'|'changed'} kind
 * @property {any} [before]
 * @property {any} [after]
 */

/**
 * @typedef {object} WatchOptions
 * @property {string} url - page to read
 * @property {import('./schema.js').Schema} [schema] - read with scrape(); omitted = a read-mode snapshot
 * @property {string} [key] - field that identifies records in lists (e.g. 'url' or 'sku')
 * @property {string[]} [ignore] - field paths to leave out of the comparison (e.g. ['updatedAt'])
 * @property {string} [statePath] - baseline file (default: `.swiftbrowse/watch-<hash>.json`)
 * @property {number} [timeout] - navigation timeout in ms
 */

/**
 * @typedef {object} CheckResult
 * @property {string} url
 * @property {string} checkedAt - ISO time of this reading
 * @property {boolean} first - true when there was no baseline yet (nothing to compare)
 * @property {boolean} changed
 * @property {Change[]} changes - per-path changes (schema watches)
 * @property {string} [diff] - snapshot diff text (schema-less watches)
 * @property {any} value - this reading
 * @property {string} statePath
 */

/**
 * Compare two readings and list what changed, by path.
 * @param {any} before
 * @param {any} after
 * @param {{ key?: string, ignore?: string[] }} [opts]
 * @returns {Change[]}
 */
export function diffValues(before, after, opts = {}) {
  const ignore = new Set(opts.ignore ?? []);
  /** @type {Change[]} */
  const out = [];
  const isObj = (/** @type {any} */ v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  const keyOf = (/** @type {any} */ v) => (opts.key && isObj(v) && v[opts.key] != null ? String(v[opts.key]) : null);
  const bare = (/** @type {string} */ path) => path.replace(/\[[^\]]*\]/g, '[]');

  /** @param {any} a @param {any} b @param {string} path */
  const walk = (a, b, path) => {
    if (path && (ignore.has(path) || ignore.has(bare(path)))) return;
    if (Array.isArray(a) && Array.isArray(b)) {
      const keyed = opts.key && [...a, ...b].length > 0 && [...a, ...b].every((v) => keyOf(v) !== null);
      if (keyed) {
        const am = new Map(a.map((v) => [keyOf(v), v]));
        const bm = new Map(b.map((v) => [keyOf(v), v]));
        for (const [k, v] of am) {
          const p = `${path}[${opts.key}=${k}]`;
          if (!bm.has(k)) out.push({ path: p, kind: 'removed', before: v });
          else walk(v, bm.get(k), p);
        }
        for (const [k, v] of bm) if (!am.has(k)) out.push({ path: `${path}[${opts.key}=${k}]`, kind: 'added', after: v });
        return;
      }
      for (let i = 0; i < Math.max(a.length, b.length); i++) {
        const p = `${path}[${i}]`;
        if (i >= a.length) out.push({ path: p, kind: 'added', after: b[i] });
        else if (i >= b.length) out.push({ path: p, kind: 'removed', before: a[i] });
        else walk(a[i], b[i], p);
      }
      return;
    }
    if (isObj(a) && isObj(b)) {
      for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
        const p = path ? `${path}.${k}` : k;
        if (ignore.has(p) || ignore.has(bare(p))) continue;
        if (!(k in b)) out.push({ path: p, kind: 'removed', before: a[k] });
        else if (!(k in a)) out.push({ path: p, kind: 'added', after: b[k] });
        else walk(a[k], b[k], p);
      }
      return;
    }
    if (!Object.is(a, b)) out.push({ path, kind: 'changed', before: a, after: b });
  };
  walk(before, after, '');
  return out;
}

/**
 * Default baseline file for a watch: one per URL + schema + key.
 * @param {string} dir
 * @param {WatchOptions} opts
 */
export function defaultStatePath(dir, opts) {
  const id = createHash('sha256').update(JSON.stringify([opts.url, opts.schema ?? null, opts.key ?? null])).digest('hex').slice(0, 12);
  return join(dir, `watch-${id}.json`);
}

/** @param {string} path */
function readState(path) {
  if (!existsSync(path)) return null;
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
}

/** Write atomically (temp + rename) and owner-only: readings can hold logged-in content. */
function writeState(/** @type {string} */ path, /** @type {any} */ state) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
  renameSync(tmp, path);
}

/**
 * Read the page once, compare with the stored baseline, store the new reading.
 * @param {any} page - a connect() page
 * @param {WatchOptions} opts
 * @returns {Promise<CheckResult>}
 */
export async function checkPage(page, opts) {
  if (!opts?.url) throw new TypeError('watch needs a url');
  if (opts.schema) compileSchema(opts.schema); // fail fast, before navigating
  const statePath = opts.statePath ?? defaultStatePath('.swiftbrowse', opts);
  await page.goto(opts.url, opts.timeout ?? 30000);
  try { await page.waitForNetworkIdle({ idle: 500, timeout: 5000 }); } catch { /* best-effort */ }
  const value = opts.schema ? await page.scrape(opts.schema) : await page.snapshot({ mode: 'read' });
  const checkedAt = new Date().toISOString();
  const prev = readState(statePath);
  // A baseline from a different watch definition is not comparable.
  const comparable = prev && prev.url === opts.url && JSON.stringify(prev.schema ?? null) === JSON.stringify(opts.schema ?? null);

  /** @type {CheckResult} */
  const result = { url: opts.url, checkedAt, first: !comparable, changed: false, changes: [], value, statePath };
  if (comparable) {
    if (opts.schema) {
      result.changes = diffValues(prev.value, value, { key: opts.key, ignore: opts.ignore });
      result.changed = result.changes.length > 0;
    } else {
      const body = (/** @type {string} */ t) => t.split('\n').filter((l) => !/^[\d,]+ chars → /.test(l)).join('\n');
      const d = formatSnapshotDiff(body(prev.value), body(value));
      result.changed = !d || d.added + d.removed > 0;
      if (result.changed) result.diff = d ? d.text : 'most of the page changed';
    }
  }
  writeState(statePath, { url: opts.url, schema: opts.schema ?? null, key: opts.key ?? null, checkedAt, value });
  return result;
}

/**
 * Parse an interval: 90 (seconds), '30s', '10m', '2h', '1d'.
 * @param {string|number} v
 * @returns {number} milliseconds
 */
export function parseInterval(v) {
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)?$/.exec(String(v).trim());
  if (!m) throw new TypeError(`invalid interval ${JSON.stringify(v)} (use e.g. 30s, 10m, 2h)`);
  const ms = Number(m[1]) * { ms: 1, s: 1000, m: 60000, h: 3600000, d: 86400000 }[m[2] ?? 's'];
  if (ms < 5000) throw new RangeError('watch interval must be at least 5s');
  return Math.min(ms, 2147483647);
}

/**
 * @typedef {WatchOptions & {
 *   every?: string|number,
 *   signal?: AbortSignal,
 *   onChange?: (r: CheckResult) => void | Promise<void>,
 *   onCheck?: (r: CheckResult) => void | Promise<void>,
 *   onError?: (err: Error) => void,
 *   connect?: object,
 * }} WatchLoopOptions
 */

/**
 * Check a page on an interval until `signal` aborts. One browser is kept for
 * the whole watch and replaced if a check fails. Resolves when stopped.
 * @param {(opts: object) => Promise<any>} connect - swiftbrowse connect()
 * @param {WatchLoopOptions} opts
 */
export async function watchLoop(connect, opts) {
  const every = parseInterval(opts.every ?? '10m');
  if (opts.schema) compileSchema(opts.schema);
  /** @type {any} */
  let page = null;
  const sleep = (/** @type {number} */ ms) => new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    opts.signal?.addEventListener('abort', () => { clearTimeout(t); resolve(undefined); }, { once: true });
  });
  try {
    while (!opts.signal?.aborted) {
      try {
        page ??= await connect({ mode: 'headless', ...(opts.connect ?? {}) });
        const r = await checkPage(page, opts);
        await opts.onCheck?.(r);
        if (r.changed) await opts.onChange?.(r);
      } catch (err) {
        opts.onError?.(/** @type {Error} */ (err));
        try { await page?.close(); } catch { /* already gone */ }
        page = null;
      }
      await sleep(every);
    }
  } finally {
    try { await page?.close(); } catch { /* already gone */ }
  }
}

/**
 * POST a check result to a webhook as JSON. Slack/Discord-style receivers get
 * a readable `text` field as well.
 * @param {string} url
 * @param {CheckResult} r
 */
export async function postWebhook(url, r) {
  const u = new URL(url);
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new TypeError('webhook must be an http(s) URL');
  const text = `${r.url} changed: ` + (r.changes.length
    ? r.changes.slice(0, 10).map((c) => `${c.path || 'value'} ${c.kind}${c.kind === 'changed' ? ` ${JSON.stringify(c.before)} → ${JSON.stringify(c.after)}` : ''}`).join('; ')
    : (r.diff ?? '').slice(0, 1500));
  const res = await fetch(u, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text, url: r.url, checkedAt: r.checkedAt, changes: r.changes, diff: r.diff }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`webhook answered HTTP ${res.status}`);
}
