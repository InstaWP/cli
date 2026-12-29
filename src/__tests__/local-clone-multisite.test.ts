import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Command } from 'commander';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// Drives the real `local clone` action (FS#5811). Only the network edges are
// faked (SSH, rsync, Playground); mysql2sqlite + the SQLite import run for real.

const h = vi.hoisted(() => ({
  dir: '',
  out: [] as string[],
  execViaSshToFile: vi.fn(),
  execViaSsh: vi.fn(),
  syncFiles: vi.fn(async () => 0),
  deleteInstanceDir: vi.fn(),
  removeLocalInstance: vi.fn(),
  ensureSshAccess: vi.fn(async () => ({ host: 'h', port: 22, username: 'u', domain: 'net.example.test', privateKeyPath: '/k' })),
  getLocalInstance: vi.fn(),
  getLocalInstances: vi.fn((): Record<string, unknown> => ({})),
}));

vi.mock('../lib/api.js', () => ({ requireAuth: vi.fn(), getClient: vi.fn() }));
vi.mock('../lib/config.js', () => ({
  getLocalInstances: h.getLocalInstances,
  getLocalInstance: h.getLocalInstance,
  setLocalInstance: vi.fn(),
  removeLocalInstance: h.removeLocalInstance,
}));
vi.mock('../lib/local-env.js', () => ({
  getInstanceDir: () => h.dir,
  getNextPort: async () => 9555,
  createInstanceDir: () => h.dir,
  deleteInstanceDir: h.deleteInstanceDir,
  startServer: vi.fn(async () => 0),
  startServerBackground: vi.fn(),
  stopServer: vi.fn(),
  isServerRunning: vi.fn(),
  checkPlaygroundConnectivity: vi.fn(),
  ensureAutoLogin: vi.fn(),
}));
vi.mock('../lib/site-resolver.js', () => ({
  resolveSite: async () => ({ id: 42, name: 'net', sub_domain: 'net.example.test', url: 'https://net.example.test', php_version: '8.2', wp_version: '6.7' }),
}));
vi.mock('../lib/ssh-keys.js', () => ({ ensureSshAccess: h.ensureSshAccess }));
vi.mock('../lib/ssh-connection.js', () => ({
  execViaSshToFile: h.execViaSshToFile,
  execViaSsh: h.execViaSsh,
  syncFiles: h.syncFiles,
  scpUpload: vi.fn(() => 0),
}));
vi.mock('../lib/output.js', () => {
  const log = (s: string) => h.out.push(s);
  return {
    isJsonMode: () => false,
    success: (m: string) => log('SUCCESS ' + m),
    error: (m: string) => log('ERROR ' + m),
    info: (m: string) => log('INFO ' + m),
    table: vi.fn(),
    spinner: () => ({
      text: '',
      start() { return this; },
      succeed: (m?: string) => log('SUCCEED ' + m),
      fail: (m?: string) => log('FAIL ' + m),
      stop() {},
    }),
  };
});

class ExitCalled extends Error {
  constructor(public code: number | undefined) { super(`process.exit(${code})`); }
}

/** A mysqldump-style dump: CREATE TABLE per name (alphabetical, as mysqldump orders them) + rows. */
function dump(tables: string[], rows: string): string {
  const create = (t: string) => {
    if (t.endsWith('options')) return `CREATE TABLE \`${t}\` (\n  \`option_id\` bigint(20) NOT NULL,\n  \`option_name\` varchar(191) NOT NULL,\n  \`option_value\` longtext NOT NULL,\n  PRIMARY KEY (\`option_id\`)\n) ENGINE=InnoDB;`;
    if (t.endsWith('usermeta')) return `CREATE TABLE \`${t}\` (\n  \`umeta_id\` bigint(20) NOT NULL,\n  \`user_id\` bigint(20) NOT NULL,\n  \`meta_key\` varchar(255),\n  \`meta_value\` longtext,\n  PRIMARY KEY (\`umeta_id\`)\n) ENGINE=InnoDB;`;
    if (t.endsWith('users')) return `CREATE TABLE \`${t}\` (\n  \`ID\` bigint(20) NOT NULL,\n  \`user_login\` varchar(60) NOT NULL,\n  PRIMARY KEY (\`ID\`)\n) ENGINE=InnoDB;`;
    if (t.endsWith('posts')) return `CREATE TABLE \`${t}\` (\n  \`ID\` bigint(20) NOT NULL,\n  \`post_content\` longtext NOT NULL,\n  \`guid\` varchar(255) NOT NULL,\n  PRIMARY KEY (\`ID\`)\n) ENGINE=InnoDB;`;
    if (t.endsWith('postmeta')) return `CREATE TABLE \`${t}\` (\n  \`meta_id\` bigint(20) NOT NULL,\n  \`meta_value\` longtext,\n  PRIMARY KEY (\`meta_id\`)\n) ENGINE=InnoDB;`;
    if (t.endsWith('comments')) return `CREATE TABLE \`${t}\` (\n  \`comment_ID\` bigint(20) NOT NULL,\n  \`comment_content\` text NOT NULL,\n  PRIMARY KEY (\`comment_ID\`)\n) ENGINE=InnoDB;`;
    return `CREATE TABLE \`${t}\` (\n  \`id\` bigint(20) NOT NULL,\n  PRIMARY KEY (\`id\`)\n) ENGINE=InnoDB;`;
  };
  return `-- MariaDB dump 10.19\n/*!40101 SET NAMES utf8mb4 */;\n${[...tables].sort().map(create).join('\n')}\n${rows}\n-- Dump completed on 2026-12-26 10:00:00\n`;
}

const CORE = ['comments', 'options', 'postmeta', 'posts', 'usermeta', 'users'];

// The FS#5811 shape: blog 2's `abc_2_options` sorts (and imports) before `abc_options`.
const MULTISITE_TABLES_FOR_DUMP = [...CORE.map(t => 'abc_' + t), ...['comments', 'options', 'postmeta', 'posts'].map(t => 'abc_2_' + t), 'abc_blogs', 'abc_site', 'abc_sitemeta'];
const MULTISITE_DUMP = dump(
  MULTISITE_TABLES_FOR_DUMP,
  "INSERT INTO `abc_users` VALUES (1,'boss');\nINSERT INTO `abc_usermeta` VALUES (1,1,'abc_capabilities','a:1:{s:13:\"administrator\";b:1;}');",
);

// Single site, random prefix, with a plugin `xyz_e_options` table that sorts before `xyz_options`.
const SINGLE_TABLES = [...CORE.map(t => 'xyz_' + t), 'xyz_e_options'];
const SINGLE_ROWS =
  "INSERT INTO `xyz_options` VALUES (1,'siteurl','https://net.example.test'),(2,'home','https://net.example.test'),(3,'xyz_user_roles','r');\n" +
  "INSERT INTO `xyz_users` VALUES (1,'boss');\nINSERT INTO `xyz_usermeta` VALUES (1,1,'xyz_capabilities','a:1:{s:13:\"administrator\";b:1;}');";
const SINGLE_DUMP = dump(SINGLE_TABLES, SINGLE_ROWS);

/**
 * Fake the remote: the dump `wp db export` writes, what `wp config get table_prefix`
 * prints, and `wp config get MULTISITE` (undefined → exit 1, like WP-CLI).
 */
function remote(dumpSql: string, prefixStdout = 'Welcome to InstaWP\n', multisite: string | null = null) {
  h.execViaSshToFile.mockImplementation((_c: unknown, _cmd: string, path: string) => {
    writeFileSync(path, dumpSql);
    return { exitCode: 0, stderr: '' };
  });
  h.execViaSsh.mockImplementation((_c: unknown, cmd: string) => {
    if (cmd.endsWith('wp config get MULTISITE')) {
      return multisite === null
        ? { stdout: 'Welcome to InstaWP\n', stderr: "Error: The constant or variable 'MULTISITE' is not defined in the 'wp-config.php' file.", exitCode: 1 }
        : { stdout: 'Welcome to InstaWP\n' + multisite + '\n', stderr: '', exitCode: 0 };
    }
    if (cmd.endsWith('wp config get table_prefix')) return { stdout: prefixStdout, stderr: '', exitCode: 0 };
    throw new Error('unexpected ssh command: ' + cmd);
  });
}

async function runClone(...extra: string[]): Promise<{ exitCode: number | undefined; text: string }> {
  const { registerLocalCommand } = await import('../commands/local.js');
  const program = new Command();
  program.exitOverride();
  registerLocalCommand(program);
  let exitCode: number | undefined;
  try {
    await program.parseAsync(['node', 'instawp', 'local', 'clone', 'net', '--name', 'net-local', '--no-start', ...extra]);
  } catch (err) {
    if (!(err instanceof ExitCalled)) throw err;
    exitCode = err.code;
  }
  const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '');
  return { exitCode, text: h.out.map(strip).join('\n') };
}

const sqlitePath = () => join(h.dir, 'wp-content', 'database', '.ht.sqlite');

describe('local clone: table prefix + multisite (FS#5811)', () => {
  beforeEach(() => {
    h.dir = mkdtempSync(join(tmpdir(), 'iwp-clone-ms-'));
    h.out = [];
    for (const f of [h.execViaSshToFile, h.execViaSsh, h.syncFiles, h.deleteInstanceDir, h.removeLocalInstance]) f.mockReset();
    h.ensureSshAccess.mockClear();
    h.syncFiles.mockImplementation(async () => 0);
    h.getLocalInstances.mockReset();
    h.getLocalInstances.mockImplementation(() => ({}));
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new ExitCalled(code); }) as any);
    vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { h.out.push(a.join(' ')); });
    vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { h.out.push(a.join(' ')); });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(h.dir, { recursive: true, force: true });
  });

  it('refuses a multisite network before pulling files or writing a database, and removes the instance', async () => {
    remote(MULTISITE_DUMP, 'Welcome to InstaWP\nabc_\n');

    const { exitCode, text } = await runClone();

    expect(exitCode).toBe(1);
    expect(text).toContain("multisite network. `local clone` doesn't support multisite networks yet");
    expect(text).not.toContain('Clone complete');
    expect(h.syncFiles).not.toHaveBeenCalled();
    expect(existsSync(sqlitePath())).toBe(false);
    expect(h.deleteInstanceDir).toHaveBeenCalledWith('net-local');
    expect(h.removeLocalInstance).toHaveBeenCalledWith('net-local');
  });

  it('refuses a multisite network even when the remote prefix lookup fails', async () => {
    remote(MULTISITE_DUMP);
    h.execViaSsh.mockReturnValue({ stdout: '', stderr: 'Error', exitCode: 1 });

    const { exitCode, text } = await runClone();

    expect(exitCode).toBe(1);
    expect(text).toContain('local instance "net-local" was removed');
    expect(h.syncFiles).not.toHaveBeenCalled();
    expect(existsSync(sqlitePath())).toBe(false);
  });

  it('MULTISITE constant on: refused before any instance is created, deleted (--force) or exported', async () => {
    remote(MULTISITE_DUMP, 'abc_\n', '1');
    h.getLocalInstances.mockReturnValueOnce({ 'net-local': { name: 'net-local', port: 9400, path: '/keep/me' } });

    const { exitCode, text } = await runClone('--force');

    expect(exitCode).toBe(1);
    expect(text).toContain("doesn't support multisite networks yet. Nothing was cloned.");
    expect(h.execViaSshToFile).not.toHaveBeenCalled();
    expect(h.syncFiles).not.toHaveBeenCalled();
    expect(h.deleteInstanceDir).not.toHaveBeenCalled();
    expect(h.removeLocalInstance).not.toHaveBeenCalled();
  });

  it('an existing instance without --force fails before SSH access', async () => {
    remote(SINGLE_DUMP, 'xyz_\n');
    h.getLocalInstances.mockImplementation(() => ({ 'net-local': { name: 'net-local' } }));

    const { exitCode, text } = await runClone();

    expect(exitCode).toBe(1);
    expect(text).toContain('Local instance "net-local" already exists');
    expect(h.ensureSshAccess).not.toHaveBeenCalled();
  });

  it('a multisite next to a SHORTER leftover single-site table set is still refused (uses the remote prefix)', async () => {
    remote(dump([...MULTISITE_TABLES_FOR_DUMP, 'ab_usermeta', 'ab_users'], ''), 'abc_\n');

    const { exitCode, text } = await runClone();

    expect(exitCode).toBe(1);
    expect(text).toContain('local instance "net-local" was removed');
    expect(h.syncFiles).not.toHaveBeenCalled();
    expect(existsSync(sqlitePath())).toBe(false);
  });

  it('single site next to a SHORTER leftover table set: clones the live prefix the remote reports', async () => {
    remote(dump([...SINGLE_TABLES, 'ab_usermeta', 'ab_users'], SINGLE_ROWS), 'Welcome\nxyz_\n');

    const { exitCode, text } = await runClone();

    expect(exitCode).toBeUndefined();
    expect(text).toContain('admin: boss');
    const Database = (await import('better-sqlite3')).default;
    const db = new Database(sqlitePath(), { readonly: true });
    try {
      expect(db.prepare("SELECT option_value FROM wp_options WHERE option_name='siteurl'").get()).toEqual({ option_value: 'http://127.0.0.1:9555' });
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name='ab_users'").get()).toEqual({ name: 'ab_users' });
    } finally {
      db.close();
    }
  });

  it('single site: uses the remote table prefix, renames every table to wp_, logs in as the real admin', async () => {
    remote(SINGLE_DUMP, 'Welcome to InstaWP\nxyz_\n');

    const { exitCode, text } = await runClone();

    expect(exitCode).toBeUndefined();
    expect(text).toContain('Clone complete!');
    expect(text).toContain('admin: boss');
    expect(h.execViaSsh.mock.calls.some(c => String(c[1]).endsWith('wp config get table_prefix'))).toBe(true);
    expect(h.deleteInstanceDir).not.toHaveBeenCalled();

    const Database = (await import('better-sqlite3')).default;
    const db = new Database(sqlitePath(), { readonly: true });
    try {
      const names = (db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as { name: string }[]).map(r => r.name);
      expect(names).toEqual(['wp_comments', 'wp_e_options', 'wp_options', 'wp_postmeta', 'wp_posts', 'wp_usermeta', 'wp_users']);
      expect(db.prepare("SELECT option_value FROM wp_options WHERE option_name='siteurl'").get()).toEqual({ option_value: 'http://127.0.0.1:9555' });
      expect(db.prepare("SELECT option_name FROM wp_options WHERE option_id=3").get()).toEqual({ option_name: 'wp_user_roles' });
    } finally {
      db.close();
    }
  });

  it('pulls wp-content with root-anchored excludes', async () => {
    remote(SINGLE_DUMP, 'xyz_\n');

    await runClone('--include', 'themes/Divi/core/components/cache');

    const args = (h.syncFiles.mock.calls[0] as unknown[])[3] as string[];
    expect(args).toEqual([
      '--include=themes/Divi/core/components/cache',
      '--exclude=/cache', '--exclude=/upgrade', '--exclude=/wflogs', '--exclude=/backup*',
      '--exclude=/uploads/backup*', '--exclude=/uploads/cache',
    ]);
  });
});

describe('local push/pull: local-only excludes are root-anchored', () => {
  async function run(...argv: string[]): Promise<string> {
    const { registerLocalCommand } = await import('../commands/local.js');
    const program = new Command();
    program.exitOverride();
    registerLocalCommand(program);
    await program.parseAsync(['node', 'instawp', 'local', ...argv]);
    return h.out.join('\n');
  }

  beforeEach(() => {
    h.dir = mkdtempSync(join(tmpdir(), 'iwp-pushpull-'));
    h.out = [];
    h.syncFiles.mockClear();
    h.getLocalInstance.mockReturnValue({ name: 'net-local', port: 9555, php: '8.2', wp: '6.7', path: h.dir, createdAt: '', cloudSiteId: 42 });
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new ExitCalled(code); }) as any);
    vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { h.out.push(a.join(' ')); });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(h.dir, { recursive: true, force: true });
  });

  const LOCAL_ONLY_ARGS = ['--exclude=/database', '--exclude=/db.php', '--exclude=/mu-plugins'];

  it('push', async () => {
    await run('push', 'net-local');
    expect((h.syncFiles.mock.calls[0] as unknown[])[4]).toBe(false); // not a dry run
    expect((h.syncFiles.mock.calls[0] as unknown[])[3]).toEqual(LOCAL_ONLY_ARGS);
  });

  it('pull', async () => {
    await run('pull', 'net-local', 'net');
    expect((h.syncFiles.mock.calls[0] as unknown[])[3]).toEqual(LOCAL_ONLY_ARGS);
  });

  it('push --dry-run preview with no target keeps a plugin database/ dir', async () => {
    h.getLocalInstance.mockReturnValue({ name: 'net-local', port: 9555, php: '8.2', wp: '6.7', path: h.dir, createdAt: '' });
    for (const f of ['wp-content/database/.ht.sqlite', 'wp-content/plugins/acme/database/1.php']) {
      mkdirSync(join(h.dir, f, '..'), { recursive: true });
      writeFileSync(join(h.dir, f), 'x');
    }
    const text = await run('push', 'net-local', '--dry-run');
    expect(text).toContain('plugins/acme/database/1.php');
    expect(text).not.toContain('.ht.sqlite');
    expect(h.syncFiles).not.toHaveBeenCalled();
  });
});
