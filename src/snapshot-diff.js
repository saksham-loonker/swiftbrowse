// SPDX-License-Identifier: Apache-2.0
/**
 * snapshot-diff.js — What changed on the page since the agent last looked.
 *
 * After an action an agent usually re-reads the whole snapshot to learn that a
 * button label changed or a dialog opened. Refs are stable within a document,
 * so two snapshots of the same page line up line by line and a line diff is
 * the change itself: typically a few lines instead of thousands.
 *
 * Myers' O((N+M)·D) diff over lines, after trimming the common prefix and
 * suffix, so a small change to a large page stays cheap.
 */

/**
 * @typedef {{ op: 'equal'|'add'|'del', line: string }} DiffOp
 */

/** Edit distance past which a diff is no longer useful (and memory would grow as D²). */
export const MAX_EDITS = 1000;

/**
 * Line diff of two texts as an edit script (Myers). Lines compare exactly.
 * Returns null when the texts differ by more than `maxEdits` lines: at that
 * point the new text itself is the better answer.
 * @param {string[]} a - old lines
 * @param {string[]} b - new lines
 * @param {number} [maxEdits]
 * @returns {DiffOp[] | null}
 */
export function diffLines(a, b, maxEdits = MAX_EDITS) {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length, endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }

  const head = a.slice(0, start).map((line) => /** @type {DiffOp} */ ({ op: 'equal', line }));
  const tail = a.slice(endA).map((line) => /** @type {DiffOp} */ ({ op: 'equal', line }));
  const mid = myers(a.slice(start, endA), b.slice(start, endB), maxEdits);
  return mid && [...head, ...mid, ...tail];
}

/**
 * @param {string[]} a
 * @param {string[]} b
 * @param {number} maxEdits
 * @returns {DiffOp[] | null}
 */
function myers(a, b, maxEdits) {
  const n = a.length, m = b.length;
  if (!n) return b.map((line) => ({ op: 'add', line }));
  if (!m) return a.map((line) => ({ op: 'del', line }));
  const max = Math.min(n + m, maxEdits);
  const off = max + 1;
  const v = new Int32Array(2 * max + 3);
  // trace[d] holds v[-d..d] as it was before step d: O(D²) memory, not O(D·(N+M)).
  /** @type {Int32Array[]} */
  const trace = [];
  let done = false;
  outer: for (let d = 0; d <= max; d++) {
    trace.push(v.slice(off - d, off + d + 1));
    for (let k = -d; k <= d; k += 2) {
      let x = (k === -d || (k !== d && v[off + k - 1] < v[off + k + 1])) ? v[off + k + 1] : v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x++; y++; }
      v[off + k] = x;
      if (x >= n && y >= m) { done = true; break outer; }
    }
  }
  if (!done) return null;
  // Walk the trace backwards to recover the script.
  /** @type {DiffOp[]} */
  const ops = [];
  let x = n, y = m;
  for (let d = trace.length - 1; d >= 0; d--) {
    const vd = trace[d];
    const at = (/** @type {number} */ k) => vd[k + d] ?? 0; // vd index 0 is diagonal -d
    const k = x - y;
    const prevK = (k === -d || (k !== d && at(k - 1) < at(k + 1))) ? k + 1 : k - 1;
    const prevX = at(prevK);
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) { ops.push({ op: 'equal', line: a[x - 1] }); x--; y--; }
    if (d > 0) {
      if (x === prevX) ops.push({ op: 'add', line: b[y - 1] });
      else ops.push({ op: 'del', line: a[x - 1] });
    }
    x = prevX; y = prevY;
  }
  return ops.reverse();
}

/** Header lines that describe the snapshot rather than the page content. */
const META = /^(url: |[\d,]+ chars → |hint: |warning: |note: )/;

/**
 * Render the change between two snapshots of the same page in a compact,
 * unified-diff-like form an agent can read directly (each hunk opens with
 * an "@@ under:" line, shown here as "(hunk)" because JSDoc reserves "@"):
 *
 *     url: https://shop.test/cart
 *     diff: 2 added, 1 removed (1,204 unchanged lines omitted)
 *     (hunk) under: - main [ref=2]
 *     - button "Add to cart" [ref=41]
 *     + button "In cart (1)" [ref=41]
 *     + status "Added to your cart" [ref=57]
 *
 * Each hunk names its nearest unchanged ancestor (`@@ under:`) so the change
 * keeps its place in the tree without repeating the tree. Snapshot header
 * lines (url, size stats, warnings) are taken from the new snapshot as-is.
 *
 * @param {string} prev - previous snapshot text
 * @param {string} next - current snapshot text
 * @param {{ context?: number }} [opts] - unchanged lines to show around a change (default 0)
 * @returns {{ text: string, added: number, removed: number, unchanged: number } | null}
 *   null when the page changed too much for a diff to help: show the snapshot.
 */
export function formatSnapshotDiff(prev, next, opts = {}) {
  const context = Math.max(0, opts.context ?? 0);
  const split = (/** @type {string} */ s) => {
    const lines = s.split('\n');
    const meta = [];
    while (lines.length && META.test(lines[0])) meta.push(/** @type {string} */ (lines.shift()));
    return { meta, lines };
  };
  const p = split(prev), n = split(next);
  const ops = diffLines(p.lines, n.lines);
  if (!ops) return null;
  let added = 0, removed = 0, unchanged = 0;
  for (const o of ops) { if (o.op === 'add') added++; else if (o.op === 'del') removed++; else unchanged++; }

  const header = [...n.meta.filter((l) => !/^[\d,]+ chars → /.test(l))];
  if (!added && !removed) {
    header.push(`diff: no change (${unchanged.toLocaleString()} lines)`);
    return { text: header.join('\n'), added, removed, unchanged };
  }

  // Mark which unchanged lines are shown as context.
  const show = ops.map((o) => o.op !== 'equal');
  if (context) {
    ops.forEach((o, i) => {
      if (o.op === 'equal') return;
      for (let j = Math.max(0, i - context); j <= Math.min(ops.length - 1, i + context); j++) show[j] = true;
    });
  }

  const body = [];
  /** @type {string[]} ancestors of the current position: indent depth → equal line */
  const stack = [];
  let inHunk = false;
  let omitted = 0;
  for (let i = 0; i < ops.length; i++) {
    const o = ops[i];
    if (!show[i]) {
      inHunk = false;
      omitted++;
      trackAncestor(stack, o.line);
      continue;
    }
    if (!inHunk) {
      const depth = indentOf(o.line);
      const anc = stack.slice(0, depth).filter(Boolean).pop();
      body.push(anc ? `@@ under: ${anc.trim()}` : '@@');
      inHunk = true;
    }
    body.push(`${o.op === 'add' ? '+' : o.op === 'del' ? '-' : ' '} ${o.line}`);
    if (o.op !== 'add') trackAncestor(stack, o.line);
  }
  header.push(`diff: ${added} added, ${removed} removed (${omitted.toLocaleString()} unchanged line${omitted === 1 ? '' : 's'} omitted)`);
  return { text: [...header, ...body].join('\n'), added, removed, unchanged };
}

/** @param {string} line */
function indentOf(line) {
  const m = /^( *)/.exec(line);
  return m ? m[1].length >> 1 : 0;
}

/** @param {string[]} stack @param {string} line */
function trackAncestor(stack, line) {
  const depth = indentOf(line);
  stack.length = depth + 1;
  stack[depth] = line;
}
