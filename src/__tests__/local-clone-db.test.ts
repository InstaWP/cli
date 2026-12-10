import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Command } from 'commander';
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { gzipSync } from 'node:zlib';

// Drives the real `local clone` action end to end. Only the network edges are
// faked (SSH export, run-cmd API, rsync, Playground); the dump → SQLite import
// and the final summary run for real.

const h = vi.hoisted(() => ({
  dir: '',
  out: [] as string[],
  execViaSshToFile: vi.fn(),
  runViaApi: vi.fn(),
  startServer: vi.fn(async () => 0),
}));

vi.mock('../lib/api.js', () => ({ requireAuth: vi.fn(), getClient: vi.fn() }));
vi.mock('../lib/api-exec.js', () => ({ runViaApi: h.runViaApi }));
vi.mock('../lib/config.js', () => ({
  getLocalInstances: () => ({}),
  getLocalInstance: vi.fn(),
  setLocalInstance: vi.fn(),
  removeLocalInstance: vi.fn(),
}));
vi.mock('../lib/local-env.js', () => ({
  getInstanceDir: () => h.dir,
  getNextPort: async () => 9555,
  createInstanceDir: () => h.dir,
  deleteInstanceDir: vi.fn(),
  startServer: h.startServer,
  startServerBackground: vi.fn(),
  stopServer: vi.fn(),
  isServerRunning: vi.fn(),
  checkPlaygroundConnectivity: vi.fn(),
  ensureAutoLogin: vi.fn(),
}));
vi.mock('../lib/site-resolver.js', () => ({
  resolveSite: async () => ({ id: 42, name: 'shop', sub_domain: 'shop.example.test', url: 'https://shop.example.test', php_version: '8.2', wp_version: '6.7' }),
}));
vi.mock('../lib/ssh-keys.js', () => ({
  ensureSshAccess: async () => ({ host: 'h', port: 22, username: 'u', domain: 'shop.example.test', privateKeyPath: '/k' }),
}));
vi.mock('../lib/ssh-connection.js', () => ({
  execViaSshToFile: h.execViaSshToFile,
  execViaSsh: vi.fn(() => ({ stdout: '', stderr: '', exitCode: 0 })),
  syncFiles: vi.fn(async () => 0),
  scpUpload: vi.fn(() => 0),
}));
vi.mock('../lib/sftp-sync.js', () => ({ listLocalFiles: vi.fn() }));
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

const COMPLETE_DUMP = `-- MariaDB dump 10.19
/*!40101 SET NAMES utf8mb4 */;
CREATE TABLE \`wp_options\` (
  \`option_id\` bigint(20) unsigned NOT NULL AUTO_INCREMENT,
  \`option_name\` varchar(191) NOT NULL DEFAULT '',
  \`option_value\` longtext NOT NULL,
  PRIMARY KEY (\`option_id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
INSERT INTO \`wp_options\` VALUES (1,'siteurl','https://shop.example.test'),(2,'home','https://shop.example.test'),(3,'blogname','Shop From API');
CREATE TABLE \`wp_posts\` (
  \`ID\` bigint(20) NOT NULL,
  \`post_content\` longtext NOT NULL,
  \`guid\` varchar(255) NOT NULL,
  PRIMARY KEY (\`ID\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE \`wp_postmeta\` (
  \`meta_id\` bigint(20) NOT NULL,
  \`meta_value\` longtext,
  PRIMARY KEY (\`meta_id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE \`wp_comments\` (
  \`comment_ID\` bigint(20) NOT NULL,
  \`comment_content\` text NOT NULL,
  PRIMARY KEY (\`comment_ID\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE \`wp_users\` (
  \`ID\` bigint(20) NOT NULL,
  \`user_login\` varchar(60) NOT NULL,
  PRIMARY KEY (\`ID\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
INSERT INTO \`wp_users\` VALUES (1,'shopadmin');
CREATE TABLE \`wp_usermeta\` (
  \`umeta_id\` bigint(20) NOT NULL,
  \`user_id\` bigint(20) NOT NULL,
  \`meta_key\` varchar(255),
  \`meta_value\` longtext,
  PRIMARY KEY (\`umeta_id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
INSERT INTO \`wp_usermeta\` VALUES (1,1,'wp_capabilities','a:1:{s:13:"administrator";b:1;}');
-- Dump completed on 2026-12-10 10:00:00
`;

/** What `wp db export - | gzip | base64 -w0` prints for a given SQL body. */
const apiOk = (sql: string) => ({ stdout: gzipSync(Buffer.from(sql)).toString('base64'), exitCode: 0, raw: null });

/** Simulate the SSH export: write what the remote stdout carried, return the exit status. */
function sshExport(stdout: string, exitCode: number, stderr = '') {
  h.execViaSshToFile.mockImplementation((_c: unknown, _cmd: string, path: string) => {
    writeFileSync(path, stdout);
    return { exitCode, stderr };
  });
}

async function runClone(...extra: string[]): Promise<{ exitCode: number | undefined; text: string }> {
  const { registerLocalCommand } = await import('../commands/local.js');
  const program = new Command();
  program.exitOverride();
  registerLocalCommand(program);
  let exitCode: number | undefined;
  try {
    // `--site-arg <x>` (test-only) replaces the cloud-site argument; resolveSite is faked anyway.
    const i = extra.indexOf('--site-arg');
    const siteArg = i >= 0 ? extra.splice(i, 2)[1] : 'shop';
    await program.parseAsync(['node', 'instawp', 'local', 'clone', siteArg, '--name', 'shop-local', ...extra]);
  } catch (err) {
    if (!(err instanceof ExitCalled)) throw err;
    exitCode = err.code;
  }
  const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '');
  return { exitCode, text: h.out.map(strip).join('\n') };
}

describe('local clone: the summary and exit code reflect the database outcome', () => {
  beforeEach(() => {
    h.dir = mkdtempSync(join(tmpdir(), 'iwp-clone-test-'));
    h.out = [];
    h.execViaSshToFile.mockReset();
    h.runViaApi.mockReset();
    h.startServer.mockClear();
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new ExitCalled(code); }) as any);
    vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { h.out.push(a.join(' ')); });
    vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { h.out.push(a.join(' ')); });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(h.dir, { recursive: true, force: true });
  });

  it('SSH export fails and the API fallback fails: no success line, exit 1, cause + retry, server not started', async () => {
    sshExport('Welcome to the server\n', 1, 'mysqldump: Got error: 2002: "Can\'t connect to local server through socket \'/run/mysqld/mysqld.sock\'"\n');
    h.runViaApi.mockRejectedValue(new Error('run-cmd timed out'));

    const { exitCode, text } = await runClone('--db-api-fallback');

    expect(exitCode).toBe(1);
    expect(text).not.toContain('Clone complete');
    expect(text).toContain('Clone finished WITHOUT the database.');
    expect(text).toContain("Can't connect to local server through socket");
    expect(text).toContain('run-cmd timed out');
    expect(text).toContain('Retry: instawp local clone shop --name shop-local --force --db-api-fallback');
    expect(h.runViaApi).toHaveBeenCalledWith(42, 'wp db export --single-transaction - | gzip | base64 -w0', { timeoutSeconds: 300 });
    expect(text).not.toContain('Or fall back to the API if SSH fails');
    expect(h.startServer).not.toHaveBeenCalled();
    // The banner the failed export left behind must not have been imported.
    expect(existsSync(join(h.dir, 'wp-content', 'database', '.ht.sqlite'))).toBe(false);
  });

  it('SSH export fails, API fallback returns a complete dump: imports it and reports success', async () => {
    // A partial dump from a dropped SSH session must be discarded, not imported.
    sshExport('CREATE TABLE `partial_marker` (`id` int);\n', 255, 'Connection to h closed by remote host.\n');
    h.runViaApi.mockResolvedValue(apiOk(COMPLETE_DUMP));

    const { exitCode, text } = await runClone('--no-start', '--db-api-fallback');

    expect(exitCode).toBeUndefined();
    expect(text).toContain('Clone complete!');
    expect(text).not.toContain('WITHOUT the database');
    expect(text).toContain('SUCCEED Database exported via API');

    const Database = (await import('better-sqlite3')).default;
    const db = new Database(join(h.dir, 'wp-content', 'database', '.ht.sqlite'), { readonly: true });
    try {
      const blogname = db.prepare("SELECT option_value FROM wp_options WHERE option_name='blogname'").get() as any;
      expect(blogname.option_value).toBe('Shop From API');
      const partial = db.prepare("SELECT name FROM sqlite_master WHERE name='partial_marker'").get();
      expect(partial).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it.each([
    // Valid SQL that imports cleanly — only the missing trailer says it was cut off.
    ['a dump without its completion trailer', COMPLETE_DUMP.replace(/-- Dump completed.*\n/, ''), 'is incomplete'],
    ['an empty dump (wp db export failed inside the pipe)', '', 'empty database dump'],
  ])('API fallback returning %s is not treated as success', async (_label, body, reason) => {
    sshExport('', 1, 'Error: export failed\n');
    h.runViaApi.mockResolvedValue(apiOk(body));

    const { exitCode, text } = await runClone('--no-start', '--db-api-fallback');

    expect(exitCode).toBe(1);
    expect(text).not.toContain('Clone complete');
    expect(text).toContain('Clone finished WITHOUT the database.');
    expect(text).toContain(reason);
  });

  it('API fallback returning an error message instead of a dump is not treated as success', async () => {
    sshExport('', 1, 'Error: export failed\n');
    h.runViaApi.mockResolvedValue({ stdout: 'Error: Error establishing a database connection.', exitCode: 0, raw: null });

    const { exitCode, text } = await runClone('--no-start', '--db-api-fallback');

    expect(exitCode).toBe(1);
    expect(text).toContain('Error establishing a database connection');
    expect(text).not.toContain('Clone complete');
  });

  it('API fallback: WP-CLI error lines ahead of an empty gzip (real run-cmd output) name the cause', async () => {
    // Captured from run-cmd on a PPU sandbox: stderr and stdout come back together,
    // and the failed export inside the pipe still yields a valid, empty gzip.
    sshExport('', 1, 'Error: export failed\n');
    h.runViaApi.mockResolvedValue({
      stdout: 'Error: This does not seem to be a WordPress installation.\nThe used path is: /nonexistent/\nPass --path=`path/to/wordpress` or run `wp core download`.\nH4sIAAAAAAAAAwMAAAAAAAAAAAA=',
      exitCode: 0,
      raw: null,
    });

    const { exitCode, text } = await runClone('--no-start', '--db-api-fallback');

    expect(exitCode).toBe(1);
    expect(text).toContain('the API returned an empty database dump (Error: This does not seem to be a WordPress installation.)');
    expect(text).not.toContain('Clone complete');
  });

  it('API fallback: a PHP warning printed before a complete dump does not break it', async () => {
    sshExport('', 1, 'Error: export failed\n');
    const ok = apiOk(COMPLETE_DUMP);
    h.runViaApi.mockResolvedValue({ ...ok, stdout: 'PHP Deprecated:  Creation of dynamic property in /x.php on line 3\n' + ok.stdout });

    const { exitCode, text } = await runClone('--no-start', '--db-api-fallback');

    expect(exitCode).toBeUndefined();
    expect(text).toContain('Clone complete!');
  });

  it('API fallback: a non-zero run-cmd exit is a failure even if the output decodes', async () => {
    sshExport('', 1, 'Error: export failed\n');
    h.runViaApi.mockResolvedValue({ ...apiOk(COMPLETE_DUMP), exitCode: 1 });

    const { exitCode, text } = await runClone('--no-start', '--db-api-fallback');

    expect(exitCode).toBe(1);
    expect(text).toContain('run-cmd exited with code 1');
    expect(text).not.toContain('Clone complete');
  });

  it('without --db-api-fallback: no API call (run-cmd logs the whole dump), exit 1, hint names the flag', async () => {
    sshExport('', 1, 'Error: export failed\n');

    const { exitCode, text } = await runClone('--no-start');

    expect(h.runViaApi).not.toHaveBeenCalled();
    expect(exitCode).toBe(1);
    expect(text).toContain('Clone finished WITHOUT the database.');
    expect(text).toContain('Retry: instawp local clone shop --name shop-local --force');
    expect(text).toContain("Or fall back to the API if SSH fails (keeps a copy of the database in the site's command log): instawp local clone shop --name shop-local --force --db-api-fallback");
    expect(text).not.toContain('Clone complete');
  });

  it('retry command quotes a site argument with spaces and quotes', async () => {
    sshExport('', 1, 'Error: export failed\n');

    const { text } = await runClone('--no-start', '--site-arg', "Bob's Shop");

    expect(text).toContain(`instawp local clone 'Bob'\\''s Shop' --name shop-local --force`);
  });

  it('SSH export exits 0 with an empty dump: treated as a failure and retried over the API', async () => {
    sshExport('', 0);
    h.runViaApi.mockRejectedValue(new Error('Request failed with status code 500'));

    const { exitCode, text } = await runClone('--no-start', '--db-api-fallback');

    expect(h.runViaApi).toHaveBeenCalledTimes(1);
    expect(exitCode).toBe(1);
    expect(text).toContain('wp db export returned an empty dump');
    expect(text).not.toContain('Clone complete');
  });

  it('export succeeds but the import fails: no success line, exit 1', async () => {
    // Valid SQL, but no wp_options table — the URL rewrite step cannot run.
    sshExport('CREATE TABLE `other` (\n  `id` int(11) NOT NULL\n) ENGINE=InnoDB;\n-- Dump completed on 2026-12-10\n', 0);

    const { exitCode, text } = await runClone();

    expect(h.runViaApi).not.toHaveBeenCalled();
    expect(exitCode).toBe(1);
    expect(text).toContain('Clone finished WITHOUT the database.');
    expect(text).toContain('could not be imported');
    expect(text).toContain('no such table: wp_options');
    expect(text).toContain('Fix the cause above, then re-run: instawp local clone shop --name shop-local --force');
    expect(text).not.toContain('Retry:');
    expect(h.startServer).not.toHaveBeenCalled();
  });

  it('happy path over SSH: success line, no API call, server started', async () => {
    sshExport(COMPLETE_DUMP, 0);

    const { exitCode, text } = await runClone();

    expect(exitCode).toBeUndefined();
    expect(h.runViaApi).not.toHaveBeenCalled();
    expect(text).toContain('Clone complete!');
    expect(text).toContain('admin: shopadmin');
    expect(h.startServer).toHaveBeenCalledTimes(1);
  });
});
