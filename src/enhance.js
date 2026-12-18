// SPDX-License-Identifier: Apache-2.0
/**
 * enhance.js — Engine-independent features layered onto every page handle.
 *
 * Both engines (CDP and BiDi) produce the same snapshot text and the same
 * action methods, so these features are written once, against that surface:
 *
 *  - snapshot({ diff: true }): only what changed since the last snapshot of
 *    the same view (see snapshot-diff.js).
 *  - startRecording() / stopRecording() / replay(flow): semantic action
 *    recording and self-healing replay (see flow.js).
 */

import { formatSnapshotDiff } from './snapshot-diff.js';
import { createRecorder, indexSnapshot, replayFlow } from './flow.js';

/** How many distinct snapshot views keep a baseline for diffing. */
const MAX_BASELINES = 4;

/**
 * @typedef {object} EnhancedApi
 * @property {() => void} startRecording - Start recording actions as a replayable flow.
 * @property {() => import('./flow.js').Flow} stopRecording - Stop and return the recorded flow (plain JSON).
 * @property {() => boolean} isRecording - Whether a recording is in progress.
 * @property {(flow: import('./flow.js').Flow, opts?: import('./flow.js').ReplayOptions) => Promise<import('./flow.js').ReplayResult>} replay
 *   Replay a recorded flow, re-finding each element by role and name.
 */

/**
 * Add the engine-independent features to a page handle, in place.
 * @template {{ snapshot: Function, goto: Function, click: Function }} P
 * @param {P} page
 * @returns {P & EnhancedApi}
 */
export function enhancePage(page) {
  const p = /** @type {any} */ (page);
  const baseSnapshot = p.snapshot.bind(p);
  /** @type {Map<string, { url: string, text: string }>} */
  const baselines = new Map();
  /** The newest snapshot text, from any view: where recorded refs are looked up. */
  let latest = '';

  const urlOf = (/** @type {string} */ text) => /^url: (.*)$/m.exec(text)?.[1] ?? '';

  /**
   * @param {any} [opts] - snapshot options, plus `diff` (boolean) and `diffContext` (lines)
   */
  p.snapshot = async function snapshot(opts) {
    const wantDiff = !!(opts && typeof opts === 'object' && opts.diff);
    let base = opts;
    if (opts && typeof opts === 'object' && ('diff' in opts || 'diffContext' in opts)) {
      const { diff: _d, diffContext: _c, ...rest } = opts;
      base = rest;
    }
    const text = await baseSnapshot(base);
    latest = text;
    // A diff compares like with like: the same mode, scope and link setting.
    const view = base === false ? 'raw' : JSON.stringify(base ?? {});
    const prev = baselines.get(view);
    baselines.delete(view);
    baselines.set(view, { url: urlOf(text), text });
    while (baselines.size > MAX_BASELINES) baselines.delete(/** @type {string} */ (baselines.keys().next().value));
    if (!wantDiff) return text;
    if (!prev) return text;
    if (prev.url !== urlOf(text)) return `note: navigated since the last snapshot; full snapshot follows\n${text}`;
    const d = formatSnapshotDiff(prev.text, text, { context: opts.diffContext ?? 0 });
    return d ? d.text : `note: most of the page changed; full snapshot follows\n${text}`;
  };

  // --- Recording -----------------------------------------------------------

  const recorder = createRecorder(async (ref) => {
    let target = indexSnapshot(latest).get(ref);
    if (!target) {
      // The ref came from a snapshot we did not see the text of (or a view
      // that dropped it): refs are stable within a document, so look again.
      latest = await baseSnapshot(false);
      target = indexSnapshot(latest).get(ref);
    }
    if (!target) throw new Error(`recording: ref ${ref} is not on the page — take a snapshot and use a ref from it`);
    return target;
  });

  /**
   * Wrap an action so a successful call is recorded as a step.
   * @param {string} name
   * @param {(...args: any[]) => Promise<import('./flow.js').Step | null>} toStep - runs before the action
   */
  const record = (name, toStep) => {
    const original = p[name];
    if (typeof original !== 'function') return;
    p[name] = async function (/** @type {any[]} */ ...args) {
      const step = recorder.active ? await toStep(...args) : null;
      const result = await original.apply(p, args);
      if (step) recorder.push(step);
      return result;
    };
  };

  record('goto', async (url) => ({ action: 'goto', url: String(url) }));
  record('click', async (ref) => ({ action: 'click', target: await recorder.target(ref) }));
  record('hover', async (ref) => ({ action: 'hover', target: await recorder.target(ref) }));
  record('hold', async (ref, ms) => ({ action: 'hold', target: await recorder.target(ref), ...(ms != null ? { ms } : {}) }));
  record('type', async (ref, text, o = {}) => {
    const target = await recorder.target(ref);
    return { action: 'type', target, text: recorder.text(target, String(text)), ...(o.clear ? { clear: true } : {}) };
  });
  record('select', async (ref, value) => ({ action: 'select', target: await recorder.target(ref), value: String(value) }));
  record('upload', async (ref, files) => ({ action: 'upload', target: await recorder.target(ref), files: [].concat(files).map(String) }));
  record('drag', async (from, to) => ({ action: 'drag', target: await recorder.target(from), to: await recorder.target(to) }));
  record('press', async (key) => ({ action: 'press', key: String(key) }));
  record('scroll', async (deltaY) => ({ action: 'scroll', deltaY: Number(deltaY) }));
  record('goBack', async () => ({ action: 'back' }));
  record('goForward', async () => ({ action: 'forward' }));
  record('reload', async () => ({ action: 'reload' }));

  /** @type {EnhancedApi} */
  const api = {
    startRecording() { recorder.start(); },
    stopRecording() { return recorder.stop(); },
    isRecording() { return recorder.active; },
    replay(flow, opts) { return replayFlow(p, flow, opts); },
  };
  return Object.assign(page, api);
}
