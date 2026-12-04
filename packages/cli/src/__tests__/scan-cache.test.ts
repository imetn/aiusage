import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { gunzipSync } from 'node:zlib';
import { loadScanCache } from '../scan-cache.js';
import { readAntigravityConversation } from '../scanners/antigravity-db.js';
import { scanAntigravityDates } from '../scanners/antigravity.js';
import { scanCodexDates } from '../scanners/codex.js';
import { scanCopilotVscodeDates } from '../scanners/copilot-vscode.js';
import { buildActivityReport, prewarmCodexUnifiedCache } from '../activity.js';

type Field = [number, number | bigint | string | Buffer];
function vint(value: number | bigint): Buffer {
  const bytes: number[] = [];
  let remaining = BigInt(value);
  do {
    const byte = Number(remaining & 127n);
    remaining >>= 7n;
    bytes.push(byte | (remaining ? 128 : 0));
  } while (remaining);
  return Buffer.from(bytes);
}
function proto(...fields: Field[]): Buffer {
  return Buffer.concat(fields.flatMap(([field, value]) => {
    if (typeof value === 'number' || typeof value === 'bigint') return [vint(field * 8), vint(value)];
    const buffer = typeof value === 'string' ? Buffer.from(value) : value;
    return [vint(field * 8 + 2), vint(buffer.length), buffer];
  }));
}
function gen(value: Buffer, model: string, seconds: number): Buffer {
  return proto([1, proto([4, value], [21, model], [9, proto([4, proto([1, seconds])])])]);
}

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'aiusage-perf-cache-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('performance & scan cache', () => {
  it('opens idle checkpointed WAL Antigravity DBs without creating -shm files', async () => {
    const convDir = join(dir, 'agy', 'conversations');
    await mkdir(convDir, { recursive: true });
    const dbPath = join(convDir, 'idle-wal.db');
    const tsSec = Date.parse('2026-11-30T10:00:00Z') / 1000;

    const db = new DatabaseSync(dbPath);
    try {
      db.exec('PRAGMA journal_mode = WAL; CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB); CREATE TABLE trajectory_metadata_blob (data BLOB)');
      db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(1, gen(proto([2, 120], [3, 40], [11, 'resp-1']), 'Gemini 4 Neon (High)', tsSec));
    } finally {
      db.close();
    }

    // Simulate an idle WAL database with an empty 0-byte -wal file from 5 minutes ago.
    await writeFile(`${dbPath}-wal`, Buffer.alloc(0));
    const fiveMinAgo = new Date(Date.now() - 5 * 60_000);
    await utimes(dbPath, fiveMinAgo, fiveMinAgo);
    await utimes(`${dbPath}-wal`, fiveMinAgo, fiveMinAgo);

    const conv = await readAntigravityConversation(dbPath);
    expect(conv.records).toHaveLength(1);
    expect(conv.records[0].input).toBe(120);

    const files = await readdir(convDir);
    expect(files).not.toContain('idle-wal.db-shm');
  });

  it('skips stale Antigravity DBs outside targetDates mtime window and caches recent DBs across runs', async () => {
    const agyRoot = join(dir, 'agy');
    const convDir = join(agyRoot, 'conversations');
    await mkdir(convDir, { recursive: true });

    // Stale DB from 2026-10-01 — corrupt blob would throw if opened, proving mtime skip works.
    const oldPath = join(convDir, 'old-stale.db');
    const oldDb = new DatabaseSync(oldPath);
    oldDb.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)');
    oldDb.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(1, Buffer.from([0x0a, 0xff]));
    oldDb.close();
    const octDate = new Date('2026-10-01T12:00:00Z');
    await utimes(oldPath, octDate, octDate);

    // Recent DB for 2026-11-30
    const recentPath = join(convDir, 'recent.db');
    const tsSec = Date.parse('2026-11-30T12:00:00Z') / 1000;
    const recentDb = new DatabaseSync(recentPath);
    recentDb.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE trajectory_metadata_blob (data BLOB)');
    recentDb.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(1, gen(proto([2, 200], [3, 50], [11, 'recent-1']), 'Gemini 4 Neon (High)', tsSec));
    recentDb.close();

    const cachePath = join(dir, 'scan-cache.json');
    const cache1 = await loadScanCache({ cachePath, disabled: false });
    const first = await scanAntigravityDates(['2026-11-30'], agyRoot, undefined, cache1);
    expect(first.get('2026-11-30')?.[0]).toMatchObject({ inputTokens: 200, outputTokens: 50 });
    expect(cache1.isDirty).toBe(true);
    await cache1.save();

    // Second run with persisted cache: cache hit should not mark cache dirty
    const cache2 = await loadScanCache({ cachePath, disabled: false });
    const second = await scanAntigravityDates(['2026-11-30'], agyRoot, undefined, cache2);
    expect(second.get('2026-11-30')?.[0]).toMatchObject({ inputTokens: 200, outputTokens: 50 });
    expect(cache2.isDirty).toBe(false);
  });

  it('prewarms Codex usage + activity in one pass without storing raw prompt text in cache', async () => {
    const codexDir = join(dir, 'codex');
    const sessionsDir = join(codexDir, 'sessions', '2026', '11', '30');
    await mkdir(sessionsDir, { recursive: true });
    const sessionFile = join(sessionsDir, 'rollout-test.jsonl');
    const secretPrompt = 'TOP_SECRET_USER_PROMPT_SHOULD_NOT_BE_CACHED';

    await writeFile(sessionFile, [
      JSON.stringify({ type: 'session_meta', timestamp: '2026-11-30T12:00:00Z', payload: { id: 'sess-1', cwd: '/work/demo' } }),
      JSON.stringify({ type: 'turn_context', timestamp: '2026-11-30T12:00:01Z', payload: { model: 'gpt-5.4', cwd: '/work/demo' } }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-11-30T12:00:02Z', payload: { type: 'user_message', message: secretPrompt } }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-11-30T12:00:03Z', payload: { type: 'function_call', name: 'shell', call_id: 'call-1', arguments: '{"cmd":"ls"}' } }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-11-30T12:00:04Z', payload: { type: 'function_call_output', call_id: 'call-1', output: 'x'.repeat(10000) } }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-11-30T12:00:05Z',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 1000, cached_input_tokens: 200, output_tokens: 300, reasoning_output_tokens: 50 },
            last_token_usage: { input_tokens: 1000, cached_input_tokens: 200, output_tokens: 300, reasoning_output_tokens: 50 },
          },
        },
      }),
    ].join('\n') + '\n');

    const cachePath = join(dir, 'codex-cache.json');
    const cache1 = await loadScanCache({ cachePath, disabled: false });
    await prewarmCodexUnifiedCache(['2026-11-30'], codexDir, cache1);
    await cache1.save();

    // Ensure raw prompt text is never persisted to disk cache (even after decompressing)
    const rawCacheBuf = await readFile(cachePath);
    const rawCacheText = gunzipSync(rawCacheBuf).toString('utf-8');
    expect(rawCacheText).not.toContain(secretPrompt);

    // Warm reads with aliases applied dynamically
    const cache2 = await loadScanCache({ cachePath, disabled: false });
    const usage = await scanCodexDates(['2026-11-30'], codexDir, { '/work/demo': 'Demo Alias' }, cache2);
    const activity = await buildActivityReport('today', {
      dates: ['2026-11-30'],
      codexDir,
      claudeProjectsDirs: [],
      projectAliases: { '/work/demo': 'Demo Alias' },
      cache: cache2,
    });

    expect(cache2.isDirty).toBe(false);
    expect(usage.get('2026-11-30')?.[0]).toMatchObject({
      model: 'gpt-5.4',
      projectAlias: 'Demo Alias',
      inputTokens: 800,
      cachedInputTokens: 200,
      outputTokens: 250,
      reasoningOutputTokens: 50,
    });
    expect(activity.totals.userMessageCount).toBe(1);
    expect(activity.totals.userMessageChars).toBe(secretPrompt.length);
    expect(activity.items.some(item => item.kind === 'function_call' && item.name === 'shell' && item.projectAlias === 'Demo Alias')).toBe(true);
  });

  it('skips stale copilot-vscode chatSessions older than targetDates', async () => {
    const wsDir = join(dir, 'workspaceStorage', 'ws-old', 'chatSessions');
    await mkdir(wsDir, { recursive: true });
    const staleFile = join(wsDir, 'old.json');
    await writeFile(staleFile, '{invalid-json-would-be-ignored-and-never-read');
    const oldDate = new Date('2025-01-01T00:00:00Z');
    await utimes(staleFile, oldDate, oldDate);

    const res = await scanCopilotVscodeDates(['2026-11-30'], join(dir, 'missing-logs'), undefined, join(dir, 'workspaceStorage'));
    expect(res.get('2026-11-30')).toEqual([]);
  });
});
