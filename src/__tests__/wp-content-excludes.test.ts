import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeMatcher, makeSkip } from '../lib/sftp-sync.js';
import { CLONE_WP_CONTENT_EXCLUDES, LOCAL_ONLY_WP_CONTENT } from '../lib/local-instance.js';

// FS#5811: an unanchored `--exclude=cache` dropped every nested dir named
// `cache` (Divi's themes/Divi/core/components/cache/Directory.php), so the
// cloned site fataled. The default excludes are now anchored to the wp-content
// root, and both transports (rsync on mac/Linux, the SFTP matcher on Windows)
// must agree on what that means.

const FILES = [
  'cache/page.html',
  'upgrade/tmp.zip',
  'wflogs/attack.php',
  'backup-2026/site.zip',
  'backups/db.sql',
  'database/.ht.sqlite',
  'db.php',
  'mu-plugins/local.php',
  'themes/Divi/core/components/cache/Directory.php',
  'plugins/acme/upgrade/Upgrader.php',
  'plugins/acme/backup-tools/Tool.php',
  'plugins/acme/wflogs/keep.php',
  'plugins/acme/database/migrations/1.php',
  'plugins/query-monitor/wp-content/db.php',
  'plugins/acme/mu-plugins/loader.php',
  'uploads/2026/12/photo.jpg',
  'uploads/backupbuddy_backups/site.zip',
  'uploads/cache/thumb.jpg',
  'plugins/backuply/backuply.php',
  'plugins/acme/cache/Store.php',
];

let src: string;
beforeAll(() => {
  src = mkdtempSync(join(tmpdir(), 'iwp-excl-'));
  for (const f of FILES) {
    mkdirSync(join(src, f, '..'), { recursive: true });
    writeFileSync(join(src, f), 'x');
  }
});
afterAll(() => rmSync(src, { recursive: true, force: true }));

/** Files the SFTP walker would transfer (same skip rule syncViaSftp uses). */
function sftpTransfers(excludes: string[], includes: string[] = []): string[] {
  const skip = makeSkip(excludes, includes);
  const out: string[] = [];
  const walk = (dir: string, rel: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (skip(e.name, r)) continue;
      if (e.isDirectory()) walk(join(dir, e.name), r); else out.push(r);
    }
  };
  walk(src, '');
  return out.sort();
}

const hasRsync = spawnSync('rsync', ['--version'], { stdio: 'ignore' }).status === 0;

/** Files a real local rsync transfers with the same filter args. */
function rsyncTransfers(excludes: string[], includes: string[] = []): string[] {
  const dest = mkdtempSync(join(tmpdir(), 'iwp-excl-dst-'));
  try {
    const args = ['-a', ...includes.map(p => `--include=${p}`), ...excludes.map(p => `--exclude=${p}`), src + '/', dest + '/'];
    const r = spawnSync('rsync', args, { encoding: 'utf-8' });
    expect(r.status, r.stderr).toBe(0);
    const out: string[] = [];
    const walk = (dir: string, rel: string): void => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) walk(join(dir, e.name), p); else out.push(p);
      }
    };
    walk(dest, '');
    return out.sort();
  } finally {
    rmSync(dest, { recursive: true, force: true });
  }
}

const without = (...drop: string[]) => FILES.filter(f => !drop.includes(f)).sort();

const CLONE_EXPECTED = without('cache/page.html', 'upgrade/tmp.zip', 'wflogs/attack.php', 'backup-2026/site.zip', 'backups/db.sql',
  'uploads/backupbuddy_backups/site.zip', 'uploads/cache/thumb.jpg');
const LOCAL_ONLY_EXPECTED = without('database/.ht.sqlite', 'db.php', 'mu-plugins/local.php');

describe('local clone wp-content excludes (FS#5811)', () => {
  it('are root-anchored', () => {
    expect(CLONE_WP_CONTENT_EXCLUDES.every(p => p.startsWith('/'))).toBe(true);
  });

  it('SFTP: excludes the root cache/upgrade/wflogs/backup* but keeps nested dirs of the same name', () => {
    expect(sftpTransfers([...CLONE_WP_CONTENT_EXCLUDES])).toEqual(CLONE_EXPECTED);
  });

  it.skipIf(!hasRsync)('rsync: excludes the root cache/upgrade/wflogs/backup* but keeps nested dirs of the same name', () => {
    expect(rsyncTransfers([...CLONE_WP_CONTENT_EXCLUDES])).toEqual(CLONE_EXPECTED);
  });

  it('SFTP: the customer workaround --include still works and keeps the root cache excluded', () => {
    expect(sftpTransfers([...CLONE_WP_CONTENT_EXCLUDES], ['themes/Divi/core/components/cache'])).toEqual(CLONE_EXPECTED);
  });

  it.skipIf(!hasRsync)('rsync: the customer workaround --include still works and keeps the root cache excluded', () => {
    expect(rsyncTransfers([...CLONE_WP_CONTENT_EXCLUDES], ['themes/Divi/core/components/cache'])).toEqual(CLONE_EXPECTED);
  });

  it('an --include still overrides a default exclude, identically on both transports', () => {
    const expected = without('upgrade/tmp.zip', 'wflogs/attack.php', 'backup-2026/site.zip', 'backups/db.sql',
      'uploads/backupbuddy_backups/site.zip', 'uploads/cache/thumb.jpg');
    expect(sftpTransfers([...CLONE_WP_CONTENT_EXCLUDES], ['/cache'])).toEqual(expected);
    if (hasRsync) expect(rsyncTransfers([...CLONE_WP_CONTENT_EXCLUDES], ['/cache'])).toEqual(expected);
  });

  it('the old unanchored patterns are what dropped the nested dirs (both transports)', () => {
    const old = ['cache', 'upgrade', 'wflogs', 'backup*'];
    expect(sftpTransfers(old)).not.toContain('themes/Divi/core/components/cache/Directory.php');
    if (hasRsync) expect(rsyncTransfers(old)).not.toContain('themes/Divi/core/components/cache/Directory.php');
  });
});

describe('local push/pull local-only excludes', () => {
  it('SFTP: skip only the root database/, db.php and mu-plugins/', () => {
    expect(sftpTransfers([...LOCAL_ONLY_WP_CONTENT])).toEqual(LOCAL_ONLY_EXPECTED);
  });

  it.skipIf(!hasRsync)('rsync: skip only the root database/, db.php and mu-plugins/', () => {
    expect(rsyncTransfers([...LOCAL_ONLY_WP_CONTENT])).toEqual(LOCAL_ONLY_EXPECTED);
  });
});

describe('makeMatcher leading slash', () => {
  it('anchors /name to the sync root', () => {
    const m = makeMatcher(['/cache', '/backup*']);
    expect(m('cache', 'cache')).toBe(true);
    expect(m('cache', 'themes/Divi/core/components/cache')).toBe(false);
    expect(m('backup-1', 'backup-1')).toBe(true);
    expect(m('backup-1', 'plugins/x/backup-1')).toBe(false);
  });
});
