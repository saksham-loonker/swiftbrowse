---
name: swiftbrowse
description: Browser automation using the user's real browser with real cookies. Handles consent walls, login sessions, and bot detection automatically.
allowed-tools: Bash(swiftbrowse:*)
---

# swiftbrowse CLI — Browser Automation for Agents

Browse any URL using the user's real browser with real cookies. Returns pruned ARIA snapshots (40-90% smaller than raw) with `[ref=N]` markers for interaction. Handles cookie consent, login sessions, JS dialogs, and bot detection automatically.

## Quick Start

```bash
swiftbrowse open https://example.com    # Start session + navigate
swiftbrowse snapshot                    # Get ARIA snapshot → .swiftbrowse/page-*.yml
swiftbrowse click 8                     # Click element with ref=8
swiftbrowse snapshot                    # See result
swiftbrowse close                       # End session
```

All output files go to `.swiftbrowse/` in the current directory. Read them with the Read tool when needed. Output files older than 7 days are removed automatically at `open`; saved state files (`state-*.json`) are kept.

## Commands

### Reading and extraction

| Command | Result |
| --- | --- |
| `swiftbrowse readable` | Main article text |
| `swiftbrowse text --max-chars=12000` | Plain main-content text |
| `swiftbrowse extract '.price' --all` | Text from matching elements |
| `swiftbrowse extract 'a.next' --attr=href` | Property or attribute value |
| `swiftbrowse links` | Link URLs and labels |
| `swiftbrowse table '#results'` | Headers and rows |
| `swiftbrowse scrape schema.json` | Structured JSON from a declarative schema, one round trip (see below) |
| `swiftbrowse screenshot --selector=h1` | Cropped screenshot; missing selectors throw |
| `swiftbrowse browse-batch --file=urls.txt --incognito` | Batch; nonzero exit on failure |

Choose `--engine=firefox` independently of `--browser`, which selects the cookie
source. Headed mode launches a browser; `--port` attaches to an existing Chromium
and preserves it on close. Use `--incognito` to skip authentication injection.

### Session Lifecycle

| Command | Description |
|---------|-------------|
| `swiftbrowse open [url] [flags]` | Start browser session. Optionally navigate to URL. |
| `swiftbrowse close` | Close session and kill browser. |
| `swiftbrowse status` | Check if session is running. |

**Open flags:**
- `--mode=headless|headed|hybrid` — Browser mode (default: headless)
- `--no-cookies` — Skip cookie injection
- `--browser=firefox|chromium` — Cookie source
- `--prune-mode=act|read|data` — Default pruning mode
- `--timeout=N` — Navigation timeout in ms
- `--proxy=URL` — HTTP/SOCKS proxy server
- `--viewport=WxH` — Viewport size (e.g. 1280x720)
- `--storage-state=FILE` — Load cookies/localStorage from JSON file
- `--block-private-network` — SSRF guard: refuse loopback / RFC-1918 / link-local / cloud-metadata hosts (v0.11.0)
- `--upload-dir=DIR` — Sandbox uploads to DIR; reject files outside it (v0.11.0)
- `--allow-hosts=a.com,*.b.org` — Site lock: top-level navigation only to these hosts (`*.host` = subdomains); others fail with `NAV_BLOCKED`. Subresources and iframes are not locked. Also on `browse`.

> Security (v0.11.0): `file:`/`chrome:`/etc. navigation is blocked by default, and the daemon requires a per-session token (handled transparently by the CLI). Snapshots and saved state are written owner-only (`0600`).

### Navigation

| Command | Output |
|---------|--------|
| `swiftbrowse goto <url>` | Navigates, waits for load, dismisses consent. Prints "ok", or "ok (HTTP 404)" for a non-2xx page (the next snapshot starts with an `[HTTP 404 …]` warning). Unreachable host: error. |
| `swiftbrowse back` | Go back in browser history. |
| `swiftbrowse forward` | Go forward in browser history. |
| `swiftbrowse snapshot` | ARIA snapshot → `.swiftbrowse/page-<timestamp>.yml` |
| `swiftbrowse snapshot --mode=read` | Read mode: keeps all text (for content extraction) |
| `swiftbrowse snapshot --mode=data` | Data mode: one line per record (table rows with headers, repeated items grouped). For data pages, not articles. Main content only; use `act` for menus and page controls. |
| `swiftbrowse snapshot --links` | Add each link's absolute URL after its name: `link "title" <https://…> [ref=N]` (combine with `--mode`; also on `browse <url> --links`). `javascript:` and same-page `#` links get none. |
| `swiftbrowse snapshot --map` | Outline of the page's big boxes (lists, tables, main, …), each with a ref and a size. Cheap (1-2% of the page): use it on big pages, then zoom. A grid of alike cards (products, listings, videos) shows as `group ×18 (6.3k chars) [ref=N]`: zoom it with `--within=<that ref>`. |
| `swiftbrowse snapshot --within=<box>` | Only that box, as if it were the page. `<box>` = a ref from the map, a role (`table`), `role "name"` (`--within='list "Issues"'`), or an unnamed box by its heading (`--within='list after "Other flights"'`). Repeat the flag for several boxes (page order). Combine with `--mode` / `--links`. Several matches: the map comes back with the matches marked; none: error. |
| `swiftbrowse snapshot --no-settle` | The first snapshot after a `goto` waits once for the network to go quiet (up to 3s) so late-loading content is in it; this skips the wait. |
| `swiftbrowse snapshot --diff` | Only what changed since the last snapshot with the same options: `+`/`-` lines under an `@@ under: <ancestor>` header. Use after click/type to see the effect cheaply. Falls back to the full snapshot after navigation. |
| `swiftbrowse snapshot --full` | A snapshot over `--max-chars` (default 30000) is saved in full and the map is printed after the path; `--full` prints the path alone. |
| `swiftbrowse readable` | Clean article text → `.swiftbrowse/article-<timestamp>.txt`. For reading/summarising articles (news, blogs, docs); falls back to snapshot on non-articles. |
| `swiftbrowse screenshot` | Screenshot → `.swiftbrowse/screenshot-<timestamp>.png` |
| `swiftbrowse pdf [--landscape]` | PDF export → `.swiftbrowse/page-<timestamp>.pdf` |

### Interaction

| Command | Description |
|---------|-------------|
| `swiftbrowse click <ref>` | Click element (scrolls into view first) |
| `swiftbrowse type <ref> <text>` | Type text into element |
| `swiftbrowse fill <ref> <text>` | Clear existing content + type new text |
| `swiftbrowse press <key>` | Press key: Enter, Tab, Escape, Backspace, Delete, arrows, Space |
| `swiftbrowse scroll <deltaY>` | Scroll page (positive=down, negative=up) |
| `swiftbrowse hover <ref>` | Hover over element (triggers tooltips) |
| `swiftbrowse hold <ref> [ms]` | Press and hold (default 10000, max 30000), for "Press & Hold" bot challenges |
| `swiftbrowse select <ref> <value>` | Select dropdown option |
| `swiftbrowse drag <fromRef> <toRef>` | Drag element to another element |
| `swiftbrowse upload <ref> <files..>` | Upload file(s) to a file input element |

### Tabs

| Command | Description |
|---------|-------------|
| `swiftbrowse tabs` | List open tabs (index, url, title) |
| `swiftbrowse tab <index>` | Switch to tab by index |

### Debugging

| Command | Output |
|---------|--------|
| `swiftbrowse eval <expression>` | Evaluate JS in page, print result |
| `swiftbrowse wait-idle` | Wait for network idle (no requests for 500ms) |
| `swiftbrowse wait-for [opts]` | Wait for content to appear on page |
| `swiftbrowse console-logs` | Console logs → `.swiftbrowse/console-<timestamp>.json` |
| `swiftbrowse network-log` | Network log → `.swiftbrowse/network-<timestamp>.json` |
| `swiftbrowse network-log --failed` | Only failed/4xx/5xx requests |
| `swiftbrowse dialog-log` | JS dialog log → `.swiftbrowse/dialogs-<timestamp>.json` |
| `swiftbrowse save-state` | Cookies + localStorage → `.swiftbrowse/state-<timestamp>.json` |
| `swiftbrowse switch-engine <chromium\|firefox>` | Swap the session's browser engine in place; page, tabs and refs are lost, so `goto` again |

**wait-for flags:**
- `--text=STRING` — Wait for text to appear in page body
- `--selector=CSS` — Wait for CSS selector to match
- `--timeout=N` — Max wait time in ms (default: 30000)

## Snapshot Format

The snapshot is a YAML-like ARIA tree. Each line is one node:

```
# https://example.com/
# 379 chars → 45 chars (88% pruned)
- heading "Example Domain" [level=1] [ref=3]
```

- `[ref=N]` — Use this number with click, type, fill, hover, select, drag, upload
- Refs change on every snapshot — always take a fresh snapshot before interacting
- **act mode** (default): interactive elements + labels — for clicking, typing, navigating
- **read mode**: all text content — for reading articles, extracting data

### Scrape schemas

Each key maps to a field: `"h1"` (text), `"a.next @href"` (attribute or property),
`".tag []"` (every match), or an object `{ selector, attr, all, type, pattern, default, fields }`
where `type` is `string|number|integer|boolean|url|html`, `pattern` is a regex (first group wins)
and `fields` is a nested schema read from each match:

```sh
swiftbrowse scrape '{"title":"h1","items":{"selector":"li.product","all":true,"fields":{"name":".name","price":{"selector":".price","type":"number"},"url":{"selector":"a","attr":"href","type":"url"}}}}'
```

### Flows: record once, replay without an agent

| Command | Description |
|---------|-------------|
| `swiftbrowse record start` | Record actions. Elements are stored by role + name, not ref; secret fields (password, PIN, card…) become `{{placeholders}}` |
| `swiftbrowse record stop [--out=login.json]` | Save the flow (default `.swiftbrowse/flow-<timestamp>.json`, never auto-cleaned) |
| `swiftbrowse replay login.json --var=password=…` | Replay in the open session, or in its own browser when none is open (cron-friendly). Re-finds every element before each step and names the closest matches if one is gone. `--heal` saves renamed elements back into the file |

### Watch pages for changes

| Command | Description |
|---------|-------------|
| `swiftbrowse watch <url> --once` | Check once against the stored baseline; prints JSON with `changed` and `changes` (`path`, `kind`, `before`, `after`). Runs its own browser |
| `swiftbrowse watch <url> --schema=s.json --key=url` | Compare typed fields; list records matched by `url`, so reordering is not a change. `--ignore=items[].updatedAt` skips noisy fields |
| `swiftbrowse watch <url> --every=10m [--webhook=URL]` | Keep checking; one JSON line per check, changes POSTed to the webhook |
| `swiftbrowse watch <url> --once --exit-code` | For cron/CI: exit 1 when the page changed |

## Workflow Pattern

1. `swiftbrowse open <url>` — start session
2. `swiftbrowse snapshot` — observe page (read the .yml file)
3. Decide action based on snapshot content
4. `swiftbrowse click/type/fill/press/scroll/drag/upload <ref>` — act
5. `swiftbrowse snapshot --diff` — observe just what changed (refs stay the same until a navigation)
6. Repeat 3-5 until goal achieved
7. `swiftbrowse close` — clean up

## Tips

- **Always snapshot before interacting** — refs hold for the current page and reset on navigation
- **Use `snapshot --diff` after an action** — a few lines instead of the whole page
- **Use `scrape` for structured data** — one call instead of many `extract`s
- **Record repetitive tasks** with `record start`/`record stop`, then `replay` them without an agent
- **Use `watch` to monitor a page** instead of re-reading it yourself; give it a schema and `--key` for record lists
- **Use `fill` instead of `type`** when replacing existing text in input fields
- **On a big page, `snapshot --map` then `snapshot --within=<ref or name>`** instead of reading the whole file; refs in `--within` come from the last snapshot
- **Use `--mode=read`** for snapshot when you need to extract article content or data
- **Use `back`/`forward`** to navigate browser history instead of re-entering URLs
- **Use `upload`** for file inputs — pass absolute paths to the files
- **Use `wait-for`** when content loads asynchronously — more reliable than `wait-idle`
- **Check `dialog-log`** if JS alerts/confirms were auto-dismissed during your session
- **Use `save-state`** to persist cookies/localStorage for later sessions via `--storage-state`
- **Check `console-logs`** when page behavior seems wrong — JS errors show up there
- **Check `network-log --failed`** to debug missing content or broken API calls
- **Use `eval`** as an escape hatch when ARIA tree doesn't show what you need
- **One session per project** — `.swiftbrowse/` is project-scoped
- For bot-detected sites, use `--mode=headed` (requires browser with `--remote-debugging-port=9222`)
