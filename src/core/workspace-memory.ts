import {
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  realpathSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import type {
  ExternalMemorySourceInfo,
  MemoryCategory,
  WorkspaceMemoryEntry,
  WorkspaceMemorySnapshot,
} from '../shared/types';
import { digest, ensureDir, nowIso, readJson, writeJsonAtomic } from './fsjson';

export type ExternalMemorySource = 'agents_md' | 'claude_md';

interface MemoryPrefsFile {
  agents_md?: boolean;
  claude_md?: boolean;
  sources?: {
    agents_md?: boolean;
    claude_md?: boolean;
  };
}

const EXTERNAL_FILES: ReadonlyArray<{ source: ExternalMemorySource; fileName: string }> = [
  { source: 'agents_md', fileName: 'AGENTS.md' },
  { source: 'claude_md', fileName: 'CLAUDE.md' },
];

const EXTERNAL_PREVIEW_MAX_CHARS = 3000;

const BOOTSTRAP_MAX_JSON_CHARS = 512 * 1024;
const BOOTSTRAP_MAX_SRC_DIRS = 8;
const BOOTSTRAP_MAX_ENTRIES = 12;

/** A hard ceiling for any line that may be persisted as durable memory. */
const MEMORY_LINE_MAX_CHARS = 160;
/** Bootstrap writes only compact, one-line facts. */
const MEMORY_ENTRY_MAX_CHARS = 110;

const MEMORY_CODE_FENCE_RE = /```|~~~|`{2,}/;
const MEMORY_JSON_RE =
  /^\s*\{|\}\s*$|^\s*\[\s*(?:[{\["'0-9-]|true\b|false\b|null\b)|"[^"]+"\s*:\s*(?:"|'|\d|true\b|false\b|null\b|\[|\{|[-])/i;
const MEMORY_STACK_RE =
  /\b(?:TypeError|ReferenceError|SyntaxError|RangeError|EvalError|URIError|UnhandledPromiseRejection|Uncaught\s+Error|Error|Exception)\b\s*[:：]|(?:^|\s)at\s+(?:async\s+)?[^\n()]{1,100}\([^)\n]*(?::\d+:\d+|node:internal)[^)\n]*\)|node:internal\/|\b(?:EACCES|ENOENT|EPERM|ECONNREFUSED|ETIMEDOUT)\b|堆栈|stack\s*trace/i;
const MEMORY_URL_RE =
  /(?:https?|ftp):\/\/|www\.[^\s)）]+|\b(?:[\w-]+\.)+(?:com|org|net|io|dev|cn|co|ai|app|so|me|info|xyz)(?:\/[^\s)）]*)?\b/i;
const MEMORY_MARKDOWN_LINK_RE = /\[[^\]]{1,80}\]\([^)]+\)/;
const MEMORY_LOG_RE =
  /^\s*(?:\[?\d{4}-\d{2}-\d{2}[T\s]|\d{2}:\d{2}:\d{2}\b|(?:INFO|WARN|WARNING|ERROR|DEBUG|TRACE)\b|\[\s*(?:INFO|WARN|WARNING|ERROR|DEBUG|TRACE|\d{2}:\d{2}:\d{2})\s*\]|npm\s+ERR!|(?:stdout|stderr)\b|exit\s+code\b)/i;
const MEMORY_TABLE_RE = /^\s*\|.*\|\s*$/;
const MEMORY_ANSI_RE = /\u001b\[[0-9;]*m/;
const MEMORY_NOISE_CODE_RE =
  /^\s*(?:#!|import\s+.+\s+from\s+|export\s+(?:default|const|function|class|interface|type)\b|(?:const|let|var)\s+[\w$]+\s*=|function\s+[\w$]+\s*\(|class\s+[\w$]+\s*\{|interface\s+[\w$]+\s*\{)/i;

// Progress reports, build logs, change summaries and one-off fixes belong to the
// current turn, never to durable project memory. Whole lines containing any of
// these markers are rejected instead of being "cleaned up" into memory.
const MEMORY_TASK_REPORT_RE =
  /本轮|本次|上一轮|上轮|刚刚|刚才|已完成|已修复|已落地|已构建|已验证|已提交|已更新|已新增|已修改|已删除|已改完|已改好|修改了|更新了|新增了|添加了|引入了|删除了|创建了|重命名了|移动了|排查了|定位了|测试[^。；\n]{0,8}通过|\b(?:test|tests|build|typecheck|check|lint)\b[^。；\n]{0,8}(?:通过|成功|失败)|全部通过|通过率|验证通过|验证成功|检查通过|检查成功|构建通过|构建成功|编译通过|编译成功|运行通过|运行成功|部署成功|发布成功|修复成功|报错|闪退|重试|修复了|修好了|改好了|解决了|搞定了|完成了|处理了|重构了|移除了|耗时|重启|\bWave(?:\s*\d+)?\b|\bRound\s*\d+|\bPhase\s*\d+|\b\d+\s*\/\s*\d+\b|(?<![\w])\d+\s*(?:个)?\s*(?:错误|失败|errors?|failures?)(?![\w])|\b\d+\s+(?:errors?|warnings?|failures?|tests?|cases?)\s+(?:passed|failed|failing)\b|\b(?:passed|failed|fixed|completed|done|added|introduced|removed|changed|updated)\b|\brestart(?:ed|ing)?\b|变更记录|更新日志|changelog|release\s*notes?|subtask|job-|sess-|msg-/i;

const MEMORY_PATH_TOKEN_RE =
  /(?:[A-Za-z]:[\\/][^\s，。；、）)]*|(?:^|[\s（(`"'=:：、，,;；])(?:\.{1,2}\/)?[\w@.~-]+(?:\/[\w@.~-]+)+|[\w@.~-]+\.(?:tsx?|jsx?|mjs|cjs|json|md|css|scss|less|html|vue|svelte|py|go|rs|java|kt|cs|cpp|c|h|yml|yaml|toml|sh|ps1|lock|txt|png|jpe?g|svg))\b/gi;

const MEMORY_NOISE_HEADING_RE =
  /^(?:readme|changelog|change\s*log|release\s*notes?|license|contributing)\b|^(?:变更记录|更新日志|版本历史|发布说明|贡献指南)/i;

const SRC_DIR_RESPONSIBILITIES: Readonly<Record<string, string>> = {
  core: '核心逻辑',
  main: 'Electron 主进程',
  renderer: '渲染进程/界面',
  shared: '共享类型与工具',
  preload: '预加载桥接',
  ipc: '进程间通信',
  components: 'UI 组件',
  pages: '页面视图',
  hooks: 'React Hooks',
  services: '服务层',
  data: '数据与持久化',
  scripts: '构建/运维脚本',
  test: '测试',
  tests: '测试',
  utils: '通用工具',
};

const CATEGORY_LABELS: Record<MemoryCategory, string> = {
  convention: '约定',
  command: '命令',
  constraint: '约束',
  architecture: '架构',
  preference: '偏好',
  note: '备注',
};

const METADATA_RE = /<!--\s*id:\s*([^\s>]+)(?:\s+cat:\s*([a-z_-]+))?\s*-->/i;
const CHECKBOX_RE = /^\[([ xX])\]\s*(.*)$/;

function normalizeWorkspacePath(workspacePath: string): string {
  if (typeof workspacePath !== 'string') return '';
  const trimmed = workspacePath.trim();
  if (!trimmed) return '';
  try {
    return resolve(trimmed);
  } catch {
    return '';
  }
}

function memoryDirectory(workspace: string, dataDir?: string): string {
  const legacy = join(workspace, '.tape');
  if (!dataDir) return legacy;
  let canonical = workspace;
  try { canonical = realpathSync.native(workspace); } catch { /* Keep a stable path for unavailable workspaces. */ }
  const key = createHash('sha256').update(process.platform === 'win32' ? canonical.toLowerCase() : canonical).digest('hex');
  const directory = resolve(dataDir, 'workspace-memory', key);
  if (existsSync(legacy)) {
    for (const name of ['memory.md', 'memory-prefs.json']) {
      const from = join(legacy, name);
      const to = join(directory, name);
      try {
        if (existsSync(to) || !lstatSync(legacy).isDirectory() || !lstatSync(from).isFile()) continue;
        ensureDir(directory);
        copyFileSync(from, to, constants.COPYFILE_EXCL);
      } catch { /* Missing or unreadable legacy files never block a workspace. */ }
    }
  }
  return directory;
}

function readTextFile(file: string): string | null {
  try {
    if (!existsSync(file)) return null;
    return readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  } catch {
    return null;
  }
}

function normalizeCategory(value: unknown): MemoryCategory | undefined {
  if (typeof value !== 'string') return undefined;
  const category = value.trim().toLowerCase();
  if (
    category === 'convention' ||
    category === 'command' ||
    category === 'constraint' ||
    category === 'architecture' ||
    category === 'preference' ||
    category === 'note'
  ) {
    return category;
  }
  return undefined;
}

function cleanEntryText(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/\r?\n/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[-*+]\s+/, '')
    .replace(/^\[[ xX]\]\s*/, '')
    .trim();
}

function makeEntryId(text: string): string {
  return `mem-${digest(text.trim().toLowerCase()).slice(7, 15)}`;
}

function normalizeForDedupe(value: string): string {
  return value.toLowerCase().replace(/\s+/g, ' ').trim();
}

function stripMemoryLineDecoration(line: string): string {
  let text = typeof line === 'string' ? line.replace(/\r?\n/g, ' ').trim() : '';
  text = text.replace(/^>\s*/, '');
  text = text.replace(/^#{1,6}\s+/, '');
  text = text.replace(/^[-*+]\s+/, '');
  text = text.replace(/^\d+[.)、]\s*/, '');
  text = text.replace(/^\[[ xX]\]\s*/, '');
  text = text.replace(/<!--[\s\S]*?-->/g, ' ');
  text = text.replace(/^`+|`+$/g, '');
  text = text.replace(/^[$#>]\s*/, '');
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * The single source of truth for what may be persisted as durable project
 * memory. It deliberately rejects prose/status noise rather than trying to
 * salvage a useful-looking fragment from it:
 * - anything longer than 160 characters;
 * - code fences, JSON snippets, stack traces, URL/markdown links and tables;
 * - lines with a long file-path list;
 * - progress reports and one-off task language ("本轮", "已完成", "Wave 3",
 *   "79/79", "0 错误", "重启", ...).
 *
 * Callers that need a tighter budget (bootstrap uses 110 chars, memory
 * suggestions use 120) apply their own length check on top of this predicate.
 */
export function isCleanDurableMemoryLine(line: string): boolean {
  if (typeof line !== 'string') return false;
  // Check fences before decoration strips leading/trailing backticks.
  if (/```|~~~/.test(line)) return false;
  const text = stripMemoryLineDecoration(line);
  if (!text) return false;
  if (!/[\p{L}\p{N}]/u.test(text)) return false;
  if (text.length > MEMORY_LINE_MAX_CHARS) return false;
  if (MEMORY_ANSI_RE.test(text)) return false;
  if (MEMORY_CODE_FENCE_RE.test(text)) return false;
  if (MEMORY_JSON_RE.test(text)) return false;
  if (MEMORY_STACK_RE.test(text)) return false;
  if (MEMORY_URL_RE.test(text) || MEMORY_MARKDOWN_LINK_RE.test(text)) return false;
  if (MEMORY_LOG_RE.test(text)) return false;
  if (MEMORY_TABLE_RE.test(text)) return false;
  if (MEMORY_NOISE_CODE_RE.test(text)) return false;
  if (MEMORY_TASK_REPORT_RE.test(text)) return false;

  const pathMatches = text.match(MEMORY_PATH_TOKEN_RE) ?? [];
  if (pathMatches.length >= 3) return false;
  if (pathMatches.length > 0) {
    let remainder = text;
    for (const match of pathMatches) remainder = remainder.replace(match, '');
    if (!remainder.replace(/[\s.。；;，,、:：()（）\[\]{}\-…]/g, '')) return false;
  }

  const sentenceBreaks = (text.match(/[。！？!?；;，,]/g) ?? []).length;
  if (text.length > 100 && sentenceBreaks >= 3) return false;
  return true;
}

function fitMemoryLine(value: string, maxChars: number): string {
  const text = cleanEntryText(value);
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return '…';
  return `${text.slice(0, maxChars - 1).trimEnd()}…`;
}

function normalizeBootstrapEntries(
  entries: readonly WorkspaceMemoryEntry[],
): WorkspaceMemoryEntry[] {
  const result: WorkspaceMemoryEntry[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (result.length >= BOOTSTRAP_MAX_ENTRIES) break;
    const text = fitMemoryLine(entry.text, MEMORY_ENTRY_MAX_CHARS);
    if (text.length < 6 || !isCleanDurableMemoryLine(text)) continue;
    const key = normalizeForDedupe(text);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    result.push({ ...entry, text });
  }
  return result;
}

function writeTextAtomic(file: string, text: string): boolean {
  let tmp = '';
  try {
    ensureDir(dirname(file));
    tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
    writeFileSync(tmp, text, 'utf8');
    const retryDelays = [20, 40, 80, 160];
    for (let attempt = 0; ; attempt += 1) {
      try {
        renameSync(tmp, file);
        return true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        const delay = retryDelays[attempt];
        if (
          process.platform !== 'win32' ||
          delay === undefined ||
          (code !== 'EPERM' && code !== 'EBUSY')
        ) {
          throw error;
        }
        // A reader that omits FILE_SHARE_DELETE can briefly block replacement on Windows.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)), 0, 0, delay);
      }
    }
  } catch {
    if (tmp) {
      try {
        rmSync(tmp, { force: true });
      } catch {
        // Keep the original write error.
      }
    }
    return false;
  }
}

function serializeMemoryEntryLine(entry: WorkspaceMemoryEntry, includeDefaultCategory = true): string {
  const text = cleanEntryText(entry.text);
  const checked = entry.enabled ? 'x' : ' ';
  const categoryValue = entry.category ?? (includeDefaultCategory ? 'note' : undefined);
  const category = categoryValue ? ` cat:${categoryValue}` : '';
  return `- [${checked}] <!-- id:${entry.id}${category} --> ${text}`;
}

function parseMemoryBullet(rawLine: string, filePath: string): WorkspaceMemoryEntry | null {
  const bullet = rawLine.match(/^\s*[-*+]\s+(.*)$/);
  if (!bullet) return null;
  let body = (bullet[1] ?? '').trim();
  if (!body) return null;

  let enabled = true;
  const checkbox = body.match(CHECKBOX_RE);
  if (checkbox) {
    enabled = (checkbox[1] ?? '').toLowerCase() === 'x';
    body = checkbox[2] ?? '';
  }

  let id = '';
  let category: MemoryCategory | undefined;
  const metadata = body.match(METADATA_RE);
  if (metadata) {
    id = (metadata[1] ?? '').trim();
    category = normalizeCategory(metadata[2]);
    body = body.replace(metadata[0], ' ');
  }
  body = body.replace(/<!--[\s\S]*?-->/g, ' ');

  const entryText = cleanEntryText(body);
  if (!entryText) return null;
  return {
    id: id || makeEntryId(entryText),
    text: entryText,
    enabled,
    source: 'tape',
    filePath,
    ...(category ? { category } : {}),
  };
}

function parseTapeMemory(text: string, filePath: string): WorkspaceMemoryEntry[] {
  const entries: WorkspaceMemoryEntry[] = [];
  const ids = new Set<string>();
  const texts = new Set<string>();

  for (const rawLine of text.split(/\r?\n/)) {
    const entry = parseMemoryBullet(rawLine, filePath);
    if (!entry) continue;
    const textKey = normalizeForDedupe(entry.text);
    if (ids.has(entry.id) || texts.has(textKey)) continue;

    ids.add(entry.id);
    texts.add(textKey);
    entries.push(entry);
  }

  return entries;
}

function serializeTapeMemory(
  entries: readonly WorkspaceMemoryEntry[],
  includeDefaultCategory = true,
): string {
  const lines = ['# 工作区项目记忆（Tape 自动维护）', ''];
  for (const entry of entries) {
    if (entry.source !== 'tape') continue;
    const text = cleanEntryText(entry.text);
    if (!text) continue;
    lines.push(serializeMemoryEntryLine(entry, includeDefaultCategory));
  }
  return `${lines.join('\n')}\n`;
}

function writeTapeMemory(
  file: string,
  entries: readonly WorkspaceMemoryEntry[],
  includeDefaultCategory = true,
): boolean {
  return writeTextAtomic(file, serializeTapeMemory(entries, includeDefaultCategory));
}

function readPreferences(file: string): Record<ExternalMemorySource, boolean> {
  const raw = readJson<MemoryPrefsFile | null>(file, null);
  const record: MemoryPrefsFile =
    raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const nested: { agents_md?: boolean; claude_md?: boolean } =
    record.sources && typeof record.sources === 'object' && !Array.isArray(record.sources)
      ? record.sources
      : {};
  return {
    agents_md: typeof record.agents_md === 'boolean' ? record.agents_md : typeof nested.agents_md === 'boolean' ? nested.agents_md : true,
    claude_md: typeof record.claude_md === 'boolean' ? record.claude_md : typeof nested.claude_md === 'boolean' ? nested.claude_md : true,
  };
}

function writePreferences(file: string, prefs: Record<ExternalMemorySource, boolean>): void {
  try {
    writeJsonAtomic(file, prefs);
  } catch {
    // A read-only workspace must not break the memory snapshot; the toggle will
    // simply remain at its previous value on the next load.
  }
}

function emptySnapshot(workspacePath: string): WorkspaceMemorySnapshot {
  return {
    workspacePath,
    tapeMemoryPath: workspacePath ? join(workspacePath, '.tape', 'memory.md') : '',
    entries: [],
    externalFiles: [],
    compiledText: '',
    compiledDigest: digest(''),
    updatedAt: nowIso(),
  };
}

function buildCompiledText(
  entries: readonly WorkspaceMemoryEntry[],
  externalFiles: readonly ExternalMemorySourceInfo[],
): string {
  const sections: string[] = [];

  const enabledTapeEntries = entries.filter(
    (entry) => entry.source === 'tape' && entry.enabled && entry.text.trim().length > 0,
  );
  if (enabledTapeEntries.length > 0) {
    const lines = enabledTapeEntries.map((entry) => {
      const category = entry.category ? `[${CATEGORY_LABELS[entry.category]}] ` : '';
      return `- ${category}${entry.text}`;
    });
    sections.push(`## Tape 记忆\n${lines.join('\n')}`);
  }

  // Fixed source order keeps the static prefix byte-identical across turns.
  for (const external of externalFiles) {
    if (!external.enabled || external.preview.trim().length === 0) continue;
    const title = external.source === 'agents_md' ? 'AGENTS.md' : 'CLAUDE.md';
    sections.push(`## 外部记忆：${title}\n${external.preview}`);
  }

  if (sections.length === 0) return '';
  return `[工作区项目记忆]\n\n${sections.join('\n\n')}`;
}

function buildExternalPreview(content: string): string {
  if (content.length <= EXTERNAL_PREVIEW_MAX_CHARS) return content;
  const note = `\n\n…（内容过长，已截断：仅显示开头部分，原文共 ${content.length} 字符）`;
  const shownLimit = Math.max(0, EXTERNAL_PREVIEW_MAX_CHARS - note.length);
  return `${content.slice(0, shownLimit)}${note}`;
}

/**
 * Loads Tape's memory plus the optional read-only AGENTS.md /
 * CLAUDE.md sources. External previews are capped at 3000 chars and carry an
 * explicit truncation notice so the stable system-prompt prefix cannot grow
 * without bound.
 */
export function loadWorkspaceMemory(workspacePath: string, dataDir?: string): WorkspaceMemorySnapshot {
  const workspace = normalizeWorkspacePath(workspacePath);
  if (!workspace) return emptySnapshot('');

  const directory = memoryDirectory(workspace, dataDir);
  const tapeMemoryPath = join(directory, 'memory.md');
  const prefsPath = join(directory, 'memory-prefs.json');
  const prefs = readPreferences(prefsPath);

  const tapeText = readTextFile(tapeMemoryPath) ?? '';
  const entries = parseTapeMemory(tapeText, tapeMemoryPath);

  const externalFiles: ExternalMemorySourceInfo[] = [];
  for (const source of EXTERNAL_FILES) {
    const filePath = join(workspace, source.fileName);
    const content = readTextFile(filePath);
    if (content === null) continue;
    externalFiles.push({
      source: source.source,
      path: filePath,
      enabled: prefs[source.source],
      preview: buildExternalPreview(content),
      chars: content.length,
    });
  }

  const compiledText = buildCompiledText(entries, externalFiles);

  return {
    workspacePath: workspace,
    tapeMemoryPath,
    entries,
    externalFiles,
    compiledText,
    compiledDigest: digest(compiledText),
    updatedAt: nowIso(),
  };
}

/** The snapshot shape returned by `readWorkspaceMemory` / `loadWorkspaceMemory`. */
export type WorkspaceMemoryState = WorkspaceMemorySnapshot;

/**
 * Read-side alias kept for callers/tests that use the `readWorkspaceMemory`
 * name. It is exactly `loadWorkspaceMemory`; no on-disk mutation happens here.
 */
export function readWorkspaceMemory(workspacePath: string, dataDir?: string): WorkspaceMemoryState {
  return loadWorkspaceMemory(workspacePath, dataDir);
}

/**
 * Creates or updates one Tape memory entry, then rewrites memory.md in the
 * canonical `- [x] <!-- id:... cat:... --> text` form.
 */
export function saveWorkspaceMemoryEntry(
  workspacePath: string,
  entry: { id?: string; text: string; enabled?: boolean; category?: MemoryCategory },
  dataDir?: string,
): WorkspaceMemorySnapshot {
  const workspace = normalizeWorkspacePath(workspacePath);
  if (!workspace || !entry) return loadWorkspaceMemory(workspacePath, dataDir);

  const text = cleanEntryText(entry.text);
  if (!text) return loadWorkspaceMemory(workspacePath, dataDir);

  const before = loadWorkspaceMemory(workspacePath, dataDir);
  const tapeEntries = before.entries.filter((item) => item.source === 'tape');
  const requestedId = typeof entry.id === 'string' ? entry.id.trim() : '';
  const category = normalizeCategory(entry.category);

  let index = -1;
  if (requestedId) index = tapeEntries.findIndex((item) => item.id === requestedId);
  if (index < 0) {
    const textKey = normalizeForDedupe(text);
    index = tapeEntries.findIndex((item) => normalizeForDedupe(item.text) === textKey);
  }

  if (index >= 0) {
    const existing = tapeEntries[index];
    if (existing) {
      tapeEntries[index] = {
        ...existing,
        text,
        enabled: typeof entry.enabled === 'boolean' ? entry.enabled : existing.enabled,
        ...(category ? { category } : existing.category ? { category: existing.category } : {}),
        updatedAt: nowIso(),
      };
    }
  } else {
    tapeEntries.push({
      id: requestedId || makeEntryId(text),
      text,
      enabled: typeof entry.enabled === 'boolean' ? entry.enabled : true,
      source: 'tape',
      filePath: before.tapeMemoryPath,
      ...(category ? { category } : {}),
      updatedAt: nowIso(),
    });
  }

  writeTapeMemory(before.tapeMemoryPath, tapeEntries);
  return loadWorkspaceMemory(workspacePath, dataDir);
}

/**
 * Removes a Tape entry by id. External AGENTS.md / CLAUDE.md files are never
 * touched by this module.
 */
export function deleteWorkspaceMemoryEntry(
  workspacePath: string,
  entryId: string,
  dataDir?: string,
): WorkspaceMemorySnapshot {
  const workspace = normalizeWorkspacePath(workspacePath);
  if (!workspace) return loadWorkspaceMemory(workspacePath, dataDir);

  const snapshot = loadWorkspaceMemory(workspacePath, dataDir);
  const tapeEntries = snapshot.entries.filter((item) => item.source === 'tape');
  const nextEntries = tapeEntries.filter((item) => item.id !== entryId);
  if (nextEntries.length === tapeEntries.length) return snapshot;

  const memoryPath = snapshot.tapeMemoryPath;
  if (existsSync(memoryPath)) writeTapeMemory(memoryPath, nextEntries);
  return loadWorkspaceMemory(workspacePath, dataDir);
}

export interface PruneWorkspaceMemoryResult {
  /** Removed non-empty lines/blocks: junk prose, reports, duplicates, empty sections. */
  removedCount: number;
  /** Retained durable entries. Structural headings are preserved but not counted. */
  keptCount: number;
  state: WorkspaceMemoryState;
}

/**
 * Repairs the Tape-owned memory file in place. Valid `#`/`##` headings and
 * deduplicated bullet entries passing `isCleanDurableMemoryLine` survive; large
 * prose blocks, task reports, logs, code/JSON, duplicate entries and headings
 * with no surviving entries are removed. The rewritten file is replaced
 * atomically and the fresh snapshot is returned.
 */
export function pruneWorkspaceMemory(workspacePath: string, dataDir?: string): PruneWorkspaceMemoryResult {
  const workspace = normalizeWorkspacePath(workspacePath);
  const initialState = readWorkspaceMemory(workspacePath, dataDir);
  if (!workspace) return { removedCount: 0, keptCount: 0, state: initialState };

  const memoryPath = initialState.tapeMemoryPath;
  const original = readTextFile(memoryPath);
  if (original === null) {
    return { removedCount: 0, keptCount: initialState.entries.length, state: initialState };
  }

  type PruneEvent =
    | { kind: 'heading'; level: number; text: string }
    | { kind: 'entry'; entry: WorkspaceMemoryEntry };

  const events: PruneEvent[] = [];
  const keptByText = new Map<string, WorkspaceMemoryEntry>();
  const seenIds = new Set<string>();
  let removedCount = 0;
  let keptCount = 0;
  let inCodeFence = false;
  let skipSectionLevel: number | null = null;

  for (const rawLine of original.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    // Never let a bullet-looking line inside a fenced code block survive.
    if (/^(?:```|~~~)/.test(trimmed)) {
      inCodeFence = !inCodeFence;
      removedCount += 1;
      continue;
    }
    if (inCodeFence) {
      removedCount += 1;
      continue;
    }

    const heading = trimmed.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      const level = (heading[1] ?? '').length;
      if (skipSectionLevel !== null && level > skipSectionLevel) {
        removedCount += 1;
        continue;
      }
      if (skipSectionLevel !== null) skipSectionLevel = null;

      const text = cleanEntryText(heading[2]);
      if (
        level <= 2 &&
        text.length > 0 &&
        text.length <= MEMORY_LINE_MAX_CHARS &&
        !MEMORY_NOISE_HEADING_RE.test(text) &&
        isCleanDurableMemoryLine(text)
      ) {
        events.push({ kind: 'heading', level, text });
      } else {
        removedCount += 1;
        if (MEMORY_NOISE_HEADING_RE.test(text) || MEMORY_TASK_REPORT_RE.test(text)) {
          skipSectionLevel = level;
        }
      }
      continue;
    }

    // A rejected/README/changelog heading owns the junk that follows it until
    // the next heading at the same or a higher level.
    if (skipSectionLevel !== null) {
      removedCount += 1;
      continue;
    }

    const entry = parseMemoryBullet(rawLine, memoryPath);
    if (!entry || !isCleanDurableMemoryLine(entry.text)) {
      removedCount += 1;
      continue;
    }

    const textKey = normalizeForDedupe(entry.text);
    if (!textKey) {
      removedCount += 1;
      continue;
    }
    const previous = keptByText.get(textKey);
    if (previous) {
      // Keep the first canonical line but merge the useful state from the
      // duplicate: an enabled copy wins over a disabled one, and a category
      // fills in a missing one.
      if (!previous.enabled && entry.enabled) previous.enabled = true;
      if (!previous.category && entry.category) previous.category = entry.category;
      removedCount += 1;
      continue;
    }
    if (seenIds.has(entry.id)) {
      removedCount += 1;
      continue;
    }

    keptByText.set(textKey, entry);
    seenIds.add(entry.id);
    events.push({ kind: 'entry', entry });
    keptCount += 1;
  }

  // A heading survives when its own section, or any deeper section before the
  // next heading of the same/higher level, still has a durable entry. This keeps
  // a top-level title above `##` sections while dropping genuinely empty ones.
  const headingHasEntry = (index: number): boolean => {
    const event = events[index];
    if (!event || event.kind !== 'heading') return false;
    for (let cursor = index + 1; cursor < events.length; cursor += 1) {
      const next = events[cursor];
      if (!next) continue;
      if (next.kind === 'heading' && next.level <= event.level) return false;
      if (next.kind === 'entry') return true;
    }
    return false;
  };

  const outputLines: string[] = [];
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    if (!event) continue;
    if (event.kind === 'entry') {
      outputLines.push(serializeMemoryEntryLine(event.entry, false));
      continue;
    }
    if (!headingHasEntry(index)) {
      removedCount += 1;
      continue;
    }
    if (outputLines.length > 0 && outputLines[outputLines.length - 1] !== '') {
      outputLines.push('');
    }
    outputLines.push(`${'#'.repeat(event.level)} ${event.text}`);
    outputLines.push('');
  }

  const nextText = outputLines.length > 0 ? `${outputLines.join('\n')}\n` : '';
  if (nextText !== original && !writeTextAtomic(memoryPath, nextText)) {
    const state = readWorkspaceMemory(workspace, dataDir);
    return { removedCount: 0, keptCount: state.entries.length, state };
  }

  return { removedCount, keptCount, state: readWorkspaceMemory(workspace, dataDir) };
}

/**
 * Persists the enabled/disabled toggle for an external project memory source.
 * The external file itself is read-only: only memory-prefs.json is written.
 */
export function toggleExternalMemorySource(
  workspacePath: string,
  source: ExternalMemorySource,
  enabled: boolean,
  dataDir?: string,
): WorkspaceMemorySnapshot {
  const workspace = normalizeWorkspacePath(workspacePath);
  if (!workspace || (source !== 'agents_md' && source !== 'claude_md')) {
    return loadWorkspaceMemory(workspacePath, dataDir);
  }

  const prefsPath = join(memoryDirectory(workspace, dataDir), 'memory-prefs.json');
  const prefs = readPreferences(prefsPath);
  prefs[source] = Boolean(enabled);
  writePreferences(prefsPath, prefs);
  return loadWorkspaceMemory(workspacePath, dataDir);
}

export interface WorkspaceMemoryBootstrapResult {
  memory: WorkspaceMemorySnapshot;
  addedCount: number;
}

interface BootstrapMemoryCandidate {
  text: string;
  category: MemoryCategory;
}

function readBoundedTextFile(file: string, maxChars: number): string | null {
  try {
    if (!existsSync(file)) return null;
    const stats = statSync(file);
    if (!stats.isFile() || stats.size > maxChars * 4) return null;
    const content = readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    return content.length > maxChars ? content.slice(0, maxChars) : content;
  } catch {
    return null;
  }
}

function asPlainRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asNonEmptyString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  const stripped = text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1')
    .replace(/,\s*([}\]])/g, '$1');
  for (const candidate of [text, stripped]) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Fall through to the comment/trailing-comma tolerant variant.
    }
  }
  return null;
}

function collectDependencyNames(pkg: Record<string, unknown>): Set<string> {
  const names = new Set<string>();
  for (const field of [
    'dependencies',
    'devDependencies',
    'peerDependencies',
    'optionalDependencies',
  ]) {
    for (const name of Object.keys(asPlainRecord(pkg[field]))) {
      names.add(name.toLowerCase());
    }
  }
  return names;
}

function detectStackLabels(pkg: Record<string, unknown>, dependencies: Set<string>): string[] {
  const labels: string[] = [];
  if (dependencies.has('electron')) labels.push('Electron');
  if (dependencies.has('react') || dependencies.has('react-dom')) labels.push('React');
  if (dependencies.has('typescript')) labels.push('TypeScript');
  if (dependencies.has('vite')) labels.push('Vite');
  const engines = asPlainRecord(pkg.engines);
  if (
    dependencies.has('@types/node') ||
    dependencies.has('tsx') ||
    dependencies.has('ts-node') ||
    asNonEmptyString(engines.node)
  ) {
    labels.push('Node');
  }
  return labels;
}

function collectSrcDirectories(workspacePath: string): string[] {
  try {
    const srcPath = join(workspacePath, 'src');
    if (!existsSync(srcPath)) return [];
    return readdirSync(srcPath, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .filter((name) => !name.startsWith('.') && name !== 'node_modules')
      .sort((left, right) => left.localeCompare(right))
      .slice(0, BOOTSTRAP_MAX_SRC_DIRS);
  } catch {
    return [];
  }
}

function collectBootstrapCandidates(workspacePath: string): BootstrapMemoryCandidate[] {
  const candidates: BootstrapMemoryCandidate[] = [];
  const pkg = parseJsonObject(
    readBoundedTextFile(join(workspacePath, 'package.json'), BOOTSTRAP_MAX_JSON_CHARS) ?? '',
  );

  if (pkg) {
    const name = asNonEmptyString(pkg.name);
    const stack = detectStackLabels(pkg, collectDependencyNames(pkg));
    if (name || stack.length > 0) {
      const shortName = name.length <= 40 ? name : `${name.slice(0, 39)}…`;
      const label = shortName ? `项目 ${shortName}` : '项目';
      candidates.push({
        text:
          stack.length > 0
            ? `${label} 的技术栈：${stack.join(' / ')}（依据 package.json）。`
            : `${label}（依据 package.json 的 name 字段）。`,
        category: 'architecture',
      });
    }

    const scripts = asPlainRecord(pkg.scripts);
    const seenScripts = new Set<string>();
    for (const [scriptName, label] of [
      ['typecheck', 'typecheck'],
      ['type-check', 'typecheck'],
      ['build', 'build'],
      ['test', 'test'],
    ] as const) {
      if (seenScripts.has(label)) continue;
      const command = asNonEmptyString(scripts[scriptName]);
      if (!command) continue;
      seenScripts.add(label);

      // Keep the durable command name. Include the script body only when it is
      // short and already clean; a long CI one-liner must never become memory.
      const detail =
        command.length <= 56 && isCleanDurableMemoryLine(command) ? `（package.json：${command}）` : '';
      const withDetail = `使用 npm run ${scriptName} 执行 ${label}${detail}。`;
      candidates.push({
        text:
          withDetail.length <= MEMORY_ENTRY_MAX_CHARS && isCleanDurableMemoryLine(withDetail)
            ? withDetail
            : `使用 npm run ${scriptName} 执行 ${label}。`,
        category: 'command',
      });
    }
  }

  const tsconfigText = readBoundedTextFile(
    join(workspacePath, 'tsconfig.json'),
    BOOTSTRAP_MAX_JSON_CHARS,
  );
  if (tsconfigText !== null) {
    const tsconfig = parseJsonObject(tsconfigText);
    const compilerOptions = asPlainRecord(tsconfig?.compilerOptions);
    if (compilerOptions.strict === true) {
      candidates.push({
        text: 'TypeScript 启用 strict 模式（tsconfig.json）。',
        category: 'convention',
      });
    }
  }

  // One compact line per core directory: a single concatenated list would
  // exceed the 110-char budget on real repositories and read like a file dump.
  for (const directory of collectSrcDirectories(workspacePath)) {
    const responsibility = Object.prototype.hasOwnProperty.call(
      SRC_DIR_RESPONSIBILITIES,
      directory,
    )
      ? SRC_DIR_RESPONSIBILITIES[directory] ?? '项目模块'
      : '项目模块';
    candidates.push({
      text: `src/${directory} 负责${responsibility}。`,
      category: 'architecture',
    });
  }

  return candidates;
}

/**
 * Seeds Tape's memory from bounded, read-only workspace facts:
 * package name/stack, key build/test/typecheck scripts, TypeScript strict mode,
 * and one short line per top-level `src/` directory. Existing junk is pruned
 * first; every written line is re-validated against
 * `isCleanDurableMemoryLine`, clipped to 110 chars, and the file is capped at
 * 12 entries. Safe to call repeatedly: entries are deduplicated
 * case-insensitively and the second run adds zero duplicates.
 */
export function bootstrapWorkspaceMemory(workspacePath: string, dataDir?: string): WorkspaceMemoryBootstrapResult {
  const workspace = normalizeWorkspacePath(workspacePath);
  if (!workspace) return { memory: loadWorkspaceMemory(workspacePath, dataDir), addedCount: 0 };

  try {
    const pruned = pruneWorkspaceMemory(workspace, dataDir).state;
    const normalizedExisting = normalizeBootstrapEntries(pruned.entries);
    const memoryPath = pruned.tapeMemoryPath;
    const existingChanged =
      normalizedExisting.length !== pruned.entries.length ||
      normalizedExisting.some((entry, index) => {
        const original = pruned.entries[index];
        return !original || entry.text !== original.text;
      });
    if (existingChanged) writeTapeMemory(memoryPath, normalizedExisting, false);

    const before = existingChanged ? loadWorkspaceMemory(workspace, dataDir) : pruned;
    const known = new Set<string>();
    for (const entry of before.entries) {
      const key = normalizeForDedupe(entry.text);
      if (key) known.add(key);
    }

    let addedCount = 0;
    for (const candidate of collectBootstrapCandidates(workspace)) {
      if (before.entries.length + addedCount >= BOOTSTRAP_MAX_ENTRIES) break;
      const text = fitMemoryLine(candidate.text, MEMORY_ENTRY_MAX_CHARS);
      if (text.length < 6 || text.length > MEMORY_ENTRY_MAX_CHARS) continue;
      if (!isCleanDurableMemoryLine(text)) continue;
      const key = normalizeForDedupe(text);
      if (!key || known.has(key)) continue;
      known.add(key);

      const saved = saveWorkspaceMemoryEntry(workspace, { text, category: candidate.category }, dataDir);
      if (saved.entries.some((entry) => normalizeForDedupe(entry.text) === key)) {
        addedCount += 1;
      }
    }

    return { memory: loadWorkspaceMemory(workspace, dataDir), addedCount };
  } catch {
    // A missing/unreadable/read-only workspace must never break the caller.
    return { memory: loadWorkspaceMemory(workspacePath, dataDir), addedCount: 0 };
  }
}
