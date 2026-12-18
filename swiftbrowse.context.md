# SwiftBrowse integration context

SwiftBrowse 0.32.0 is an Apache-2.0 JavaScript ESM library for browser automation by agents. Requires Node 22.13+, an installed Chromium-family browser or Firefox, `ws`, and `@mozilla/readability`. No bundled browser or runtime build step. Read README.md and docs/migration.md for supported behavior.

## Entry points

- `swiftbrowse`: `browse(url, opts)` and `connect(opts)`, with generated TypeScript declarations.
- `swiftbrowse/swiftagent`: `createBrowseTools(opts)` returns `{ tools, close }`.
- `swiftbrowse/bareagent`: compatibility export of the same adapter.
- CLI: `swiftbrowse`. MCP: `swiftbrowse mcp` over newline-delimited JSON-RPC on stdio.

## Workflow

Connect, navigate, and snapshot to observe element references. Act through references; refs stay stable until a navigation. After an action, `snapshot({ diff: true })` returns only the changed lines. On big pages use `snapshot({ map: true })` and then `within`; for record-like pages use `mode: 'data'`. For content use `readable()` or `text()`; for data use `scrape(schema)` (typed JSON in one call), `extract()`, `links()`, or `table()`. Always close library sessions in `finally`; use `swiftbrowse close` for CLI sessions.

Repeatable tasks: `startRecording()`, act, `stopRecording()` returns a JSON flow that stores elements by role and name; `replay(flow, { vars })` re-finds them per step and needs no model. Secret fields are recorded as `{{placeholders}}`. When a step matched a renamed element, the result lists it in `healed` and returns the updated flow as `result.flow`.

Change monitoring: `checkPage(page, { url, schema, key, ignore })` compares a reading with the stored baseline and returns `{ changed, changes: [{ path, kind, before, after }] }`; `watch({ url, every, onChange, signal })` repeats it. MCP: `watch_check`. CLI: `swiftbrowse watch <url> --once --exit-code`.

`browse` uses the same engine and cleanup as `connect`. Chromium uses CDP; Firefox uses BiDi. Check capabilities before raw protocol or engine-specific operations. Viewports accept strings and objects. Selector screenshots throw when no element matches.

## Authentication and lifecycle

Use `incognito: true` for unauthenticated work. One-shot browsing and CLI/MCP navigation import scoped cookies by default; persistent library sessions explicitly call `injectCookies`. Profile access and decryption depend on OS/browser support. Attaching with `port` is Chromium-only and preserves that browser on close. Owned resources are removed; caller-owned directories are preserved.

Artifacts live under `.swiftbrowse/`, with authenticated daemon commands and bounded logs. Old generated outputs are cleaned after seven days; saved state is preserved. Windows permissions use inherited ACLs. Private-host URL checking does not resolve DNS or inspect every network request.

## Development

Run `npm ci`, `npm run typecheck`, `npm run build:types`, `npm test`, `npm run check:lockfile`, and `npm pack`. Types are generated from JSDoc during prepack. Integration tests use local fixtures; public-site tests require `SWIFTBROWSE_LIVE_TESTS=1`. Missing Firefox is skipped.

BareBrowse history through v0.31.1 is preserved; `node scripts/upstream-sync.mjs status|merge` tracks upstream. Keep LICENSE, NOTICE, and LICENSE-MIT in redistributions.
