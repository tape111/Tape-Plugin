import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
} from 'node:fs';
import type { Dirent } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, join, resolve } from 'node:path';
import type { CapabilitiesSnapshot, DiscoveredCapabilityItem } from '../shared/types';
import { nowIso } from './fsjson';

type CapabilityEngine = DiscoveredCapabilityItem['engine'];
type CapabilityKind = DiscoveredCapabilityItem['kind'];
type CapabilityScope = DiscoveredCapabilityItem['scope'];

/** Hard bounds so discovery stays fast even when a config directory is huge. */
const MAX_DIR_ENTRIES = 500;
const MAX_SCANNED_DIRS = 800;
const MAX_RULE_FILES = 150;
const MAX_SKILL_FILES = 300;
const MAX_RULE_DEPTH = 2;
const MAX_SKILL_DEPTH = 3;
const MAX_TEXT_BYTES = 2 * 1024 * 1024;
const MAX_SKILL_META_BYTES = 16 * 1024;
const MAX_NAME_CHARS = 120;
const MAX_DESCRIPTION_CHARS = 180;

const SCOPE_RANK: Readonly<Record<CapabilityScope, number>> = {
  workspace: 0,
  global: 1,
};

const KIND_RANK: Readonly<Record<CapabilityKind, number>> = {
  rule: 0,
  skill: 1,
  mcp: 2,
};

const ENGINE_RANK: Readonly<Record<CapabilityEngine, number>> = {
  shared: 0,
  anti: 1,
  codex: 2,
  dsh: 3,
  opencode: 4,
  claude: 5,
};

function compareText(a: string, b: string): number {
  const aLower = a.toLowerCase();
  const bLower = b.toLowerCase();
  if (aLower < bLower) return -1;
  if (aLower > bLower) return 1;
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function safeReaddir(directory: string): Dirent[] {
  try {
    return readdirSync(directory, { withFileTypes: true })
      .slice(0, MAX_DIR_ENTRIES)
      .sort((a, b) => compareText(a.name, b.name));
  } catch {
    return [];
  }
}

function isDirectory(filePath: string): boolean {
  try {
    return statSync(filePath).isDirectory();
  } catch {
    return false;
  }
}

function isFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function readTextFile(filePath: string, maxBytes = MAX_TEXT_BYTES): string | undefined {
  try {
    const stat = statSync(filePath);
    if (!stat.isFile() || stat.size > maxBytes) return undefined;
    return readFileSync(filePath, 'utf8');
  } catch {
    return undefined;
  }
}

function readHeadText(filePath: string, maxBytes: number): string | undefined {
  try {
    const stat = statSync(filePath);
    if (!stat.isFile()) return undefined;
    const length = Math.min(stat.size, maxBytes);
    if (length <= 0) return '';

    const fd = openSync(filePath, 'r');
    try {
      const buffer = Buffer.allocUnsafe(length);
      const bytesRead = readSync(fd, buffer, 0, length, 0);
      return buffer.subarray(0, bytesRead).toString('utf8');
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

function readJsonFile(filePath: string): unknown {
  const text = readTextFile(filePath);
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function homeDirectory(): string {
  const fromEnv =
    process.platform === 'win32'
      ? process.env.USERPROFILE?.trim() || process.env.HOME?.trim()
      : process.env.HOME?.trim() || process.env.USERPROFILE?.trim();
  try {
    return resolve(fromEnv || homedir());
  } catch {
    try {
      return homedir();
    } catch {
      return '.';
    }
  }
}

function geminiRoot(): string {
  const explicit = process.env.GEMINI_HOME?.trim() || process.env.ANTIGRAVITY_HOME?.trim();
  return explicit ? resolve(explicit) : join(homeDirectory(), '.gemini');
}

function codexRoot(): string {
  const explicit = process.env.CODEX_HOME?.trim();
  return explicit ? resolve(explicit) : join(homeDirectory(), '.codex');
}

function dshRoots(): string[] {
  const explicit = process.env.DSH_HOME?.trim();
  if (explicit) return [resolve(explicit)];

  const home = homeDirectory();
  const roots = [join(home, '.dsh'), join(home, '.deepseek')];
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const root of roots) {
    const key = root.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(root);
  }
  return unique;
}

function cleanInlineText(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function clipText(value: string, maxChars: number): string {
  const clean = cleanInlineText(value);
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function addCapability(
  items: DiscoveredCapabilityItem[],
  input: {
    kind: CapabilityKind;
    engine: CapabilityEngine;
    scope: CapabilityScope;
    name: string;
    path?: string;
    detail?: string;
  },
): void {
  const name = clipText(input.name, MAX_NAME_CHARS);
  if (!name) return;

  let absolutePath: string | undefined;
  if (input.path) {
    try {
      absolutePath = resolve(input.path);
    } catch {
      absolutePath = input.path;
    }
  }
  const detail = input.detail ? clipText(input.detail, MAX_DESCRIPTION_CHARS) : undefined;

  items.push({
    id: `${input.kind}:${input.engine}:${input.scope}:${name}`,
    kind: input.kind,
    name,
    scope: input.scope,
    engine: input.engine,
    ...(absolutePath ? { path: absolutePath } : {}),
    ...(detail ? { detail } : {}),
  });
}

// ---------------------------------------------------------------------------
// Workspace rules
// ---------------------------------------------------------------------------

function collectRuleFiles(baseDir: string): string[] {
  const files: string[] = [];
  let scannedDirs = 0;
  const walk = (directory: string, depth: number): void => {
    if (
      files.length >= MAX_RULE_FILES ||
      scannedDirs >= MAX_SCANNED_DIRS ||
      depth > MAX_RULE_DEPTH
    ) {
      return;
    }
    scannedDirs += 1;
    for (const entry of safeReaddir(directory)) {
      if (files.length >= MAX_RULE_FILES || scannedDirs >= MAX_SCANNED_DIRS) return;
      const fullPath = join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath, depth + 1);
      } else if (entry.isFile()) {
        files.push(fullPath);
      }
    }
  };
  walk(baseDir, 0);
  return files;
}

function collectWorkspaceRules(items: DiscoveredCapabilityItem[], workspacePath: string, tapeMemoryPath?: string): void {
  const knownFiles = [
    tapeMemoryPath ?? join(workspacePath, '.tape', 'memory.md'),
    join(workspacePath, 'AGENTS.md'),
    join(workspacePath, 'CLAUDE.md'),
    join(workspacePath, '.cursorrules'),
  ];

  for (const filePath of knownFiles) {
    if (!isFile(filePath)) continue;
    addCapability(items, {
      kind: 'rule',
      engine: 'shared',
      scope: 'workspace',
      name: basename(filePath),
      path: filePath,
    });
  }

  const geminiRulesPath = join(workspacePath, '.gemini', 'rules');
  if (isFile(geminiRulesPath)) {
    addCapability(items, {
      kind: 'rule',
      engine: 'shared',
      scope: 'workspace',
      name: basename(geminiRulesPath),
      path: geminiRulesPath,
    });
  } else if (isDirectory(geminiRulesPath)) {
    for (const filePath of collectRuleFiles(geminiRulesPath)) {
      addCapability(items, {
        kind: 'rule',
        engine: 'shared',
        scope: 'workspace',
        name: basename(filePath),
        path: filePath,
      });
    }
  }
}

// ---------------------------------------------------------------------------
// Skill metadata (lightweight frontmatter parser)
// ---------------------------------------------------------------------------

interface SkillMetadata {
  name: string;
  description?: string;
}

interface ParsedFrontmatter {
  fields: Map<string, string>;
  body: string;
}

function parseFrontmatter(raw: string): ParsedFrontmatter {
  const text = raw.replace(/^\uFEFF/, '');
  const match = text.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/);
  if (!match) return { fields: new Map<string, string>(), body: text };

  const fields = new Map<string, string>();
  const lines = match[1].split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const fieldMatch = line.match(/^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/);
    if (!fieldMatch) continue;

    const key = fieldMatch[1].toLowerCase();
    let value = fieldMatch[2].trim();

    if (/^[|>][+-]?$/.test(value)) {
      const block: string[] = [];
      for (let next = index + 1; next < lines.length; next += 1) {
        const blockLine = lines[next];
        if (blockLine.trim() === '') {
          block.push('');
          continue;
        }
        if (!/^[ \t]/.test(blockLine)) break;
        block.push(blockLine.trim());
        index = next;
      }
      value = block.join(' ').trim();
    } else {
      value = value.replace(/^["']|["']$/g, '').trim();
    }

    if (value) fields.set(key, value);
  }

  return { fields, body: text.slice(match[0].length) };
}

function bodySummary(body: string): string | undefined {
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line === '---' || line.startsWith('```')) continue;
    const stripped = line
      .replace(/^#{1,6}\s*/, '')
      .replace(/^[*_`>+-]+\s*/, '')
      .trim();
    if (stripped) return stripped;
  }
  return undefined;
}

function skillFallbackName(skillFilePath: string): string {
  const fileName = basename(skillFilePath);
  if (fileName.toLowerCase() === 'skill.md') return basename(dirname(skillFilePath));
  return basename(fileName, extname(fileName));
}

function readSkillMetadata(skillFilePath: string, fallbackName: string): SkillMetadata {
  const raw = readHeadText(skillFilePath, MAX_SKILL_META_BYTES);
  if (!raw) return { name: fallbackName };

  const { fields, body } = parseFrontmatter(raw);
  const name = clipText(fields.get('name') ?? fields.get('title') ?? fallbackName, MAX_NAME_CHARS);
  const descriptionSource = fields.get('description') ?? fields.get('summary') ?? bodySummary(body);
  const description = descriptionSource
    ? clipText(descriptionSource, MAX_DESCRIPTION_CHARS)
    : undefined;

  return {
    name: name || fallbackName,
    ...(description ? { description } : {}),
  };
}

function collectSkillManifestFiles(
  baseDir: string,
  maxDepth: number,
  includeLooseMarkdown: boolean,
): string[] {
  const files: string[] = [];
  let scannedDirs = 0;
  const walk = (directory: string, depth: number): void => {
    if (
      files.length >= MAX_SKILL_FILES ||
      scannedDirs >= MAX_SCANNED_DIRS ||
      depth > maxDepth
    ) {
      return;
    }
    scannedDirs += 1;
    for (const entry of safeReaddir(directory)) {
      if (files.length >= MAX_SKILL_FILES || scannedDirs >= MAX_SCANNED_DIRS) return;
      const fullPath = join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath, depth + 1);
      } else if (entry.isFile()) {
        if (entry.name.toLowerCase() === 'skill.md') {
          files.push(fullPath);
        } else if (includeLooseMarkdown && depth === 0 && /\.mdx?$/i.test(entry.name)) {
          files.push(fullPath);
        }
      }
    }
  };
  walk(baseDir, 0);
  return files;
}

function collectSkills(
  items: DiscoveredCapabilityItem[],
  skillFiles: readonly string[],
  engine: CapabilityEngine,
): void {
  for (const skillFilePath of skillFiles) {
    const metadata = readSkillMetadata(skillFilePath, skillFallbackName(skillFilePath));
    addCapability(items, {
      kind: 'skill',
      engine,
      scope: 'global',
      name: metadata.name,
      path: skillFilePath,
      ...(metadata.description ? { detail: metadata.description } : {}),
    });
  }
}

function collectAntiSkills(items: DiscoveredCapabilityItem[], root: string): void {
  const builtinSkillsDir = join(root, 'antigravity-cli', 'builtin', 'skills');
  collectSkills(items, collectSkillManifestFiles(builtinSkillsDir, 1, false), 'anti');

  const pluginsDir = join(root, 'config', 'plugins');
  for (const plugin of safeReaddir(pluginsDir)) {
    if (!plugin.isDirectory()) continue;
    const skillsDir = join(pluginsDir, plugin.name, 'skills');
    collectSkills(items, collectSkillManifestFiles(skillsDir, 1, false), 'anti');
  }
}

// ---------------------------------------------------------------------------
// MCP servers
// ---------------------------------------------------------------------------

function addMcpServerMap(
  items: DiscoveredCapabilityItem[],
  servers: Record<string, unknown>,
  engine: CapabilityEngine,
  configPath: string,
): void {
  for (const name of Object.keys(servers)) {
    if (!name.trim()) continue;
    addCapability(items, {
      kind: 'mcp',
      engine,
      scope: 'global',
      name,
      path: configPath,
    });
  }
}

function collectMcpServersFromJson(
  items: DiscoveredCapabilityItem[],
  configPath: string,
  engine: CapabilityEngine,
  allowDirectMap: boolean,
): void {
  const root = asRecord(readJsonFile(configPath));
  if (!root) return;

  const sources = [
    asRecord(root.mcpServers),
    asRecord(root.mcp_servers),
    asRecord(root['mcp-servers']),
    asRecord(root.servers),
    asRecord(asRecord(root.mcp)?.servers),
    asRecord(asRecord(root.mcp)?.mcpServers),
  ].filter((source): source is Record<string, unknown> => source !== undefined);

  if (sources.length === 0 && allowDirectMap) {
    const containerKeys = new Set([
      '$schema',
      'version',
      'mcp',
      'mcpservers',
      'mcp_servers',
      'mcp-servers',
      'servers',
      'settings',
    ]);
    const directServers: Record<string, unknown> = {};
    for (const key of Object.keys(root)) {
      if (containerKeys.has(key.toLowerCase())) continue;
      if (asRecord(root[key])) directServers[key] = root[key];
    }
    if (Object.keys(directServers).length > 0) sources.push(directServers);
  }

  for (const source of sources) {
    addMcpServerMap(items, source, engine, configPath);
  }
}

function parseTomlKeyPath(raw: string): string[] {
  const parts: string[] = [];
  let current = '';
  let quote: '"' | "'" | undefined;

  for (let index = 0; index < raw.length; index += 1) {
    const char = raw[index];
    if (quote) {
      if (char === quote) {
        quote = undefined;
      } else {
        current += char;
      }
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === '.') {
      parts.push(current.trim());
      current = '';
    } else {
      current += char;
    }
  }
  parts.push(current.trim());

  return parts.filter((part) => part.length > 0);
}

function collectMcpServersFromToml(
  items: DiscoveredCapabilityItem[],
  configPath: string,
  engine: CapabilityEngine,
): void {
  const text = readTextFile(configPath);
  if (!text) return;

  for (const line of text.split(/\r?\n/)) {
    const header = line.match(/^\s*\[([^[\]]+)\]\s*(?:#.*)?$/);
    if (!header) continue;

    const segments = parseTomlKeyPath(header[1]);
    if (segments.length < 2) continue;

    const prefix = segments
      .slice(0, -1)
      .map((segment) => segment.toLowerCase())
      .join('.');
    if (
      prefix !== 'mcp_servers' &&
      prefix !== 'mcpservers' &&
      prefix !== 'mcp.servers' &&
      prefix !== 'mcpservers.servers'
    ) {
      continue;
    }

    const name = segments[segments.length - 1];
    if (!name) continue;
    addCapability(items, {
      kind: 'mcp',
      engine,
      scope: 'global',
      name,
      path: configPath,
    });
  }
}

function collectMcpDirectories(
  items: DiscoveredCapabilityItem[],
  mcpDir: string,
  engine: CapabilityEngine,
): void {
  for (const entry of safeReaddir(mcpDir)) {
    if (!entry.isDirectory()) continue;
    addCapability(items, {
      kind: 'mcp',
      engine,
      scope: 'global',
      name: entry.name,
      path: join(mcpDir, entry.name),
    });
  }
}

function collectMcpPath(
  items: DiscoveredCapabilityItem[],
  mcpPath: string,
  engine: CapabilityEngine,
): void {
  if (isFile(mcpPath)) {
    collectMcpServersFromJson(items, mcpPath, engine, true);
    collectMcpServersFromToml(items, mcpPath, engine);
    return;
  }
  collectMcpDirectories(items, mcpPath, engine);
}

function collectAntiMcp(items: DiscoveredCapabilityItem[], root: string): void {
  collectMcpPath(items, join(root, 'mcp'), 'anti');
  collectMcpServersFromJson(items, join(root, 'antigravity', 'mcp_config.json'), 'anti', true);
  collectMcpServersFromJson(items, join(root, 'settings.json'), 'anti', false);
}

function collectCodexMcp(items: DiscoveredCapabilityItem[], root: string): void {
  collectMcpServersFromToml(items, join(root, 'config.toml'), 'codex');
}

function collectDshCapabilities(items: DiscoveredCapabilityItem[], root: string): void {
  collectMcpPath(items, join(root, 'mcp'), 'dsh');

  const jsonConfigs: Array<{ name: string; allowDirectMap: boolean }> = [
    { name: 'mcp.json', allowDirectMap: true },
    { name: 'mcp_config.json', allowDirectMap: true },
    { name: 'config.json', allowDirectMap: false },
    { name: 'settings.json', allowDirectMap: false },
  ];
  for (const config of jsonConfigs) {
    collectMcpServersFromJson(items, join(root, config.name), 'dsh', config.allowDirectMap);
  }

  collectMcpServersFromToml(items, join(root, 'config.toml'), 'dsh');
  collectMcpServersFromToml(items, join(root, 'settings.toml'), 'dsh');

  const skillDirs = [join(root, 'skills'), join(root, 'config', 'skills')];
  for (const skillsDir of skillDirs) {
    collectSkills(items, collectSkillManifestFiles(skillsDir, MAX_SKILL_DEPTH, true), 'dsh');
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

function dedupeCapabilities(items: readonly DiscoveredCapabilityItem[]): DiscoveredCapabilityItem[] {
  const byKey = new Map<string, DiscoveredCapabilityItem>();
  for (const item of items) {
    const key = [item.kind, item.engine, item.scope, item.name].join('\u0000');
    if (!byKey.has(key)) byKey.set(key, item);
  }
  return [...byKey.values()];
}

function compareCapabilities(a: DiscoveredCapabilityItem, b: DiscoveredCapabilityItem): number {
  const scope = SCOPE_RANK[a.scope] - SCOPE_RANK[b.scope];
  if (scope !== 0) return scope;

  const kind = KIND_RANK[a.kind] - KIND_RANK[b.kind];
  if (kind !== 0) return kind;

  const engine = ENGINE_RANK[a.engine] - ENGINE_RANK[b.engine];
  if (engine !== 0) return engine;

  const name = compareText(a.name, b.name);
  if (name !== 0) return name;

  return compareText(a.path ?? '', b.path ?? '');
}

function resolveWorkspacePath(workspacePath?: string): string {
  const value = typeof workspacePath === 'string' ? workspacePath.trim() : '';
  try {
    return resolve(value || process.cwd());
  } catch {
    return value || '.';
  }
}

/**
 * Read-only discovery of workspace rules plus global Antigravity, Codex, and
 * DSH skills/MCP servers. Missing or unreadable paths are ignored; every scan
 * is bounded and this function never throws for filesystem failures.
 */
export function discoverCapabilities(workspacePath?: string, tapeMemoryPath?: string): CapabilitiesSnapshot {
  const resolvedWorkspace = resolveWorkspacePath(workspacePath);
  const items: DiscoveredCapabilityItem[] = [];

  try {
    collectWorkspaceRules(items, resolvedWorkspace, tapeMemoryPath);
  } catch {
    // Ignore unreadable workspace rules.
  }

  try {
    const root = geminiRoot();
    collectAntiSkills(items, root);
    collectAntiMcp(items, root);
  } catch {
    // Ignore missing/unreadable Antigravity data.
  }

  try {
    const root = codexRoot();
    collectCodexMcp(items, root);
    collectSkills(items, collectSkillManifestFiles(join(root, 'skills'), MAX_SKILL_DEPTH, true), 'codex');
  } catch {
    // Ignore missing/unreadable Codex data.
  }

  try {
    for (const root of dshRoots()) {
      if (!existsSync(root)) continue;
      collectDshCapabilities(items, root);
    }
  } catch {
    // Ignore missing/unreadable DSH data.
  }

  return {
    workspacePath: resolvedWorkspace,
    items: dedupeCapabilities(items).sort(compareCapabilities),
    refreshedAt: nowIso(),
  };
}
