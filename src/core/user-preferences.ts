import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { MemoryCategory, UserPreferencesSnapshot, WorkspaceMemoryEntry } from '../shared/types';
import { digest, ensureDir, nowIso } from './fsjson';
import { isCleanDurableMemoryLine } from './workspace-memory';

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

function resolveUserHome(): string {
  const configured = process.env.TAPE_USER_HOME;
  if (typeof configured === 'string' && configured.trim()) return configured.trim();
  return homedir();
}

/** Absolute path of the global preferences file for the current user home. */
export function resolveUserPreferencesPath(): string {
  return join(resolveUserHome(), '.tape', 'user-preferences.md');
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

function parsePreferenceBullet(rawLine: string, filePath: string): WorkspaceMemoryEntry | null {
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

  const text = cleanEntryText(body);
  if (!text) return null;
  return {
    id: id || makeEntryId(text),
    text,
    enabled,
    source: 'tape',
    filePath,
    ...(category ? { category } : {}),
  };
}

function parsePreferences(text: string, filePath: string): WorkspaceMemoryEntry[] {
  const entries: WorkspaceMemoryEntry[] = [];
  const ids = new Set<string>();
  const texts = new Set<string>();
  for (const rawLine of text.split(/\r?\n/)) {
    const entry = parsePreferenceBullet(rawLine, filePath);
    if (!entry) continue;
    const textKey = normalizeForDedupe(entry.text);
    if (!textKey || ids.has(entry.id) || texts.has(textKey)) continue;
    ids.add(entry.id);
    texts.add(textKey);
    entries.push(entry);
  }
  return entries;
}

function serializePreferences(entries: readonly WorkspaceMemoryEntry[]): string {
  const lines = ['# 全局个人习惯（Tape 自动维护）', ''];
  for (const entry of entries) {
    const text = cleanEntryText(entry.text);
    if (!text) continue;
    const checked = entry.enabled ? 'x' : ' ';
    const category = entry.category ? ` cat:${entry.category}` : '';
    lines.push(`- [${checked}] <!-- id:${entry.id}${category} --> ${text}`);
  }
  return `${lines.join('\n')}\n`;
}

function buildCompiledText(entries: readonly WorkspaceMemoryEntry[]): string {
  const enabled = entries.filter(
    (entry) => entry.enabled && entry.text.trim().length > 0,
  );
  if (enabled.length === 0) return '';
  const lines = enabled.map((entry) => {
    const category = entry.category ? `[${CATEGORY_LABELS[entry.category]}] ` : '';
    return `- ${category}${entry.text}`;
  });
  return `[全局个人习惯]\n${lines.join('\n')}`;
}

function buildSnapshot(filePath: string, entries: WorkspaceMemoryEntry[]): UserPreferencesSnapshot {
  const compiledText = buildCompiledText(entries);
  return {
    filePath,
    entries,
    compiledText,
    compiledDigest: digest(compiledText),
    updatedAt: nowIso(),
  };
}

function writePreferencesFile(filePath: string, entries: readonly WorkspaceMemoryEntry[]): void {
  ensureDir(dirname(filePath));
  writeFileSync(filePath, serializePreferences(entries), 'utf8');
}

/**
 * Loads the user-wide preference list. Missing or unreadable files degrade to
 * an empty snapshot; the file is never created by a read.
 */
export function loadUserPreferences(): UserPreferencesSnapshot {
  const filePath = resolveUserPreferencesPath();
  const text = readTextFile(filePath);
  if (text === null) return buildSnapshot(filePath, []);
  return buildSnapshot(filePath, parsePreferences(text, filePath));
}

/**
 * Creates or updates one preference. A supplied id updates in place; otherwise
 * an existing entry with identical normalized text is updated (idempotent).
 */
export function saveUserPreferenceEntry(entry: {
  id?: string;
  text: string;
  enabled?: boolean;
  category?: MemoryCategory;
}): UserPreferencesSnapshot {
  const filePath = resolveUserPreferencesPath();
  const text = cleanEntryText(entry?.text);
  if (!text) return loadUserPreferences();

  const before = loadUserPreferences();
  const entries = [...before.entries];
  const requestedId = typeof entry.id === 'string' ? entry.id.trim() : '';
  const category = normalizeCategory(entry.category);
  let index = -1;
  if (requestedId) index = entries.findIndex((item) => item.id === requestedId);
  if (index < 0) {
    const textKey = normalizeForDedupe(text);
    index = entries.findIndex((item) => normalizeForDedupe(item.text) === textKey);
  }

  if (index >= 0) {
    const existing = entries[index];
    if (existing) {
      entries[index] = {
        ...existing,
        text,
        enabled: typeof entry.enabled === 'boolean' ? entry.enabled : existing.enabled,
        ...(category ? { category } : existing.category ? { category: existing.category } : {}),
        updatedAt: nowIso(),
      };
    }
  } else {
    entries.push({
      id: requestedId || makeEntryId(text),
      text,
      enabled: typeof entry.enabled === 'boolean' ? entry.enabled : true,
      source: 'tape',
      filePath,
      ...(category ? { category } : {}),
      updatedAt: nowIso(),
    });
  }

  // Keep only durable one-liners; this mirrors workspace memory hygiene without
  // letting a noisy paste grow the user-wide static prompt.
  const cleanEntries = entries.filter((item) => {
    const value = cleanEntryText(item.text);
    return value.length > 0 && isCleanDurableMemoryLine(value);
  });
  writePreferencesFile(filePath, cleanEntries);
  return loadUserPreferences();
}

/** Removes one preference by id. Unknown ids are a no-op. */
export function deleteUserPreferenceEntry(entryId: string): UserPreferencesSnapshot {
  const filePath = resolveUserPreferencesPath();
  const id = typeof entryId === 'string' ? entryId.trim() : '';
  if (!id) return loadUserPreferences();
  const before = loadUserPreferences();
  const next = before.entries.filter((entry) => entry.id !== id);
  if (next.length === before.entries.length) return before;
  writePreferencesFile(filePath, next);
  return loadUserPreferences();
}
