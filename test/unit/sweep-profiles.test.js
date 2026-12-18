/** sweepStaleProfiles() removes only dead-owner swiftbrowse-<pid>-<ms> dirs. Uses a temp dir, never /tmp. */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, existsSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir, hostname } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { sweepStaleProfiles } from '../../src/chromium.js';

// Browser locks are symlinks only on POSIX (Windows uses a lockfile, and symlinks need privileges).
const noSymlinks = process.platform === 'win32' && 'browser locks are not symlinks on Windows';

describe('sweepStaleProfiles', () => {
  it('removes dead-owner dirs only', () => {
    const root = mkdtempSync(join(tmpdir(), 'bb-sweep-'));
    try {
      const dead = spawnSync(process.execPath, ['-e', '']).pid; // exited, so dead
      const mk = (n) => { mkdirSync(join(root, n)); return join(root, n); };
      const deadDir = mk(`swiftbrowse-${dead}-1`);
      const liveDir = mk(`swiftbrowse-${process.ppid}-1`);
      const selfDir = mk(`swiftbrowse-${process.pid}-1`);
      const dl = mk(`swiftbrowse-dl-${dead}`);
      const ff = mk(`swiftbrowse-ff-${dead}`);
      const ffDead = mk(`swiftbrowse-ff-${dead}-aB3dE9`);
      const ffLive = mk(`swiftbrowse-ff-${process.ppid}-aB3dE9`);
      const ffSelf = mk(`swiftbrowse-ff-${process.pid}-aB3dE9`);
      const ffDl = mk(`swiftbrowse-ff-dl-aB3dE9`);
      const dlDead = mk(`swiftbrowse-dl-${dead}-aB3dE9`);
      const ffDlDead = mk(`swiftbrowse-ff-dl-${dead}-aB3dE9`);
      const dlLive = mk(`swiftbrowse-dl-${process.ppid}-aB3dE9`);
      const ffDlLive = mk(`swiftbrowse-ff-dl-${process.ppid}-aB3dE9`);
      const dlSelf = mk(`swiftbrowse-dl-${process.pid}-aB3dE9`);
      const ffDlSelf = mk(`swiftbrowse-ff-dl-${process.pid}-aB3dE9`);
      const dlOld = mk(`swiftbrowse-dl-aB3dE9`);
      const ffOdd = mk(`swiftbrowse-ff-${dead}-x`);
      const odd = mk(`swiftbrowse-${dead}-1-x`);
      sweepStaleProfiles(root);
      assert.ok(!existsSync(deadDir), 'dead owner dir removed');
      for (const d of [ffDead, dlDead, ffDlDead]) assert.ok(!existsSync(d), d + ' removed');
      for (const d of [liveDir, selfDir, dl, ff, odd, ffLive, ffSelf, ffDl, ffOdd, dlLive, ffDlLive, dlSelf, ffDlSelf, dlOld]) assert.ok(existsSync(d), d);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('with no argument also sweeps tmpdir() when TMPDIR differs from /tmp', () => {
    const root = mkdtempSync(join(tmpdir(), 'bb-sweep-'));
    try {
      const dead = spawnSync(process.execPath, ['-e', '']).pid;
      const dl = join(root, `swiftbrowse-dl-${dead}-aB3dE9`);
      mkdirSync(dl);
      // Child sees TMPDIR=root, so its no-arg sweep must reach it (it also sweeps /tmp).
      spawnSync(process.execPath, ['--input-type=module', '-e',
        "import { sweepStaleProfiles } from './src/chromium.js'; sweepStaleProfiles();"],
        { env: { ...process.env, TMPDIR: root, TEMP: root, TMP: root }, cwd: new URL('../..', import.meta.url) });
      assert.ok(!existsSync(dl), 'dead-owner dir in TMPDIR removed');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('keeps a dead-owner profile whose browser lock is still live or foreign', { skip: noSymlinks }, () => {
    const root = mkdtempSync(join(tmpdir(), 'bb-sweep-'));
    try {
      const dead = spawnSync(process.execPath, ['-e', '']).pid;
      const alive = process.ppid;
      const mk = (n, file, target) => {
        mkdirSync(join(root, n));
        if (file) symlinkSync(target, join(root, n, file));
        return join(root, n);
      };
      const host = hostname();
      const cLive = mk(`swiftbrowse-${dead}-1`, 'SingletonLock', `${host}-${alive}`);
      const cDead = mk(`swiftbrowse-${dead}-2`, 'SingletonLock', `${host}-${dead}`);
      const cForeign = mk(`swiftbrowse-${dead}-3`, 'SingletonLock', `otherhost-${dead}`);
      const cNone = mk(`swiftbrowse-${dead}-4`);
      const fLive = mk(`swiftbrowse-ff-${dead}-aB3dE9`, 'lock', `10.0.0.1:+${alive}`);
      const fDead = mk(`swiftbrowse-ff-${dead}-aB3dE8`, 'lock', `10.0.0.1:+${dead}`);
      sweepStaleProfiles(root);
      for (const d of [cLive, cForeign, fLive]) assert.ok(existsSync(d), d + ' kept');
      for (const d of [cDead, cNone, fDead]) assert.ok(!existsSync(d), d + ' removed');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('parses a hyphenated hostname by splitting the lock at the last "-"', { skip: noSymlinks }, () => {
    const root = mkdtempSync(join(tmpdir(), 'bb-sweep-'));
    try {
      const dead = spawnSync(process.execPath, ['-e', '']).pid;
      const alive = process.ppid;
      const host = 'my-host-name';
      const mk = (n, target) => {
        mkdirSync(join(root, n));
        symlinkSync(target, join(root, n, 'SingletonLock'));
        return join(root, n);
      };
      const live = mk(`swiftbrowse-${dead}-1`, `${host}-${alive}`);
      const gone = mk(`swiftbrowse-${dead}-2`, `${host}-${dead}`);
      sweepStaleProfiles(root, host);
      assert.ok(existsSync(live), 'own-host live pid kept');
      assert.ok(!existsSync(gone), 'own-host dead pid removed');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  // pid 1 only yields EPERM when it belongs to another uid; probe instead of guessing from getuid()
  const pid1Signalable = (() => { try { process.kill(1, 0); return true; } catch { return false; } })();
  it('treats an unsignalable (EPERM) pid as alive, for both the owner pid and a lock pid', { skip: noSymlinks || (pid1Signalable && 'pid 1 is signalable here (no EPERM)') }, () => {
    const root = mkdtempSync(join(tmpdir(), 'bb-sweep-'));
    try {
      const dead = spawnSync(process.execPath, ['-e', '']).pid;
      const owner = join(root, 'swiftbrowse-1-1'); // pid 1 belongs to root: kill(1, 0) -> EPERM
      mkdirSync(owner);
      const lockDir = join(root, `swiftbrowse-${dead}-1`); // dead owner, lock names pid 1
      mkdirSync(lockDir);
      symlinkSync(`${hostname()}-1`, join(lockDir, 'SingletonLock'));
      sweepStaleProfiles(root);
      assert.ok(existsSync(owner), 'EPERM owner pid kept');
      assert.ok(existsSync(lockDir), 'EPERM lock pid kept');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
