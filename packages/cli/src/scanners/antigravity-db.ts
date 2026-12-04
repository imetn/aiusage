import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { open, stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseTs } from './utils.js';

// Wire fields and deduplication behavior adapted from VibeCafé/vibe-usage,
// src/parsers/antigravity-db.js and antigravity.js, MIT (2026 VibeCafé).
// Only usage, model, timestamp and workspace metadata are selected.
type Fields = Map<number, Array<number | bigint | Buffer>>;
type SqliteRow = { kind: string; idx: number; value: Uint8Array | string | null };
interface SqliteDatabase {
  prepare(sql: string): { all(): unknown[] };
  exec(sql: string): void;
  close(): void;
}
interface SqliteModule {
  DatabaseSync: new (path: string, options: { readOnly: boolean }) => SqliteDatabase;
}

const IMMUTABLE_IDLE_MS = 60_000;

export interface AntigravityUsage {
  input: number;
  cached: number;
  cacheWrite: number;
  output: number;
  reasoning: number;
  model: string;
  modelId?: number;
  /** 2 = authoritative model on this record; 1 = same-index step fallback on gen_metadata. */
  modelPriority?: 1 | 2;
  timestamp: Date | null;
  /** 2 = authoritative per-call clock (step or gen chat.9.4); 1 = same-index step fallback on gen_metadata. */
  timestampPriority?: 1 | 2;
  responseId: string;
  providerMessageId: string;
  messageId: string;
  fallbackId: string;
  /** Local provenance for message-scoped IDs and copies without request IDs. */
  identityScope?: string;
  sourceId?: string;
  sourceIds?: string[];
}

export interface AntigravityConversation {
  sessionId: string;
  project: string;
  records: AntigravityUsage[];
  learnedModels?: Map<number, string | null>;
}

/**
 * Offline fallback for Antigravity numeric model IDs when records omit string model names.
 * Cross-checked against T3 Code's antigravityUsageReader.ts.
 */
export const ANTIGRAVITY_MODEL_IDS: Readonly<Record<number, string>> = {
  246: 'gemini-2.5-pro',
  312: 'gemini-2.5-flash',
  313: 'gemini-2.5-flash-thinking',
  329: 'gemini-2.5-flash-thinking',
  330: 'gemini-2.5-flash-lite',
  281: 'claude-sonnet-4',
  282: 'claude-sonnet-4',
  290: 'claude-opus-4',
  291: 'claude-opus-4',
  333: 'claude-sonnet-4-5',
  334: 'claude-sonnet-4-5',
  340: 'claude-haiku-4-5',
  341: 'claude-haiku-4-5',
  342: 'gpt-oss-120b-medium',
  1026: 'claude-opus-4-6',
  1035: 'claude-sonnet-4-6',
  1016: 'gemini-3.1-pro',
  1036: 'gemini-3.1-pro',
  1037: 'gemini-3.1-pro',
  1018: 'gemini-3-flash-preview',
  1084: 'gemini-3-flash-preview',
  1047: 'gemini-3-flash-preview',
  1020: 'gemini-3.5-flash-medium',
  1021: 'gemini-3.1-flash-image',
  1050: 'gemini-3.1-flash-lite',
  1071: 'gemini-3.6-flash-high',
  1072: 'gemini-3.6-flash-medium',
  1073: 'gemini-3.6-flash-low',
  1132: 'gemini-3.5-flash-high',
  1133: 'gemini-3.5-flash-high',
  1187: 'gemini-3.5-flash-extra-low',
  1196: 'gemini-3.6-flash',
  1266: 'gemini-3.6-flash',
  1298: 'gemini-3.7-flash-high',
  1299: 'gemini-3.7-flash-medium',
  1300: 'gemini-3.7-flash-low',
  1301: 'gemini-3.7-flash-tiered',
  1318: 'gemini-3.8-flash-high',
  1319: 'gemini-3.8-flash-medium',
  1320: 'gemini-3.8-flash-low',
  1322: 'gemini-3.8-flash-tiered',
  1402: 'claude-opus-5-5',
  1417: 'gemini-4-argon',
  1418: 'gemini-4-argon',
  1419: 'gemini-4-argon',
  1532: 'gemini-4-neon-high',
  1534: 'gemini-4-neon-low',
  1535: 'gemini-4-neon-xhigh',
  1537: 'gemini-pro-orchestrator-neon',
};

export function isConcreteAntigravityModel(model: string): boolean {
  return /^(?:gemini-\d|claude-(?:sonnet|opus|haiku|fable|mythos)-\d|gpt-)/.test(model)
    && !/^gemini-3-flash-(?:agent(?:-[ab])?|[ab])$/.test(model);
}

export function rememberAntigravityModel(
  models: Map<number, string | null>,
  id: number | undefined,
  model: string | null,
): void {
  if (!id || id <= 0) return;
  const previous = models.get(id);
  models.set(id, previous === undefined || previous === model ? model : null);
}

let sqliteModule: Promise<SqliteModule | null> | undefined;

function varint(buffer: Buffer, offset: number): [bigint, number] {
  let value = 0n;
  for (let shift = 0n; shift < 70n; shift += 7n) {
    if (offset >= buffer.length) throw new Error('Truncated protobuf varint');
    const byte = buffer[offset++];
    value |= BigInt(byte & 127) << shift;
    if ((byte & 128) === 0) {
      if (value > 0xffff_ffff_ffff_ffffn) throw new Error('Oversized protobuf integer');
      return [value, offset];
    }
  }
  throw new Error('Oversized protobuf varint');
}

export function decodeAntigravityMessage(buffer: Buffer): Fields {
  const fields: Fields = new Map();
  let offset = 0;
  while (offset < buffer.length) {
    let rawTag: bigint;
    [rawTag, offset] = varint(buffer, offset);
    if (rawTag > 0xffff_ffffn) throw new Error('Invalid protobuf tag');
    const tag = Number(rawTag);
    const field = Math.floor(tag / 8);
    const wire = tag % 8;
    if (field < 1 || field > 536_870_911) throw new Error('Invalid protobuf field');
    let value: number | bigint | Buffer;
    if (wire === 0) {
      [value, offset] = varint(buffer, offset);
      if (value <= BigInt(Number.MAX_SAFE_INTEGER)) value = Number(value);
    } else {
      let length: number;
      if (wire === 2) {
        let rawLength: bigint;
        [rawLength, offset] = varint(buffer, offset);
        if (rawLength > BigInt(buffer.length - offset)) throw new Error('Truncated protobuf field');
        length = Number(rawLength);
      }
      else if (wire === 1) length = 8;
      else if (wire === 5) length = 4;
      else throw new Error('Unsupported protobuf wire type');
      if (length > buffer.length - offset) throw new Error('Truncated protobuf field');
      value = buffer.subarray(offset, offset + length);
      offset += length;
    }
    const values = fields.get(field) ?? [];
    values.push(value);
    fields.set(field, values);
  }
  return fields;
}

function number(fields: Fields, field: number): number | undefined {
  if (fields.get(field)?.some(value => typeof value === 'bigint')) throw new Error('Unsafe protobuf usage integer');
  return fields.get(field)?.find((value): value is number => typeof value === 'number');
}
function bytes(fields: Fields, field: number): Buffer | undefined {
  return fields.get(field)?.find((value): value is Buffer => Buffer.isBuffer(value));
}
function text(fields: Fields, field: number): string {
  return bytes(fields, field)?.toString('utf8') ?? '';
}
function message(fields: Fields, field: number): Fields {
  const buffer = bytes(fields, field);
  return buffer ? decodeAntigravityMessage(buffer) : new Map();
}
function clock(fields: Fields): Date | null {
  const seconds = number(fields, 1);
  if (!seconds) return null;
  const base = parseTs(seconds);
  if (!base) return null;
  const nanos = number(fields, 2);
  if (nanos && nanos > 0 && nanos < 1_000_000_000) {
    return new Date(base.getTime() + Math.floor(nanos / 1_000_000));
  }
  return base;
}

export function normalizeAntigravityModel(raw: string): string {
  const value = raw.trim();
  if (!value) return 'unknown';
  const display = /^(Gemini|Claude|GPT[- ]OSS)\s+(.+?)(?:\s+\((Low|Medium|High|XHigh|Max)\))?$/i.exec(value);
  if (!display) return value;
  const family = display[1].toLowerCase().replace(/\s+/g, '-');
  let model = display[2].toLowerCase().replace(/\s+/g, '-');
  if (family === 'claude') model = model.replace(/(\d)\.(\d)/g, '$1-$2');
  return [family, model, display[3]?.toLowerCase()].filter(Boolean).join('-');
}

function unresolvedModel(model: string): boolean {
  return model === 'unknown' || /^antigravity-model-\d+$/.test(model)
    || /orchestrator|^(?:gemini[-_ ])?(?:default|auto)$/i.test(model);
}

function callModel(display: string, response: string, stepModel: string): string {
  const candidates = [display, response, stepModel].filter(value => value && value !== 'unknown');
  // These labels select a workflow/router rather than the billed executor.
  const concrete = candidates.find(value => !unresolvedModel(value));
  return normalizeAntigravityModel(concrete ?? candidates[0] ?? '');
}

function usage(
  fields: Fields,
  model: string,
  timestamp: Date | null,
  fallbackId: string,
  options: { modelPriority?: 1 | 2; timestampPriority?: 1 | 2; fallbackModel?: string; fallbackModelId?: number } = {},
): AntigravityUsage | null {
  const input = number(fields, 2) ?? 0;
  const cached = number(fields, 5) ?? 0;
  const cacheWrite = number(fields, 4) ?? 0;
  const reportedReasoning = number(fields, 9) ?? 0;
  const visible = number(fields, 10);
  const totalOutput = number(fields, 3) ?? ((visible ?? 0) + reportedReasoning);
  const output = visible === undefined ? Math.max(0, totalOutput - reportedReasoning) : Math.min(visible, totalOutput);
  const reasoning = totalOutput - output;
  if (input + cached + cacheWrite + totalOutput === 0) return null;
  const ownModelId = number(fields, 1);
  let resolvedModel = model;
  let resolvedModelId = ownModelId;
  let modelPriority: 1 | 2 | undefined = options.modelPriority;
  if (unresolvedModel(resolvedModel) && resolvedModelId) {
    resolvedModel = ANTIGRAVITY_MODEL_IDS[resolvedModelId] ?? `antigravity-model-${resolvedModelId}`;
    modelPriority = 2;
  } else if (unresolvedModel(resolvedModel) && options.fallbackModel && !unresolvedModel(options.fallbackModel)) {
    resolvedModel = options.fallbackModel;
    resolvedModelId = resolvedModelId ?? options.fallbackModelId;
    modelPriority = 1;
  } else if (resolvedModel === 'unknown' && options.fallbackModelId) {
    resolvedModelId = options.fallbackModelId;
    resolvedModel = ANTIGRAVITY_MODEL_IDS[resolvedModelId] ?? `antigravity-model-${resolvedModelId}`;
    modelPriority = 1;
  }
  const timestampPriority = timestamp ? (options.timestampPriority ?? 2) : undefined;
  return {
    input, cached, cacheWrite, output, reasoning, model: resolvedModel,
    ...(resolvedModelId ? { modelId: resolvedModelId } : {}),
    ...(modelPriority ? { modelPriority } : {}),
    timestamp,
    ...(timestampPriority ? { timestampPriority } : {}),
    fallbackId,
    responseId: text(fields, 11), providerMessageId: text(fields, 12), messageId: text(fields, 7),
  };
}

function retries(
  fields: Fields,
  field: number,
  model: string,
  timestamp: Date | null,
  fallbackId: string,
  options: { modelPriority?: 1 | 2; timestampPriority?: 1 | 2; fallbackModel?: string; fallbackModelId?: number } = {},
): AntigravityUsage[] {
  const out: AntigravityUsage[] = [];
  for (const [index, buffer] of (fields.get(field) ?? []).entries()) {
    if (!Buffer.isBuffer(buffer)) continue;
    const attempt = usage(message(decodeAntigravityMessage(buffer), 2), model, timestamp, `${fallbackId}:retry:${index}`, options);
    if (attempt) out.push(attempt);
  }
  return out;
}

function strongKeys(record: AntigravityUsage): string[] {
  return [record.responseId && `response:${record.responseId}`, record.providerMessageId && `provider:${record.providerMessageId}`].filter(Boolean);
}
function keys(record: AntigravityUsage): string[] {
  return [...strongKeys(record),
    ...(record.messageId ? [`message:${record.identityScope ?? ''}:${record.messageId}`] : []),
    ...[...new Set([...(record.sourceIds ?? []), ...(record.sourceId ? [record.sourceId] : [])])]
      .map(source => `source:${source}`)];
}
function score(record: AntigravityUsage): number {
  return record.input + record.cached + record.cacheWrite + record.output + record.reasoning;
}
function richer(left: AntigravityUsage, right: AntigravityUsage): AntigravityUsage {
  const [rich, other] = score(right) > score(left) ? [right, left] : [left, right];
  const richTsPrio = rich.timestamp ? (rich.timestampPriority ?? 2) : 0;
  const otherTsPrio = other.timestamp ? (other.timestampPriority ?? 2) : 0;
  const tsSource = otherTsPrio > richTsPrio ? other : rich;

  const richModelConcrete = !unresolvedModel(rich.model);
  const otherModelConcrete = !unresolvedModel(other.model);
  const richModelPrio = richModelConcrete ? (rich.modelPriority ?? 2) : 0;
  const otherModelPrio = otherModelConcrete ? (other.modelPriority ?? 2) : 0;
  const modelSource = otherModelPrio > richModelPrio ? other : rich;

  return {
    ...rich,
    timestamp: tsSource.timestamp ?? other.timestamp,
    ...(tsSource.timestampPriority ? { timestampPriority: tsSource.timestampPriority } : {}),
    model: modelSource.model,
    ...(modelSource.modelId !== undefined
      ? { modelId: modelSource.modelId }
      : (other.modelId !== undefined ? { modelId: other.modelId } : {})),
    ...(modelSource.modelPriority ? { modelPriority: modelSource.modelPriority } : {}),
    responseId: rich.responseId || other.responseId,
    providerMessageId: rich.providerMessageId || other.providerMessageId,
    messageId: rich.messageId || other.messageId,
    sourceIds: [...new Set([
      ...(left.sourceIds ?? []), ...(right.sourceIds ?? []),
      ...(left.sourceId ? [left.sourceId] : []), ...(right.sourceId ? [right.sourceId] : []),
    ])],
  };
}

export function deduplicateAntigravityUsage(records: AntigravityUsage[]): AntigravityUsage[] {
  interface Group { record: AntigravityUsage; keys: Set<string>; responseIds: Set<string> }
  const groups = new Set<Group>();
  const byKey = new Map<string, Set<Group>>();
  for (const record of records) {
    const identity = keys(record);
    if (!identity.length) identity.push(`fallback:${record.fallbackId}`);
    const hits = new Set<Group>();
    const weakHits = new Set<Group>();
    for (const key of identity) {
      for (const group of byKey.get(key) ?? []) {
        // A retry can share a message ID with an earlier attempt but have a new response ID.
        if (key.startsWith('message:') && record.responseId && group.responseIds.size
            && !group.responseIds.has(record.responseId)) continue;
        (key.startsWith('message:') ? weakHits : hits).add(group);
      }
    }
    // A message can contain several billed retries. An ID-less snapshot may
    // join one known attempt but must never bridge those distinct responses.
    if (hits.size) {
      const knownResponses = new Set([...hits].flatMap(group => [...group.responseIds]));
      if (record.responseId) knownResponses.add(record.responseId);
      for (const group of weakHits) {
        if (!group.responseIds.size || [...group.responseIds].some(id => knownResponses.has(id))) hits.add(group);
      }
    } else if (weakHits.size > 1) {
      const exact = [...weakHits].filter(group => {
        const other = group.record;
        return record.input === other.input && record.cached === other.cached
          && record.cacheWrite === other.cacheWrite && record.output === other.output
          && record.reasoning === other.reasoning;
      });
      if (exact.length !== 1) throw new Error('Ambiguous Antigravity message identity');
      hits.add(exact[0]);
    } else {
      for (const group of weakHits) hits.add(group);
    }
    let target = hits.values().next().value as Group | undefined;
    if (!target) {
      target = { record, keys: new Set(), responseIds: new Set() };
      groups.add(target);
    }
    for (const group of hits) {
      if (group === target) continue;
      target.record = richer(target.record, group.record);
      for (const key of group.keys) {
        const owners = byKey.get(key)!;
        owners.delete(group);
        owners.add(target);
        target.keys.add(key);
      }
      for (const responseId of group.responseIds) target.responseIds.add(responseId);
      groups.delete(group);
    }
    target.record = richer(target.record, record);
    if (record.responseId) target.responseIds.add(record.responseId);
    for (const key of identity) {
      const owners = byKey.get(key) ?? new Set();
      owners.add(target);
      byKey.set(key, owners);
      target.keys.add(key);
    }
  }
  return [...groups].map(group => group.record);
}

/**
 * Idle checkpointed WAL databases (header write/read version == 2, empty or absent -wal,
 * and untouched for > 60s) can be opened with `?mode=ro&immutable=1`. This prevents
 * SQLite from creating/touching `-shm` files on every scan (which otherwise triggers
 * real-time AV scans across hundreds of closed conversation DBs).
 * Rollback-journal DBs and active/non-empty WAL DBs always use normal read-only opens.
 */
async function canOpenImmutableWal(path: string): Promise<boolean> {
  try {
    const dbStat = await stat(path);
    if (dbStat.size < 20) return false;
    const fh = await open(path, 'r');
    let isWal = false;
    try {
      const header = Buffer.alloc(20);
      const { bytesRead } = await fh.read(header, 0, 20, 0);
      isWal = bytesRead === 20 && (header[18] === 2 || header[19] === 2);
    } finally {
      await fh.close();
    }
    if (!isWal) return false;

    const walStat = await stat(`${path}-wal`).catch(() => null);
    if (walStat && walStat.size > 0) return false;

    const lastWriteMs = Math.max(dbStat.mtimeMs, walStat?.mtimeMs ?? 0);
    return Date.now() - lastWriteMs > IMMUTABLE_IDLE_MS;
  } catch {
    return false;
  }
}

function rowToBuffer(value: Uint8Array | string | null): Buffer | null {
  if (!value) return null;
  if (typeof value === 'string') return value.length > 0 ? Buffer.from(value, 'hex') : null;
  return value.byteLength > 0 ? Buffer.from(value.buffer, value.byteOffset, value.byteLength) : null;
}

async function sqliteRows(path: string): Promise<SqliteRow[]> {
  sqliteModule ??= (async () => {
    try {
      const specifier = 'node:sqlite';
      return await import(specifier) as SqliteModule;
    } catch {
      return null;
    }
  })();
  const runtime = await sqliteModule;
  const nativeTableQueries = {
    gen_metadata: "SELECT 'gen' AS kind, idx, data AS value FROM gen_metadata ORDER BY idx",
    steps: "SELECT 'step' AS kind, idx, metadata AS value FROM steps WHERE metadata IS NOT NULL ORDER BY idx",
    trajectory_metadata_blob: "SELECT 'workspace' AS kind, 0 AS idx, data AS value FROM trajectory_metadata_blob LIMIT 1",
  };
  if (runtime) {
    const immutable = await canOpenImmutableWal(path);
    const target = immutable ? `${pathToFileURL(path).href}?mode=ro&immutable=1` : path;
    const db = new runtime.DatabaseSync(target, { readOnly: true });
    try {
      if (!immutable) db.exec('PRAGMA busy_timeout = 2000; BEGIN');
      const names = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(row => row.name));
      if (!names.has('steps') && !names.has('gen_metadata')) throw new Error('Unrecognized Antigravity schema');
      return Object.entries(nativeTableQueries).filter(([table]) => names.has(table)).flatMap(([, query]) => db.prepare(query).all() as SqliteRow[]);
    } finally {
      db.close();
    }
  }
  const hexTableQueries = {
    gen_metadata: "SELECT 'gen' AS kind, idx, hex(data) AS value FROM gen_metadata ORDER BY idx",
    steps: "SELECT 'step' AS kind, idx, hex(metadata) AS value FROM steps WHERE metadata IS NOT NULL ORDER BY idx",
    trajectory_metadata_blob: "SELECT 'workspace' AS kind, 0 AS idx, hex(data) AS value FROM trajectory_metadata_blob LIMIT 1",
  };
  const output = await new Promise<string>((resolve, reject) => execFile('sqlite3', ['-readonly', '-json', path,
    "SELECT name FROM sqlite_master WHERE type='table'"], { encoding: 'utf8', timeout: 5000 },
  (error, stdout) => error ? reject(error) : resolve(stdout)));
  const names = new Set((JSON.parse(output || '[]') as Array<{ name: string }>).map(row => row.name));
  if (!names.has('steps') && !names.has('gen_metadata')) throw new Error('Unrecognized Antigravity schema');
  const queries = Object.entries(hexTableQueries).filter(([table]) => names.has(table)).map(([, query]) => `SELECT * FROM (${query})`);
  const rows = await new Promise<string>((resolve, reject) => execFile('sqlite3', ['-readonly', '-json', '-cmd', '.timeout 2000', path,
    `BEGIN; ${queries.join(' UNION ALL ')}; ROLLBACK;`],
  { encoding: 'utf8', timeout: 15000, maxBuffer: 256 * 1024 * 1024 },
  (error, stdout) => error ? reject(error) : resolve(stdout)));
  return JSON.parse(rows || '[]') as SqliteRow[];
}

export async function readAntigravityConversation(path: string): Promise<AntigravityConversation> {
  const rows = await sqliteRows(path);
  // Workspace labels and later rows can change after copying a database. An
  // exact usage-carrier copy keeps its identity independently of either.
  // Compute SHA-256 lazily on raw binary bytes only for rows that emit usage.
  const rawBuffers = new Map<string, Buffer>();
  const fingerprints = new Map<string, string>();
  const getFingerprint = (kind: string, idx: string): string => {
    const key = `${kind}:${idx}`;
    let fp = fingerprints.get(key);
    if (!fp) {
      const buf = rawBuffers.get(key);
      fp = createHash('sha256')
        .update(kind)
        .update(':')
        .update(idx)
        .update(':')
        .update(buf ?? Buffer.alloc(0))
        .digest('hex');
      fingerprints.set(key, fp);
    }
    return fp;
  };
  const sessionId = basename(path, '.db');
  const withSource = (record: AntigravityUsage): AntigravityUsage => {
    const position = record.fallbackId.slice(sessionId.length + 1);
    const [kind, idx, ...attempt] = position.split(':');
    return { ...record, identityScope: sessionId,
      sourceId: `${getFingerprint(kind!, idx!)}:${attempt.join(':')}` };
  };
  const steps = new Map<number, { timestamp: Date | null; model: string; modelId?: number; fields: Fields }>();
  const genRows: Array<{ idx: number; buffer: Buffer }> = [];
  const learnedModels = new Map<number, string | null>();
  let project = 'unknown';
  for (const row of rows) {
    const buf = rowToBuffer(row.value);
    if (!buf) continue;
    if (row.kind !== 'workspace') rawBuffers.set(`${row.kind}:${row.idx}`, buf);
    if (row.kind === 'gen') {
      genRows.push({ idx: row.idx, buffer: buf });
      continue;
    }
    const fields = decodeAntigravityMessage(buf);
    if (row.kind === 'step') {
      const modelInfo = message(fields, 24);
      const modelId = number(modelInfo, 1);
      const rawModel = text(modelInfo, 12) || text(modelInfo, 8);
      const normalized = rawModel ? normalizeAntigravityModel(rawModel) : '';
      if (modelId && isConcreteAntigravityModel(normalized)) {
        rememberAntigravityModel(learnedModels, modelId, normalized);
      }
      steps.set(row.idx, { fields, timestamp: clock(message(fields, 8)) ?? clock(message(fields, 1)),
        modelId,
        model: normalized || (modelId ? (ANTIGRAVITY_MODEL_IDS[modelId] ?? `antigravity-model-${modelId}`) : 'unknown') });
    } else if (row.kind === 'workspace') {
      const uri = text(message(fields, 1), 1);
      if (uri.startsWith('file://')) {
        try { project = fileURLToPath(uri); } catch { /* Invalid workspace URI stays unknown. */ }
      }
    }
  }
  const records: AntigravityUsage[] = [];
  const generatorSlots = new Map<string, number>();
  for (const row of genRows) {
    const chat = message(decodeAntigravityMessage(row.buffer), 1);
    const step = steps.get(row.idx);
    const ownGenModelId = number(chat, 3);
    const ownModel = callModel(text(chat, 21), text(chat, 19), '');
    if (ownGenModelId && isConcreteAntigravityModel(ownModel)) {
      rememberAntigravityModel(learnedModels, ownGenModelId, ownModel);
    }
    const ownTimestamp = clock(message(message(chat, 9), 4));
    const timestamp = ownTimestamp ?? step?.timestamp ?? null;
    const timestampPriority: 1 | 2 | undefined = ownTimestamp ? 2 : (step?.timestamp ? 1 : undefined);
    const usageOpts = {
      modelPriority: (ownModel !== 'unknown' && !unresolvedModel(ownModel) ? 2 : undefined) as 1 | 2 | undefined,
      timestampPriority,
      fallbackModel: step?.model,
      fallbackModelId: ownGenModelId ?? step?.modelId,
    };
    const fallback = `${sessionId}:gen:${row.idx}`;
    const record = usage(message(chat, 4), ownModel, timestamp, fallback, usageOpts);
    const attempts = [...(record ? [record] : []), ...retries(chat, 17, ownModel, timestamp, fallback, usageOpts)];
    for (const attempt of attempts) {
      const enriched = !attempt.modelId && ownGenModelId ? { ...attempt, modelId: ownGenModelId } : attempt;
      generatorSlots.set(enriched.fallbackId, records.length);
      records.push(withSource(enriched));
    }
  }
  for (const [idx, { fields, model, modelId, timestamp }] of steps) {
    const fallback = `${sessionId}:step:${idx}`;
    const stepOpts = {
      modelPriority: (model !== 'unknown' && !unresolvedModel(model) ? 2 : undefined) as 1 | 2 | undefined,
      timestampPriority: (timestamp ? 2 : undefined) as 1 | 2 | undefined,
    };
    const current = usage(message(fields, 9), model, timestamp, fallback, stepOpts);
    for (const rawRecord of [...(current ? [current] : []), ...retries(fields, 28, model, timestamp, fallback, stepOpts)]) {
      const record = !rawRecord.modelId && modelId ? { ...rawRecord, modelId } : rawRecord;
      const generatorIndex = generatorSlots.get(record.fallbackId.replace(`${sessionId}:step:`, `${sessionId}:gen:`));
      const generator = generatorIndex === undefined ? undefined : records[generatorIndex];
      // Same-index carriers/attempt slots supply a fallback identity when
      // either snapshot omits request IDs. Keep the more complete snapshot.
      if (generator && (!strongKeys(record).length || !strongKeys(generator).length)) {
        records[generatorIndex!] = richer(generator, withSource(record));
      } else records.push(withSource(record));
    }
  }
  const unique = deduplicateAntigravityUsage(records);
  for (const record of unique) {
    if (!record.timestamp) throw new Error('Antigravity token usage has no per-call timestamp');
  }
  return { sessionId, project, records: unique, learnedModels };
}
