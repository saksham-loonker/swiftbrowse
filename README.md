# SwiftBrowse

Real browsers for agents. Read pages as compact accessibility snapshots, act on elements by reference, see only what an action changed, pull typed JSON with one schema, turn a task an agent solved once into a flow that replays without it, and watch pages for changes by field. Use it from JavaScript, the CLI, MCP, or an agent loop.

[![CI](https://github.com/saksham-loonker/swiftbrowse/actions/workflows/ci.yml/badge.svg)](https://github.com/saksham-loonker/swiftbrowse/actions/workflows/ci.yml)
[![Apache 2.0](https://img.shields.io/badge/license-Apache%202.0-blue)](LICENSE)

SwiftBrowse drives your installed Chromium over CDP or Firefox over WebDriver BiDi, with the same API on both. It needs no bundled browser and no build step; runtime dependencies are `ws` and Mozilla Readability.

## Why it is different

| | |
| --- | --- |
| **Diffs, not re-reads** | `snapshot({ diff: true })` returns the lines an action added or removed, each under its nearest unchanged ancestor. Refs are stable within a page, so a click that changes one button costs a few lines, not the page. |
| **Schemas, not selectors one by one** | `scrape(schema)` returns typed JSON (numbers, URLs, booleans, nested record lists) from one in-page evaluation on either engine. |
| **Flows, not prompts** | Record what an agent did; elements are stored by role and name, not ref. `replay(flow)` re-finds each one before every step, so the flow survives re-renders and runs with no model. Secrets typed into password, PIN or card fields become `{{placeholders}}`, never stored. |
| **Watches that say what changed** | `watch` re-reads a page on a schedule and reports `items[url=…/a1].price: 19.99 → 17.49`, not "the page changed". Records match by key, so reordering is not a change; noisy fields can be ignored. |
| **Pages too big to read** | `snapshot({ map: true })` outlines a page's boxes in 1-2% of its size; `within` zooms into one. `mode: 'data'` prints one line per record. |
| **Your real sessions** | Imports scoped cookies from Chrome, Edge, Brave, Vivaldi, Chromium or Firefox profiles on Windows, macOS and Linux; or attach to a running browser. |
| **Guard rails** | Site lock (`allowHosts`), MCP access tiers (read / read-write / everything), blocked local schemes, optional private-network checks, owner-only output files. |

## Get started

Requires **Node 22.13+** and an installed Chrome, Chromium, Brave, Edge, Vivaldi or Firefox.

```sh
npm install swiftbrowse
```

```js
import { connect } from 'swiftbrowse';

const page = await connect({ incognito: true });
try {
  await page.goto('https://example.com/shop');
  console.log(await page.snapshot());                  // - button "Add to cart" [ref=41] …

  await page.click(41);
  console.log(await page.snapshot({ diff: true }));    // - button "Add to cart" [ref=41]
                                                        // + button "In cart (1)" [ref=41]
  const data = await page.scrape({
    title: 'h1',
    next: 'a.next @href',
    products: {
      selector: 'li.product', all: true,
      fields: { name: '.name', price: { selector: '.price', type: 'number' }, url: 'a @href' },
    },
  });
} finally {
  await page.close();
}
```

`browse(url, opts)` is the one-shot form: launch, navigate, snapshot, close. Bare hostnames get HTTPS; use an explicit `http://` for local servers.

## Snapshots

| Call | Result |
| --- | --- |
| `snapshot()` / `{ mode: 'act' }` | Interactive elements and short labels, each with `[ref=N]` |
| `{ mode: 'read' }` | Headings, paragraphs and long text |
| `{ mode: 'data' }` | One line per record: table rows with their headers, repeated items grouped |
| `{ map: true }` | Outline of the page's boxes with refs and sizes |
| `{ within: 'list "Results"' }` | One box (by ref, role, role + name, or the heading before it) as if it were the page |
| `{ links: true }` | Absolute URL after every link name |
| `{ diff: true }` | Only what changed since the last snapshot with the same options |
| `snapshot(false)` | The unpruned accessibility tree |

Refs stay the same while the page stays the same and reset on navigation. `click()` throws when another element covers the target or it is disabled, instead of clicking the wrong thing.

## Extraction

| Method | Result |
| --- | --- |
| `scrape(schema)` | Typed JSON from a declarative schema (below) |
| `readable()` | Article title, text, confidence and a hint when the page is not an article |
| `text({ maxChars })` | Main-content text |
| `extract('.price', { all: true })` | Text, or a property/attribute with `attr` |
| `table('#results')` | `{ headers, rows }` or `null` |
| `links()` | `{ href, text }[]` without `javascript:`/`data:` |
| `screenshot({ selector })`, `pdf()` | Base64 image (cropped to an element) or PDF |

A schema maps output keys to fields. A field is a selector (`"h1"`), a selector with an attribute or property (`"a.next @href"`), every match (`".tag []"` or `[".tag"]`), or an object:

| Option | Meaning |
| --- | --- |
| `selector` | CSS selector, relative to the enclosing record; omit to read the record itself |
| `attr` | Property or attribute instead of visible text |
| `all` | Every match, as a list (`[]` when none) |
| `type` | `string` (default), `number` (understands `$1,299.99` and `1.299,50 €`), `integer`, `boolean` (present?), `url` (absolute), `html` |
| `pattern`, `flags` | Regex applied to the text; the first capture group wins |
| `fields` | A nested schema read from each match: lists of records |
| `default` | Value when nothing matches (otherwise `null`) |

Schemas are checked before they reach the page; errors name the field path (`items.price: type must be …`).

## Flows

```js
page.startRecording();
await page.goto('https://app.example.com/login');
// … the agent snapshots, types and clicks as usual …
const flow = page.stopRecording();        // plain JSON: save it anywhere

const result = await other.replay(flow, { vars: { password: process.env.APP_PASSWORD } });
// { ok: true, completed: 4, log: [{ index, action, ref, ms }, …] }
```

A step stores its element as `{ role, name, nth }`. Replay takes a fresh snapshot before each step and matches the exact role and name, then a case- and space-insensitive name, then a name that contains the recorded one. When an element is gone, the error names the step and the closest candidates. Recording covers `goto`, `click`, `type`, `select`, `hover`, `hold`, `press`, `scroll`, `drag`, `upload`, back, forward and reload.

Replay heals itself: when a step only matched by the looser rules (a button renamed from "Add to cart" to "Add to cart (new)"), the result lists it in `healed` as `{ index, from, to }` and carries the updated flow in `result.flow`; the flow you passed in is not changed. `swiftbrowse replay flow.json --heal` writes it back to the file.

## Watch

```js
import { connect, checkPage, watch } from 'swiftbrowse';

const schema = { items: { selector: 'li.product', all: true, fields: { url: 'a @href', price: { selector: '.price', type: 'number' } } } };
const r = await checkPage(page, { url: 'https://shop.example.com/sale', schema, key: 'url', ignore: ['items[].updatedAt'] });
// first run stores a baseline; later runs return
// { changed: true, changes: [{ path: 'items[url=…/a1].price', kind: 'changed', before: 19.99, after: 17.49 }, …] }

const ac = new AbortController();
await watch({ url, schema, key: 'url', every: '10m', signal: ac.signal, onChange: (r) => notify(r.changes) });
```

The baseline lives in a JSON file (default `.swiftbrowse/watch-<hash>.json`, owner-only) and advances after every check. Without a schema the page's read-mode snapshot is compared and the result carries a line diff. The loop reconnects after a failed check and never runs more often than every five seconds.

```sh
npx swiftbrowse watch https://shop.example.com/sale --schema=sale.json --key=url --every=10m --webhook=https://hooks.slack.com/…
npx swiftbrowse watch https://example.com/status --once --exit-code    # cron: exit 1 when it changed
```

Each check prints one JSON line. `--webhook` POSTs the result with a `text` summary that Slack and Discord display as-is.

## Sessions

| Option | Behavior |
| --- | --- |
| `engine: 'chromium'` / `'firefox'` | Explicit engine; otherwise Chromium, falling back to Firefox |
| `mode: 'headless'` / `'headed'` / `'hybrid'` | No window, visible, or retry visibly when a bot challenge is detected |
| `port: 9222` | Attach to a running Chromium; `close()` leaves it running |
| `incognito: true` | No cookies or saved state, even if injected explicitly |
| `browser: 'firefox'` | Cookie source, independent of the engine |
| `storageState: 'state.json'` | Load saved state (Chromium) |
| `allowHosts: ['example.com', '*.example.org']` | Refuse top-level navigation elsewhere (`NAV_BLOCKED`) |
| `viewport`, `binary`, `userDataDir`, `proxy`, `downloadPath` | Launch and output configuration |
| `blockAds`, `blockUrls`, `blockPrivateNetwork`, `uploadDir` | Request blocking and safety checks |

`goto()` resolves `{ url, status }`; an unreachable host rejects with `code: 'NAV_FAILED'`. Persistent sessions import cookies with `page.injectCookies(url)`; CLI and MCP navigation do it for you. Owned sessions remove their browser processes, temporary profiles and download directories on close; a hard-killed launcher's Chromium exits with it, and stale profiles are swept at the next launch.

Cookie decryption depends on the OS and browser: Windows Chromium cookies use DPAPI, but application-bound (v20) cookies can only be used by attaching to the logged-in browser. Private-network checks cover URL hostnames, not DNS, redirects or subresources. Firefox saves state but does not load `storageState`.

## CLI

```sh
npx swiftbrowse open https://example.com --incognito
npx swiftbrowse snapshot --mode=data
npx swiftbrowse click 41 && npx swiftbrowse snapshot --diff
npx swiftbrowse scrape '{"title":"h1","prices":".price []"}'
npx swiftbrowse record start
npx swiftbrowse record stop --out=checkout.json
npx swiftbrowse close

npx swiftbrowse replay checkout.json --var=password=… --incognito   # no session: its own browser
npx swiftbrowse watch https://example.com/pricing --every=1h --once --exit-code
npx swiftbrowse browse-batch --file=urls.txt --mode=headless
npx swiftbrowse doctor
```

Session commands share an authenticated daemon and write to `.swiftbrowse/`. Generated outputs older than seven days are cleaned up; saved state and flows are kept. Run `npx swiftbrowse` for the full reference and `npx swiftbrowse install --skill` for the agent skill.

## MCP

```json
{
  "mcpServers": {
    "swiftbrowse": {
      "command": "npx",
      "args": ["-y", "swiftbrowse", "mcp"],
      "env": { "SWIFTBROWSE_INCOGNITO": "1", "SWIFTBROWSE_TIER": "rw" }
    }
  }
}
```

Tools cover browsing, snapshots (with `map`, `within`, `diff`), `scrape`, `readable`, `text`, `extract`, `table`, `links`, navigation, interaction, `record_start`/`record_stop`/`replay`, `watch_check`, screenshots, PDF, tabs, `logs`, `switch_engine` and `capabilities`. Every tool carries MCP annotations and an access tier: `SWIFTBROWSE_TIER=r` reads only, `rw` adds interaction and replay, `rwx` (default) adds upload and eval. `SWIFTBROWSE_ALLOW=a.com,*.b.org` locks navigation. Other settings: `SWIFTBROWSE_ENGINE`, `SWIFTBROWSE_MODE`, `SWIFTBROWSE_IDLE_MINUTES` (default 15). Legacy `BAREBROWSE_*` names are accepted.

## Agent loops

```js
import { createBrowseTools } from 'swiftbrowse/swiftagent';

const { tools, close } = createBrowseTools({ incognito: true, diffAfterAction: true });
// click/type/press/… now return what changed instead of the whole page.
```

`swiftbrowse/bareagent` exports the same adapter for existing integrations.

## Tracking upstream

SwiftBrowse continues [BareBrowse](https://github.com/hamr0/barebrowse) and keeps merging it. `node scripts/upstream-sync.mjs status` lists unmerged upstream releases; `merge` applies them on a branch with the fork's renames applied to both sides of a three-way merge, so only real conflicts remain. The weekly `upstream-watch` workflow keeps one `upstream-sync` issue current.

## Development

```sh
npm ci
npm run typecheck
npm run test:unit
npm run test:integration       # local fixtures; SWIFTBROWSE_LIVE_TESTS=1 adds public sites
npm run check:lockfile
npm pack
```

Firefox suites skip when Firefox is absent. CI runs Node 22 and 24 on Linux, Windows and macOS, and browser integration on Linux. Declarations are generated from JSDoc (`npm run build:types`) and packed with the skill.

## History and license

SwiftBrowse is an independently maintained continuation of a BareBrowse fork. It includes all BareBrowse commits through [v0.31.1](https://github.com/hamr0/barebrowse/commit/8fd537f), with history retained.

The combined distribution is **Apache-2.0**. See [LICENSE](LICENSE), [NOTICE](NOTICE) and the original MIT notice in [LICENSE-MIT](LICENSE-MIT); [migration notes](docs/migration.md) and the [changelog](CHANGELOG.md) describe changes.
