// SPDX-License-Identifier: Apache-2.0
/**
 * flow.js — Record what an agent did, replay it without the agent.
 *
 * Refs are only meaningful for one document, so a recorded flow stores each
 * element by meaning instead: its accessible role and name, plus which match
 * it was when several share both. Replay takes a fresh snapshot before every
 * step and finds the element again by that meaning, so a flow keeps working
 * when the page re-renders, ref numbers shift or the layout changes. A task
 * an agent solved once becomes a deterministic script that needs no model.
 *
 *     page.startRecording();
 *     await page.goto('https://example.com/login');
 *     await page.snapshot();
 *     await page.type(12, 'ada@example.com');
 *     await page.click(15);
 *     const flow = page.stopRecording();      // plain JSON, safe to save
 *     await page.replay(flow, { vars: { password: process.env.PW } });
 *
 * Text typed into a field whose name looks secret (password, PIN, card
 * number, token…) is never recorded: it becomes a `{{name}}` placeholder that
 * replay fills from `vars`.
 */

import { normRef } from './ref.js';

export const FLOW_VERSION = 1;

/**
 * @typedef {object} Target
 * @property {string} role - accessible role, e.g. 'button'
 * @property {string} name - accessible name ('' when unnamed)
 * @property {number} [nth] - 0-based index among elements with this role and name
 */

/**
 * @typedef {{ action: 'goto', url: string }
 *   | { action: 'click'|'hover', target: Target }
 *   | { action: 'hold', target: Target, ms?: number }
 *   | { action: 'type', target: Target, text: string, clear?: boolean }
 *   | { action: 'select', target: Target, value: string }
 *   | { action: 'upload', target: Target, files: string[] }
 *   | { action: 'drag', target: Target, to: Target }
 *   | { action: 'press', key: string }
 *   | { action: 'scroll', deltaY: number }
 *   | { action: 'back'|'forward'|'reload' }
 *   | { action: 'wait', ms: number }} Step
 */

/** @typedef {{ swiftbrowseFlow: number, createdAt?: string, steps: Step[] }} Flow */

/**
 * Parse one snapshot line: `  - button "Add to cart" [disabled] [ref=41]`.
 * @param {string} line
 * @returns {{ role: string, name: string, ref: string, depth: number } | null}
 */
export function parseSnapshotLine(line) {
  const m = /^( *)- (\S+)(.*?) \[ref=([^\]]+)\]$/.exec(line);
  if (!m) return null;
  let rest = m[3];
  // Strip trailing property groups ([checked=true, level=2]) and link URLs (<https://…>).
  for (;;) {
    const next = rest.replace(/ \[(?:checked|disabled|expanded|level|selected|required|value)[^\]]*\]$/, '').replace(/ <[^<>]*>$/, '');
    if (next === rest) break;
    rest = next;
  }
  const q = /^ "(.*)"$/.exec(rest);
  return { role: m[2], name: q ? q[1] : '', ref: m[4], depth: m[1].length >> 1 };
}

/**
 * Index a snapshot: ref → semantic target (role, name, nth).
 * @param {string} text
 * @returns {Map<string, Target>}
 */
export function indexSnapshot(text) {
  /** @type {Map<string, Target>} */
  const byRef = new Map();
  /** @type {Map<string, number>} */
  const seen = new Map();
  for (const line of text.split('\n')) {
    const p = parseSnapshotLine(line);
    if (!p) continue;
    const key = `${p.role}\u0000${p.name}`;
    const nth = seen.get(key) ?? 0;
    seen.set(key, nth + 1);
    byRef.set(p.ref, { role: p.role, name: p.name, nth });
  }
  return byRef;
}

const fold = (/** @type {string} */ s) => s.toLowerCase().replace(/\s+/g, ' ').trim();

/**
 * Find a target in a snapshot. Matches exact role+name first, then
 * case/whitespace-insensitive name, then a name that contains the recorded
 * one — the same element after a label tweak ("Add to cart" → "Add to cart (2)").
 * Returns the element's ref and its target as the page names it now; `exact`
 * is false when the match needed a fallback (the flow can be healed).
 * @param {string} text - snapshot text
 * @param {Target} target
 * @returns {{ ref: string, target: Target, exact: boolean } | null}
 */
export function matchTarget(text, target) {
  const lines = text.split('\n').map(parseSnapshotLine).filter((p) => p !== null);
  const pick = (/** @type {typeof lines} */ list) => {
    if (!list.length) return null;
    return list[target.nth ?? 0] ?? (list.length === 1 ? list[0] : null);
  };
  const sameRole = lines.filter((p) => p.role === target.role);
  const want = fold(target.name);
  const exact = pick(sameRole.filter((p) => p.name === target.name));
  const hit = exact
    ?? pick(sameRole.filter((p) => fold(p.name) === want))
    ?? (want ? pick(sameRole.filter((p) => fold(p.name).includes(want))) : null);
  if (!hit) return null;
  const nth = sameRole.filter((p) => p.name === hit.name).indexOf(hit);
  return { ref: hit.ref, target: { role: hit.role, name: hit.name, nth }, exact: !!exact };
}

/**
 * Find a target's ref in a snapshot (see {@link matchTarget}).
 * @param {string} text - snapshot text
 * @param {Target} target
 * @returns {string | null} ref
 */
export function resolveTarget(text, target) {
  return matchTarget(text, target)?.ref ?? null;
}

const SECRET_NAME = /pass(word|code|phrase)?|\bpin\b|secret|token|otp|one[- ]time|cvv|cvc|security code|card number|iban|ssn/i;

/**
 * Placeholder variable name for a secret field: "Password" → "password".
 * @param {Target} target
 * @param {Set<string>} used
 */
function secretVar(target, used) {
  const base = fold(target.name).replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'secret';
  let name = base;
  for (let i = 2; used.has(name); i++) name = `${base}_${i}`;
  used.add(name);
  return name;
}

/**
 * Fill `{{var}}` placeholders. A placeholder without a value is an error, so a
 * secret never silently replays as an empty string.
 * @param {string} s
 * @param {Record<string, string>} vars
 */
export function fillVars(s, vars) {
  return s.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (_, name) => {
    if (!Object.hasOwn(vars, name)) throw new Error(`replay: no value for {{${name}}} — pass it in vars`);
    return String(vars[name]);
  });
}

/**
 * Validate a flow loaded from JSON.
 * @param {any} flow
 * @returns {Flow}
 */
export function checkFlow(flow) {
  if (!flow || typeof flow !== 'object' || !Array.isArray(flow.steps)) throw new TypeError('flow must be an object with a steps array');
  if (flow.swiftbrowseFlow !== FLOW_VERSION) throw new TypeError(`unsupported flow version ${flow.swiftbrowseFlow} (expected ${FLOW_VERSION})`);
  const needsTarget = new Set(['click', 'hover', 'hold', 'type', 'select', 'upload', 'drag']);
  const known = new Set([...needsTarget, 'goto', 'press', 'scroll', 'back', 'forward', 'reload', 'wait']);
  flow.steps.forEach((/** @type {any} */ s, /** @type {number} */ i) => {
    if (!s || !known.has(s.action)) throw new TypeError(`step ${i + 1}: unknown action ${JSON.stringify(s?.action)}`);
    if (needsTarget.has(s.action) && (typeof s.target?.role !== 'string' || typeof s.target?.name !== 'string')) {
      throw new TypeError(`step ${i + 1} (${s.action}): target needs a role and a name`);
    }
    if (s.action === 'goto' && typeof s.url !== 'string') throw new TypeError(`step ${i + 1} (goto): url must be a string`);
  });
  return flow;
}

/**
 * Create a recorder. `describe(ref)` turns a ref into a Target using the
 * snapshot the ref came from.
 * @param {(ref: string) => Promise<Target>} describe
 */
export function createRecorder(describe) {
  /** @type {Step[] | null} */
  let steps = null;
  const secrets = new Set();
  return {
    get active() { return steps !== null; },
    start() { steps = []; secrets.clear(); },
    /** @returns {Flow} */
    stop() {
      if (!steps) throw new Error('not recording — call startRecording() first');
      const flow = { swiftbrowseFlow: FLOW_VERSION, createdAt: new Date().toISOString(), steps };
      steps = null;
      return flow;
    },
    /** @param {Step} step */
    push(step) { steps?.push(step); },
    /** @param {string|number} ref */
    async target(ref) { return describe(normRef(ref)); },
    /** @param {Target} target @param {string} text */
    text(target, text) {
      return SECRET_NAME.test(target.name) ? `{{${secretVar(target, secrets)}}}` : text;
    },
  };
}

/**
 * @typedef {object} ReplayOptions
 * @property {Record<string, string>} [vars] - values for `{{name}}` placeholders
 * @property {number} [settleMs=4000] - per step, wait up to this long for the network to go quiet
 * @property {(info: { index: number, step: Step, ref?: string }) => void} [onStep] - progress callback
 */

/**
 * @typedef {object} ReplayResult
 * @property {boolean} ok
 * @property {number} completed - steps that ran
 * @property {Array<{ index: number, action: string, ref?: string, ms: number }>} log
 * @property {Array<{ index: number, from: Target, to: Target }>} healed - steps whose element
 *   was found only by a fallback match (its label changed)
 * @property {Flow} [flow] - when anything healed: the flow with those targets updated to
 *   how the page names them now; save it to keep the flow exact
 */

/**
 * Replay a flow on a page, re-finding every element by role and name.
 * Throws on the first step that cannot run, naming the step and the closest
 * elements on the page so the flow can be fixed.
 * @param {any} page - a connect() page
 * @param {Flow} flow
 * @param {ReplayOptions} [opts]
 * @returns {Promise<ReplayResult>}
 */
export async function replayFlow(page, flow, opts = {}) {
  checkFlow(flow);
  const vars = opts.vars ?? {};
  const settleMs = opts.settleMs ?? 4000;
  /** @type {ReplayResult['log']} */
  const log = [];
  /** @type {ReplayResult['healed']} */
  const healed = [];
  /** @type {Flow} */
  const healedFlow = structuredClone(flow);
  /**
   * @param {Target} target
   * @param {number} index
   * @param {string} action
   * @param {'target'|'to'} [field]
   */
  const find = async (target, index, action, field = 'target') => {
    for (const view of [{ mode: 'act' }, false]) {
      const text = await page.snapshot(view);
      const m = matchTarget(text, target);
      if (!m) continue;
      if (!m.exact) {
        healed.push({ index, from: target, to: m.target });
        /** @type {any} */ (healedFlow.steps[index])[field] = m.target;
      }
      return m.ref;
    }
    const close = closest(await page.snapshot({ mode: 'act' }), target);
    throw new Error(`replay step ${index + 1} (${action}): no ${target.role} "${target.name}" on the page`
      + (close.length ? ` — closest: ${close.join(', ')}` : ''));
  };

  for (const [index, step] of flow.steps.entries()) {
    const t0 = Date.now();
    /** @type {string|undefined} */
    let ref;
    opts.onStep?.({ index, step });
    switch (step.action) {
      case 'goto': await page.goto(fillVars(step.url, vars)); break;
      case 'click': await page.click(ref = await find(step.target, index, step.action)); break;
      case 'hover': await page.hover(ref = await find(step.target, index, step.action)); break;
      case 'hold': await page.hold(ref = await find(step.target, index, step.action), step.ms); break;
      case 'type':
        ref = await find(step.target, index, step.action);
        await page.type(ref, fillVars(step.text, vars), { clear: step.clear });
        break;
      case 'select': await page.select(ref = await find(step.target, index, step.action), fillVars(step.value, vars)); break;
      case 'upload': await page.upload(ref = await find(step.target, index, step.action), step.files.map((f) => fillVars(f, vars))); break;
      case 'drag': {
        ref = await find(step.target, index, step.action);
        await page.drag(ref, await find(step.to, index, step.action, 'to'));
        break;
      }
      case 'press': await page.press(step.key); break;
      case 'scroll': await page.scroll(step.deltaY); break;
      case 'back': await page.goBack(); break;
      case 'forward': await page.goForward(); break;
      case 'reload': await page.reload(); break;
      case 'wait': await new Promise((r) => setTimeout(r, Math.max(0, Math.min(step.ms, 120000)))); break;
    }
    if (settleMs > 0 && step.action !== 'wait') {
      try { await page.waitForNetworkIdle({ idle: 300, timeout: settleMs }); } catch { /* best-effort */ }
    }
    log.push({ index, action: step.action, ...(ref ? { ref } : {}), ms: Date.now() - t0 });
  }
  return { ok: true, completed: log.length, log, healed, ...(healed.length ? { flow: healedFlow } : {}) };
}

/**
 * Up to three elements of the same role, nearest name first (for error messages).
 * @param {string} text
 * @param {Target} target
 */
function closest(text, target) {
  const want = fold(target.name);
  const score = (/** @type {string} */ name) => {
    const n = fold(name);
    let common = 0;
    for (const w of want.split(' ')) if (w && n.includes(w)) common++;
    return common;
  };
  return text.split('\n').map(parseSnapshotLine)
    .filter((p) => p !== null && p.role === target.role)
    .map((p) => /** @type {NonNullable<typeof p>} */ (p))
    .sort((a, b) => score(b.name) - score(a.name))
    .slice(0, 3)
    .map((p) => `${p.role} "${p.name}" [ref=${p.ref}]`);
}
