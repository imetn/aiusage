import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildLaunchdPlist, parseInterval, resolveCommandPaths, rotateSyncLogIfNeeded } from '../schedule.js';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe('schedule', () => {
  it('resolves volatile command shims to the stable package script', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aiusage-schedule-'));
    tempDirs.push(root);

    const stableScript = join(root, 'node_modules', '@aiusage', 'cli', 'dist', 'cli.js');
    await mkdir(dirname(stableScript), { recursive: true });
    await writeFile(stableScript, '#!/usr/bin/env node\n', 'utf-8');

    const shimPath = join(root, 'fnm_multishells', '1234', 'bin', 'aiusage');
    await mkdir(dirname(shimPath), { recursive: true });
    await symlink(stableScript, shimPath);

    const originalArgv = process.argv;
    process.argv = [originalArgv[0] ?? 'node', shimPath];
    try {
      const paths = resolveCommandPaths();
      await expect(realpath(paths.scriptPath)).resolves.toBe(await realpath(stableScript));
    } finally {
      process.argv = originalArgv;
    }
  });

  it('parses schedule intervals', () => {
    expect(parseInterval('5m')).toEqual({ seconds: 300, label: '5m' });
    expect(parseInterval('2h')).toEqual({ seconds: 7200, label: '2h' });
  });

  it('builds launchd plist with background QoS and low-priority I/O', () => {
    const plist = buildLaunchdPlist('/usr/local/bin/node', '/opt/aiusage/cli.js', 1800, '/tmp/sync.log');
    expect(plist).toContain('<key>ProcessType</key>\n  <string>Background</string>');
    expect(plist).toContain('<key>LowPriorityIO</key>\n  <true/>');
    expect(plist).toContain('<key>Nice</key>\n  <integer>10</integer>');
    expect(plist).toContain('<integer>1800</integer>');
    expect(plist).toContain('<string>--lookback</string>\n    <string>1</string>');
  });

  it('rotates sync.log only when exceeding the max byte threshold', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aiusage-logrot-'));
    tempDirs.push(root);
    const logPath = join(root, 'sync.log');

    await writeFile(logPath, 'small log\n', 'utf-8');
    await expect(rotateSyncLogIfNeeded(logPath, 1024)).resolves.toBe(false);

    await writeFile(logPath, 'x'.repeat(2048), 'utf-8');
    await expect(rotateSyncLogIfNeeded(logPath, 1024)).resolves.toBe(true);
    await expect(stat(logPath)).rejects.toThrow();
    await expect(readFile(`${logPath}.1`, 'utf-8')).resolves.toHaveLength(2048);
  });
});
