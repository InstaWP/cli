import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';

/**
 * Where a local Playground instance keeps its SQLite database.
 *
 * sqlite-database-integration 3.x (`WP_SQLite_Storage`, which Playground downloads
 * at its latest version) no longer stores the DB at wp-content/database/.ht.sqlite.
 * It moves it into a secret directory and records the location in
 * wp-content/database/db-path.php:
 *
 *     return __DIR__ . '/.ht.<32 hex chars>/.ht.sqlite';
 *
 * and migrates any legacy .ht.sqlite into that directory on the next boot.
 *
 * Resolution order:
 *   1. the path recorded in db-path.php — PARSED, never executed (same literal match
 *      as instacp's v-instawp-import-site-playground);
 *   2. wp-content/database/.ht.<x>/.ht.sqlite (newest mtime wins if there are several);
 *   3. the legacy wp-content/database/.ht.sqlite (or .ht.sqlite.php).
 *
 * Every candidate must resolve, symlinks followed, to a non-empty regular file inside
 * wp-content/database. Pure fs: no logging, no exit — callers print `warnings`.
 */
export interface LocalSqliteResolution {
  /** Absolute path of the database file, or null when nothing usable was found. */
  path: string | null;
  source: 'db-path.php' | 'secret-dir' | 'legacy' | null;
  /** Every location that was looked at, in order (for the "not found" message). */
  checked: string[];
  /** Things the user should see before we act on `path`. */
  warnings: string[];
  /**
   * db-path.php exists but was not what produced `path`. WP_SQLite_Storage treats
   * db-path.php as the authority (it opens the recorded file, or migrates/creates one
   * THERE), so any fallback result is not the database WordPress is using.
   */
  recordedPathIgnored: boolean;
}

const DB_FILENAME = '.ht.sqlite';

/** `__DIR__ . '/.ht.<hex>/.ht.sqlite'` → `.ht.<hex>/.ht.sqlite`. Null if the file does not have that shape. */
export function parseDbPathPhp(contents: string): string | null {
  const m = contents.match(/__DIR__\s*\.\s*(['"])\/([^'"\0]+)\1/);
  return m ? m[2] : null;
}

/**
 * True if `target` is strictly below `dir` (not `dir` itself). Both must already be canonical
 * (realpath'd). `p` is injectable so the Windows semantics can be tested on Linux.
 */
export function isInsideDir(dir: string, target: string, p: path.PlatformPath = path): boolean {
  const rel = p.relative(dir, target);
  if (rel === '') return false;
  if (p.isAbsolute(rel)) return false; // different drive on Windows
  return rel !== '..' && !rel.startsWith('..' + p.sep);
}

/** Canonical path of a non-empty regular file inside `realDbDir`, else a reason it was refused. */
function usable(candidate: string, realDbDir: string): { ok: string } | { refused: string } {
  let real: string;
  try {
    real = realpathSync(candidate);
  } catch {
    return { refused: 'does not exist' };
  }
  if (!isInsideDir(realDbDir, real)) return { refused: 'resolves outside wp-content/database' };
  try {
    const st = statSync(real);
    if (!st.isFile()) return { refused: 'is not a file' };
    if (st.size === 0) return { refused: 'is empty' };
  } catch {
    return { refused: 'cannot be read' };
  }
  return { ok: real };
}

export function resolveLocalSqlitePath(instance: { path: string }): LocalSqliteResolution {
  const dbDir = path.join(instance.path, 'wp-content', 'database');
  const dbPathPhp = path.join(dbDir, 'db-path.php');
  const globLabel = path.join(dbDir, '.ht.*', DB_FILENAME);
  const legacy = [path.join(dbDir, DB_FILENAME), path.join(dbDir, DB_FILENAME + '.php')];
  const checked: string[] = [];
  const warnings: string[] = [];
  let recordedPathIgnored = false;
  const result = (p: string | null, source: LocalSqliteResolution['source']): LocalSqliteResolution =>
    ({ path: p, source, checked, warnings, recordedPathIgnored });

  let realDbDir: string;
  try {
    realDbDir = realpathSync(dbDir);
  } catch {
    checked.push(dbPathPhp, globLabel, ...legacy);
    return result(null, null);
  }

  // 1. db-path.php
  checked.push(dbPathPhp);
  if (existsSync(dbPathPhp)) {
    recordedPathIgnored = true; // cleared below if the recorded path is used
    let rel: string | null = null;
    try {
      rel = parseDbPathPhp(readFileSync(dbPathPhp, 'utf-8'));
    } catch { /* unreadable: treated as unparseable */ }
    if (rel === null) {
      warnings.push(`${dbPathPhp} exists but its database path could not be read; falling back.`);
    } else {
      const recorded = path.join(dbDir, ...rel.split('/'));
      checked.push(recorded);
      const u = usable(recorded, realDbDir);
      if ('ok' in u) {
        recordedPathIgnored = false;
        return result(u.ok, 'db-path.php');
      }
      warnings.push(`db-path.php points to ${recorded}, which ${u.refused}; falling back.`);
    }
  }

  // 2. .ht.*/.ht.sqlite
  checked.push(globLabel);
  const found: { path: string; mtime: number }[] = [];
  let names: string[] = [];
  try {
    names = readdirSync(dbDir);
  } catch { /* not a directory / unreadable: nothing to glob */ }
  for (const name of names) {
    // Non-directories (.ht.sqlite, .ht.sqlite.lock, …) fail realpath with ENOTDIR inside usable().
    if (!name.startsWith('.ht.')) continue;
    const u = usable(path.join(dbDir, name, DB_FILENAME), realDbDir);
    if ('ok' in u) found.push({ path: u.ok, mtime: statSync(u.ok).mtimeMs });
  }
  if (found.length > 0) {
    found.sort((a, b) => b.mtime - a.mtime);
    if (found.length === 1) {
      warnings.push(`No usable db-path.php; using ${found[0].path}. ` +
        'WordPress only opens the database db-path.php records, so check this is the site you expect.');
    } else {
      warnings.push(`Found ${found.length} SQLite databases and no usable db-path.php; using the most recently modified:\n` +
        found.map((f, i) => `  ${i === 0 ? '→' : ' '} ${f.path} (modified ${new Date(f.mtime).toISOString()})`).join('\n'));
    }
    return result(found[0].path, 'secret-dir');
  }

  // 3. legacy
  for (const candidate of legacy) {
    checked.push(candidate);
    const u = usable(candidate, realDbDir);
    if ('ok' in u) return result(u.ok, 'legacy');
  }

  return result(null, null);
}

/**
 * The database `local push --with-db` may overwrite the cloud with, or why it refuses.
 * Stricter than resolveLocalSqlitePath(): when db-path.php exists but could not be
 * used, every fallback is a file WordPress is NOT using, so pushing it would replace
 * the cloud site with stale (or someone else's) data. Refuse rather than guess.
 */
export function resolvePushSqlitePath(instance: { path: string }):
  { path: string; warnings: string[] } | { error: string; warnings: string[] } {
  const r = resolveLocalSqlitePath(instance);
  if (r.recordedPathIgnored) {
    return {
      warnings: r.warnings,
      error: `${path.join(instance.path, 'wp-content', 'database', 'db-path.php')} exists but does not point to a usable ` +
        'database inside wp-content/database, so the database WordPress is using cannot be determined ' +
        'and nothing was pushed. Check that file and the .ht.* folders next to it, then retry.',
    };
  }
  if (!r.path) {
    return {
      warnings: r.warnings,
      error: 'No local database found. Checked:\n' + r.checked.map((p) => `  - ${p}`).join('\n'),
    };
  }
  return { path: r.path, warnings: r.warnings };
}
