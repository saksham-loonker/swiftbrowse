/**
 * Integration: snapshot diffs, schema scraping, and flow record/replay on a
 * real browser against a local fixture site (no network).
 *
 * Run: node --test test/integration/agent-layer.test.js
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { connect } from '../../src/index.js';
import { findFirefox } from '../../src/firefox.js';

const SHOP = `<!doctype html><html><head><title>Shop</title></head><body>
<main>
  <h1>Gadget Store</h1>
  <ul>
    <li class="product"><b class="name">Widget</b> <span class="price">$1,299.99</span> <a href="/p/widget">details</a></li>
    <li class="product"><b class="name">Gizmo</b> <span class="price">€ 12,50</span> <a href="/p/gizmo">details</a></li>
  </ul>
  <button id="add" onclick="this.textContent='In cart (1)'; document.getElementById('st').textContent='Added to cart'">Add to cart</button>
  <p role="status" id="st"></p>
  <a href="/login">Sign in</a>
</main></body></html>`;

const LOGIN = `<!doctype html><html><head><title>Login</title></head><body><main>
<form action="/welcome" method="get">
  <label>Email <input name="email"></label>
  <label>Password <input name="pw" type="password"></label>
  <button type="submit">Log in</button>
</form></main></body></html>`;

const WELCOME = (q) => `<!doctype html><html><head><title>Welcome</title></head><body><main>
<h1>Welcome ${q.get('email')?.replace(/[<>&]/g, '')}</h1><p id="pw">${q.get('pw') ? 'password received' : 'no password'}</p>
</main></body></html>`;

let server, base;
before(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const body = url.pathname === '/login' ? LOGIN : url.pathname === '/welcome' ? WELCOME(url.searchParams) : SHOP;
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(body);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((r) => server.close(r)));

let hasFirefox = true;
try { findFirefox(); } catch { hasFirefox = false; }

for (const engine of ['chromium', 'firefox']) {
  describe(`agent layer (${engine})`, { skip: engine === 'firefox' && !hasFirefox && 'Firefox not installed' }, () => {
    let page;
    before(async () => { page = await connect({ engine, mode: 'headless', incognito: true }); });
    after(async () => { await page?.close(); });

    it('snapshot({ diff: true }) returns only what an action changed', async () => {
      await page.goto(base + '/');
      const full = await page.snapshot();
      const ref = /button "Add to cart" \[ref=([^\]]+)\]/.exec(full)?.[1];
      assert.ok(ref, full);
      const unchanged = await page.snapshot({ diff: true });
      assert.match(unchanged, /diff: no change/);
      await page.click(ref);
      const diff = await page.snapshot({ diff: true });
      assert.match(diff, /diff: \d+ added, \d+ removed/);
      assert.match(diff, /^\+ .*button "In cart \(1\)"/m);
      assert.match(diff, /^- .*button "Add to cart"/m);
      assert.ok(!diff.includes('Gadget Store'), 'unchanged heading is omitted');
      assert.ok(diff.length < full.length, 'diff is smaller than the snapshot');
    });

    it('snapshot({ diff: true }) after navigation falls back to the full snapshot', async () => {
      await page.snapshot({ diff: true });
      await page.goto(base + '/login');
      const out = await page.snapshot({ diff: true });
      assert.match(out, /^note: navigated/);
      assert.match(out, /button "Log in"/);
    });

    it('scrape() extracts typed records in one call', async () => {
      await page.goto(base + '/');
      const data = await page.scrape({
        title: 'h1',
        signIn: 'a[href="/login"] @href',
        products: {
          selector: 'li.product', all: true,
          fields: { name: '.name', price: { selector: '.price', type: 'number' }, url: { selector: 'a', attr: 'href', type: 'url' } },
        },
        missing: { selector: '.nope', default: 'n/a' },
      });
      assert.deepEqual(data, {
        title: 'Gadget Store',
        signIn: `${base}/login`,
        products: [
          { name: 'Widget', price: 1299.99, url: `${base}/p/widget` },
          { name: 'Gizmo', price: 12.5, url: `${base}/p/gizmo` },
        ],
        missing: 'n/a',
      });
      await assert.rejects(page.scrape({ x: 'div[[' }), /invalid selector for "x"/);
      await assert.rejects(page.scrape({ x: { selector: 'h1', kind: 'x' } }), /unknown field option "kind"/);
    });

    it('records a flow by meaning and replays it on a fresh session', async () => {
      page.startRecording();
      await page.goto(base + '/login');
      const snap = await page.snapshot();
      const ref = (re) => re.exec(snap)?.[1];
      const email = ref(/textbox "Email" \[ref=([^\]]+)\]/);
      const pw = ref(/textbox "Password" \[ref=([^\]]+)\]/);
      const submit = ref(/button "Log in" \[ref=([^\]]+)\]/);
      assert.ok(email && pw && submit, snap);
      await page.type(email, 'ada@example.com');
      await page.type(pw, 'hunter2');
      await page.click(submit);
      const flow = page.stopRecording();

      assert.equal(flow.swiftbrowseFlow, 1);
      assert.deepEqual(flow.steps.map((s) => s.action), ['goto', 'type', 'type', 'click']);
      assert.deepEqual(flow.steps[1].target, { role: 'textbox', name: 'Email', nth: 0 });
      assert.equal(flow.steps[1].text, 'ada@example.com');
      assert.equal(flow.steps[2].text, '{{password}}', 'secrets become placeholders');
      assert.ok(!JSON.stringify(flow).includes('hunter2'), 'the password is never recorded');

      const fresh = await connect({ engine, mode: 'headless', incognito: true });
      try {
        await assert.rejects(fresh.replay(flow), /no value for \{\{password\}\}/);
        const result = await fresh.replay(flow, { vars: { password: 's3cret' } });
        assert.equal(result.completed, 4);
        const text = await fresh.text();
        assert.match(text, /Welcome ada@example\.com/);
        assert.match(text, /password received/);
      } finally {
        await fresh.close();
      }
    });
  });
}
