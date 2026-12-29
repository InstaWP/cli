import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  dumpTableNames,
  dumpTableNamesFromFile,
  multisiteConstantOn,
  resolveBasePrefix,
  isMultisiteNetwork,
  normalizeClonedDb,
  MULTISITE_NOT_SUPPORTED,
} from '../lib/clone-db.js';

// Tables in mysqldump order (alphabetical): a subsite's `abc_2_*` sorts BEFORE
// the base `abc_*`, which is how the old "first *_options" lookup picked `abc_2_`.
const MULTISITE_TABLES = [
  'abc_2_commentmeta', 'abc_2_comments', 'abc_2_options', 'abc_2_postmeta', 'abc_2_posts',
  'abc_blogmeta', 'abc_blogs', 'abc_commentmeta', 'abc_comments', 'abc_options',
  'abc_postmeta', 'abc_posts', 'abc_site', 'abc_sitemeta', 'abc_usermeta', 'abc_users',
];

describe('dumpTableNames', () => {
  it('lists CREATE TABLE names in dump order', () => {
    const sql = 'DROP TABLE IF EXISTS `abc_2_options`;\nCREATE TABLE `abc_2_options` (\n x int);\n' +
      'INSERT INTO `abc_users` VALUES (1);\nCREATE TABLE IF NOT EXISTS `abc_options` (x int);\n';
    expect(dumpTableNames(sql)).toEqual(['abc_2_options', 'abc_options']);
  });
});

describe('dumpTableNamesFromFile', () => {
  it('streams a dump with lines longer than the chunk, and a CREATE TABLE across a chunk boundary', () => {
    const dir = mkdtempSync(join(tmpdir(), 'iwp-dumpnames-'));
    try {
      const MiB = 1024 * 1024;
      // Pad so the next CREATE TABLE line straddles the 1 MiB chunk boundary.
      const head = 'CREATE TABLE `t_users` (id int);\n';
      const pad = '-- ' + 'p'.repeat(MiB - head.length - 3 - 10) + '\n';
      const before = head + pad + 'CREATE TABLE `t_usermeta` (id int);\n';
      // A long INSERT row (mysqldump escapes newlines inside values, so it is one
      // physical line) carrying the text `CREATE TABLE` exactly at the 3 MiB chunk
      // start: the streamer must know it is mid-line there.
      const pre = "INSERT INTO `t_posts` VALUES (1,'";
      const big = pre + 'x'.repeat(3 * MiB - before.length - pre.length) + "CREATE TABLE `t_blogs` x');\n";
      const sql = before + big + 'CREATE TABLE `t_options` (id int);';
      const f = join(dir, 'd.sql');
      writeFileSync(f, sql, 'latin1');
      expect(dumpTableNamesFromFile(f)).toEqual(['t_users', 't_usermeta', 't_options']);
      expect(dumpTableNames(sql)).toEqual(['t_users', 't_usermeta', 't_options']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('multisiteConstantOn', () => {
  it('reads the last line of wp config get MULTISITE', () => {
    expect(multisiteConstantOn('Welcome\n1\n')).toBe(true);
    expect(multisiteConstantOn('true')).toBe(true);
    expect(multisiteConstantOn('Welcome\n\n')).toBe(false);
    expect(multisiteConstantOn('0')).toBe(false);
    expect(multisiteConstantOn('')).toBe(false);
  });
});

describe('resolveBasePrefix', () => {
  it('ignores a subsite *_options listed first and returns the base prefix', () => {
    expect(MULTISITE_TABLES.find(t => t.endsWith('_options'))).toBe('abc_2_options'); // the old pick
    expect(resolveBasePrefix(MULTISITE_TABLES)).toBe('abc_');
  });

  it('ignores a plugin *_options table that sorts before the core one', () => {
    const tables = ['xyz_e_options', 'xyz_options', 'xyz_posts', 'xyz_usermeta', 'xyz_users'];
    expect(resolveBasePrefix(tables)).toBe('xyz_');
  });

  it('prefers the remote $table_prefix when the tables back it up', () => {
    // Two installs in one DB: the shortest would be `wp_`, the site uses `new_wp_`.
    const tables = ['new_wp_usermeta', 'new_wp_users', 'wp_usermeta', 'wp_users'];
    expect(resolveBasePrefix(tables, 'new_wp_')).toBe('new_wp_');
    expect(resolveBasePrefix(tables)).toBe('wp_');
  });

  it('falls back to the tables when the remote prefix is unknown or does not match them', () => {
    expect(resolveBasePrefix(MULTISITE_TABLES, '')).toBe('abc_');
    expect(resolveBasePrefix(MULTISITE_TABLES, 'Welcome')).toBe('abc_');
    expect(resolveBasePrefix(MULTISITE_TABLES, 'abc_2_')).toBe('abc_'); // no abc_2_users
  });

  it('returns null when there are no users tables', () => {
    expect(resolveBasePrefix(['abc_options', 'abc_posts'])).toBeNull();
  });
});

describe('isMultisiteNetwork', () => {
  it('detects network tables under the base prefix', () => {
    expect(isMultisiteNetwork(MULTISITE_TABLES, 'abc_')).toBe(true);
    expect(isMultisiteNetwork(['abc_options', 'abc_users', 'abc_usermeta'], 'abc_')).toBe(false);
  });
});

/** A minimal single-site WordPress schema under `prefix`, plus `extra` tables. */
function makeSite(prefix: string, extra: string[] = []): Database.Database {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE ${prefix}options (option_id INTEGER PRIMARY KEY, option_name TEXT, option_value TEXT);
    CREATE TABLE ${prefix}posts (ID INTEGER PRIMARY KEY, post_content TEXT, guid TEXT);
    CREATE TABLE ${prefix}postmeta (meta_id INTEGER PRIMARY KEY, meta_value TEXT);
    CREATE TABLE ${prefix}comments (comment_ID INTEGER PRIMARY KEY, comment_content TEXT);
    CREATE TABLE ${prefix}users (ID INTEGER PRIMARY KEY, user_login TEXT);
    CREATE TABLE ${prefix}usermeta (umeta_id INTEGER PRIMARY KEY, user_id INTEGER, meta_key TEXT, meta_value TEXT);
    INSERT INTO ${prefix}options VALUES (1,'siteurl','https://s.example.test'),(2,'home','https://s.example.test'),(3,'${prefix}user_roles','roles');
    INSERT INTO ${prefix}posts VALUES (1,'see https://s.example.test/x','https://s.example.test/?p=1');
    INSERT INTO ${prefix}users VALUES (1,'boss');
    INSERT INTO ${prefix}usermeta VALUES (1,1,'${prefix}capabilities','a:1:{s:13:"administrator";b:1;}');
  `);
  for (const t of extra) db.exec(`CREATE TABLE ${t} (id INTEGER PRIMARY KEY)`);
  return db;
}

const tableNames = (db: Database.Database): string[] =>
  (db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as { name: string }[]).map(r => r.name);

const OPTS = { localUrl: 'http://127.0.0.1:9400', oldUrls: ['https://s.example.test', 'http://s.example.test'] };

describe('normalizeClonedDb', () => {
  it('renames a random prefix to wp_ even when a plugin *_options table sorts first', () => {
    const db = makeSite('xyz_', ['xyz_e_options']);
    expect(normalizeClonedDb(db, OPTS).prefix).toBe('xyz_');
    expect(tableNames(db)).toEqual(['wp_comments', 'wp_e_options', 'wp_options', 'wp_postmeta', 'wp_posts', 'wp_usermeta', 'wp_users']);
    expect(db.prepare("SELECT meta_key FROM wp_usermeta").get()).toEqual({ meta_key: 'wp_capabilities' });
    expect(db.prepare("SELECT option_value FROM wp_options WHERE option_name='siteurl'").get()).toEqual({ option_value: OPTS.localUrl });
    expect(db.prepare("SELECT option_name FROM wp_options WHERE option_id=3").get()).toEqual({ option_name: 'wp_user_roles' });
    expect(db.prepare("SELECT post_content FROM wp_posts").get()).toEqual({ post_content: 'see http://127.0.0.1:9400/x' });
  });

  it('rewrites only the LEADING prefix of meta keys and option names', () => {
    const db = makeSite('ab_');
    db.exec("INSERT INTO ab_usermeta VALUES (2,1,'ab_x_ab_y','v'),(3,1,'abXcap','v')");
    normalizeClonedDb(db, OPTS);
    const keys = (db.prepare('SELECT meta_key FROM wp_usermeta ORDER BY umeta_id').all() as { meta_key: string }[]).map(r => r.meta_key);
    expect(keys).toEqual(['wp_capabilities', 'wp_x_ab_y', 'abXcap']);
  });

  it('an empty prefix renames tables but leaves meta keys and option names alone', () => {
    const db = makeSite('');
    normalizeClonedDb(db, OPTS);
    expect(db.prepare("SELECT option_value FROM wp_options WHERE option_name='siteurl'").get()).toEqual({ option_value: OPTS.localUrl });
    expect(db.prepare("SELECT meta_key FROM wp_usermeta").get()).toEqual({ meta_key: 'capabilities' });
  });

  it('refuses a multisite network before changing anything', () => {
    const db = makeSite('abc_', ['abc_2_options', 'abc_2_posts', 'abc_blogs', 'abc_site', 'abc_sitemeta']);
    const before = tableNames(db);
    expect(() => normalizeClonedDb(db, OPTS)).toThrow(MULTISITE_NOT_SUPPORTED);
    expect(tableNames(db)).toEqual(before);
  });

  it('rolls back every rename when a later step fails (never a half-renamed DB)', () => {
    // abc_users → wp_users collides with a stray wp_users table, mid-way through the renames.
    const db = makeSite('abc_', ['wp_users']);
    const before = tableNames(db);
    expect(() => normalizeClonedDb(db, OPTS)).toThrow();
    expect(tableNames(db)).toEqual(before);
    expect(db.prepare("SELECT option_value FROM abc_options WHERE option_name='siteurl'").get())
      .toEqual({ option_value: 'https://s.example.test' });
  });

  it('rolls back the renames when an UPDATE after them fails', () => {
    // With no comments table, the URL UPDATE on wp_comments throws AFTER every rename ran.
    const db = makeSite('abc_');
    db.exec('DROP TABLE abc_comments');
    const before = tableNames(db);
    expect(() => normalizeClonedDb(db, OPTS)).toThrow(/no such table: wp_comments/);
    expect(tableNames(db)).toEqual(before);
  });
});
