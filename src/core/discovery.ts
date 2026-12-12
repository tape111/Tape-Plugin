import {
  closeSync,
  createReadStream,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
} from 'node:fs';
import type { Dirent } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import * as zlib from 'node:zlib';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { finished } from 'node:stream/promises';
import type {
  ExternalAgentThread,
  ExternalTaskItem,
  ModelOption,
  QuotaLine,
  TokenUsage,
} from '../shared/types';

const CODEX_FALLBACK_MODELS: ModelOption[] = [
  { id: 'gpt-6.2-sol', label: 'gpt-6.2-sol' },
  { id: 'gpt-6.2-astra', label: 'gpt-6.2-astra' },
  { id: 'gpt-6.1-sol', label: 'gpt-6.1-sol' },
];

const DSH_FALLBACK_MODELS: ModelOption[] = [
  { id: 'deepseek-flash', label: 'deepseek-flash' },
  { id: 'deepseek-chat', label: 'deepseek-chat' },
  { id: 'deepseek-reasoner', label: 'deepseek-reasoner' },
];

const UUID_PATTERN = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const UUID_RE = new RegExp(`^${UUID_PATTERN}$`, 'i');
const AGY_CONVERSATION_RE = new RegExp(
  `^(${UUID_PATTERN})\\s+(.+?)\\s+(\\d{4}-\\d{2}-\\d{2})\\s+(\\d{2}:\\d{2})\\s+(\\S+)(?:\\s+(.*))?$`,
  'i',
);

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function asId(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string' && value.trim()) {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : undefined;
  }
  return undefined;
}

function cloneModels(models: ModelOption[]): ModelOption[] {
  return models.map((model) => ({ ...model }));
}

// ---------------------------------------------------------------------------
// Internal Tape prompt filtering
// ---------------------------------------------------------------------------

/**
 * Protocol titles Tape itself sends through the CLIs (Lead/Council prompts,
 * cross-track sync headers, dispatch labels). Such sessions are implementation
 * detail, not conversations the user started in an independent engine.
 */
const INTERNAL_TAPE_PROMPT_PATTERNS: readonly RegExp[] = [
  /^You are the Lead orchestrator\b/i,
  /^Round\s+\d+\s+of\s+\d+\b/i,
  /^You are participating in a multi-agent Council\b/i,
  /^You are engine .+, participating in\b/i,
  /^\[跨轨道上下文同步/,
  /^lead-task:/i,
  /^lead-review:/i,
  /^lead-r\d+:/i,
  /^council-/i,
];

/** Exact, deliberately tiny health-probe strings; normal short titles survive. */
const INTERNAL_TAPE_PROBE_TITLES: ReadonlySet<string> = new Set(['ping', 'healthcheck']);

/**
 * Pure predicate: true when `title` is an obvious Tape-internal automation
 * prompt rather than a real user conversation title.
 */
export function isInternalTapePromptTitle(title: string): boolean {
  const normalized = typeof title === 'string' ? title.trim() : '';
  if (!normalized) return false;
  if (INTERNAL_TAPE_PROBE_TITLES.has(normalized.toLowerCase())) return true;
  return INTERNAL_TAPE_PROMPT_PATTERNS.some((pattern) => pattern.test(normalized));
}

function codexHome(override?: string): string {
  const explicit = asText(override) ?? asText(process.env.CODEX_HOME);
  return explicit ? resolve(explicit) : join(homedir(), '.codex');
}

function dshHome(override?: string): string {
  const explicit = asText(override) ?? asText(process.env.DSH_HOME);
  return explicit ? resolve(explicit) : join(homedir(), '.dsh');
}

interface RecentFile {
  path: string;
  mtimeMs: number;
}

/** Returns at most `limit` files with matching suffixes, newest first. */
function listRecentFiles(dir: string, suffixes: string | readonly string[], limit: number, maxDepth = 0): RecentFile[] {
  const accepted = typeof suffixes === 'string' ? [suffixes] : suffixes;
  const files: RecentFile[] = [];
  const walk = (current: string, depth: number): void => {
    if (depth > maxDepth) return;
    let entries: Dirent[] = [];
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath, depth + 1);
      } else if (entry.isFile() && accepted.some((suffix) => entry.name.toLowerCase().endsWith(suffix))) {
        try {
          files.push({ path: fullPath, mtimeMs: statSync(fullPath).mtimeMs });
        } catch {
          // Ignore files that disappear while scanning.
        }
      }
    }
  };
  walk(dir, 0);
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return files.slice(0, Math.max(0, limit));
}

// ---------------------------------------------------------------------------
// Codex models + quota
// ---------------------------------------------------------------------------

export function readCodexModelsCache(codexHomeOverride?: string, fallback=true): ModelOption[] {
  try {
    const cachePath = join(codexHome(codexHomeOverride), 'models_cache.json');
    if (!existsSync(cachePath)) return fallback ? cloneModels(CODEX_FALLBACK_MODELS) : [];
    const parsed: unknown = JSON.parse(readFileSync(cachePath, 'utf8'));
    const root = asRecord(parsed);
    const modelsField = root ? root.models : undefined;
    const rawModels: unknown[] = Array.isArray(parsed)
      ? parsed
      : Array.isArray(modelsField)
        ? modelsField
        : [];
    const models: ModelOption[] = [];
    const seen = new Set<string>();
    for (const value of rawModels) {
      const model = asRecord(value);
      if (!model) continue;
      if (model.hidden === true || model.visibility === 'hide' || model.visibility === 'hidden') continue;
      const id = asText(model.slug) ?? asText(model.id);
      if (!id || seen.has(id)) continue;
      const label = asText(model.display_name) ?? asText(model.name) ?? id;
      seen.add(id);
      models.push({ id, label });
    }
    return models.length > 0 || !fallback ? models : cloneModels(CODEX_FALLBACK_MODELS);
  } catch {
    return fallback ? cloneModels(CODEX_FALLBACK_MODELS) : [];
  }
}

export interface CodexQuotaSnapshot {
  quotaLines: QuotaLine[];
  recordedAt?: string;
  planLabel?: string;
  balanceText?: string;
}

function windowLabel(windowMinutes: number | undefined): string {
  if (windowMinutes === undefined || windowMinutes <= 0) return 'Usage Limit Remaining';
  if (windowMinutes === 10080) return 'Weekly Limit Remaining';
  if (windowMinutes === 300) return 'Five Hour Limit Remaining';
  return windowMinutes % 60 === 0 ? `${windowMinutes / 60}h Limit Remaining` : `${windowMinutes}m Limit Remaining`;
}

function resetAtIso(value: unknown): string {
  const numeric =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim()
        ? Number(value)
        : Number.NaN;
  if (!Number.isFinite(numeric) || numeric <= 0) return '';
  const millis = numeric < 1e12 ? numeric * 1000 : numeric;
  const date = new Date(millis);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString();
}

/**
 * Pure conversion of Codex's real `rate_limits` payload into the UI quota
 * shape. `used_percent` is inverted into a remaining percentage.
 */
export function parseCodexRateLimits(raw: Record<string, unknown>): CodexQuotaSnapshot {
  const root: Record<string, unknown> = asRecord(raw) ?? {};
  const source: Record<string, unknown> = asRecord(root.rate_limits) ?? root;
  const quotaLines: QuotaLine[] = [];

  for (const key of ['primary', 'secondary'] as const) {
    const bucket = asRecord(source[key]);
    if (!bucket) continue;
    const usedPercent = asNumber(bucket.used_percent ?? bucket.usedPercent);
    if (usedPercent === undefined) continue;
    const remaining = Math.round(100 - usedPercent);
    quotaLines.push({
      group: 'Codex',
      window: windowLabel(asNumber(bucket.window_minutes ?? bucket.windowDurationMins)),
      remaining: `${Math.max(0, Math.min(100, remaining))}%`,
      resetAt: resetAtIso(bucket.resets_at ?? bucket.resetsAt),
    });
  }

  const planLabel = asText(source.plan_type ?? source.planType) ?? asText(root.plan_type ?? root.planType);
  const credits = asRecord(source.credits) ?? asRecord(root.credits);
  let balanceText = '订阅套餐 (无额外余额)';
  if (credits) {
    const rawBalance =
      typeof credits.balance === 'string' || typeof credits.balance === 'number'
        ? String(credits.balance)
        : '';
    const balanceNumber = Number(rawBalance);
    if (credits.unlimited === true) {
      balanceText = 'Unlimited';
    } else if ((credits.has_credits ?? credits.hasCredits) === true || (Number.isFinite(balanceNumber) && balanceNumber > 0)) {
      balanceText = `$${rawBalance || '0'}`;
    }
  }

  return {
    quotaLines,
    ...(planLabel ? { planLabel } : {}),
    balanceText,
  };
}

function readTailUtf8(filePath: string, maxBytes = 256 * 1024): string {
  const size = statSync(filePath).size;
  if (size <= maxBytes) return readFileSync(filePath, 'utf8');
  const start = Math.max(0, size - maxBytes);
  const length = size - start;
  const buf = Buffer.allocUnsafe(length);
  const fd = openSync(filePath, 'r');
  try {
    readSync(fd, buf, 0, length, start);
  } finally {
    closeSync(fd);
  }
  return buf.toString('utf8');
}

function listNewestCodexRollouts(sessionsDir: string, limit = 6): Array<{ path: string; mtimeMs: number }> {
  const results: Array<{ path: string; mtimeMs: number }> = [];
  const walkDesc = (dir: string, depth: number) => {
    if (results.length >= limit * 2 || depth > 5) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    // Sort descending by name so YYYY/MM/DD directories are visited newest-first
    entries.sort((a, b) => b.name.localeCompare(a.name));
    for (const entry of entries) {
      if (results.length >= limit * 2) break;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walkDesc(full, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        try {
          results.push({ path: full, mtimeMs: statSync(full).mtimeMs });
        } catch {
          // ignore unreadable file
        }
      }
    }
  };
  walkDesc(sessionsDir, 0);
  results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return results.slice(0, limit);
}

/** Reads the newest Codex session log tail (max 256KB) and returns its latest rate-limit snapshot. */
export function readCodexLatestQuota(codexHomeOverride?: string): CodexQuotaSnapshot {
  try {
    const sessionsDir = join(codexHome(codexHomeOverride), 'sessions');
    if (!existsSync(sessionsDir)) return { quotaLines: [] };
    const files = listNewestCodexRollouts(sessionsDir, 6);
    for (const file of files) {
      let content = '';
      try {
        content = readTailUtf8(file.path, 256 * 1024);
      } catch {
        continue;
      }
      const lines = content.split(/\r?\n/);
      for (let index = lines.length - 1; index >= 0; index -= 1) {
        const line = lines[index];
        if (!line || !line.includes('"rate_limits"')) continue;
        try {
          const record = asRecord(JSON.parse(line) as unknown);
          if (!record) continue;
          const payload = asRecord(record.payload);
          const limits = asRecord(payload?.rate_limits) ?? asRecord(record.rate_limits);
          if (limits) {
            const snapshot=parseCodexRateLimits(limits);
            if (!snapshot.quotaLines.length) continue;
            const stamp=Date.parse(String(record.timestamp ?? ''));
            return {...snapshot,recordedAt:new Date(Number.isFinite(stamp) ? stamp : file.mtimeMs).toISOString()};
          }
        } catch {
          // Ignore malformed or partially-written JSONL lines.
        }
      }
    }
    return { quotaLines: [] };
  } catch {
    return { quotaLines: [] };
  }
}

// ---------------------------------------------------------------------------
// DeepSeek Harness external sessions and usage
// ---------------------------------------------------------------------------

export interface DshExternalSessionsSnapshot {
  threads: ExternalAgentThread[];
  models: ModelOption[];
}

export interface DshUsageSummary {
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  sessionsToday: number;
  planLabel: string;
  balanceText?: string;
  quotaNote: string;
  usage: TokenUsage;
}

interface DshSessionRecord {
  id: string;
  mtimeMs: number;
  record: Record<string, unknown>;
}

const DSH_EXTERNAL_THREAD_LIMIT = 200;
/** Full scan window so headless/internal sessions never crowd out real Desktop chats. */
const DSH_SESSION_SCAN_LIMIT = 2000;

function readDshSessionRecords(dshHomeOverride?: string, limit = DSH_EXTERNAL_THREAD_LIMIT): DshSessionRecord[] {
  try {
    const sessionsDir = join(dshHome(dshHomeOverride), 'storages', 'session_projcache', 'sessions');
    if (!existsSync(sessionsDir)) return [];
    const files = listRecentFiles(sessionsDir, '.json', limit, 0);
    const records: DshSessionRecord[] = [];
    for (const file of files) {
      try {
        if (statSync(file.path).size > 4 * 1024 * 1024) continue;
        const parsed = asRecord(JSON.parse(readFileSync(file.path, 'utf8')) as unknown);
        if (!parsed) continue;
        // Real DSH caches wrap the rows/identity in a top-level `record`; older
        // caches may store them at the root.
        const record = asRecord(parsed.record) ?? parsed;
        records.push({ id: basename(file.path, '.json'), mtimeMs: file.mtimeMs, record });
      } catch {
        // Ignore unreadable / malformed session caches.
      }
    }
    return records;
  } catch {
    return [];
  }
}

interface DshTokenTotals {
  input: number;
  output: number;
  cached: number;
  total: number;
}

function dshTokenTotals(record: Record<string, unknown>): DshTokenTotals | undefined {
  const rows = asRecord(record.rows);
  const tokenUsage = asRecord(rows?.tokenUsage);
  const totals = asRecord(asRecord(tokenUsage?.val)?.totals);
  if (!totals) return undefined;
  const input = asNumber(totals.uncachedInputTokens);
  const output = asNumber(totals.outputTokens);
  const cached = asNumber(totals.cacheReadTokens);
  const reported = asNumber(totals.totalTokens);
  if (input === undefined && output === undefined && cached === undefined && reported === undefined) {
    return undefined;
  }
  const computed = (input ?? 0) + (output ?? 0) + (cached ?? 0);
  return {
    input: input ?? 0,
    output: output ?? 0,
    cached: cached ?? 0,
    total: computed > 0 ? computed : (reported ?? 0),
  };
}

function titleInputText(value: unknown): string | undefined {
  const direct = asRecord(value);
  if (direct) {
    const first = direct.first;
    const firstRecord = asRecord(first);
    const firstText = asText(firstRecord?.text);
    if (firstText) return firstText;
    if (Array.isArray(first)) {
      const firstItem = asRecord(first[0]);
      const itemText = asText(firstItem?.text);
      if (itemText) return itemText;
    }
    const directText = asText(direct.text);
    if (directText) return directText;
  }
  if (Array.isArray(value)) {
    const firstItem = value[0];
    if (typeof firstItem === 'string' && firstItem.trim()) return firstItem;
    const record = asRecord(firstItem);
    return asText(record?.text);
  }
  return undefined;
}

function dshSessionThread(entry: DshSessionRecord): ExternalAgentThread {
  const rows = asRecord(entry.record.rows);
  const titleValue = asText(asRecord(rows?.title)?.val);
  const titleInput = asRecord(rows?.titleInput);
  const inputText = titleInputText(titleInput?.val);
  const title = titleValue ?? (inputText ? inputText.slice(0, 60) : entry.id);
  const cwd =
    asText(asRecord(rows?.workingDirectory)?.val) ??
    asText(asRecord(entry.record.identity)?.cwd);
  const lastUsed = asRecord(asRecord(asRecord(rows?.modelSelection)?.val)?.lastUsed);
  const model = asText(lastUsed?.model);
  const totals = dshTokenTotals(entry.record);

  return {
    agent: 'dsh',
    id: entry.id,
    title,
    ...(cwd ? { cwd } : {}),
    ...(model ? { model } : {}),
    updatedAt: new Date(entry.mtimeMs).toISOString(),
    ...(totals ? { totalTokens: totals.total } : {}),
  };
}

function isDshHeadlessRecord(record: Record<string, unknown>): boolean {
  const identity = asRecord(record.identity);
  const rows = asRecord(record.rows);
  const profile =
    asText(identity?.profile) ??
    asText(record.profile) ??
    asText(asRecord(rows?.profile)?.val);
  return typeof profile === 'string' && profile.toLowerCase().includes('headless');
}

/** Frequent catalog checks never scan or import the user's external history. */
export async function recentDshModels(home: string, signal?: AbortSignal) {
  const dir = join(home,'storages','session_projcache','sessions');
  const found = new Map<string,ModelOption>();
  try {
    const files = (await readdir(dir,{withFileTypes:true})).filter(f=>f.isFile() && f.name.endsWith('.json'));
    const recent: Array<{path:string;time:number;size:number}> = [];
    for (let i=0;i<files.length && !signal?.aborted;i+=24) {
      await Promise.all(files.slice(i,i+24).map(async entry=>{
        const path=join(dir,entry.name);
        try {
          const info=await stat(path);
          if (info.size <= 4*1024*1024) recent.push({path,time:info.mtimeMs,size:info.size});
        } catch { /* A concurrent session may no longer exist. */ }
      }));
    }
    let budget = 12*1024*1024;
    for (const item of recent.sort((a,b)=>b.time-a.time).slice(0,25)) {
      if (signal?.aborted) break;
      if (item.size>budget) continue;
      budget-=item.size;
      try {
        const parsed = asRecord(JSON.parse(await readFile(item.path,{encoding:'utf8',signal})));
        const record = asRecord(parsed?.record) ?? parsed;
        if (!record) continue;
        const id = dshSessionThread({record,id:'',mtimeMs:item.time}).model;
        if (id && /^[a-z0-9][a-z0-9._:/-]{0,159}$/i.test(id)) found.set(id,{id,label:id});
      } catch { /* Ignore partial writes. */ }
    }
  } catch { /* No private history yet. */ }
  const history=found.size>0;
  for (const m of DSH_FALLBACK_MODELS) if(!found.has(m.id)) found.set(m.id,{...m});
  return {models:[...found.values()],history};
}

export function readDshExternalSessions(dshHomeOverride?: string): DshExternalSessionsSnapshot {
  try {
    // Filter internal automation and headless CLI runs before applying the display quota
    // so noise cannot consume the newest 25 slots.
    const records = readDshSessionRecords(dshHomeOverride, DSH_SESSION_SCAN_LIMIT);
    const threads = records
      .filter((entry) => !isDshHeadlessRecord(entry.record))
      .map(dshSessionThread)
      .filter((thread) => !isInternalTapePromptTitle(thread.title))
      .slice(0, DSH_EXTERNAL_THREAD_LIMIT);
    const models: ModelOption[] = [];
    const seen = new Set<string>();
    for (const thread of threads) {
      const id = thread.model;
      if (!id || seen.has(id)) continue;
      seen.add(id);
      models.push({ id, label: id });
    }
    for (const model of DSH_FALLBACK_MODELS) {
      if (seen.has(model.id)) continue;
      seen.add(model.id);
      models.push({ ...model });
    }
    return { threads, models };
  } catch {
    return { threads: [], models: cloneModels(DSH_FALLBACK_MODELS) };
  }
}

function isSameLocalDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

export function readDshUsageSummary(dshHomeOverride?: string): DshUsageSummary {
  const empty: DshUsageSummary = {
    totalTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    sessionsToday: 0,
    planLabel: 'DeepSeek 订阅账号',
    quotaNote: 'DSH 客户端未暴露本地余额接口，显示今日真实累计用量',
    usage: {},
  };
  try {
    const today = new Date();
    let inputTokens = 0;
    let outputTokens = 0;
    let cachedTokens = 0;
    let totalTokens = 0;
    let sessionsToday = 0;
    for (const entry of readDshSessionRecords(dshHomeOverride)) {
      if (!isSameLocalDay(new Date(entry.mtimeMs), today)) continue;
      sessionsToday += 1;
      const totals = dshTokenTotals(entry.record);
      if (!totals) continue;
      inputTokens += totals.input;
      outputTokens += totals.output;
      cachedTokens += totals.cached;
      totalTokens += totals.total;
    }
    return {
      totalTokens,
      inputTokens,
      outputTokens,
      cachedTokens,
      sessionsToday,
      planLabel: empty.planLabel,
      quotaNote: empty.quotaNote,
      usage: {
        inputTokens,
        outputTokens,
        cachedInputTokens: cachedTokens,
        totalTokens,
      },
    };
  } catch {
    return empty;
  }
}

// ---------------------------------------------------------------------------
// Codex external threads
// ---------------------------------------------------------------------------

function timestampText(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) return value;
  if (typeof value === 'number' && Number.isFinite(value)) {
    const millis = value < 1e12 ? value * 1000 : value;
    const date = new Date(millis);
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
  }
  return undefined;
}

function timestampRank(value: string | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

export function readCodexExternalThreads(codexHomeOverride?: string): ExternalAgentThread[] {
  try {
    const indexPath = join(codexHome(codexHomeOverride), 'session_index.jsonl');
    if (!existsSync(indexPath)) return [];
    const byId = new Map<string, ExternalAgentThread>();
    for (const line of readFileSync(indexPath, 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const record = asRecord(JSON.parse(line) as unknown);
        if (!record) continue;
        const id = asId(record.id) ?? asId(record.thread_id);
        if (!id) continue;
        const updatedAt = timestampText(record.updated_at);
        const previous = byId.get(id);
        if (previous && timestampRank(previous.updatedAt) > timestampRank(updatedAt)) continue;
        const title = asText(record.thread_name) ?? asText(record.title) ?? id;
        byId.set(id, {
          agent: 'codex',
          id,
          title,
          ...(updatedAt ? { updatedAt } : {}),
        });
      } catch {
        // Ignore malformed index lines.
      }
    }
    return [...byId.values()]
      .filter((thread) => !isInternalTapePromptTitle(thread.title))
      .sort((a, b) => timestampRank(b.updatedAt) - timestampRank(a.updatedAt));
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Antigravity external conversations
// ---------------------------------------------------------------------------

/**
 * Parses `agy conversations list` output. A representative row is:
 * `5600a66f-...  512.0 KB  2026-12-08 18:09  idle    Title...`
 */
export function parseAgyConversationsOutput(stdout: string): ExternalAgentThread[] {
  const threads: ExternalAgentThread[] = [];
  for (const raw of String(stdout ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const match = line.match(AGY_CONVERSATION_RE);
    if (!match) continue;
    const id = match[1];
    if (!UUID_RE.test(id)) continue;
    const updatedAt = `${match[3]}T${match[4]}:00`;
    const status = match[5];
    const title = (match[6] ?? '').trim() || id;
    if (isInternalTapePromptTitle(title)) continue;
    threads.push({ agent: 'anti', id, title, status, updatedAt });
  }
  return threads;
}

// ---------------------------------------------------------------------------
// Workspace collaboration taskboard
// ---------------------------------------------------------------------------

export interface WorkspaceTaskboardSnapshot {
  taskboardPath?: string;
  taskCounts: { total: number; doing: number; blocked: number; done: number };
  tasks: ExternalTaskItem[];
}

function emptyTaskCounts(): WorkspaceTaskboardSnapshot['taskCounts'] {
  return { total: 0, doing: 0, blocked: 0, done: 0 };
}

function taskRecency(a: ExternalTaskItem, b: ExternalTaskItem): number {
  const aTime = a.updatedAt ? Date.parse(a.updatedAt) : Number.NaN;
  const bTime = b.updatedAt ? Date.parse(b.updatedAt) : Number.NaN;
  if (Number.isFinite(aTime) && Number.isFinite(bTime) && aTime !== bTime) return bTime - aTime;
  return (b.rev ?? 0) - (a.rev ?? 0);
}

export function readWorkspaceTaskboard(workspacePath: string): WorkspaceTaskboardSnapshot {
  const empty: WorkspaceTaskboardSnapshot = { taskCounts: emptyTaskCounts(), tasks: [] };
  try {
    const workspace = asText(workspacePath);
    if (!workspace) return empty;
    const taskboardPath = resolve(workspace, 'collab', 'taskboard.jsonl');
    if (!existsSync(taskboardPath)) return empty;

    const byId = new Map<string, ExternalTaskItem>();
    for (const raw of readFileSync(taskboardPath, 'utf8').split(/\r?\n/)) {
      if (!raw.trim()) continue;
      try {
        const event = asRecord(JSON.parse(raw) as unknown);
        if (!event) continue;
        const kind = asText(event.type) ?? asText(event.op) ?? asText(event.event) ?? asText(event.kind);
        if (kind !== 'task.upsert') continue;
        const payload = asRecord(event.payload);
        const task = asRecord(event.task) ?? asRecord(payload?.task) ?? payload ?? event;
        const id = asId(task.id) ?? asId(event.id);
        if (!id) continue;
        const rev = asNumber(task.rev) ?? asNumber(event.rev) ?? 0;
        const previous = byId.get(id);
        if (previous && rev < (previous.rev ?? 0)) continue;

        const status = (asText(task.status) ?? 'todo').toLowerCase();
        const rawArtifacts = task.artifacts;
        const artifacts = Array.isArray(rawArtifacts)
          ? rawArtifacts.filter((item): item is string => typeof item === 'string')
          : undefined;
        const item: ExternalTaskItem = {
          id,
          title: asText(task.title) ?? id,
          owner: asText(task.owner) ?? '',
          status,
          rev,
        };
        const note = asText(task.note);
        const acceptance = asText(task.acceptance);
        const updatedAt = asText(task.updatedAt) ?? asText(task.updated_at);
        if (note) item.note = note;
        if (acceptance) item.acceptance = acceptance;
        if (artifacts && artifacts.length > 0) item.artifacts = artifacts;
        if (updatedAt) item.updatedAt = updatedAt;
        byId.set(id, item);
      } catch {
        // Ignore malformed append-only lines.
      }
    }

    const all = [...byId.values()];
    const taskCounts = {
      total: all.length,
      doing: all.filter((task) => task.status === 'doing').length,
      blocked: all.filter((task) => task.status === 'blocked').length,
      done: all.filter((task) => task.status === 'done').length,
    };
    const doing = all.filter((task) => task.status === 'doing').sort(taskRecency);
    const blocked = all.filter((task) => task.status === 'blocked').sort(taskRecency);
    const done = all
      .filter((task) => task.status === 'done')
      .sort(taskRecency)
      .slice(0, 12);
    const tasks = [...doing, ...blocked, ...done].slice(0, 45);
    return { taskboardPath, taskCounts, tasks };
  } catch {
    return empty;
  }
}


// ---------------------------------------------------------------------------
// Antigravity Desktop/IDE conversations & cross-engine preview reader
// ---------------------------------------------------------------------------

export interface ExternalThreadPreviewMessage {
  role: 'user' | 'assistant';
  text: string;
  createdAt?: string;
}

function antiTranscriptTurn(entry: Record<string, unknown>): ExternalThreadPreviewMessage | undefined {
  const kind = String(entry.role ?? entry.type ?? '').toLowerCase();
  const role = kind === 'user' || kind === 'user_input' ? 'user'
    : ['assistant', 'model', 'agent_response', 'planner_response'].includes(kind) ? 'assistant' : undefined;
  if (!role) return;
  const parts = Array.isArray(entry.parts) ? entry.parts : [];
  let text = asText(entry.text) ?? asText(entry.content) ?? asText(entry.message)
    ?? parts.map((part) => typeof part === 'string' ? part : asText(asRecord(part)?.text) ?? '')
      .filter(Boolean).join('\n').trim();
  if (!text) return;
  if (role === 'user') {
    const request = text.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i)?.[1]?.trim();
    if (request) text = request;
  }
  return { role, text, createdAt: timestampText(entry.timestamp ?? entry.ts ?? entry.createdAt ?? entry.created_at) };
}

function geminiRoot(override?: string): string {
  const explicit = asText(override);
  return explicit ? resolve(explicit) : join(homedir(), '.gemini');
}

function extractFirstMarkdownHeading(filePath: string): string | undefined {
  try {
    if (!existsSync(filePath)) return undefined;
    const raw = readFileSync(filePath, 'utf8').slice(0, 4096);
    for (const line of raw.split(/\r?\n/)) {
      const match = line.trim().match(/^#{1,3}\s+(.+)$/);
      if (match && match[1].trim()) {
        return match[1].trim().slice(0, 80);
      }
    }
  } catch {
    // ignore unreadable markdown
  }
  return undefined;
}

function extractTranscriptMetaAndTurns(
  transcriptPath: string,
  maxMessages: number,
): { title?: string; cwd?: string; turns: ExternalThreadPreviewMessage[] } {
  const turns: ExternalThreadPreviewMessage[] = [];
  let title: string | undefined;
  let cwd: string | undefined;
  try {
    if (!existsSync(transcriptPath)) return { turns };
    const stat = statSync(transcriptPath);
    // Read up to last 256 KB so large transcripts stay fast
    const maxBytes = 256 * 1024;
    let raw: string;
    if (stat.size <= maxBytes) {
      raw = readFileSync(transcriptPath, 'utf8');
    } else {
      const fd = openSync(transcriptPath, 'r');
      try {
        // Also peek first 8KB for workspace/cwd metadata
        const headBuf = Buffer.alloc(Math.min(8192, stat.size));
        readSync(fd, headBuf, 0, headBuf.length, 0);
        const headText = headBuf.toString('utf8');
        const wsMatch = headText.match(/Command Working Directory:\s*([^\r\n]+)/i);
        if (wsMatch?.[1]?.trim()) cwd = wsMatch[1].trim();

        const tailBuf = Buffer.alloc(maxBytes);
        readSync(fd, tailBuf, 0, maxBytes, stat.size - maxBytes);
        const tailText = tailBuf.toString('utf8');
        const firstNl = tailText.indexOf('\n');
        raw = firstNl >= 0 ? tailText.slice(firstNl + 1) : tailText;
      } finally {
        closeSync(fd);
      }
    }

    if (!cwd) {
      const wsMatch = raw.match(/Command Working Directory:\s*([^\r\n]+)/i);
      if (wsMatch?.[1]?.trim()) cwd = wsMatch[1].trim();
    }

    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const entry = asRecord(JSON.parse(line) as unknown);
        if (!entry) continue;
        const turn = antiTranscriptTurn(entry);
        if (!turn) continue;
        const { role, text } = turn;
        if (role === 'user' && !title && !isInternalTapePromptTitle(text)) {
          title = text.split(/\r?\n/, 1)[0].trim().slice(0, 72);
        }
        turns.push({
          ...turn,
          text: text.length > 1600 ? `${text.slice(0, 1600)}…` : text,
        });
      } catch {
        // skip malformed line
      }
    }
  } catch {
    // ignore unreadable transcript
  }
  return { title, cwd, turns: turns.slice(-Math.max(1, maxMessages)) };
}

/**
 * Scans Antigravity Desktop/IDE (`~/.gemini/antigravity/brain/<uuid>`) and
 * Antigravity CLI (`~/.gemini/antigravity-cli/brain/<uuid>`) brain folders so
 * real desktop Agent conversations are discovered even when `agy conversations list`
 * only lists CLI threads.
 */
export function readAntiDesktopConversations(geminiRootOverride?: string): ExternalAgentThread[] {
  const root = geminiRoot(geminiRootOverride);
  const brainDirs = ['antigravity', 'antigravity-cli'].map((client) => join(root, client, 'brain'));
  const byId = new Map<string, ExternalAgentThread>();

  for (const brainDir of brainDirs) {
    if (!existsSync(brainDir)) continue;
    let entries: Dirent[] = [];
    try {
      entries = readdirSync(brainDir, { withFileTypes: true });
    } catch {
      continue;
    }

    const candidates: Array<{ id: string; dirPath: string; mtimeMs: number }> = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !UUID_RE.test(entry.name)) continue;
      const dirPath = join(brainDir, entry.name);
      try {
        const mtimeMs = statSync(dirPath).mtimeMs;
        candidates.push({ id: entry.name, dirPath, mtimeMs });
      } catch {
        // ignore
      }
    }
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

    for (const item of candidates) {
      if (byId.has(item.id)) continue;
      const transcriptPath = join(item.dirPath, '.system_generated', 'logs', 'transcript.jsonl');
      const meta = extractTranscriptMetaAndTurns(transcriptPath, 2);
      const heading =
        extractFirstMarkdownHeading(join(item.dirPath, 'task.md')) ??
        extractFirstMarkdownHeading(join(item.dirPath, 'implementation_plan.md')) ??
        extractFirstMarkdownHeading(join(item.dirPath, 'walkthrough.md'));
      const title = meta.title ?? heading ?? item.id;
      if (isInternalTapePromptTitle(title)) continue;
      byId.set(item.id, {
        agent: 'anti',
        id: item.id,
        title,
        ...(meta.cwd ? { cwd: meta.cwd } : {}),
        updatedAt: new Date(item.mtimeMs).toISOString(),
      });
    }
  }

  return [...byId.values()]
    .sort((a, b) => timestampRank(b.updatedAt) - timestampRank(a.updatedAt))
    .slice(0, 200);
}

const CODEX_COMPRESSED_ROLLOUT_SUFFIX = '.jsonl.zst';
const CODEX_METADATA_CHUNK_BYTES = 16 * 1024;
const CODEX_METADATA_MAX_BYTES = 512 * 1024;

function findCodexSessionFile(threadId: string, codexHomeOverride?: string, includeCompressed = false): string | null {
  if (!UUID_RE.test(threadId)) return null;
  const home = codexHome(codexHomeOverride);
  const id = threadId.toLowerCase();
  const roots = [['sessions', 3], ['archived_sessions', 0]] as const;
  for (const suffix of includeCompressed ? ['.jsonl', CODEX_COMPRESSED_ROLLOUT_SUFFIX] : ['.jsonl']) {
    for (const [folder, depth] of roots) {
      const matches = listRecentFiles(join(home, folder), `-${id}${suffix}`, Infinity, depth);
      for (const { path } of matches) {
        if (suffix === CODEX_COMPRESSED_ROLLOUT_SUFFIX || readCodexSessionHeadMeta(path).id?.toLowerCase() === id) return path;
      }
    }
  }
  return null;
}

interface CodexSessionHeadMeta {
  id?: string;
  cwd?: string;
  source?: string;
  originator?: string;
  firstUserText?: string;
}

function readCodexSessionHeadMeta(filePath: string): CodexSessionHeadMeta {
  try {
    const fd = openSync(filePath, 'r');
    try {
      const chunks: Buffer[] = [];
      let total = 0;
      // Installed clients can include large instruction blocks in session_meta.
      // Only extend the read when the first chunk ends before that record ends.
      while (total < CODEX_METADATA_MAX_BYTES) {
        const buffer = Buffer.alloc(CODEX_METADATA_CHUNK_BYTES);
        const bytes = readSync(fd, buffer, 0, buffer.length, null);
        if (!bytes) break;
        const chunk = buffer.subarray(0, bytes);
        chunks.push(chunk);
        total += bytes;
        if (chunk.includes(0x0a)) break;
      }
      const head = Buffer.concat(chunks, total).toString('utf8');
      const lines = head.split(/\r?\n/);
      const result: CodexSessionHeadMeta = {};
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i]?.trim();
        if (!line) continue;
        try {
          const parsed = asRecord(JSON.parse(line) as unknown);
          if (!parsed) continue;
          const payload = asRecord(parsed.payload);
          const type = String(parsed.type ?? '').toLowerCase();
          if (i === 0 || type === 'session_meta') {
            result.id = result.id ?? asId(payload?.id) ?? asId(parsed.id);
            result.cwd = result.cwd ?? asText(payload?.cwd) ?? asText(parsed.cwd);
            result.source = result.source ?? asText(payload?.source) ?? asText(parsed.source);
            result.originator =
              result.originator ?? asText(payload?.originator) ?? asText(parsed.originator);
          } else if (!result.firstUserText && type === 'event_msg' && payload) {
            if (String(payload.type ?? '').toLowerCase() === 'user_message') {
              const txt = asText(payload.message) ?? asText(payload.text);
              if (txt) result.firstUserText = txt.split(/\r?\n/, 1)[0].trim().slice(0, 72);
            }
          }
          if (result.source && result.cwd && result.firstUserText) break;
        } catch {
          // Ignore a partial trailing line.
        }
      }
      return result;
    } finally {
      closeSync(fd);
    }
  } catch {
    return {};
  }
}

function isCodexHeadlessExecMeta(meta: CodexSessionHeadMeta): boolean {
  const source = (meta.source ?? '').toLowerCase();
  const originator = (meta.originator ?? '').toLowerCase();
  return source === 'exec' || originator === 'codex_exec' || originator.includes('exec');
}

const CODEX_UUID_IN_NAME_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;

/**
 * Combines the index with local rollout metadata. Compressed rollouts use
 * their index entries without decompressing the archive during discovery.
 */
export function enrichCodexThreadsWithCwd(
  threads: ExternalAgentThread[],
  codexHomeOverride?: string,
): ExternalAgentThread[] {
  const home = codexHome(codexHomeOverride);
  const indexById = new Map<string, ExternalAgentThread>();
  for (const t of threads) {
    indexById.set(t.id.toLowerCase(), t);
  }

  const rolloutSuffixes = ['.jsonl', CODEX_COMPRESSED_ROLLOUT_SUFFIX];
  const allFiles = [
    ...listRecentFiles(join(home, 'sessions'), rolloutSuffixes, 2000, 3),
    ...listRecentFiles(join(home, 'archived_sessions'), rolloutSuffixes, 500).map((file) => ({ ...file, archived: true as const })),
  ];
  const keptById = new Map<string, ExternalAgentThread>();
  const seenFileIds = new Set<string>();

  for (const file of allFiles) {
    const nameMatch = basename(file.path).match(CODEX_UUID_IN_NAME_RE);
    const compressed = file.path.toLowerCase().endsWith(CODEX_COMPRESSED_ROLLOUT_SUFFIX);
    if (compressed && (!nameMatch || !indexById.has(nameMatch[1].toLowerCase()))) continue;
    const meta = compressed ? {} : readCodexSessionHeadMeta(file.path);
    const id = meta.id ?? nameMatch?.[1];
    if (!id || !UUID_RE.test(id)) continue;
    const key = id.toLowerCase();
    if (keptById.has(key)) continue;
    seenFileIds.add(key);

    if (isCodexHeadlessExecMeta(meta)) continue;

    const indexed = indexById.get(key);
    const title = indexed?.title ?? meta.firstUserText ?? id;
    if (isInternalTapePromptTitle(title)) continue;

    const fileUpdatedAt = new Date(file.mtimeMs).toISOString();
    const updatedAt =
      indexed?.updatedAt && timestampRank(indexed.updatedAt) > file.mtimeMs
        ? indexed.updatedAt
        : fileUpdatedAt;

    keptById.set(key, {
      agent: 'codex',
      id: indexed?.id ?? id,
      title,
      ...(meta.cwd || indexed?.cwd ? { cwd: meta.cwd ?? indexed?.cwd } : {}),
      updatedAt,
      ...('archived' in file ? { archived: true } : {}),
    });
  }

  // Keep indexed entries that had no matching rollout file on disk (best-effort)
  for (const [key, thread] of indexById.entries()) {
    if (seenFileIds.has(key) || keptById.has(key)) continue;
    keptById.set(key, thread);
  }

  return [...keptById.values()]
    .sort((a, b) => timestampRank(b.updatedAt) - timestampRank(a.updatedAt))
    .slice(0, 200);
}

function readCodexThreadPreview(
  threadId: string,
  maxMessages: number,
  codexHomeOverride?: string,
): ExternalThreadPreviewMessage[] {
  const filePath = findCodexSessionFile(threadId, codexHomeOverride);
  if (!filePath) return [];
  const turns: ExternalThreadPreviewMessage[] = [];
  try {
    // Bounded 2MB tail-read + cheap string pre-filter so huge tool/image lines
    // never OOM Electron while still capturing real user/assistant turns.
    const raw = readTailUtf8(filePath, 2 * 1024 * 1024);
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim() || line.length > 128 * 1024) continue;
      if (
        !line.includes('user_message') &&
        !line.includes('agent_message') &&
        !line.includes('"type":"message"') &&
        !line.includes('"type": "message"')
      ) {
        continue;
      }
      try {
        const entry = asRecord(JSON.parse(line) as unknown);
        if (!entry) continue;
        const payload = asRecord(entry.payload);
        const type = String(entry.type ?? '').toLowerCase();
        if (type === 'event_msg' && payload) {
          const evType = String(payload.type ?? '').toLowerCase();
          if (evType === 'user_message') {
            const text = asText(payload.message) ?? asText(payload.text);
            if (text) turns.push({ role: 'user', text: text.slice(0, 1600), createdAt: timestampText(entry.timestamp) });
          } else if (evType === 'agent_message') {
            const text = asText(payload.message) ?? asText(payload.text);
            if (text) turns.push({ role: 'assistant', text: text.slice(0, 1600), createdAt: timestampText(entry.timestamp) });
          }
        } else if (type === 'response_item' && payload && payload.type === 'message') {
          const roleRaw = String(payload.role ?? '').toLowerCase();
          if (roleRaw !== 'user' && roleRaw !== 'assistant') continue;
          const content = Array.isArray(payload.content) ? payload.content : [];
          const text = content
            .map((part) => {
              const p = asRecord(part);
              return asText(p?.text) ?? '';
            })
            .filter(Boolean)
            .join('\n')
            .trim();
          if (text) {
            turns.push({
              role: roleRaw as 'user' | 'assistant',
              text: text.slice(0, 1600),
              createdAt: timestampText(entry.timestamp),
            });
          }
        }
      } catch {
        // skip malformed line
      }
    }
  } catch {
    return [];
  }
  return turns.slice(-Math.max(1, maxMessages));
}

function readDshThreadPreview(
  threadId: string,
  maxMessages: number,
  dshHomeOverride?: string,
): ExternalThreadPreviewMessage[] {
  const turns: ExternalThreadPreviewMessage[] = [];
  try {
    const filePath = join(
      dshHome(dshHomeOverride),
      'storages',
      'session_projcache',
      'sessions',
      `${threadId}.json`,
    );
    if (!existsSync(filePath) || statSync(filePath).size > 4 * 1024 * 1024) return [];
    const parsed = asRecord(JSON.parse(readFileSync(filePath, 'utf8')) as unknown);
    if (!parsed) return [];
    const record = asRecord(parsed.record) ?? parsed;
    const rows = asRecord(record.rows);
    const titleInput = asRecord(rows?.titleInput);
    const firstInput = titleInputText(titleInput?.val);
    const rawMessages =
      (Array.isArray(record.messages) ? record.messages : null) ??
      (Array.isArray(asRecord(rows?.messages)?.val) ? (asRecord(rows?.messages)?.val as unknown[]) : null);

    if (rawMessages) {
      for (const item of rawMessages) {
        const msg = asRecord(item);
        if (!msg) continue;
        const roleRaw = String(msg.role ?? '').toLowerCase();
        if (roleRaw !== 'user' && roleRaw !== 'assistant') continue;
        const text =
          asText(msg.text) ??
          asText(msg.content) ??
          titleInputText(msg.content) ??
          '';
        if (text) {
          turns.push({
            role: roleRaw as 'user' | 'assistant',
            text: text.slice(0, 1600),
            createdAt: timestampText(msg.createdAt ?? msg.timestamp),
          });
        }
      }
    }
    if (turns.length === 0 && firstInput) {
      turns.push({ role: 'user', text: firstInput.slice(0, 1600) });
    }
  } catch {
    return [];
  }
  return turns.slice(-Math.max(1, maxMessages));
}

/**
 * Best-effort preview reader for an external Agent conversation so taking over
 * a thread immediately shows recent context in the Tape chat timeline.
 */
export function readExternalThreadPreview(
  agent: 'anti' | 'codex' | 'dsh',
  threadId: string,
  maxMessages = 6,
  codexHomeOverride?: string,
): ExternalThreadPreviewMessage[] {
  if (!threadId || !threadId.trim()) return [];
  if (agent === 'codex') return readCodexThreadPreview(threadId, maxMessages, codexHomeOverride);
  if (agent === 'dsh') return readDshThreadPreview(threadId, maxMessages);
  // Antigravity: check both Desktop/IDE brain and CLI brain
  const root = geminiRoot();
  for (const sub of ['antigravity', 'antigravity-cli']) {
    const transcriptPath = join(root, sub, 'brain', threadId, '.system_generated', 'logs', 'transcript.jsonl');
    const parsed = extractTranscriptMetaAndTurns(transcriptPath, maxMessages);
    if (parsed.turns.length > 0) return parsed.turns;
  }
  return [];
}


// ---------------------------------------------------------------------------
// DeepSeek Platform Balance API (`GET https://api.deepseek.com/user/balance`)
// ---------------------------------------------------------------------------

export interface DeepSeekBalanceResult {
  ok: boolean;
  isAvailable?: boolean;
  balanceText?: string;
  quotaNote?: string;
}

function currencySymbol(currency: string): string {
  const upper = currency.trim().toUpperCase();
  if (upper === 'CNY' || upper === 'RMB') return '¥';
  if (upper === 'USD') return '$';
  return upper ? `${upper} ` : '';
}

/**
 * Pure parser for the official DeepSeek `/user/balance` response payload.
 */
export function parseDeepSeekBalanceResponse(
  raw: unknown,
): { isAvailable: boolean; balanceText: string; detailNote?: string } | null {
  const root = asRecord(raw);
  if (!root) return null;
  const isAvailable = root.is_available === true;
  const infos = Array.isArray(root.balance_infos) ? root.balance_infos : [];
  const formatted: string[] = [];
  const details: string[] = [];

  for (const item of infos) {
    const info = asRecord(item);
    if (!info) continue;
    const currency = asText(info.currency) ?? 'CNY';
    const sym = currencySymbol(currency);
    const total = asText(info.total_balance) ?? (typeof info.total_balance === 'number' ? String(info.total_balance) : undefined);
    if (!total) continue;
    formatted.push(`${sym}${total}`);
    const topped = asText(info.topped_up_balance);
    const granted = asText(info.granted_balance);
    if (topped && granted && Number(granted) > 0) {
      details.push(`充值 ${sym}${topped} + 赠送 ${sym}${granted}`);
    }
  }

  if (formatted.length === 0) {
    return {
      isAvailable,
      balanceText: isAvailable ? '可用' : '¥0.00（余额不足）',
    };
  }

  const base = formatted.join(' / ');
  return {
    isAvailable,
    balanceText: isAvailable ? base : `${base}（余额不足）`,
    ...(details.length > 0 ? { detailNote: details.join('；') } : {}),
  };
}

/**
 * Queries the official DeepSeek `/user/balance` endpoint using `apiKey` (or
 * `process.env.DEEPSEEK_API_KEY`). Never throws; returns a clean status note on
 * missing key, HTTP error, or timeout.
 */
export async function fetchDeepSeekBalance(opts: {
  apiKey?: string;
  baseUrl?: string;
  timeoutMs?: number;
}): Promise<DeepSeekBalanceResult> {
  const key = opts.apiKey?.trim() || process.env.DEEPSEEK_API_KEY?.trim() || '';
  if (!key) {
    return {
      ok: false,
      quotaNote: '在「设置 → DeepSeek」填入 API Key（或配置 DEEPSEEK_API_KEY）即可实时查余额；当前显示今日本地用量',
    };
  }
  const base = (opts.baseUrl || 'https://api.deepseek.com').trim().replace(/\/+$/, '');
  const url = `${base}/user/balance`;
  const timeoutMs = Math.max(2_000, opts.timeoutMs ?? 8_000);
  try {
    const res = await fetch(url, {
      redirect:'error',
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${key}`,
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      return {
        ok: false,
        quotaNote:
          res.status === 401
            ? 'DeepSeek API Key 无效或已过期（HTTP 401），请在设置中检查'
            : `DeepSeek 余额接口返回 HTTP ${res.status}`,
      };
    }
    const json: unknown = await res.json();
    const parsed = parseDeepSeekBalanceResponse(json);
    if (!parsed) {
      return { ok: false, quotaNote: 'DeepSeek 余额接口返回格式无法解析' };
    }
    return {
      ok: true,
      isAvailable: parsed.isAvailable,
      balanceText: parsed.balanceText,
      quotaNote: parsed.detailNote
        ? `DeepSeek 平台实时余额（${parsed.detailNote}）`
        : 'DeepSeek 平台实时余额（已联网刷新）',
    };
  } catch (err) {
    return {
      ok: false,
      quotaNote: `DeepSeek 余额查询失败：${(err as Error)?.message || '网络不可达'}`,
    };
  }
}


// ---------------------------------------------------------------------------
// Streaming full external conversation importer (constant memory, OOM-safe)
// ---------------------------------------------------------------------------

export type ExternalHistoryErrorCode =
  | 'not_found'
  | 'unreadable'
  | 'invalid'
  | 'too_large'
  | 'unsupported';

/**
 * A takeover must distinguish "the native conversation is genuinely empty"
 * from "we could not read it". Returning an empty array for both made the UI
 * report a successful takeover over zero imported messages.
 */
export class ExternalHistoryReadError extends Error {
  readonly code: ExternalHistoryErrorCode;
  readonly agent: 'anti' | 'codex' | 'dsh';
  readonly threadId: string;
  readonly sourcePath?: string;

  constructor(
    code: ExternalHistoryErrorCode,
    agent: 'anti' | 'codex' | 'dsh',
    threadId: string,
    message: string,
    sourcePath?: string,
  ) {
    super(message);
    this.name = 'ExternalHistoryReadError';
    this.code = code;
    this.agent = agent;
    this.threadId = threadId;
    if (sourcePath) this.sourcePath = sourcePath;
  }
}

function externalAgentLabel(agent: 'anti' | 'codex' | 'dsh'): string {
  if (agent === 'codex') return 'Codex';
  if (agent === 'anti') return 'Antigravity';
  return 'DeepSeek Harness';
}

function externalHistoryReadError(
  code: ExternalHistoryErrorCode,
  agent: 'anti' | 'codex' | 'dsh',
  threadId: string,
  detail: string,
  sourcePath?: string,
): ExternalHistoryReadError {
  const label = externalAgentLabel(agent);
  const where = sourcePath ? `（${sourcePath}）` : '';
  const message =
    code === 'not_found'
      ? `未找到 ${label} 原对话 #${threadId} 的本地记录${where}；请确认该对话仍在本机且未被清理。`
      : code === 'too_large'
        ? `读取 ${label} 原对话 #${threadId} 失败${where}：${detail}；未做任何写入。`
        : code === 'invalid'
          ? `读取 ${label} 原对话 #${threadId} 失败${where}：${detail}。`
          : code === 'unsupported'
            ? `暂时无法接管 ${label} 原对话 #${threadId}${where}：${detail}；未做任何写入。`
            : `读取 ${label} 原对话 #${threadId} 失败${where}：${detail}。`;
  return new ExternalHistoryReadError(code, agent, threadId, message, sourcePath);
}

const MAX_DSH_HISTORY_BYTES = 64 * 1024 * 1024;
const DSH_ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const DSH_NATIVE_LOG_NAMES = [
  'session.v4.jsonl.zstd',
  'session.v4.jsonl',
  'session.jsonl.zstd',
  'session.jsonl',
];

/**
 * Newer DSH builds keep the authoritative transcript under
 * `~/.dsh/sessions/<workspace>/<threadId>/session.v4.jsonl[.zstd]`; the
 * `session_projcache` JSON only holds projected metadata and often has an
 * empty `messages` array.
 */
function findDshNativeLogFile(dshHomeDir: string, threadId: string): string | null {
  const sessionsRoot = join(dshHomeDir, 'sessions');
  if (!existsSync(sessionsRoot)) return null;
  let entries: Dirent[] = [];
  try {
    entries = readdirSync(sessionsRoot, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const sessionDir = join(sessionsRoot, entry.name, threadId);
    for (const name of DSH_NATIVE_LOG_NAMES) {
      const candidate = join(sessionDir, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

/** Exact zstd frame length from its header + block table (no magic guessing). */
function dshZstdFrameLength(buffer: Buffer, start: number): number | null {
  if (start + 5 > buffer.length) return null;
  if (!buffer.subarray(start, start + 4).equals(DSH_ZSTD_MAGIC)) return null;
  let pos = start + 4;
  const descriptor = buffer[pos];
  pos += 1;
  if (descriptor & 0x08) return null; // reserved bit set
  const fcsFlag = descriptor >> 6;
  const singleSegment = (descriptor >> 5) & 1;
  const checksum = (descriptor >> 2) & 1;
  const dictFlag = descriptor & 3;
  if (!singleSegment) pos += 1; // window descriptor
  pos += dictFlag === 3 ? 4 : dictFlag;
  if (fcsFlag === 0) {
    if (singleSegment) pos += 1;
  } else {
    pos += 1 << fcsFlag;
  }
  if (pos > buffer.length) return null;
  while (pos + 3 <= buffer.length) {
    const header = buffer[pos] | (buffer[pos + 1] << 8) | (buffer[pos + 2] << 16);
    const last = header & 1;
    const type = (header >> 1) & 3;
    const size = header >>> 3;
    pos += 3;
    if (type === 3) return null; // reserved block type
    pos += type === 1 ? 1 : size;
    if (pos > buffer.length) return null;
    if (last) {
      if (checksum) pos += 4;
      return pos <= buffer.length ? pos - start : null;
    }
  }
  return null;
}

/**
 * DSH appends one zstd frame per durable batch; a session file is therefore a
 * concatenation of frames, not one stream. Decode complete frames one by one so
 * a torn last frame (live append) keeps the committed prefix.
 */
function inflateDshZstd(buffer: Buffer, filePath: string): Buffer {
  if (
    buffer.length < DSH_ZSTD_MAGIC.length ||
    !buffer.subarray(0, DSH_ZSTD_MAGIC.length).equals(DSH_ZSTD_MAGIC)
  ) {
    return buffer;
  }
  const zstd = (zlib as unknown as { zstdDecompressSync?: (data: Buffer) => Buffer })
    .zstdDecompressSync;
  if (typeof zstd !== 'function') {
    throw new Error('当前 Node 运行时缺少 zstd 解压能力，无法读取 DSH 原生会话日志');
  }
  const parts: Buffer[] = [];
  let offset = 0;
  while (offset < buffer.length) {
    const frameLength = dshZstdFrameLength(buffer, offset);
    if (!frameLength) break;
    const frame = buffer.subarray(offset, offset + frameLength);
    try {
      parts.push(Buffer.from(zstd(frame)));
    } catch {
      // A partially written last frame is expected while a live session appends.
    }
    offset += frameLength;
  }
  if (parts.length === 0) {
    throw new Error(`zstd 多帧解压失败（${filePath}）`);
  }
  return Buffer.concat(parts);
}

function dshContentText(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    const record = asRecord(block);
    if (!record || String(record.type ?? '').toLowerCase() !== 'text') continue;
    const text = asText(record.text);
    if (text) parts.push(text);
  }
  return parts.join('\n').trim();
}

/**
 * Parses the DSH v4 event log from line 1 to EOF. The raw log is the durable
 * source of truth, so every user/assistant message is imported even when a
 * later compaction `surfaceOp: replace` shadows it. Only direct human user
 * messages are kept; injected user-role context is skipped.
 */
function parseDshNativeLog(
  raw: Buffer,
  threadId: string,
  filePath: string,
  maxMessages: number,
  maxCharsPerMessage: number,
): ExternalThreadPreviewMessage[] {
  const lines = raw.toString('utf8').replace(/^\uFEFF/, '').split(/\r?\n/);
  const turns: ExternalThreadPreviewMessage[] = [];
  let headerSeen = false;
  let parsed = 0;
  let invalid = 0;

  for (const line of lines) {
    if (!line.trim()) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      invalid += 1;
      continue;
    }
    const event = asRecord(value);
    if (!event) {
      invalid += 1;
      continue;
    }
    if (!headerSeen) {
      if (event.type !== 'session') {
        throw externalHistoryReadError('invalid', 'dsh', threadId, '原生日志首行不是 session 头', filePath);
      }
      if (event.version !== 4) {
        throw externalHistoryReadError(
          'unsupported',
          'dsh',
          threadId,
          `不支持的 DSH 会话版本 ${String(event.version)}（仅支持 v4）`,
          filePath,
        );
      }
      headerSeen = true;
      continue;
    }
    parsed += 1;
    const type = String(event.type ?? '');
    if (!type) {
      invalid += 1;
      continue;
    }
    const createdAt = timestampText(event.time);
    if (type === 'user/message') {
      const data = asRecord(event.data);
      const sourceKind = asText(asRecord(data?.source)?.kind);
      if (!data || (sourceKind && sourceKind !== 'user')) continue;
      const text = dshContentText(data.content);
      if (text) appendDedupedTurn(turns, 'user', text, createdAt, maxCharsPerMessage);
    } else if (type === 'assistant/message') {
      const message = asRecord(asRecord(event.data)?.message);
      if (!message) continue;
      const text = dshContentText(message.content);
      if (text) appendDedupedTurn(turns, 'assistant', text, createdAt, maxCharsPerMessage);
    }
  }

  if (!headerSeen) {
    throw externalHistoryReadError('invalid', 'dsh', threadId, '原生日志为空或缺少 session 头', filePath);
  }
  if (invalid > 1 && parsed > 0 && invalid / parsed > 0.01) {
    throw externalHistoryReadError(
      'invalid',
      'dsh',
      threadId,
      `原生日志非法行比例过高（${invalid}/${parsed}）`,
      filePath,
    );
  }
  return maxMessages > 0 && turns.length > maxMessages ? turns.slice(-maxMessages) : turns;
}

function appendDedupedTurn(
  turns: ExternalThreadPreviewMessage[],
  role: 'user' | 'assistant',
  rawText: string,
  createdAt: string | undefined,
  maxCharsPerMessage: number,
): void {
  const trimmed = rawText.trim();
  if (!trimmed) return;
  // 0 means "keep the whole turn": a takeover must not silently clip user or
  // assistant text. Only explicit callers may request a preview-sized cap.
  const text =
    maxCharsPerMessage > 0 && trimmed.length > maxCharsPerMessage
      ? `${trimmed.slice(0, maxCharsPerMessage)}…`
      : trimmed;
  const prev = turns.at(-1);
  // Codex frequently emits both `event_msg` and `response_item` for the same turn.
  if (prev && prev.role === role && prev.text === text) return;
  turns.push({ role, text, ...(createdAt ? { createdAt } : {}) });
}

async function streamCodexFullHistory(
  filePath: string,
  maxMessages: number,
  maxCharsPerMessage: number,
  threadId: string,
): Promise<ExternalThreadPreviewMessage[]> {
  const turns: ExternalThreadPreviewMessage[] = [];
  const compressed = filePath.toLowerCase().endsWith(CODEX_COMPRESSED_ROLLOUT_SUFFIX);
  if (compressed && typeof zlib.createZstdDecompress !== 'function') {
    throw externalHistoryReadError('unsupported', 'codex', threadId, '当前运行时缺少 zstd 解压能力', filePath);
  }
  const file = createReadStream(filePath, { highWaterMark: 64 * 1024 });
  const stream = compressed ? file.compose(zlib.createZstdDecompress()) : file;
  let readError: unknown;
  const completion = finished(stream).catch((error: unknown) => { readError = error; });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  let headerValidated = !compressed;
  try {
    for await (const line of rl) {
      if (!headerValidated) {
        if (!line.trim()) continue;
        let matches = false;
        try {
          const metadata = line.length <= CODEX_METADATA_MAX_BYTES ? asRecord(JSON.parse(line)) : undefined;
          matches = metadata?.type === 'session_meta'
            && asId(asRecord(metadata.payload)?.id)?.toLowerCase() === threadId.toLowerCase();
        } catch { /* Report an invalid native header below. */ }
        if (!matches) throw externalHistoryReadError('invalid', 'codex', threadId, '压缩会话的标识与所选对话不符', filePath);
        headerValidated = true;
        continue;
      }
      if (!line.trim() || line.length > 256 * 1024) continue;
      if (
        !line.includes('user_message') &&
        !line.includes('agent_message') &&
        !line.includes('"type":"message"') &&
        !line.includes('"type": "message"')
      ) {
        continue;
      }
      try {
        const entry = asRecord(JSON.parse(line) as unknown);
        if (!entry) continue;
        const payload = asRecord(entry.payload);
        const type = String(entry.type ?? '').toLowerCase();
        if (type === 'event_msg' && payload) {
          const evType = String(payload.type ?? '').toLowerCase();
          if (evType === 'user_message') {
            const text = asText(payload.message) ?? asText(payload.text);
            if (text) appendDedupedTurn(turns, 'user', text, timestampText(entry.timestamp), maxCharsPerMessage);
          } else if (evType === 'agent_message') {
            const text = asText(payload.message) ?? asText(payload.text);
            if (text) appendDedupedTurn(turns, 'assistant', text, timestampText(entry.timestamp), maxCharsPerMessage);
          }
        } else if (type === 'response_item' && payload && payload.type === 'message') {
          const roleRaw = String(payload.role ?? '').toLowerCase();
          if (roleRaw !== 'user' && roleRaw !== 'assistant') continue;
          const content = Array.isArray(payload.content) ? payload.content : [];
          const text = content
            .map((part) => asText(asRecord(part)?.text) ?? '')
            .filter(Boolean)
            .join('\n')
            .trim();
          if (text) {
            appendDedupedTurn(
              turns,
              roleRaw as 'user' | 'assistant',
              text,
              timestampText(entry.timestamp),
              maxCharsPerMessage,
            );
          }
        }
      } catch {
        // skip malformed line
      }
    }
  } finally {
    rl.close();
    stream.destroy();
    await completion;
  }
  if (readError) throw readError;
  if (!headerValidated) throw externalHistoryReadError('invalid', 'codex', threadId, '压缩会话没有有效的会话头', filePath);
  return maxMessages > 0 && turns.length > maxMessages ? turns.slice(-maxMessages) : turns;
}

async function streamAntiTranscriptFullHistory(
  transcriptPath: string,
  maxMessages: number,
  maxCharsPerMessage: number,
): Promise<ExternalThreadPreviewMessage[]> {
  const turns: ExternalThreadPreviewMessage[] = [];
  const stream = createReadStream(transcriptPath, { encoding: 'utf8', highWaterMark: 64 * 1024 });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      if (!line.trim() || line.length > 256 * 1024) continue;
      try {
        const entry = asRecord(JSON.parse(line) as unknown);
        if (!entry) continue;
        const turn = antiTranscriptTurn(entry);
        if (turn) appendDedupedTurn(turns, turn.role, turn.text, turn.createdAt, maxCharsPerMessage);
      } catch {
        // skip malformed line
      }
    }
  } finally {
    rl.close();
    stream.destroy();
  }
  return maxMessages > 0 && turns.length > maxMessages ? turns.slice(-maxMessages) : turns;
}

/**
 * Streams an entire external Agent conversation from line 1 to EOF with
 * constant memory for JSONL transcripts, skipping giant tool/image payloads.
 * Defaults are unlimited; callers must opt into preview caps explicitly.
 * Throws ExternalHistoryReadError when the source is missing/unreadable — an
 * empty array only means the source was read and contains no user/assistant
 * text.
 */
export async function readExternalThreadFullHistory(
  agent: 'anti' | 'codex' | 'dsh',
  threadId: string,
  opts?: {
    maxMessages?: number;
    maxCharsPerMessage?: number;
    codexHomeOverride?: string;
    dshHomeOverride?: string;
    geminiRootOverride?: string;
  },
): Promise<ExternalThreadPreviewMessage[]> {
  const normalizedId = typeof threadId === 'string' ? threadId.trim() : '';
  if (!normalizedId) {
    throw externalHistoryReadError('invalid', agent, threadId, '对话 ID 为空');
  }
  if (/[\\/]/.test(normalizedId) || normalizedId === '.' || normalizedId === '..') {
    throw externalHistoryReadError('invalid', agent, normalizedId, '对话 ID 不是合法的线程标识');
  }
  // 0 = unlimited: taking over a conversation must copy every user/assistant
  // turn from line 1 to EOF, not just the newest 500 preview messages.
  const maxMessages = opts?.maxMessages ?? 0;
  const maxCharsPerMessage = opts?.maxCharsPerMessage ?? 0;

  try {
    if (agent === 'codex') {
      if (!UUID_RE.test(normalizedId)) {
        throw externalHistoryReadError('invalid', agent, normalizedId, 'Codex 对话 ID 必须是完整的 UUID');
      }
      const filePath = findCodexSessionFile(normalizedId, opts?.codexHomeOverride, true);
      if (!filePath) {
        throw externalHistoryReadError(
          'not_found',
          agent,
          normalizedId,
          '未在 Codex 会话或归档目录找到与该 ID 一致的对话文件',
          codexHome(opts?.codexHomeOverride),
        );
      }
      try {
        return await streamCodexFullHistory(filePath, maxMessages, maxCharsPerMessage, normalizedId);
      } catch (err) {
        if (err instanceof ExternalHistoryReadError) throw err;
        throw externalHistoryReadError(
          'unreadable',
          agent,
          normalizedId,
          (err as Error)?.message || '读取 rollout 文件失败',
          filePath,
        );
      }
    }

    if (agent === 'dsh') {
      const dshHomeDir = dshHome(opts?.dshHomeOverride);
      const nativePath = findDshNativeLogFile(dshHomeDir, normalizedId);
      if (nativePath) {
        let nativeSize: number;
        try {
          nativeSize = statSync(nativePath).size;
        } catch (err) {
          throw externalHistoryReadError(
            'unreadable',
            agent,
            normalizedId,
            (err as Error)?.message || '无法读取原生会话日志状态',
            nativePath,
          );
        }
        if (nativeSize > MAX_DSH_HISTORY_BYTES) {
          throw externalHistoryReadError(
            'too_large',
            agent,
            normalizedId,
            `原生日志为 ${(nativeSize / 1024 / 1024).toFixed(1)} MB，超过 ${MAX_DSH_HISTORY_BYTES / 1024 / 1024} MB 导入上限`,
            nativePath,
          );
        }
        let nativeBuffer: Buffer;
        try {
          nativeBuffer = readFileSync(nativePath);
        } catch (err) {
          throw externalHistoryReadError(
            'unreadable',
            agent,
            normalizedId,
            (err as Error)?.message || '无法读取原生会话日志',
            nativePath,
          );
        }
        let rawBuffer: Buffer;
        try {
          rawBuffer = inflateDshZstd(nativeBuffer, nativePath);
        } catch (err) {
          const detail = (err as Error)?.message || 'zstd 解压失败';
          throw externalHistoryReadError(
            detail.includes('缺少 zstd') ? 'unsupported' : 'invalid',
            agent,
            normalizedId,
            detail,
            nativePath,
          );
        }
        return parseDshNativeLog(
          rawBuffer,
          normalizedId,
          nativePath,
          maxMessages,
          maxCharsPerMessage,
        );
      }
      const filePath = join(
        dshHomeDir,
        'storages',
        'session_projcache',
        'sessions',
        `${normalizedId}.json`,
      );
      if (!existsSync(filePath)) {
        throw externalHistoryReadError(
          'not_found',
          agent,
          normalizedId,
          '未找到该对话的 session_projcache 记录',
          filePath,
        );
      }
      let size: number;
      try {
        size = statSync(filePath).size;
      } catch (err) {
        throw externalHistoryReadError(
          'unreadable',
          agent,
          normalizedId,
          (err as Error)?.message || '无法读取文件状态',
          filePath,
        );
      }
      if (size > MAX_DSH_HISTORY_BYTES) {
        throw externalHistoryReadError(
          'too_large',
          agent,
          normalizedId,
          `本地记录为 ${(size / 1024 / 1024).toFixed(1)} MB，超过 ${MAX_DSH_HISTORY_BYTES / 1024 / 1024} MB 导入上限`,
          filePath,
        );
      }
      let raw: string;
      try {
        raw = readFileSync(filePath, 'utf8');
      } catch (err) {
        throw externalHistoryReadError(
          'unreadable',
          agent,
          normalizedId,
          (err as Error)?.message || '无法读取文件内容',
          filePath,
        );
      }
      let parsed: Record<string, unknown> | undefined;
      try {
        parsed = asRecord(JSON.parse(raw) as unknown);
      } catch (err) {
        throw externalHistoryReadError(
          'invalid',
          agent,
          normalizedId,
          `本地记录格式无法解析（${(err as Error)?.message || 'JSON 错误'}）`,
          filePath,
        );
      }
      if (!parsed) {
        throw externalHistoryReadError('invalid', agent, normalizedId, '本地记录不是对象结构', filePath);
      }
      const record = asRecord(parsed.record) ?? parsed;
      const rows = asRecord(record.rows);
      const turns: ExternalThreadPreviewMessage[] = [];
      const rawMessages =
        (Array.isArray(record.messages) ? record.messages : null) ??
        (Array.isArray(asRecord(rows?.messages)?.val)
          ? (asRecord(rows?.messages)?.val as unknown[])
          : null);
      if (rawMessages) {
        for (const item of rawMessages) {
          const msg = asRecord(item);
          if (!msg) continue;
          const roleRaw = String(msg.role ?? '').toLowerCase();
          if (roleRaw !== 'user' && roleRaw !== 'assistant') continue;
          const text =
            asText(msg.text) ??
            asText(msg.content) ??
            titleInputText(msg.content) ??
            '';
          if (text) {
            appendDedupedTurn(
              turns,
              roleRaw as 'user' | 'assistant',
              text,
              timestampText(msg.createdAt ?? msg.timestamp),
              maxCharsPerMessage,
            );
          }
        }
      }
      if (turns.length === 0) {
        const firstInput = titleInputText(asRecord(rows?.titleInput)?.val);
        if (firstInput) appendDedupedTurn(turns, 'user', firstInput, undefined, maxCharsPerMessage);
      }
      return maxMessages > 0 && turns.length > maxMessages ? turns.slice(-maxMessages) : turns;
    }

    const root = geminiRoot(opts?.geminiRootOverride);
    const candidates: string[] = [];
    for (const sub of ['antigravity', 'antigravity-cli']) {
      candidates.push(
        join(root, sub, 'brain', normalizedId, '.system_generated', 'logs', 'transcript.jsonl'),
      );
    }
    const existing = candidates.filter((file) => existsSync(file));
    if (existing.length === 0) {
      throw externalHistoryReadError(
        'not_found',
        agent,
        normalizedId,
        '未在 Antigravity Desktop/CLI 的 brain 目录找到 transcript.jsonl',
        candidates[0],
      );
    }
    let lastReadError: ExternalHistoryReadError | undefined;
    for (const transcriptPath of existing) {
      try {
        const turns = await streamAntiTranscriptFullHistory(
          transcriptPath,
          maxMessages,
          maxCharsPerMessage,
        );
        if (turns.length > 0) return turns;
      } catch (err) {
        if (err instanceof ExternalHistoryReadError) {
          lastReadError = err;
        } else {
          lastReadError = externalHistoryReadError(
            'unreadable',
            agent,
            normalizedId,
            (err as Error)?.message || '读取 transcript.jsonl 失败',
            transcriptPath,
          );
        }
      }
    }
    if (lastReadError) throw lastReadError;
    return [];
  } catch (err) {
    if (err instanceof ExternalHistoryReadError) throw err;
    throw externalHistoryReadError(
      'unreadable',
      agent,
      normalizedId,
      (err as Error)?.message || '未知读取错误',
    );
  }
}
