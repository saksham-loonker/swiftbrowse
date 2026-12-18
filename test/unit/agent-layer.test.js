/**
 * Unit tests for the engine-independent agent layer: snapshot diffs, schema
 * compilation, flow parsing/resolution, env fallback and upstream renames.
 *
 * Run: node --test test/unit/agent-layer.test.js
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { diffLines, formatSnapshotDiff } from '../../src/snapshot-diff.js';
import { compileSchema, parseShorthand } from '../../src/schema.js';
import {
  parseSnapshotLine, indexSnapshot, resolveTarget, fillVars, checkFlow, createRecorder,
} from '../../src/flow.js';
import { enhancePage } from '../../src/enhance.js';
import { env } from '../../src/env.js';
import { renameText, mapPath } from '../../scripts/upstream-sync.mjs';

const apply = (ops) => ({
  a: ops.filter((o) => o.op !== 'add').map((o) => o.line),
  b: ops.filter((o) => o.op !== 'del').map((o) => o.line),
});

describe('diffLines()', () => {
  it('round-trips random edits exactly', () => {
    let seed = 7;
    const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
    for (let t = 0; t < 500; t++) {
      const a = Array.from({ length: rnd(15) }, () => 'xyz'[rnd(3)]);
      const b = Array.from({ length: rnd(15) }, () => 'xyz'[rnd(3)]);
      const ops = diffLines(a, b);
      assert.deepEqual(apply(ops), { a, b });
    }
  });

  it('gives a minimal script for one replaced line', () => {
    const ops = diffLines(['a', 'b', 'c'], ['a', 'B', 'c']);
    assert.deepEqual(ops.filter((o) => o.op !== 'equal'), [{ op: 'del', line: 'b' }, { op: 'add', line: 'B' }]);
  });

  it('returns null past the edit cap instead of spending time and memory', () => {
    const a = Array.from({ length: 300 }, (_, i) => `a${i}`);
    const b = Array.from({ length: 300 }, (_, i) => `b${i}`);
    assert.equal(diffLines(a, b, 100), null);
    assert.ok(diffLines(a, b, 1000));
  });
});

describe('formatSnapshotDiff()', () => {
  const prev = 'url: https://x.test/\n100 chars → 50 chars (50% pruned)\n- main [ref=2]\n  - heading "Shop" [ref=3]\n  - button "Add" [ref=4]\n  - link "Help" [ref=5]';
  const next = 'url: https://x.test/\n110 chars → 55 chars (50% pruned)\n- main [ref=2]\n  - heading "Shop" [ref=3]\n  - button "Added" [ref=4]\n  - status "Saved" [ref=9]\n  - link "Help" [ref=5]';

  it('shows changed lines under their nearest unchanged ancestor', () => {
    const d = formatSnapshotDiff(prev, next);
    assert.deepEqual([d.added, d.removed], [2, 1]);
    assert.equal(d.text, [
      'url: https://x.test/',
      'diff: 2 added, 1 removed (3 unchanged lines omitted)',
      '@@ under: - main [ref=2]',
      '-   - button "Add" [ref=4]',
      '+   - button "Added" [ref=4]',
      '+   - status "Saved" [ref=9]',
    ].join('\n'));
  });

  it('context adds unchanged neighbours', () => {
    const d = formatSnapshotDiff(prev, next, { context: 1 });
    assert.match(d.text, /^ {4}- heading "Shop"/m);
    assert.match(d.text, /^ {4}- link "Help"/m);
  });

  it('reports no change without a body', () => {
    assert.equal(formatSnapshotDiff(prev, prev).text, 'url: https://x.test/\ndiff: no change (4 lines)');
  });
});

describe('compileSchema()', () => {
  it('expands shorthands', () => {
    assert.deepEqual(parseShorthand('a.next @href'), { selector: 'a.next', attr: 'href' });
    assert.deepEqual(parseShorthand('.tag []'), { selector: '.tag', all: true });
    assert.deepEqual(parseShorthand('@data-id'), { attr: 'data-id' });
    assert.deepEqual(parseShorthand('a[href] @href []'), { selector: 'a[href]', attr: 'href', all: true });
    const c = compileSchema({ t: 'h1', tags: ['.tag'] });
    assert.equal(c.t.selector, 'h1');
    assert.equal(c.t.attr, 'innerText');
    assert.equal(c.tags.all, true);
  });

  it('compiles nested records', () => {
    const c = compileSchema({ items: { selector: 'li', all: true, fields: { name: '.n', price: { selector: '.p', type: 'number' } } } });
    assert.equal(c.items.fields.price.type, 'number');
  });

  it('rejects bad schemas with the field path', () => {
    assert.throws(() => compileSchema({}), /no fields/);
    assert.throws(() => compileSchema([]), /must be an object/);
    assert.throws(() => compileSchema({ a: { selector: 'x', type: 'date' } }), /a: type must be/);
    assert.throws(() => compileSchema({ a: { selector: 'x', pattern: '(' } }), /a: invalid pattern/);
    assert.throws(() => compileSchema({ a: { fields: { b: { selectr: 'x' } } } }), /a\.b: unknown field option "selectr"/);
    assert.throws(() => compileSchema({ a: { selector: 'x', type: 'number', fields: { b: 'y' } } }), /cannot also set/);
    assert.throws(() => compileSchema({ a: {} }), /needs a selector/);
    assert.throws(() => compileSchema({ a: ['x', 'y'] }), /exactly one entry/);
  });

  it('drops the g flag so exec() is stateless', () => {
    assert.equal(compileSchema({ a: { selector: 'x', pattern: '\\d+', flags: 'gi' } }).a.flags, 'i');
  });
});

describe('flow parsing and resolution', () => {
  const snap = [
    'url: https://x.test/',
    '- main [ref=2]',
    '  - textbox "Email" [required] [ref=10]',
    '  - button "Save" [ref=11]',
    '  - button "Save" [disabled] [ref=12]',
    '  - link "Docs" <https://x.test/docs> [ref=13]',
    '  - button "Say "hi"" [ref=14]',
    '  - generic [ref=15]',
  ].join('\n');

  it('parses roles, names with quotes, props and urls', () => {
    assert.deepEqual(parseSnapshotLine('  - textbox "Email" [required] [ref=10]'), { role: 'textbox', name: 'Email', ref: '10', depth: 1 });
    assert.deepEqual(parseSnapshotLine('  - link "Docs" <https://x.test/docs> [ref=13]'), { role: 'link', name: 'Docs', ref: '13', depth: 1 });
    assert.equal(parseSnapshotLine('  - button "Say "hi"" [ref=14]').name, 'Say "hi"');
    assert.equal(parseSnapshotLine('  - generic [ref=15]').name, '');
    assert.equal(parseSnapshotLine('url: https://x.test/'), null);
  });

  it('indexes duplicates by position', () => {
    const idx = indexSnapshot(snap);
    assert.deepEqual(idx.get('11'), { role: 'button', name: 'Save', nth: 0 });
    assert.deepEqual(idx.get('12'), { role: 'button', name: 'Save', nth: 1 });
  });

  it('resolves exact, then folded, then contained names', () => {
    assert.equal(resolveTarget(snap, { role: 'button', name: 'Save', nth: 1 }), '12');
    assert.equal(resolveTarget(snap, { role: 'textbox', name: '  email ' }), '10');
    assert.equal(resolveTarget(snap.replace('"Docs"', '"Docs (new)"'), { role: 'link', name: 'Docs' }), '13');
    assert.equal(resolveTarget(snap, { role: 'link', name: 'Pricing' }), null);
    assert.equal(resolveTarget(snap, { role: 'checkbox', name: 'Email' }), null, 'role must match');
  });

  it('fills placeholders and refuses missing ones', () => {
    assert.equal(fillVars('hi {{ name }}!', { name: 'Ada' }), 'hi Ada!');
    assert.throws(() => fillVars('{{pw}}', {}), /no value for \{\{pw\}\}/);
  });

  it('validates flows', () => {
    assert.throws(() => checkFlow({ steps: [] }), /unsupported flow version/);
    assert.throws(() => checkFlow({ swiftbrowseFlow: 1, steps: [{ action: 'explode' }] }), /step 1: unknown action/);
    assert.throws(() => checkFlow({ swiftbrowseFlow: 1, steps: [{ action: 'click' }] }), /target needs a role/);
    assert.ok(checkFlow({ swiftbrowseFlow: 1, steps: [{ action: 'goto', url: 'https://x.test' }, { action: 'press', key: 'Enter' }] }));
  });

  it('records secrets as unique placeholders', () => {
    const rec = createRecorder(async () => ({ role: 'textbox', name: 'x', nth: 0 }));
    assert.equal(rec.text({ role: 'textbox', name: 'Password' }, 'hunter2'), '{{password}}');
    assert.equal(rec.text({ role: 'textbox', name: 'Confirm password' }, 'hunter2'), '{{confirm_password}}');
    assert.equal(rec.text({ role: 'textbox', name: 'Password' }, 'x'), '{{password_2}}');
    assert.equal(rec.text({ role: 'textbox', name: 'Card number' }, '4111'), '{{card_number}}');
    assert.equal(rec.text({ role: 'textbox', name: 'Search' }, 'shoes'), 'shoes');
  });
});

describe('enhancePage()', () => {
  function fakePage() {
    let n = 0;
    const page = {
      texts: [
        'url: https://x.test/\n- main [ref=1]\n  - button "Go" [ref=2]',
        'url: https://x.test/\n- main [ref=1]\n  - button "Gone" [ref=2]',
      ],
      clicked: [],
      async snapshot() { return this.texts[Math.min(n++, this.texts.length - 1)]; },
      async goto() {},
      async click(ref) { this.clicked.push(ref); },
    };
    return enhancePage(page);
  }

  it('diffs against the previous snapshot of the same view', async () => {
    const page = fakePage();
    assert.match(await page.snapshot({ diff: true }), /button "Go"/, 'first call has no baseline: full text');
    const d = await page.snapshot({ diff: true });
    assert.match(d, /^- {3}- button "Go" \[ref=2\]$/m);
    assert.match(d, /^\+ {3}- button "Gone" \[ref=2\]$/m);
  });

  it('records clicks by meaning and refuses to stop when idle', async () => {
    const page = fakePage();
    assert.throws(() => page.stopRecording(), /not recording/);
    page.startRecording();
    assert.equal(page.isRecording(), true);
    await page.snapshot();
    await page.click('[ref=2]');
    const flow = page.stopRecording();
    assert.deepEqual(flow.steps, [{ action: 'click', target: { role: 'button', name: 'Go', nth: 0 } }]);
    assert.deepEqual(page.clicked, ['[ref=2]']);
  });
});

describe('env()', () => {
  it('prefers SWIFTBROWSE_ and falls back to BAREBROWSE_', () => {
    const keep = { s: process.env.SWIFTBROWSE_ZZ_TEST, b: process.env.BAREBROWSE_ZZ_TEST };
    try {
      delete process.env.SWIFTBROWSE_ZZ_TEST;
      process.env.BAREBROWSE_ZZ_TEST = 'legacy';
      assert.equal(env('ZZ_TEST'), 'legacy');
      process.env.SWIFTBROWSE_ZZ_TEST = 'new';
      assert.equal(env('ZZ_TEST'), 'new');
    } finally {
      for (const [k, v] of [['SWIFTBROWSE_ZZ_TEST', keep.s], ['BAREBROWSE_ZZ_TEST', keep.b]]) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
    }
  });
});

describe('upstream-sync renames', () => {
  it('maps upstream names onto the fork', () => {
    assert.equal(renameText("const e = process.env.BAREBROWSE_MODE;"), "const e = env('MODE');");
    assert.equal(renameText('see hamr0/barebrowse and BareBrowse'), 'see saksham-loonker/swiftbrowse and SwiftBrowse');
    assert.equal(mapPath('src/bareagent.js'), 'src/swiftagent.js');
    assert.equal(mapPath('commands/barebrowse/SKILL.md'), 'commands/swiftbrowse/SKILL.md');
    assert.equal(mapPath('src/zoom.js'), 'src/zoom.js');
  });
});

describe('watch: diffValues()', async () => {
  const { diffValues, parseInterval } = await import('../../src/watch.js');

  it('reports changed, added and removed fields by path', () => {
    assert.deepEqual(diffValues({ a: 1, b: 'x', c: [1, 2] }, { a: 2, c: [1, 2, 3], d: true }), [
      { path: 'a', kind: 'changed', before: 1, after: 2 },
      { path: 'b', kind: 'removed', before: 'x' },
      { path: 'c[2]', kind: 'added', after: 3 },
      { path: 'd', kind: 'added', after: true },
    ]);
    assert.deepEqual(diffValues({ a: 1 }, { a: 1 }), []);
    assert.deepEqual(diffValues('old', 'new'), [{ path: '', kind: 'changed', before: 'old', after: 'new' }]);
  });

  it('matches list records by key, so reordering is not a change', () => {
    const before = { items: [{ sku: 'A', p: 1 }, { sku: 'B', p: 2 }] };
    const after = { items: [{ sku: 'C', p: 3 }, { sku: 'B', p: 2 }, { sku: 'A', p: 5 }] };
    assert.deepEqual(diffValues(before, after, { key: 'sku' }), [
      { path: 'items[sku=A].p', kind: 'changed', before: 1, after: 5 },
      { path: 'items[sku=C]', kind: 'added', after: { sku: 'C', p: 3 } },
    ]);
  });

  it('ignores listed paths, including any list index', () => {
    const before = { at: 1, items: [{ n: 'a', t: 1 }] };
    const after = { at: 2, items: [{ n: 'a', t: 2 }] };
    assert.deepEqual(diffValues(before, after, { ignore: ['at', 'items[].t'] }), []);
  });

  it('parses intervals and refuses tiny ones', () => {
    assert.equal(parseInterval('30s'), 30000);
    assert.equal(parseInterval('10m'), 600000);
    assert.equal(parseInterval(90), 90000);
    assert.throws(() => parseInterval('1s'), /at least 5s/);
    assert.throws(() => parseInterval('soon'), /invalid interval/);
  });
});

describe('flow healing: matchTarget()', async () => {
  const { matchTarget } = await import('../../src/flow.js');
  const snap = '- main [ref=1]\n  - button "Add to cart (2)" [ref=5]\n  - button "Save" [ref=6]';

  it('marks exact matches exact and fallbacks healable, with the current name', () => {
    assert.deepEqual(matchTarget(snap, { role: 'button', name: 'Save', nth: 0 }), { ref: '6', target: { role: 'button', name: 'Save', nth: 0 }, exact: true });
    assert.deepEqual(matchTarget(snap, { role: 'button', name: 'Add to cart', nth: 0 }), { ref: '5', target: { role: 'button', name: 'Add to cart (2)', nth: 0 }, exact: false });
    assert.equal(matchTarget(snap, { role: 'link', name: 'Save' }), null);
  });
});
