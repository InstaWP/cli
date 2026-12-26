/**
 * Table-prefix handling for `local clone`: find the site's real (base) table
 * prefix, refuse multisite networks, and normalize an imported SQLite DB to the
 * `wp_` prefix the local Playground site uses — atomically.
 *
 * No network. better-sqlite3 is passed in, never imported (it is optional).
 */
import { closeSync, openSync, readSync } from 'node:fs';
import type Database from 'better-sqlite3';

const CREATE_TABLE_RE = /^CREATE TABLE(?: IF NOT EXISTS)?\s+`([^`]+)`/gm;

/** Table names a MySQL dump creates, in dump order. */
export function dumpTableNames(sql: string): string[] {
  return Array.from(sql.matchAll(CREATE_TABLE_RE), m => m[1]);
}

/**
 * Same as dumpTableNames, but streams the file in chunks, so a dump larger than
 * V8's maximum string length (~512 MB) doesn't throw ERR_STRING_TOO_LONG.
 */
export function dumpTableNamesFromFile(path: string): string[] {
  const names: string[] = [];
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(1024 * 1024);
    let carry = '';
    let skipping = false; // inside an over-long line (a big INSERT): drop it up to its newline
    let n: number;
    while ((n = readSync(fd, buf, 0, buf.length, null)) > 0) {
      let text = carry + buf.toString('latin1', 0, n);
      if (skipping) {
        const nl = text.indexOf('\n');
        if (nl < 0) { carry = ''; continue; }
        text = text.slice(nl + 1);
        skipping = false;
      }
      const cut = text.lastIndexOf('\n');
      if (cut >= 0) names.push(...dumpTableNames(text.slice(0, cut + 1)));
      carry = cut >= 0 ? text.slice(cut + 1) : text;
      if (carry.length > 64 * 1024) { carry = ''; skipping = true; }
    }
    if (!skipping) names.push(...dumpTableNames(carry));
  } finally {
    closeSync(fd);
  }
  return names;
}

/**
 * True if `wp config get MULTISITE` stdout (possibly behind an SSH MOTD) says
 * the constant is on. The command exits non-zero when it is not defined.
 */
export function multisiteConstantOn(stdout: string): boolean {
  const lines = stdout.split('\n').map(l => l.trim()).filter(Boolean);
  const last = (lines[lines.length - 1] ?? '').toLowerCase();
  return last === '1' || last === 'true';
}

/**
 * The site's base table prefix: the prefix P for which both `P + 'users'` and
 * `P + 'usermeta'` exist (the network-level tables on a multisite — subsites
 * never have their own). `configured` is the remote `$table_prefix` from
 * `wp config get table_prefix`; it wins when the tables back it up, otherwise
 * the shortest such P is used. Returns null when the dump has no users tables.
 *
 * This replaces "whichever `*_options` table sqlite_master lists first", which
 * on a multisite can be a subsite's `<P>2_options` (FS#5811).
 */
export function resolveBasePrefix(tables: string[], configured?: string | null): string | null {
  const set = new Set(tables);
  const isBase = (p: string): boolean => set.has(p + 'users') && set.has(p + 'usermeta');
  if (configured && isBase(configured)) return configured;
  const candidates = tables
    .filter(t => t.endsWith('usermeta'))
    .map(t => t.slice(0, -'usermeta'.length))
    .filter(isBase)
    .sort((a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0));
  return candidates.length ? candidates[0] : null;
}

/** True if the tables under `prefix` are a multisite network's. */
export function isMultisiteNetwork(tables: string[], prefix: string): boolean {
  const set = new Set(tables);
  return set.has(prefix + 'blogs') || set.has(prefix + 'sitemeta');
}

export const MULTISITE_NOT_SUPPORTED =
  "This site is a WordPress multisite network. `local clone` doesn't support multisite networks yet.";

export interface NormalizeOptions {
  /** Remote `$table_prefix`, if known (verified against the tables). */
  configuredPrefix?: string | null;
  /** The local site URL, e.g. http://127.0.0.1:9400. */
  localUrl: string;
  /** Cloud URLs to rewrite to `localUrl`. */
  oldUrls: string[];
}

/**
 * Rename the site's tables to the `wp_` prefix and point its URLs at the local
 * site, in ONE transaction: either every change lands or none does, so a
 * failure never leaves a half-renamed database. Throws (before changing
 * anything) on a multisite network.
 */
export function normalizeClonedDb(db: Database.Database, opts: NormalizeOptions): { prefix: string } {
  const tables = (db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
  ).all() as { name: string }[]).map(r => r.name);
  const prefix = resolveBasePrefix(tables, opts.configuredPrefix) ?? 'wp_';
  if (isMultisiteNetwork(tables, prefix)) throw new Error(MULTISITE_NOT_SUPPORTED);

  db.transaction(() => {
    if (prefix !== 'wp_') {
      const renames = tables
        .filter(t => t.startsWith(prefix))
        .map(t => `ALTER TABLE \`${t}\` RENAME TO \`wp_${t.substring(prefix.length)}\``);
      if (renames.length) db.exec(renames.join(';\n') + ';');

      // Rewrite the LEADING prefix of meta keys / option names ({prefix}capabilities,
      // {prefix}user_roles …). Not REPLACE (rewrites every occurrence) and not
      // LIKE (`_` is a wildcard). An empty prefix has nothing to rewrite.
      if (prefix !== '') {
        const args = [prefix.length + 1, prefix.length, prefix];
        db.prepare(
          "UPDATE wp_usermeta SET meta_key = 'wp_' || substr(meta_key, ?) WHERE substr(meta_key, 1, ?) = ?",
        ).run(...args);
        db.prepare(
          "UPDATE wp_options SET option_name = 'wp_' || substr(option_name, ?) WHERE substr(option_name, 1, ?) = ?",
        ).run(...args);
      }
    }

    // Search-replace old cloud URL → localhost (bound params: no SQL injection)
    const replaceStmts = [
      'UPDATE wp_options SET option_value = REPLACE(option_value, ?, ?) WHERE option_value LIKE ?',
      'UPDATE wp_posts SET post_content = REPLACE(post_content, ?, ?) WHERE post_content LIKE ?',
      'UPDATE wp_posts SET guid = REPLACE(guid, ?, ?) WHERE guid LIKE ?',
      'UPDATE wp_postmeta SET meta_value = REPLACE(meta_value, ?, ?) WHERE meta_value LIKE ?',
      'UPDATE wp_comments SET comment_content = REPLACE(comment_content, ?, ?) WHERE comment_content LIKE ?',
    ].map(s => db.prepare(s));
    for (const oldUrl of opts.oldUrls) {
      const likePattern = '%' + oldUrl + '%';
      for (const stmt of replaceStmts) stmt.run(oldUrl, opts.localUrl, likePattern);
    }
    db.prepare(
      "UPDATE wp_options SET option_value = ? WHERE option_name IN ('siteurl','home')",
    ).run(opts.localUrl);
  })();

  return { prefix };
}
