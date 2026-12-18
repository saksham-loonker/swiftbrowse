/**
 * Integration: page-change watching (library + CLI) and self-healing replay,
 * against a local fixture whose content the test changes between checks.
 *
 * Run: node --test test/integration/watch.test.js
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { connect, checkPage } from '../../src/index.js';

const run = promisify(execFile);
const CLI = resolve(import.meta.dirname, '..', '..', 'cli.js');

let items = [];
let label = 'Add to cart';
let server, base, dir;
const page = () => `<!doctype html><html><body><main><h1>Store</h1><ul>${
  items.map((i) => `<li class="item"><a href="/p/${i.sku}">${i.name}</a> <span class="price">$${i.price}</span></li>`).join('')
}</ul><button onclick="document.querySelector('h1').textContent='Added'">${label}</button></main></body></html>`;

before(async () => {
  server = createServer((_req, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(page()); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  dir = mkdtempSync(join(tmpdir(), 'sb-watch-'));
});
after(async () => {
  await new Promise((r) => server.close(r));
  rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

const schema = { items: { selector: 'li.item', all: true, fields: { name: 'a', url: 'a @href', price: { selector: '.price', type: 'number' } } } };

describe('watch', () => {
  let p;
  before(async () => { p = await connect({ mode: 'headless', incognito: true }); });
  after(async () => { await p?.close(); });

  it('records a baseline, then reports changes by field path and record key', async () => {
    items = [{ sku: 'a1', name: 'Widget', price: '19.99' }, { sku: 'b2', name: 'Gizmo', price: '5' }];
    const statePath = join(dir, 'lib.json');
    const opts = { url: base + '/', schema, key: 'url', statePath };
    const first = await checkPage(p, opts);
    assert.equal(first.first, true);
    assert.equal(first.changed, false);
    assert.equal(first.value.items.length, 2);

    const same = await checkPage(p, opts);
    assert.deepEqual([same.first, same.changed], [false, false]);

    items = [{ sku: 'b2', name: 'Gizmo', price: '5' }, { sku: 'a1', name: 'Widget', price: '17.49' }, { sku: 'c3', name: 'Doohickey', price: '3' }];
    const next = await checkPage(p, opts);
    assert.equal(next.changed, true);
    assert.deepEqual(next.changes, [
      { path: `items[url=${base}/p/a1].price`, kind: 'changed', before: 19.99, after: 17.49 },
      { path: `items[url=${base}/p/c3]`, kind: 'added', after: { name: 'Doohickey', url: `${base}/p/c3`, price: 3 } },
    ]);
    assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).value.items.length, 3, 'baseline advanced');
  });

  it('without a schema compares the page text', async () => {
    items = [{ sku: 'a1', name: 'Widget', price: '1' }];
    const opts = { url: base + '/', statePath: join(dir, 'text.json') };
    await checkPage(p, opts);
    items = [{ sku: 'a1', name: 'Widget', price: '2' }];
    const r = await checkPage(p, opts);
    assert.equal(r.changed, true);
    assert.match(r.diff, /\$2/);
  });

  it('CLI --once --exit-code: 0 when unchanged, 1 when changed', async () => {
    items = [{ sku: 'a1', name: 'Widget', price: '10' }];
    const state = join(dir, 'cli.json');
    const cli = () => run(process.execPath, [CLI, 'watch', base + '/', `--schema=${JSON.stringify(schema)}`, '--once', '--exit-code', `--state=${state}`, '--incognito'], { cwd: dir, timeout: 90000 })
      .then(({ stdout }) => ({ code: 0, out: JSON.parse(stdout) }), (e) => ({ code: e.code, out: e.stdout ? JSON.parse(e.stdout) : e.message }));
    const a = await cli();
    assert.equal(a.code, 0, JSON.stringify(a.out));
    assert.equal(a.out.first, true);
    assert.equal('value' in a.out, false, 'readings stay out of the log unless --print-value');
    items[0].price = '12';
    const b = await cli();
    assert.equal(b.code, 1);
    assert.equal(b.out.changes[0].path, 'items[0].price');
  });
});

describe('self-healing replay', () => {
  it('matches a renamed element, reports it, and returns the healed flow; CLI --heal saves it', async () => {
    items = [];
    const flow = { swiftbrowseFlow: 1, steps: [{ action: 'goto', url: base + '/' }, { action: 'click', target: { role: 'button', name: 'Add to cart', nth: 0 } }] };
    label = 'Add to cart (new)';
    const p = await connect({ mode: 'headless', incognito: true });
    try {
      const r = await p.replay(flow);
      assert.equal(r.completed, 2);
      assert.deepEqual(r.healed, [{ index: 1, from: { role: 'button', name: 'Add to cart', nth: 0 }, to: { role: 'button', name: 'Add to cart (new)', nth: 0 } }]);
      assert.equal(r.flow.steps[1].target.name, 'Add to cart (new)');
      assert.equal(flow.steps[1].target.name, 'Add to cart', 'the input flow is not mutated');
      assert.match(await p.text(), /Added/);
    } finally { await p.close(); }

    const file = join(dir, 'flow.json');
    writeFileSync(file, JSON.stringify(flow));
    await run(process.execPath, [CLI, 'replay', file, '--heal', '--incognito'], { cwd: dir, timeout: 90000 });
    assert.ok(existsSync(file));
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).steps[1].target.name, 'Add to cart (new)');
  });
});
