/**
 * Table-prefix handling for `local clone`: find the site's real (base) table
 * prefix, refuse multisite networks, and normalize an imported SQLite DB to the
 * `wp_` prefix the local Playground site uses — atomically.
 *
 * Pure apart from the better-sqlite3 handle passed in; no network, no fs.
 */
import type Database from 'better-sqlite3';

/** Table names a MySQL dump creates, in dump order. */
export function dumpTableNames(sql: string): string[] {
  const names: string[] = [];
  const re = /^CREATE TABLE(?: IF NOT EXISTS)?\s+`([^`]+)`/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(sql)) !== null) names.push(m[1]);
  return names;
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

      // Rename meta keys and option names that contain the old prefix
      db.prepare(
        'UPDATE wp_usermeta SET meta_key = REPLACE(meta_key, ?, ?) WHERE meta_key LIKE ?',
      ).run(prefix, 'wp_', prefix + '%');
      db.prepare(
        'UPDATE wp_options SET option_name = REPLACE(option_name, ?, ?) WHERE option_name LIKE ?',
      ).run(prefix, 'wp_', prefix + '%');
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
