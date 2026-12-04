import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { gunzipSync, gzipSync } from 'node:zlib';
import { PRICING_VERSION } from '@aiusage/shared';
import type { AntigravityConversation, AntigravityUsage } from './scanners/antigravity-db.js';

const CACHE_SCHEMA_VERSION = 3;
const MAX_ENTRIES_PER_BUCKET = 5_000;

export interface CachedAntigravityRecord {
  input: number;
  cached: number;
  cacheWrite: number;
  output: number;
  reasoning: number;
  model: string;
  modelId?: number;
  modelPriority?: 1 | 2;
  timestampMs: number | null;
  timestampPriority?: 1 | 2;
  responseId?: string;
  providerMessageId?: string;
  messageId?: string;
  fallbackId: string;
  sourceId?: string;
  sourceIds?: string[];
}

export interface CachedAntigravityEntry {
  mtimeMs: number;
  size: number;
  walMtimeMs: number;
  walSize: number;
  accessedAt: number;
  sessionId: string;
  project: string;
  records: CachedAntigravityRecord[];
  learnedModels?: Array<[number, string | null]>;
}

export interface CachedCodexUsageEvent {
  usageDate: string;
  signature: string;
  model: string;
  project: string;
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
  costUSD?: number;
  pricingVersion?: string;
}

export interface CachedCodexUsageEntry {
  mtimeMs: number;
  size: number;
  serviceTier: string | null;
  accessedAt: number;
  events: CachedCodexUsageEvent[];
}

export interface CachedCodexActivityRecord {
  usageDate: string;
  project: string;
  sessionId: string;
  kind: string;
  name: string;
  confidence: 'exact' | 'proxy';
  dedupeKey: string;
  amount?: number;
}

export interface CachedCodexActivityUserMessage {
  usageDate: string;
  project: string;
  sessionId: string;
  timestamp: string;
  /** SHA-256 digest of normalized message text (never stores raw prompt text). */
  contentHash?: string;
  chars: number;
  fallbackKey: string;
}

export interface CachedCodexActivityFile {
  sessions: string[];
  records: CachedCodexActivityRecord[];
  userMessages: CachedCodexActivityUserMessage[];
}

export interface CachedCodexActivityEntry {
  mtimeMs: number;
  size: number;
  accessedAt: number;
  data: CachedCodexActivityFile;
}

interface ScanCacheDisk {
  version: number;
  pricingVersion: string;
  timeZone: string;
  antigravity: Record<string, CachedAntigravityEntry>;
  codex: Record<string, CachedCodexUsageEntry>;
  codexActivity: Record<string, CachedCodexActivityEntry>;
}

export interface ScanCacheOptions {
  cachePath?: string;
  disabled?: boolean;
}

function currentTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || `offset:${new Date().getTimezoneOffset()}`;
  } catch {
    return `offset:${new Date().getTimezoneOffset()}`;
  }
}

export function defaultScanCachePath(): string {
  return process.env.AIUSAGE_SCAN_CACHE_PATH?.trim() || join(homedir(), '.aiusage', 'scan-cache.json.gz');
}

function isCacheDisabledByEnv(): boolean {
  return process.env.AIUSAGE_NO_CACHE === '1' || Boolean(process.env.VITEST);
}

export class ScanCache {
  readonly path: string;
  readonly disabled: boolean;
  private data: ScanCacheDisk;
  private dirty = false;

  constructor(path: string, disabled: boolean, data: ScanCacheDisk) {
    this.path = path;
    this.disabled = disabled;
    this.data = data;
  }

  get isDirty(): boolean {
    return this.dirty;
  }

  getAntigravity(
    filePath: string,
    mtimeMs: number,
    size: number,
    walMtimeMs: number,
    walSize: number,
  ): AntigravityConversation | undefined {
    if (this.disabled) return undefined;
    const entry = this.data.antigravity[filePath];
    if (!entry) return undefined;
    if (
      entry.mtimeMs !== mtimeMs
      || entry.size !== size
      || entry.walMtimeMs !== walMtimeMs
      || entry.walSize !== walSize
    ) {
      return undefined;
    }
    entry.accessedAt = Date.now();
    return {
      sessionId: entry.sessionId,
      project: entry.project,
      records: entry.records.map((r): AntigravityUsage => ({
        input: r.input,
        cached: r.cached,
        cacheWrite: r.cacheWrite,
        output: r.output,
        reasoning: r.reasoning,
        model: r.model,
        ...(r.modelId !== undefined ? { modelId: r.modelId } : {}),
        ...(r.modelPriority !== undefined ? { modelPriority: r.modelPriority } : {}),
        timestamp: r.timestampMs !== null ? new Date(r.timestampMs) : null,
        ...(r.timestampPriority !== undefined ? { timestampPriority: r.timestampPriority } : {}),
        responseId: r.responseId ?? '',
        providerMessageId: r.providerMessageId ?? '',
        messageId: r.messageId ?? '',
        fallbackId: r.fallbackId,
        identityScope: entry.sessionId,
        ...(r.sourceId !== undefined ? { sourceId: r.sourceId } : {}),
        ...(r.sourceIds !== undefined ? { sourceIds: r.sourceIds } : {}),
      })),
      ...(entry.learnedModels ? { learnedModels: new Map(entry.learnedModels) } : {}),
    };
  }

  setAntigravity(
    filePath: string,
    mtimeMs: number,
    size: number,
    walMtimeMs: number,
    walSize: number,
    conversation: AntigravityConversation,
  ): void {
    if (this.disabled) return;
    this.data.antigravity[filePath] = {
      mtimeMs,
      size,
      walMtimeMs,
      walSize,
      accessedAt: Date.now(),
      sessionId: conversation.sessionId,
      project: conversation.project,
      records: conversation.records.map((r): CachedAntigravityRecord => {
        const hasSourceIds = Boolean(r.sourceIds && r.sourceIds.length > 0);
        return {
          input: r.input,
          cached: r.cached,
          cacheWrite: r.cacheWrite,
          output: r.output,
          reasoning: r.reasoning,
          model: r.model,
          ...(r.modelId !== undefined ? { modelId: r.modelId } : {}),
          ...(r.modelPriority !== undefined ? { modelPriority: r.modelPriority } : {}),
          timestampMs: r.timestamp ? r.timestamp.getTime() : null,
          ...(r.timestampPriority !== undefined ? { timestampPriority: r.timestampPriority } : {}),
          ...(r.responseId ? { responseId: r.responseId } : {}),
          ...(r.providerMessageId ? { providerMessageId: r.providerMessageId } : {}),
          ...(r.messageId ? { messageId: r.messageId } : {}),
          fallbackId: r.fallbackId,
          ...(!hasSourceIds && r.sourceId ? { sourceId: r.sourceId } : {}),
          ...(hasSourceIds ? { sourceIds: r.sourceIds } : {}),
        };
      }),
      ...(conversation.learnedModels && conversation.learnedModels.size > 0
        ? { learnedModels: [...conversation.learnedModels.entries()] }
        : {}),
    };
    this.dirty = true;
  }

  getCodexUsage(
    filePath: string,
    mtimeMs: number,
    size: number,
    serviceTier: string | null,
  ): CachedCodexUsageEvent[] | undefined {
    if (this.disabled) return undefined;
    const entry = this.data.codex[filePath];
    if (!entry) return undefined;
    if (entry.mtimeMs !== mtimeMs || entry.size !== size || entry.serviceTier !== serviceTier) {
      return undefined;
    }
    entry.accessedAt = Date.now();
    return entry.events;
  }

  setCodexUsage(
    filePath: string,
    mtimeMs: number,
    size: number,
    serviceTier: string | null,
    events: CachedCodexUsageEvent[],
  ): void {
    if (this.disabled) return;
    this.data.codex[filePath] = {
      mtimeMs,
      size,
      serviceTier,
      accessedAt: Date.now(),
      events,
    };
    this.dirty = true;
  }

  getCodexActivity(
    filePath: string,
    mtimeMs: number,
    size: number,
  ): CachedCodexActivityFile | undefined {
    if (this.disabled) return undefined;
    const entry = this.data.codexActivity[filePath];
    if (!entry) return undefined;
    if (entry.mtimeMs !== mtimeMs || entry.size !== size) {
      return undefined;
    }
    entry.accessedAt = Date.now();
    return entry.data;
  }

  setCodexActivity(
    filePath: string,
    mtimeMs: number,
    size: number,
    data: CachedCodexActivityFile,
  ): void {
    if (this.disabled) return;
    this.data.codexActivity[filePath] = {
      mtimeMs,
      size,
      accessedAt: Date.now(),
      data,
    };
    this.dirty = true;
  }

  async save(): Promise<void> {
    if (this.disabled || !this.dirty) return;
    pruneBucket(this.data.antigravity);
    pruneBucket(this.data.codex);
    pruneBucket(this.data.codexActivity);
    try {
      await mkdir(dirname(this.path), { recursive: true });
      const tmpPath = `${this.path}.${process.pid}.${Date.now()}.tmp`;
      const payload = gzipSync(Buffer.from(JSON.stringify(this.data), 'utf-8'), { level: 1 });
      await writeFile(tmpPath, payload);
      await rename(tmpPath, this.path);
      this.dirty = false;
    } catch {
      // Cache persistence is strictly best-effort and must never fail a scan/sync.
    }
  }
}

function pruneBucket<T extends { accessedAt: number }>(bucket: Record<string, T>): void {
  const keys = Object.keys(bucket);
  if (keys.length <= MAX_ENTRIES_PER_BUCKET) return;
  keys.sort((a, b) => (bucket[a]?.accessedAt ?? 0) - (bucket[b]?.accessedAt ?? 0));
  const removeCount = keys.length - MAX_ENTRIES_PER_BUCKET;
  for (let i = 0; i < removeCount; i += 1) {
    delete bucket[keys[i]!];
  }
}

function emptyDiskData(): ScanCacheDisk {
  return {
    version: CACHE_SCHEMA_VERSION,
    pricingVersion: PRICING_VERSION,
    timeZone: currentTimeZone(),
    antigravity: {},
    codex: {},
    codexActivity: {},
  };
}

let activeCachePromise: Promise<ScanCache> | undefined;
let activeCachePath: string | undefined;

export async function loadScanCache(options: ScanCacheOptions = {}): Promise<ScanCache> {
  const disabled = options.disabled ?? (options.cachePath === undefined && isCacheDisabledByEnv());
  const path = options.cachePath ?? defaultScanCachePath();
  if (disabled) {
    return new ScanCache(path, true, emptyDiskData());
  }

  let data = emptyDiskData();
  try {
    const buf = await readFile(path);
    const isGzip = buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b;
    const raw = (isGzip ? gunzipSync(buf) : buf).toString('utf-8');
    const parsed = JSON.parse(raw) as Partial<ScanCacheDisk>;
    if (parsed && parsed.version === CACHE_SCHEMA_VERSION) {
      const tz = currentTimeZone();
      // Antigravity stores UTC timestamps and raw tokens, so it survives pricing/timezone changes.
      if (parsed.antigravity && typeof parsed.antigravity === 'object') {
        data.antigravity = parsed.antigravity;
      }
      if (parsed.timeZone === tz) {
        if (parsed.codexActivity && typeof parsed.codexActivity === 'object') {
          data.codexActivity = parsed.codexActivity;
        }
        if (parsed.pricingVersion === PRICING_VERSION && parsed.codex && typeof parsed.codex === 'object') {
          data.codex = parsed.codex;
        }
      }
    }
  } catch {
    // Missing or corrupt cache file is harmless; rebuild lazily.
  }

  return new ScanCache(path, false, data);
}

/**
 * Process-scoped shared scan cache so `scanDates` + `buildActivityReport` in `sync`
 * share one in-memory instance and flush once cleanly.
 */
export function getSharedScanCache(): Promise<ScanCache> {
  if (isCacheDisabledByEnv()) {
    return Promise.resolve(new ScanCache(defaultScanCachePath(), true, emptyDiskData()));
  }
  const path = defaultScanCachePath();
  if (!activeCachePromise || activeCachePath !== path) {
    activeCachePath = path;
    activeCachePromise = loadScanCache({ cachePath: path, disabled: false });
  }
  return activeCachePromise;
}

export async function flushSharedScanCache(): Promise<void> {
  if (!activeCachePromise) return;
  const cache = await activeCachePromise;
  await cache.save();
}

export function resetSharedScanCache(): void {
  activeCachePromise = undefined;
  activeCachePath = undefined;
}
