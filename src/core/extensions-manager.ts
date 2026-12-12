import { EXTENSION_AGENT_IDS as AGENT_IDS } from '../shared/agents';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { engineProfilePath } from './engine-profile';
import { basename, dirname, extname, isAbsolute, join, resolve, sep } from 'node:path';
import type {
  AgentId,
  ChatMode,
  ExtensionsSnapshot,
  McpSyncResult,
  TapeMcpServer,
  TapePluginCommand,
  TapePluginItem,
  TapeSkillItem,
} from '../shared/types';
import { discoverCapabilities } from './capabilities-discovery';
import { nowIso, readJson, writeJsonAtomic } from './fsjson';
import type { Logger } from './log';

export const CODEX_BLOCK_BEGIN = '# BEGIN TAPE MANAGED MCP';
export const CODEX_BLOCK_END = '# END TAPE MANAGED MCP';
export const DSH_BLOCK_BEGIN = '# BEGIN TAPE MANAGED MCP';
export const DSH_BLOCK_END = '# END TAPE MANAGED MCP';

const MAX_SKILL_URL_BYTES = 512 * 1024;
const MAX_METADATA_BYTES = 16 * 1024;

const CHAT_MODES: readonly ChatMode[] = ['direct', 'lead', 'council', 'meeting'];

export interface ExtensionsManagerOptions {
  logger?: Logger;
  /** Override the `~/.tape` directory (used by tests); defaults to TAPE_USER_HOME/home. */
  baseDir?: string;
}

interface ExtensionsState {
  skills: Record<string, boolean>;
  mcp: Record<string, boolean>;
  plugins: Record<string, boolean>;
  syncedMcpIds: string[];
  lastSyncedAt?: string;
}

interface SkillMetadata {
  name: string;
  description: string;
}

interface PluginManifestShape {
  id: string;
  name: string;
  version: string;
  description: string;
  enabled?: boolean;
  commands?: TapePluginCommand[];
  scheduleTemplates?: Array<{ name: string; cron: string; prompt: string }>;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function cleanText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value
    .map((entry) => (typeof entry === 'string' ? entry : ''))
    .filter((entry) => entry.length > 0);
}

function stringRecord(value: unknown): Record<string, string> | undefined {
  const record = asRecord(value);
  if (!record) return undefined;
  const out: Record<string, string> = {};
  for (const [key, raw] of Object.entries(record)) {
    if (typeof raw === 'string' && key.trim()) out[key.trim()] = raw;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function safeReaddir(path: string): string[] {
  try {
    return readdirSync(path, { withFileTypes: true })
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

function slugify(value: string, fallback: string): string {
  const slug = value
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, 64);
  return slug && slug !== '.' && slug !== '..' ? slug : fallback;
}

function isInside(parent: string, child: string): boolean {
  const normalizedParent = resolve(parent).replace(/[\\/]+$/, '');
  const normalizedChild = resolve(child);
  const prefix = `${normalizedParent}${sep}`;
  if (process.platform === 'win32') {
    return normalizedChild.toLowerCase().startsWith(prefix.toLowerCase());
  }
  return normalizedChild.startsWith(prefix);
}

function parseFrontmatter(raw: string): {
  fields: Map<string, string>;
  body: string;
} {
  const text = raw.replace(/^\uFEFF/, '');
  const match = text.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/);
  if (!match) return { fields: new Map(), body: text };
  const fields = new Map<string, string>();
  for (const line of match[1].split(/\r?\n/)) {
    const fieldMatch = line.match(/^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/);
    if (!fieldMatch) continue;
    const value = fieldMatch[2]
      .trim()
      .replace(/^["']|["']$/g, '')
      .trim();
    if (value) fields.set(fieldMatch[1].toLowerCase(), value);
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

function readSkillMetadata(filePath: string, fallbackName: string): SkillMetadata {
  let text = '';
  try {
    const stat = statSync(filePath);
    if (stat.isFile()) {
      text = readFileSync(filePath, 'utf8').slice(0, MAX_METADATA_BYTES);
    }
  } catch {
    // Missing/unreadable metadata falls back to the directory name.
  }
  const { fields, body } = parseFrontmatter(text);
  const name = cleanText(fields.get('name') ?? fields.get('title')) ?? fallbackName;
  const description =
    cleanText(fields.get('description') ?? fields.get('summary')) ??
    bodySummary(body) ??
    '';
  return { name: name || fallbackName, description };
}

function findSkillFile(directory: string, depth = 2): string | undefined {
  const entries = safeReaddir(directory);
  for (const name of entries) {
    if (name.toLowerCase() === 'skill.md') {
      const candidate = join(directory, name);
      if (isFile(candidate)) return candidate;
    }
  }
  for (const name of entries) {
    if (/\.mdx?$/i.test(name)) {
      const candidate = join(directory, name);
      if (isFile(candidate)) return candidate;
    }
  }
  if (depth <= 0) return undefined;
  for (const name of entries) {
    const child = join(directory, name);
    if (!isDirectory(child)) continue;
    const found = findSkillFile(child, depth - 1);
    if (found) return found;
  }
  return undefined;
}

function normalizeMcpServer(raw: unknown, fallbackId?: string): TapeMcpServer | null {
  const record = asRecord(raw);
  if (!record) return null;
  const id = cleanText(record.id) ?? fallbackId;
  const name = cleanText(record.name) ?? id;
  if (!id || !name) return null;
  const transport =
    record.transport === 'http' || record.type === 'http' || (record.url && !record.command)
      ? 'http'
      : 'stdio';
  const command = cleanText(record.command);
  const url = cleanText(record.url);
  const description = cleanText(record.description);
  const syncedEngines = Array.isArray(record.syncedEngines)
    ? record.syncedEngines.filter((agent): agent is AgentId =>
        AGENT_IDS.includes(agent as AgentId),
      )
    : undefined;

  return {
    id,
    name,
    enabled: record.enabled !== false,
    transport,
    ...(command ? { command } : {}),
    ...(stringArray(record.args) ? { args: stringArray(record.args)! } : {}),
    ...(stringRecord(record.env) ? { env: stringRecord(record.env)! } : {}),
    ...(url ? { url } : {}),
    ...(stringRecord(record.headers) ? { headers: stringRecord(record.headers)! } : {}),
    ...(description ? { description } : {}),
    ...(syncedEngines && syncedEngines.length > 0 ? { syncedEngines } : {}),
    updatedAt: cleanText(record.updatedAt) ?? nowIso(),
  };
}

function normalizeCommand(raw: unknown): TapePluginCommand | null {
  const record = asRecord(raw);
  if (!record) return null;
  const id = cleanText(record.id);
  const title = cleanText(record.title);
  const prompt = cleanText(record.prompt);
  if (!id || !title || !prompt) return null;
  const mode = CHAT_MODES.includes(record.mode as ChatMode)
    ? (record.mode as ChatMode)
    : undefined;
  const agent = AGENT_IDS.includes(record.agent as AgentId)
    ? (record.agent as AgentId)
    : undefined;
  return {
    id,
    title,
    prompt,
    ...(mode ? { mode } : {}),
    ...(agent ? { agent } : {}),
  };
}

function normalizeManifest(
  raw: unknown,
  fallbackId: string,
): PluginManifestShape | null {
  const record = asRecord(raw);
  if (!record) return null;
  const id = cleanText(record.id) ?? fallbackId;
  const name = cleanText(record.name);
  const version = cleanText(record.version);
  if (!id || !name || !version) return null;
  const commands = Array.isArray(record.commands)
    ? record.commands
        .map(normalizeCommand)
        .filter((command): command is TapePluginCommand => command !== null)
    : undefined;
  const scheduleTemplates = Array.isArray(record.scheduleTemplates)
    ? record.scheduleTemplates
        .map((template) => {
          const item = asRecord(template);
          const templateName = cleanText(item?.name);
          const cron = cleanText(item?.cron);
          const prompt = cleanText(item?.prompt);
          return templateName && cron && prompt
            ? { name: templateName, cron, prompt }
            : null;
        })
        .filter(
          (template): template is { name: string; cron: string; prompt: string } =>
            template !== null,
        )
    : undefined;
  return {
    id,
    name,
    version,
    description: cleanText(record.description) ?? '',
    enabled: record.enabled !== false,
    ...(commands && commands.length > 0 ? { commands } : {}),
    ...(scheduleTemplates && scheduleTemplates.length > 0 ? { scheduleTemplates } : {}),
  };
}

function tomlKey(value: string): string {
  return /^[A-Za-z0-9_-]+$/.test(value) ? value : JSON.stringify(value);
}

function yamlKey(value: string): string {
  return /^[A-Za-z0-9_-]+$/.test(value) ? value : JSON.stringify(value);
}

function yamlString(value: string): string {
  return JSON.stringify(value);
}

/**
 * Unified manager for shared skills, MCP servers and lightweight plugins stored
 * under `~/.tape`. MCP definitions are mirrored into all three engines while
 * preserving each engine's user-authored configuration.
 */
export class ExtensionsManager {
  private readonly logger?: Logger;
  private readonly baseDir: string;
  private readonly stateFile: string;
  private state: ExtensionsState;

  constructor(options: ExtensionsManagerOptions = {}) {
    this.logger = options.logger;
    this.baseDir = options.baseDir ? resolve(options.baseDir) : this.defaultBaseDir();
    this.stateFile = join(this.baseDir, 'extensions-state.json');
    this.state = this.loadState();
    mkdirSync(this.skillsDir, { recursive: true });
    mkdirSync(this.pluginsDir, { recursive: true });
  }

  private defaultBaseDir(): string {
    const override = process.env.TAPE_USER_HOME?.trim();
    const home = override ? resolve(override) : homedir();
    return join(home, '.tape');
  }

  get basePath(): string {
    return this.baseDir;
  }

  get skillsDir(): string {
    return join(this.baseDir, 'skills');
  }

  get mcpFilePath(): string {
    return join(this.baseDir, 'mcp-servers.json');
  }

  get pluginsDir(): string {
    return join(this.baseDir, 'plugins');
  }

  private loadState(): ExtensionsState {
    const stored = asRecord(readJson<unknown>(this.stateFile, {})) ?? {};
    return {
      skills: stringRecordBoolean(stored.skills),
      mcp: stringRecordBoolean(stored.mcp),
      plugins: stringRecordBoolean(stored.plugins),
      syncedMcpIds: Array.isArray(stored.syncedMcpIds)
        ? stored.syncedMcpIds.filter((id): id is string => typeof id === 'string')
        : [],
      ...(cleanText(stored.lastSyncedAt) ? { lastSyncedAt: cleanText(stored.lastSyncedAt)! } : {}),
    };
  }

  private persistState(): void {
    writeJsonAtomic(this.stateFile, this.state);
  }

  // -------------------------------------------------------------------------
  // Skills
  // -------------------------------------------------------------------------

  private scanTapeSkills(): TapeSkillItem[] {
    const items: TapeSkillItem[] = [];
    for (const name of safeReaddir(this.skillsDir)) {
      const dirPath = join(this.skillsDir, name);
      if (!isDirectory(dirPath)) continue;
      const filePath = findSkillFile(dirPath);
      if (!filePath) continue;
      const metadata = readSkillMetadata(filePath, name);
      const id = `tape:${name}`;
      let updatedAt: string | undefined;
      try {
        updatedAt = statSync(filePath).mtime.toISOString();
      } catch {
        updatedAt = undefined;
      }
      items.push({
        id,
        name: metadata.name,
        description: metadata.description,
        filePath,
        dirPath,
        source: 'tape',
        engine: 'shared',
        enabled: this.state.skills[id] !== false,
        ...(updatedAt ? { updatedAt } : {}),
      });
    }
    return items;
  }

  private scannedEngineSkills(workspacePath?: string): TapeSkillItem[] {
    let snapshot;
    try {
      snapshot = discoverCapabilities(workspacePath || process.cwd());
    } catch {
      return [];
    }
    return snapshot.items
      .filter((item) => item.kind === 'skill')
      .map((item) => {
        const filePath = item.path ?? '';
        return {
          id: item.id,
          name: item.name,
          description: item.detail ?? '',
          filePath,
          dirPath: filePath ? dirname(filePath) : '',
          source: item.scope === 'workspace' ? 'workspace' : 'engine',
          engine: item.engine,
          enabled: this.state.skills[item.id] !== false,
        } as TapeSkillItem;
      });
  }

  private findSkillById(id: string): TapeSkillItem | undefined {
    return [...this.scanTapeSkills(), ...this.scannedEngineSkills()].find(
      (skill) => skill.id === id,
    );
  }

  importSkillFromFolder(srcDir: string): TapeSkillItem {
    if (typeof srcDir !== 'string' || !srcDir.trim()) {
      throw new Error('缺少技能文件夹路径');
    }
    const source = resolve(srcDir.trim());
    if (!isDirectory(source)) throw new Error(`技能文件夹不存在：${source}`);
    const skillFile = findSkillFile(source);
    if (!skillFile) throw new Error('文件夹内未找到 SKILL.md 或 .md 技能文件');

    const metadata = readSkillMetadata(skillFile, basename(source));
    const slug = slugify(metadata.name || basename(source), `skill-${Date.now()}`);
    const targetDir = join(this.skillsDir, slug);
    mkdirSync(this.skillsDir, { recursive: true });

    if (resolve(targetDir) !== source) {
      if (existsSync(targetDir)) rmSync(targetDir, { recursive: true, force: true });
      cpSync(source, targetDir, { recursive: true, force: true });
    }

    const fileName = basename(skillFile);
    const targetFile = existsSync(join(targetDir, fileName))
      ? join(targetDir, fileName)
      : findSkillFile(targetDir) ?? join(targetDir, 'SKILL.md');
    const id = `tape:${slug}`;
    this.state.skills[id] = true;
    this.persistState();
    this.logger?.info(`installed skill: ${id}`);

    const finalMetadata = readSkillMetadata(targetFile, slug);
    return {
      id,
      name: finalMetadata.name,
      description: finalMetadata.description,
      filePath: targetFile,
      dirPath: targetDir,
      source: 'tape',
      engine: 'shared',
      enabled: true,
      ...(isFile(targetFile)
        ? { updatedAt: statSync(targetFile).mtime.toISOString() }
        : {}),
    };
  }

  async importSkillFromUrl(rawUrl: string, customName?: string): Promise<TapeSkillItem> {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
      throw new Error('缺少技能 URL');
    }
    let parsed: URL;
    try {
      parsed = new URL(rawUrl.trim());
    } catch {
      throw new Error('技能 URL 格式无效');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('仅支持 http/https 技能 URL');
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    timer.unref?.();
    let content: string;
    try {
      const response = await globalThis.fetch(parsed.toString(), {
        method: 'GET',
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`下载技能失败：HTTP ${response.status}`);
      }
      const declaredLength = Number(response.headers?.get?.('content-length') ?? 0);
      if (Number.isFinite(declaredLength) && declaredLength > MAX_SKILL_URL_BYTES) {
        throw new Error('技能文件超过 512KB 限制');
      }
      content = await response.text();
    } finally {
      clearTimeout(timer);
    }
    if (Buffer.byteLength(content, 'utf8') > MAX_SKILL_URL_BYTES) {
      throw new Error('技能文件超过 512KB 限制');
    }
    if (!content.trim()) throw new Error('下载到的技能内容为空');

    const urlName = basename(parsed.pathname, extname(parsed.pathname));
    const fallbackName = customName?.trim() || urlName || parsed.hostname;
    const metadata = readSkillMetadataFromText(content, fallbackName);
    const slug = slugify(customName?.trim() || metadata.name || fallbackName, `skill-${Date.now()}`);
    const targetDir = join(this.skillsDir, slug);
    mkdirSync(targetDir, { recursive: true });
    const targetFile = join(targetDir, 'SKILL.md');
    writeFileSync(targetFile, content, 'utf8');

    const id = `tape:${slug}`;
    this.state.skills[id] = true;
    this.persistState();
    this.logger?.info(`installed skill from URL: ${id}`);
    return {
      id,
      name: metadata.name,
      description: metadata.description,
      filePath: targetFile,
      dirPath: targetDir,
      source: 'tape',
      engine: 'shared',
      enabled: true,
      updatedAt: nowIso(),
    };
  }

  toggleSkill(id: string, enabled: boolean): TapeSkillItem | null {
    if (typeof id !== 'string' || !id.trim()) return null;
    this.state.skills[id] = enabled !== false;
    this.persistState();
    const item = this.findSkillById(id);
    return item ? { ...item, enabled: enabled !== false } : null;
  }

  deleteSkill(id: string): boolean {
    const item = this.scanTapeSkills().find((skill) => skill.id === id);
    if (!item || !isInside(this.skillsDir, item.dirPath)) return false;
    try {
      rmSync(item.dirPath, { recursive: true, force: true });
    } catch {
      return false;
    }
    delete this.state.skills[id];
    this.persistState();
    this.logger?.info(`deleted skill: ${id}`);
    return true;
  }

  /** Compact static prefix shared by Antigravity, Codex and DSH. */
  compileEnabledSkillsIndex(): string {
    const skills = this.scanTapeSkills().filter((skill) => skill.enabled);
    if (skills.length === 0) return '';
    const lines = ['[Tape 共享技能]'];
    for (const skill of skills) {
      const description = skill.description ? ` - ${skill.description}` : '';
      lines.push(`- ${skill.name}${description} (${skill.filePath})`);
    }
    return lines.join('\n');
  }

  // -------------------------------------------------------------------------
  // MCP servers
  // -------------------------------------------------------------------------

  private readMcpServers(): TapeMcpServer[] {
    const stored = readJson<unknown>(this.mcpFilePath, []);
    if (Array.isArray(stored)) {
      return stored
        .map((entry) => normalizeMcpServer(entry))
        .filter((entry): entry is TapeMcpServer => entry !== null)
        .map((entry) => this.applyMcpToggle(entry));
    }
    const record = asRecord(stored);
    if (!record) return [];
    if (Array.isArray(record.servers)) {
      return record.servers
        .map((entry) => normalizeMcpServer(entry))
        .filter((entry): entry is TapeMcpServer => entry !== null)
        .map((entry) => this.applyMcpToggle(entry));
    }
    const standard = asRecord(record.mcpServers);
    if (standard) {
      return Object.entries(standard)
        .map(([name, value]) => {
          const valueRecord = asRecord(value) ?? {};
          return normalizeMcpServer({ ...valueRecord, id: name, name }, name);
        })
        .filter((entry): entry is TapeMcpServer => entry !== null)
        .map((entry) => this.applyMcpToggle(entry));
    }
    return [];
  }

  private applyMcpToggle(server: TapeMcpServer): TapeMcpServer {
    if (this.state.mcp[server.id] === undefined) return server;
    return { ...server, enabled: this.state.mcp[server.id] };
  }

  private persistMcpServers(servers: TapeMcpServer[]): void {
    writeJsonAtomic(this.mcpFilePath, servers);
  }

  saveMcpServer(input: Partial<TapeMcpServer> & { id?: string; name?: string }): TapeMcpServer {
    const servers = this.readMcpServers();
    const id =
      cleanText(input.id) ??
      slugify(input.name ?? '', `mcp-${Date.now().toString(36)}`);
    const existing = servers.find((server) => server.id === id);
    const command = cleanText(input.command) ?? existing?.command;
    const url = cleanText(input.url) ?? existing?.url;
    const transport: TapeMcpServer['transport'] =
      input.transport === 'http' || input.transport === 'stdio'
        ? input.transport
        : input.transport === undefined && existing
          ? existing.transport
          : url && !command
            ? 'http'
            : 'stdio';
    const args = Array.isArray(input.args) ? stringArray(input.args) : existing?.args;
    const env = input.env ? stringRecord(input.env) : existing?.env;
    const headers = input.headers
      ? stringRecord(input.headers)
      : existing?.headers;
    const description =
      cleanText(input.description) ?? existing?.description;
    const syncedEngines = Array.isArray(input.syncedEngines)
      ? input.syncedEngines.filter((agent): agent is AgentId =>
          AGENT_IDS.includes(agent),
        )
      : existing?.syncedEngines;

    const normalized: TapeMcpServer = {
      id,
      name: cleanText(input.name) ?? existing?.name ?? id,
      enabled:
        input.enabled === undefined ? existing?.enabled !== false : input.enabled !== false,
      transport,
      ...(transport === 'stdio' && command ? { command } : {}),
      ...(args && args.length > 0 ? { args } : {}),
      ...(env && Object.keys(env).length > 0 ? { env } : {}),
      ...(transport === 'http' && url ? { url } : {}),
      ...(headers && Object.keys(headers).length > 0 ? { headers } : {}),
      ...(description ? { description } : {}),
      ...(syncedEngines && syncedEngines.length > 0 ? { syncedEngines } : {}),
      updatedAt: nowIso(),
    };

    const index = servers.findIndex((server) => server.id === id);
    if (index >= 0) servers[index] = normalized;
    else servers.push(normalized);
    this.persistMcpServers(servers);
    this.state.mcp[id] = normalized.enabled;
    this.persistState();
    this.logger?.info(`saved MCP server: ${id}`);
    return structuredClone(normalized);
  }

  importMcpJson(rawJson: string): TapeMcpServer[] {
    if (typeof rawJson !== 'string' || !rawJson.trim()) {
      throw new Error('MCP JSON 内容为空');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      throw new Error('MCP JSON 解析失败');
    }

    const definitions: Array<{ name: string; value: Record<string, unknown> }> = [];
    if (Array.isArray(parsed)) {
      for (const entry of parsed) {
        const record = asRecord(entry);
        if (!record) continue;
        const name = cleanText(record.name) ?? cleanText(record.id);
        if (name) definitions.push({ name, value: record });
      }
    } else {
      const record = asRecord(parsed);
      const standard = asRecord(record?.mcpServers);
      if (standard) {
        for (const [name, value] of Object.entries(standard)) {
          const serverRecord = asRecord(value);
          if (serverRecord) definitions.push({ name, value: serverRecord });
        }
      }
    }
    if (definitions.length === 0) {
      throw new Error('未找到 mcpServers 定义');
    }

    return definitions.map(({ name, value }) => {
      const transport =
        value.transport === 'http' || value.type === 'http' || (value.url && !value.command)
          ? 'http'
          : 'stdio';
      return this.saveMcpServer({
        id: cleanText(value.id) ?? slugify(name, `mcp-${name}`),
        name,
        enabled: value.enabled !== false,
        transport,
        command: typeof value.command === 'string' ? value.command : undefined,
        args: Array.isArray(value.args)
          ? value.args.filter((entry): entry is string => typeof entry === 'string')
          : undefined,
        env: stringRecord(value.env),
        url: typeof value.url === 'string' ? value.url : undefined,
        headers: stringRecord(value.headers),
        description: typeof value.description === 'string' ? value.description : undefined,
        updatedAt: nowIso(),
      });
    });
  }

  deleteMcpServer(id: string): boolean {
    const servers = this.readMcpServers();
    const next = servers.filter((server) => server.id !== id);
    if (next.length === servers.length) return false;
    this.persistMcpServers(next);
    delete this.state.mcp[id];
    this.persistState();
    return true;
  }

  toggleMcpServer(id: string, enabled: boolean): TapeMcpServer | null {
    const servers = this.readMcpServers();
    const server = servers.find((entry) => entry.id === id);
    if (!server) return null;
    server.enabled = enabled !== false;
    server.updatedAt = nowIso();
    this.persistMcpServers(servers);
    this.state.mcp[id] = server.enabled;
    this.persistState();
    return structuredClone(server);
  }

  async testMcpServer(id: string): Promise<{ ok: boolean; detail: string }> {
    const server = this.readMcpServers().find((entry) => entry.id === id);
    if (!server) return { ok: false, detail: 'MCP 服务器不存在' };

    if (server.transport === 'stdio') {
      const command = server.command?.trim();
      if (!command) return { ok: false, detail: '未配置启动命令' };
      return commandExists(command)
        ? { ok: true, detail: `命令可用：${command}` }
        : { ok: false, detail: `命令不存在或不在 PATH 中：${command}` };
    }

    const url = server.url?.trim();
    if (!url) return { ok: false, detail: '未配置 HTTP URL' };
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return { ok: false, detail: 'HTTP URL 格式无效' };
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, detail: '仅支持 http/https MCP URL' };
    }
    try {
      const head = await probeHttp(url, 'HEAD');
      if (head.ok) return { ok: true, detail: `HTTP ${head.status}：${url}` };
      const get = await probeHttp(url, 'GET');
      return get.ok
        ? { ok: true, detail: `HTTP ${get.status}：${url}` }
        : { ok: false, detail: `HTTP ${get.status || '连接失败'}：${url}` };
    } catch (error) {
      return {
        ok: false,
        detail: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async syncMcpToEngines(dataDir: string): Promise<McpSyncResult> {
    const enabled = this.readMcpServers().filter((server) => server.enabled);
    const syncedAt = nowIso();
    const errors: Partial<Record<AgentId, string>> = {};
    const synced: AgentId[] = [];

    try {
      this.writeCodexConfig(enabled, join(engineProfilePath(dataDir, 'codex'), 'config.toml'));
      synced.push('codex');
    } catch (error) {
      errors.codex = error instanceof Error ? error.message : String(error);
    }
    try {
      this.writeAntigravityConfig(enabled,
        join(engineProfilePath(dataDir, 'anti'), 'home', '.gemini', 'config', 'mcp_config.json'));
      synced.push('anti');
    } catch (error) {
      errors.anti = error instanceof Error ? error.message : String(error);
    }
    try {
      this.writeDshOverlay(enabled, resolve(dataDir));
      synced.push('dsh');
    } catch (error) {
      errors.dsh = error instanceof Error ? error.message : String(error);
    }

    const all = this.readMcpServers().map((server) =>
      server.enabled
        ? { ...server, syncedEngines: [...synced], updatedAt: syncedAt }
        : server,
    );
    this.persistMcpServers(all);
    this.state.syncedMcpIds = enabled.map((server) => server.id);
    this.state.lastSyncedAt = syncedAt;
    this.persistState();
    this.logger?.info(`MCP sync complete: ${synced.join(', ') || 'none'}`);

    return {
      ok: Object.keys(errors).length === 0,
      synced,
      errors,
      syncedAt,
    };
  }

  private writeCodexConfig(servers: TapeMcpServer[], path: string): void {
    mkdirSync(dirname(path), { recursive: true });
    const existing = existsSync(path) ? readFileSync(path, 'utf8') : '';
    const blockLines: string[] = [CODEX_BLOCK_BEGIN];
    for (const server of servers) {
      blockLines.push('');
      blockLines.push(`[mcp_servers.${tomlKey(server.id)}]`);
      if (server.transport === 'http') {
        if (server.url) blockLines.push(`url = ${JSON.stringify(server.url)}`);
        if (server.headers) {
          const entries = Object.entries(server.headers)
            .map(([key, value]) => `${JSON.stringify(key)} = ${JSON.stringify(value)}`)
            .join(', ');
          blockLines.push(`http_headers = { ${entries} }`);
        }
      } else {
        if (server.command) blockLines.push(`command = ${JSON.stringify(server.command)}`);
        if (server.args && server.args.length > 0) {
          blockLines.push(`args = ${JSON.stringify(server.args)}`);
        }
        if (server.env) {
          const entries = Object.entries(server.env)
            .map(([key, value]) => `${JSON.stringify(key)} = ${JSON.stringify(value)}`)
            .join(', ');
          blockLines.push(`env = { ${entries} }`);
        }
      }
    }
    blockLines.push(CODEX_BLOCK_END);
    const block = blockLines.join('\n');
    const pattern = new RegExp(
      `${escapeRegExp(CODEX_BLOCK_BEGIN)}[\\s\\S]*?${escapeRegExp(CODEX_BLOCK_END)}`,
    );
    const next = pattern.test(existing)
      ? existing.replace(pattern, block)
      : `${existing.trimEnd()}${existing.trim() ? '\n\n' : ''}${block}\n`;
    writeFileSync(path, next.endsWith('\n') ? next : `${next}\n`, 'utf8');
  }

  private writeAntigravityConfig(servers: TapeMcpServer[], path: string): void {
    mkdirSync(dirname(path), { recursive: true });
    const existing = readJson<Record<string, unknown>>(path, {});
    const root = asRecord(existing) ?? {};
    const current = { ...(asRecord(root.mcpServers) ?? {}) };

    for (const id of this.state.syncedMcpIds) {
      delete current[id];
    }
    for (const server of servers) {
      current[server.id] =
        server.transport === 'http'
          ? {
              url: server.url,
              ...(server.headers ? { headers: server.headers } : {}),
            }
          : {
              command: server.command,
              ...(server.args && server.args.length > 0 ? { args: server.args } : {}),
              ...(server.env ? { env: server.env } : {}),
            };
    }
    writeJsonAtomic(path, { ...root, mcpServers: current });
  }

  private writeDshOverlay(servers: TapeMcpServer[], dataDir: string): void {
    const path = join(dataDir, 'patches', 'tape-mcp-overlay.yml');
    mkdirSync(dirname(path), { recursive: true });
    const lines: string[] = [DSH_BLOCK_BEGIN, 'mcp_servers:'];
    if (servers.length === 0) {
      lines.pop();
      lines.push('mcp_servers: {}');
    }
    for (const server of servers) {
      lines.push(`  ${yamlKey(server.id)}:`);
      if (server.transport === 'http') {
        if (server.url) lines.push(`    url: ${yamlString(server.url)}`);
        if (server.headers && Object.keys(server.headers).length > 0) {
          lines.push('    headers:');
          for (const [key, value] of Object.entries(server.headers)) {
            lines.push(`      ${yamlKey(key)}: ${yamlString(value)}`);
          }
        }
      } else {
        if (server.command) lines.push(`    command: ${yamlString(server.command)}`);
        if (server.args && server.args.length > 0) {
          lines.push('    args:');
          for (const arg of server.args) lines.push(`      - ${yamlString(arg)}`);
        }
        if (server.env && Object.keys(server.env).length > 0) {
          lines.push('    env:');
          for (const [key, value] of Object.entries(server.env)) {
            lines.push(`      ${yamlKey(key)}: ${yamlString(value)}`);
          }
        }
      }
    }
    lines.push(DSH_BLOCK_END);
    writeFileSync(path, `${lines.join('\n')}\n`, 'utf8');
  }

  // -------------------------------------------------------------------------
  // Plugins
  // -------------------------------------------------------------------------

  private scanPlugins(): TapePluginItem[] {
    const plugins: TapePluginItem[] = [];
    for (const name of safeReaddir(this.pluginsDir)) {
      const dirPath = join(this.pluginsDir, name);
      if (!isDirectory(dirPath)) continue;
      const manifestPath = join(dirPath, 'manifest.json');
      if (!isFile(manifestPath)) continue;
      let raw: unknown;
      try {
        raw = JSON.parse(readFileSync(manifestPath, 'utf8'));
      } catch {
        continue;
      }
      const manifest = normalizeManifest(raw, name);
      if (!manifest) continue;
      plugins.push({
        id: manifest.id,
        name: manifest.name,
        version: manifest.version,
        description: manifest.description,
        dirPath,
        enabled:
          this.state.plugins[manifest.id] !== undefined
            ? this.state.plugins[manifest.id] !== false
            : manifest.enabled !== false,
        ...(manifest.commands ? { commands: manifest.commands } : {}),
        ...(manifest.scheduleTemplates
          ? { scheduleTemplates: manifest.scheduleTemplates }
          : {}),
      });
    }
    return plugins;
  }

  importPluginFromFolder(srcDir: string): TapePluginItem {
    if (typeof srcDir !== 'string' || !srcDir.trim()) {
      throw new Error('缺少插件文件夹路径');
    }
    const source = resolve(srcDir.trim());
    if (!isDirectory(source)) throw new Error(`插件文件夹不存在：${source}`);
    const manifestPath = join(source, 'manifest.json');
    if (!isFile(manifestPath)) throw new Error('插件缺少 manifest.json');
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(manifestPath, 'utf8'));
    } catch {
      throw new Error('manifest.json 解析失败');
    }
    const manifest = normalizeManifest(raw, basename(source));
    if (!manifest) {
      throw new Error('manifest.json 缺少有效的 id/name/version');
    }

    const slug = slugify(manifest.id, `plugin-${Date.now()}`);
    const targetDir = join(this.pluginsDir, slug);
    mkdirSync(this.pluginsDir, { recursive: true });
    if (resolve(targetDir) !== source) {
      if (existsSync(targetDir)) rmSync(targetDir, { recursive: true, force: true });
      cpSync(source, targetDir, { recursive: true, force: true });
    }
    this.state.plugins[manifest.id] = true;
    this.persistState();
    this.logger?.info(`installed plugin: ${manifest.id}`);
    return {
      id: manifest.id,
      name: manifest.name,
      version: manifest.version,
      description: manifest.description,
      dirPath: targetDir,
      enabled: true,
      ...(manifest.commands ? { commands: manifest.commands } : {}),
      ...(manifest.scheduleTemplates
        ? { scheduleTemplates: manifest.scheduleTemplates }
        : {}),
    };
  }

  togglePlugin(id: string, enabled: boolean): TapePluginItem | null {
    const plugin = this.scanPlugins().find((item) => item.id === id);
    if (!plugin) return null;
    this.state.plugins[id] = enabled !== false;
    this.persistState();
    return { ...plugin, enabled: enabled !== false };
  }

  deletePlugin(id: string): boolean {
    const plugin = this.scanPlugins().find((item) => item.id === id);
    if (!plugin || !isInside(this.pluginsDir, plugin.dirPath)) return false;
    try {
      rmSync(plugin.dirPath, { recursive: true, force: true });
    } catch {
      return false;
    }
    delete this.state.plugins[id];
    this.persistState();
    return true;
  }

  // -------------------------------------------------------------------------
  // Snapshot
  // -------------------------------------------------------------------------

  listExtensions(workspacePath?: string): ExtensionsSnapshot {
    const skills = [...this.scanTapeSkills(), ...this.scannedEngineSkills(workspacePath)];
    const seen = new Set<string>();
    const deduped = skills.filter((skill) => {
      const key = skill.filePath || skill.id;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    return {
      skillsDir: this.skillsDir,
      mcpFilePath: this.mcpFilePath,
      pluginsDir: this.pluginsDir,
      skills: deduped,
      mcpServers: this.readMcpServers(),
      plugins: this.scanPlugins(),
      ...(this.state.lastSyncedAt ? { lastSyncedAt: this.state.lastSyncedAt } : {}),
    };
  }
}

function stringRecordBoolean(value: unknown): Record<string, boolean> {
  const record = asRecord(value);
  if (!record) return {};
  const out: Record<string, boolean> = {};
  for (const [key, raw] of Object.entries(record)) {
    if (typeof raw === 'boolean') out[key] = raw;
  }
  return out;
}

function readSkillMetadataFromText(raw: string, fallbackName: string): SkillMetadata {
  const { fields, body } = parseFrontmatter(raw);
  const name = cleanText(fields.get('name') ?? fields.get('title')) ?? fallbackName;
  const description =
    cleanText(fields.get('description') ?? fields.get('summary')) ??
    bodySummary(body) ??
    '';
  return { name: name || fallbackName, description };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function commandExists(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  if (isAbsolute(trimmed) || trimmed.includes('/') || trimmed.includes('\\')) {
    return existsSync(trimmed);
  }
  const pathValue = process.env.PATH ?? '';
  const extensions =
    process.platform === 'win32'
      ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM')
          .split(';')
          .filter(Boolean)
      : [''];
  for (const dir of pathValue.split(process.platform === 'win32' ? ';' : ':')) {
    if (!dir.trim()) continue;
    if (existsSync(join(dir, trimmed))) return true;
    for (const extension of extensions) {
      if (existsSync(join(dir, `${trimmed}${extension}`))) return true;
    }
  }
  return false;
}

async function probeHttp(
  url: string,
  method: 'HEAD' | 'GET',
): Promise<{ ok: boolean; status: number }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  timer.unref?.();
  try {
    const response = await globalThis.fetch(url, { method, signal: controller.signal });
    return { ok: response.ok, status: response.status };
  } finally {
    clearTimeout(timer);
  }
}
