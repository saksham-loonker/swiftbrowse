// SPDX-License-Identifier: Apache-2.0
// Modified for SwiftBrowse; includes BareBrowse code. Attribution and changes: NOTICE.
/**
 * auth.js — Cookie extraction from browser profiles + CDP injection.
 *
 * Extracts cookies from Chromium/Firefox SQLite databases,
 * decrypts Chromium cookies via OS keyring or DPAPI,
 * and injects them into a CDP session via Network.setCookie.
 *
 * Platforms: Windows (DPAPI), macOS (Keychain), Linux (KWallet/libsecret).
 * Requires Node >= 22 (node:sqlite built-in).
 */

import { DatabaseSync } from 'node:sqlite';
import { pbkdf2Sync, createDecipheriv } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';

// --- Resolve platform-specific base paths ---

const HOME         = homedir();
const LOCALAPPDATA = process.env.LOCALAPPDATA || join(HOME, 'AppData', 'Local');
const APPDATA      = process.env.APPDATA      || join(HOME, 'AppData', 'Roaming');

// --- Browser cookie database paths ---

/**
 * Platform-aware Chromium cookie paths.
 * Key: browser name, Value: path to Cookies SQLite file.
 */
const CHROMIUM_PATHS = IS_WIN ? {
  chrome:   join(LOCALAPPDATA, 'Google', 'Chrome', 'User Data', 'Default', 'Cookies'),
  chromium: join(LOCALAPPDATA, 'Chromium', 'User Data', 'Default', 'Cookies'),
  brave:    join(LOCALAPPDATA, 'BraveSoftware', 'Brave-Browser', 'User Data', 'Default', 'Cookies'),
  edge:     join(LOCALAPPDATA, 'Microsoft', 'Edge', 'User Data', 'Default', 'Cookies'),
  vivaldi:  join(LOCALAPPDATA, 'Vivaldi', 'User Data', 'Default', 'Cookies'),
} : IS_MAC ? {
  chrome:   join(HOME, 'Library', 'Application Support', 'Google', 'Chrome', 'Default', 'Cookies'),
  chromium: join(HOME, 'Library', 'Application Support', 'Chromium', 'Default', 'Cookies'),
  brave:    join(HOME, 'Library', 'Application Support', 'BraveSoftware', 'Brave-Browser', 'Default', 'Cookies'),
  edge:     join(HOME, 'Library', 'Application Support', 'Microsoft Edge', 'Default', 'Cookies'),
  vivaldi:  join(HOME, 'Library', 'Application Support', 'Vivaldi', 'Default', 'Cookies'),
} : {
  // Linux
  chromium: join(HOME, '.config', 'chromium', 'Default', 'Cookies'),
  chrome:   join(HOME, '.config', 'google-chrome', 'Default', 'Cookies'),
  brave:    join(HOME, '.config', 'BraveSoftware', 'Brave-Browser', 'Default', 'Cookies'),
  edge:     join(HOME, '.config', 'microsoft-edge', 'Default', 'Cookies'),
  vivaldi:  join(HOME, '.config', 'vivaldi', 'Default', 'Cookies'),
};

/**
 * Find the first available Chromium cookie database, preferring the newer
 * `Network/Cookies` location (Chrome >= 96).
 * @returns {{ path: string, browser: string } | null}
 */
export function findChromiumCookieDb() {
  for (const browser of Object.keys(CHROMIUM_PATHS)) {
    const source = chromiumCookieSource(browser);
    if (source && existsSync(source)) return { path: source, browser };
  }
  return null;
}

/**
 * Find Firefox default profile cookies.
 * @returns {string | null} Path to cookies.sqlite
 */
export function findFirefoxCookieDb() {
  const bases = IS_WIN
    ? [join(APPDATA, 'Mozilla', 'Firefox', 'Profiles')]
    : IS_MAC
      ? [join(HOME, 'Library', 'Application Support', 'Firefox', 'Profiles')]
      : [join(HOME, '.mozilla', 'firefox')];

  for (const base of bases) {
    try {
      for (const entry of readdirSync(base)) {
        if (entry.endsWith('.default-release') || entry.endsWith('.default')) {
          const p = join(base, entry, 'cookies.sqlite');
          if (existsSync(p)) return p;
        }
      }
    } catch { /* not installed */ }
  }
  return null;
}

// --- Chromium cookie decryption ---

/** Run a helper without a shell; returns trimmed stdout. */
function run(file, args) {
  return execFileSync(file, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).trim();
}

/**
 * Open a cookie database read-only without taking its lock. `immutable=1`
 * reads a live browser's database (WAL-locked while the browser runs) without
 * waiting on or disturbing it. Falls back to a plain open where the SQLite
 * build lacks URI filenames.
 * @param {string} dbPath
 */
function openCookieDb(dbPath) {
  try {
    return new DatabaseSync(`${pathToFileURL(dbPath).href}?immutable=1`, { readOnly: true });
  } catch {
    return new DatabaseSync(dbPath, { readOnly: true });
  }
}

// ============================================================
// Windows — DPAPI-wrapped AES-256-GCM key stored in Local State
// ============================================================

/**
 * Read the encrypted AES key from a Chromium browser's Local State file on
 * Windows and unwrap it with DPAPI (CryptUnprotectData) through PowerShell.
 * @param {string} browser - 'chrome' | 'chromium' | 'brave' | 'edge' | 'vivaldi'
 * @returns {Buffer} 32-byte AES-256 key
 */
function getWindowsChromeKey(browser) {
  const stateFiles = {
    chrome:   join(LOCALAPPDATA, 'Google', 'Chrome', 'User Data', 'Local State'),
    chromium: join(LOCALAPPDATA, 'Chromium', 'User Data', 'Local State'),
    brave:    join(LOCALAPPDATA, 'BraveSoftware', 'Brave-Browser', 'User Data', 'Local State'),
    edge:     join(LOCALAPPDATA, 'Microsoft', 'Edge', 'User Data', 'Local State'),
    vivaldi:  join(LOCALAPPDATA, 'Vivaldi', 'User Data', 'Local State'),
  };
  const stateFile = stateFiles[browser];
  if (!stateFile || !existsSync(stateFile)) throw new Error(`Local State not found for browser "${browser}"`);
  const encryptedKeyB64 = JSON.parse(readFileSync(stateFile, 'utf8'))?.os_crypt?.encrypted_key;
  if (!encryptedKeyB64) throw new Error('No os_crypt.encrypted_key in Local State');
  // Strip the 5-byte "DPAPI" prefix. The key is base64, so it is safe inside the script.
  const b64 = Buffer.from(encryptedKeyB64, 'base64').subarray(5).toString('base64');
  const script = 'Add-Type -AssemblyName System.Security; '
    + `[Convert]::ToBase64String([System.Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String('${b64}'), $null, 'CurrentUser'))`;
  return Buffer.from(run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]), 'base64');
}

/**
 * Decrypt a Windows Chromium v10/v11 AES-256-GCM cookie:
 * prefix + 12-byte nonce + ciphertext + 16-byte auth tag. Application-bound
 * (v20) cookies cannot be decrypted outside the browser and throw.
 * @param {Uint8Array} encrypted
 * @param {Buffer} aesKey - 32-byte key from DPAPI
 * @returns {string}
 */
export function decryptWindowsCookie(encrypted, aesKey) {
  const buf = Buffer.from(encrypted);
  if (buf.length === 0) return '';
  const prefix = buf.subarray(0, 3).toString('ascii');
  if (prefix !== 'v10' && prefix !== 'v11') {
    throw new Error('Unsupported Windows cookie encryption; attach to a logged-in browser instead');
  }
  const decipher = createDecipheriv('aes-256-gcm', aesKey, buf.subarray(3, 15));
  decipher.setAuthTag(buf.subarray(buf.length - 16));
  return Buffer.concat([decipher.update(buf.subarray(15, buf.length - 16)), decipher.final()]).toString('utf8');
}

// ============================================================
// macOS — Keychain + AES-128-CBC (1003 PBKDF2 iterations)
// ============================================================

/**
 * Get a Chromium browser's cookie password from the macOS Keychain.
 * @param {string} browser
 * @returns {string}
 */
function getMacChromePassword(browser) {
  const serviceNames = {
    chrome:   'Chrome Safe Storage',
    chromium: 'Chromium Safe Storage',
    brave:    'Brave Safe Storage',
    edge:     'Microsoft Edge Safe Storage',
    vivaldi:  'Vivaldi Safe Storage',
  };
  try {
    return run('security', ['find-generic-password', '-w', '-s', serviceNames[browser] || 'Chrome Safe Storage']);
  } catch {
    return 'peanuts'; // Chromium's fallback when the keychain entry is absent
  }
}

// ============================================================
// Linux — KWallet / libsecret + AES-128-CBC (1 PBKDF2 iteration)
// ============================================================

/**
 * kwallet-query output -> Chromium keyring password. Chromium feeds the stored
 * string to PBKDF2 as-is (it is not base64 to decode).
 * @param {string} stdout
 * @returns {string}
 */
export function kwalletPassword(stdout) {
  return stdout.trim();
}

/**
 * Get the Chromium cookie password from the Linux keyring: KWallet (KDE),
 * then GNOME keyring / libsecret, then Chromium's built-in fallback.
 * @returns {string}
 */
function getLinuxChromePassword() {
  try {
    const pw = kwalletPassword(run('kwallet-query', ['-r', 'Chromium Safe Storage', '-f', 'Chromium Keys', 'kdewallet']));
    if (pw) return pw;
  } catch { /* not KDE or no entry */ }
  try {
    const pw = run('secret-tool', ['lookup', 'application', 'chrome']);
    if (pw) return pw;
  } catch { /* not GNOME */ }
  return 'peanuts';
}

/**
 * Derive the AES-128 key from a Chromium keyring password with PBKDF2-SHA1.
 * @param {string} password
 * @param {number} [iterations] - 1 on Linux, 1003 on macOS
 * @returns {Buffer}
 */
export function deriveKey(password, iterations = IS_MAC ? 1003 : 1) {
  return pbkdf2Sync(password, 'saltysalt', iterations, 16, 'sha1');
}

/**
 * Decrypt a Chromium v10/v11 AES-128-CBC cookie value (Linux/macOS).
 * @param {Uint8Array} encrypted
 * @param {Buffer} aesKey - 16-byte key
 * @returns {string}
 */
export function decryptCookie(encrypted, aesKey) {
  const buf = Buffer.from(encrypted);
  if (buf.length === 0) return '';
  const prefix = buf.subarray(0, 3).toString('ascii');
  if (prefix !== 'v10' && prefix !== 'v11') return buf.toString('utf8'); // not encrypted
  const decipher = createDecipheriv('aes-128-cbc', aesKey, Buffer.alloc(16, ' '));
  return Buffer.concat([decipher.update(buf.subarray(3)), decipher.final()]).toString('utf8');
}

/**
 * Build the cookie decryptor for this platform, resolving keys at most once.
 * Key lookup is lazy: a database holding only plaintext cookies never touches
 * the keyring (no Keychain prompt, no PowerShell).
 * @param {string} browser
 * @returns {(enc: Buffer) => string}
 */
function chromiumDecryptor(browser) {
  let key;
  return (enc) => {
    if (IS_WIN) {
      key ??= getWindowsChromeKey(browser);
      return decryptWindowsCookie(enc, key);
    }
    key ??= deriveKey(IS_MAC ? getMacChromePassword(browser) : getLinuxChromePassword());
    return decryptCookie(enc, key);
  };
}

// --- Extractors ---

const SAMESITE = { 0: 'None', 1: 'Lax', 2: 'Strict' };

/**
 * Extract cookies from a Chromium-based browser's database, decrypting values
 * with the current platform's scheme. Partitioned (CHIPS) rows are skipped.
 * @param {string} dbPath - Path to the Cookies SQLite database
 * @param {string} [domain] - Coarse host filter (SQL LIKE)
 * @param {string} [browser='chrome'] - Browser name, selects the key source
 * @returns {Array<object>} Cookies in CDP Network.setCookie format
 */
export function extractChromiumCookies(dbPath, domain, browser = 'chrome') {
  const db = openCookieDb(dbPath);
  let rows;
  try {
    let sql = `SELECT host_key, name, value, encrypted_value, path,
      CAST(expires_utc AS TEXT) AS expires_utc, is_secure, is_httponly, samesite
      FROM cookies`;
    const where = [];
    const params = [];
    // A non-empty top_frame_site_key marks a cookie scoped to a top-level site;
    // it can share name+domain+path with the real one. Older schemas lack it.
    if (db.prepare('PRAGMA table_info(cookies)').all().some((c) => c.name === 'top_frame_site_key')) {
      where.push(`top_frame_site_key = ''`);
    }
    if (domain) { where.push('host_key LIKE ?'); params.push(`%${domain}%`); }
    if (where.length) sql += ` WHERE ${where.join(' AND ')}`;
    rows = db.prepare(sql).all(...params);
  } finally {
    db.close();
  }

  const decrypt = chromiumDecryptor(browser);
  const CHROME_EPOCH = 11644473600000000n; // microseconds 1601-01-01 → 1970-01-01
  const MAX_EXPIRES = 32503680000000000n;  // ~year 3000
  return rows.map((row) => {
    const enc = row.encrypted_value instanceof Uint8Array ? Buffer.from(row.encrypted_value) : Buffer.alloc(0);
    let value = row.value || '';
    if (enc.length > 0) {
      try { value = decrypt(enc); } catch { /* undecryptable: keep plaintext column */ }
    }
    let expires = -1;
    try {
      const expiresUtc = row.expires_utc ? BigInt(String(row.expires_utc)) : 0n;
      if (expiresUtc > 0n && expiresUtc < MAX_EXPIRES) expires = Number((expiresUtc - CHROME_EPOCH) / 1000000n);
    } catch { /* malformed: session cookie */ }
    return {
      name: row.name,
      value,
      domain: row.host_key,
      path: row.path,
      expires,
      secure: row.is_secure === 1,
      httpOnly: row.is_httponly === 1,
      sameSite: SAMESITE[row.samesite] || 'Lax',
    };
  }).filter((c) => c.value);
}

/**
 * Extract cookies from Firefox (values are not encrypted). Partitioned (CHIPS)
 * cookies are skipped; only top-level cookies are injected.
 * @param {string} dbPath - Path to cookies.sqlite
 * @param {string} [domain] - Coarse host filter (SQL LIKE)
 * @returns {Array<object>} Cookies in CDP Network.setCookie format
 */
export function extractFirefoxCookies(dbPath, domain) {
  const db = openCookieDb(dbPath);
  let rows;
  try {
    let sql = 'SELECT host, name, value, path, expiry, isSecure, isHttpOnly, sameSite FROM moz_cookies';
    const where = [];
    const params = [];
    if (db.prepare('PRAGMA table_info(moz_cookies)').all().some((c) => c.name === 'originAttributes')) {
      where.push(`originAttributes NOT LIKE '%partitionKey=%'`);
    }
    if (domain) { where.push('host LIKE ?'); params.push(`%${domain}%`); }
    if (where.length) sql += ` WHERE ${where.join(' AND ')}`;
    rows = db.prepare(sql).all(...params);
  } finally {
    db.close();
  }
  return rows.map((row) => ({
    name: row.name,
    value: row.value,
    domain: row.host,
    path: row.path,
    expires: row.expiry || -1,
    secure: row.isSecure === 1,
    httpOnly: row.isHttpOnly === 1,
    sameSite: SAMESITE[row.sameSite] || 'Lax',
  })).filter((c) => c.value);
}

// --- Public API ---

/**
 * Extract cookies from the user's browser, auto-detecting which browser to use.
 * @param {object} [opts]
 * @param {string} [opts.browser] - 'chromium', 'chrome', 'brave', 'edge', 'vivaldi', 'firefox', or 'auto'
 * @param {string} [opts.domain] - Filter by domain
 * @returns {Array<object>} Cookies in CDP-compatible format
 */
export function extractCookies(opts = {}) {
  const browser = opts.browser || 'auto';
  const domain = opts.domain;

  if (browser === 'firefox') {
    const db = findFirefoxCookieDb();
    if (!db) throw new Error('Firefox cookie database not found');
    return extractFirefoxCookies(db, domain);
  }

  if (browser !== 'auto') {
    const source = chromiumCookieSource(browser);
    if (!source) throw new Error(`Unknown browser: "${browser}"`);
    if (!existsSync(source)) throw new Error(`${browser} cookie database not found at ${source}`);
    return extractChromiumCookies(source, domain, browser);
  }

  // Auto: every readable browser, merged (Firefox last, so it wins ties).
  // One locked or undecryptable browser must not hide the others.
  const lists = [];
  for (const name of Object.keys(CHROMIUM_PATHS)) {
    const source = chromiumCookieSource(name);
    if (!source || !existsSync(source)) continue;
    try { lists.push(extractChromiumCookies(source, domain, name)); } catch { /* skip */ }
  }
  const firefox = findFirefoxCookieDb();
  if (firefox) {
    try { lists.push(extractFirefoxCookies(firefox, domain)); } catch { /* skip */ }
  }
  if (lists.length === 0) throw new Error('No browser cookie database found');
  return mergeCookies(lists);
}

/**
 * The cookie database for a Chromium browser, preferring the newer
 * `Network/Cookies` location (Chrome >= 96) over `Default/Cookies`.
 * @param {string} browser
 * @returns {string | null}
 */
function chromiumCookieSource(browser) {
  const path = CHROMIUM_PATHS[browser];
  if (!path) return null;
  const networkPath = join(path, '..', 'Network', 'Cookies');
  return existsSync(networkPath) ? networkPath : path;
}

/**
 * Merge cookie lists; a later list wins on an identical cookie. Identity is
 * name + domain + path (RFC 6265): the same name on two paths are two cookies.
 * @param {Array<Array<object>>} lists
 * @returns {Array<object>}
 */
export function mergeCookies(lists) {
  const all = new Map();
  for (const list of lists) {
    for (const c of list) all.set(`${c.name}@${c.domain}${c.path}`, c);
  }
  return [...all.values()];
}

/**
 * Inject cookies into a CDP session via Network.setCookies (single batched call).
 * @param {object} session - CDP session handle (from cdp.session())
 * @param {Array<object>} cookies - Cookies from extractCookies()
 */
export async function injectCookies(session, cookies) {
  if (!cookies || cookies.length === 0) return;
  await session.send('Network.setCookies', {
    cookies: cookies.map((cookie) => ({
      name: cookie.name,
      value: cookie.value,
      domain: cookie.domain,
      path: cookie.path,
      secure: cookie.secure,
      httpOnly: cookie.httpOnly,
      sameSite: cookie.sameSite,
      expires: cookie.expires > 0 ? cookie.expires : undefined,
    })),
  });
}

/**
 * RFC 6265 domain-match: does `host` belong to a cookie declared for
 * `cookieDomain`? Leading dot on the cookie domain is ignored (host-only
 * vs domain cookies are matched the same here, intentionally — we want
 * parent-domain cookies like .google.com to apply to mail.google.com).
 * @param {string} host - target hostname (e.g. 'mail.google.com')
 * @param {string} cookieDomain - cookie's host_key (e.g. '.google.com')
 * @returns {boolean}
 */
export function cookieDomainMatch(host, cookieDomain) {
  const h = String(host).toLowerCase();
  const d = String(cookieDomain).toLowerCase().replace(/^\./, '');
  if (!d) return false;
  return h === d || h.endsWith('.' + d);
}

/**
 * Select the user's cookies that are in-scope for `url`. Shared by BOTH engines
 * (CDP `authenticate` and Firefox/BiDi `injectCookies`) so they can't drift on
 * scoping — a divergence here re-opens loading the entire cookie jar into an
 * agent session. Returns the filtered cookie array; never injects.
 *
 * Coarse SQL pre-filter strips to a registrable-ish domain so the LIKE query
 * returns a superset (incl. parent-domain cookies). slice(-2) is a cheap
 * heuristic — it over-selects for multi-part eTLDs (co.uk) and as a substring
 * match, so the precise RFC-6265 domain-match is what actually decides which
 * cookies pass. Without it, browsing apple.com would match apple.com.evil.org
 * and every *.co.uk site (verified).
 * @param {string} url - URL whose host the cookies must match
 * @param {object} [opts] - passed to extractCookies (e.g. { browser })
 * @returns {Array<object>} cookies whose domain matches the URL host
 */
export function scopedCookiesForUrl(url, opts = {}) {
  const fullHost = new URL(url).hostname.toLowerCase();
  const noWww = fullHost.replace(/^www\./, '');
  const parts = noWww.split('.');
  const coarseDomain = parts.length > 2 ? parts.slice(-2).join('.') : noWww;
  const candidates = extractCookies({ ...opts, domain: coarseDomain });
  return candidates.filter((c) => cookieDomainMatch(fullHost, c.domain));
}

/**
 * Extract cookies for a URL and inject them into a CDP session.
 * Convenience function combining scopedCookiesForUrl + injectCookies.
 * @param {object} session - CDP session handle
 * @param {string} url - URL to extract cookies for
 * @param {object} [opts] - Options passed to extractCookies
 */
export async function authenticate(session, url, opts = {}) {
  const cookies = scopedCookiesForUrl(url, opts);
  if (cookies.length > 0) {
    await injectCookies(session, cookies);
  }
  return cookies.length;
}
