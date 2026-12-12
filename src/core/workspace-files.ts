import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import type { Dirent } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import type { WorkspaceFileEntry } from '../shared/types';
import { isInsideWorkspace, workspacePathKey, workspacePathParts } from './workspace-edits';

/** Accept a single literal PowerShell path check without running a shell. */
export function testPathArgument(command: string): string | undefined {
  const match = /^Test-Path[ \t]+(?:-(Path|LiteralPath)[ \t]+)?(?:"([^"$`\r\n]+)"|'([^'\r\n]+)'|((?!-)[^\s"'$`|;&()<>,#]+))[ \t]*$/i.exec(command.trim());
  const path = match && (match[2] ?? match[3] ?? match[4]);
  if (path && (match?.[1]?.toLowerCase() === 'literalpath' || !/[\[\]]/.test(path))) return path;
  return undefined;
}

export function checkWorkspacePath(workspace: string, path: string, protectedDirectory?: string, cwd = workspace):
    { path: string; exists: boolean } | undefined {
  if (!path.trim() || path.length > 1024 || /[\x00-\x1f]/.test(path) || /^[\\/]{2}/.test(path) ||
      /^[a-z]:(?![\\/])/i.test(path) || path.split(/[\\/]/).includes('..')) return;
  const root = resolve(workspace);
  const from = resolve(root, cwd);
  const target = resolve(from, path);
  if (!isInsideWorkspace(from, root) || !isInsideWorkspace(target, root)) return;

  try {
    const portablePath = toPosixPath(relative(root, target));
    const parts = portablePath ? workspacePathParts(portablePath) : [];
    if (parts.length > 40) return;
    let current = realpathSync.native(root);
    if (!lstatSync(current).isDirectory()) return;
    const protectedRoot = protectedDirectory && realpathSync.native(protectedDirectory);
    if (protectedRoot && isInsideWorkspace(join(current, ...parts), protectedRoot)) return;
    const receipt = { path: portablePath || '.', exists: false };
    for (const [index, part] of parts.entries()) {
      current = join(current, part);
      const stat = lstatSync(current, { throwIfNoEntry: false });
      if (!stat) return receipt;
      if ((!stat.isFile() && !stat.isDirectory()) ||
          workspacePathKey(realpathSync.native(current)) !== workspacePathKey(current)) return;
      if (stat.isFile() && index < parts.length - 1) return receipt;
    }
    return { ...receipt, exists: true };
  } catch { return; }
}

const MAX_DEPTH = 6;
const MAX_SCANNED_ENTRIES = 2500;
const DEFAULT_LIMIT = 20;

const IGNORED_DIR_NAMES: ReadonlySet<string> = new Set([
  'node_modules',
  '.git',
  'dist',
  'dist-electron',
  'dist-renderer',
  'build',
  'out',
  '.next',
  'coverage',
  '__pycache__',
  '.venv',
  'data',
]);

const COMMON_SOURCE_EXTENSIONS: ReadonlySet<string> = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.vue',
  '.svelte',
  '.css',
  '.scss',
  '.sass',
  '.less',
  '.html',
  '.json',
  '.jsonc',
  '.md',
  '.mdx',
  '.py',
  '.rs',
  '.go',
  '.java',
  '.kt',
  '.kts',
  '.c',
  '.h',
  '.cc',
  '.cpp',
  '.hpp',
  '.cs',
  '.rb',
  '.php',
  '.swift',
  '.sql',
  '.sh',
  '.ps1',
  '.yml',
  '.yaml',
  '.toml',
  '.xml',
  '.graphql',
  '.gql',
  '.proto',
]);

const COMMON_SOURCE_FILENAMES: ReadonlySet<string> = new Set([
  'dockerfile',
  'makefile',
  'cmakelists.txt',
  'readme',
  'license',
]);

const MATCH_TIER = {
  exactName: 0,
  namePrefix: 1,
  nameContains: 2,
  pathContains: 3,
  fuzzy: 4,
} as const;

interface DirectoryTask {
  absolutePath: string;
  /** Recursion depth of this directory; the workspace root starts at 0. */
  depth: number;
}

interface FuzzyMatch {
  span: number;
  start: number;
}

interface EntryScore {
  entry: WorkspaceFileEntry;
  depth: number;
  tier: number;
  category: number;
  fuzzySpan: number;
  fuzzyStart: number;
}

function compareText(a: string, b: string): number {
  const aLower = a.toLowerCase();
  const bLower = b.toLowerCase();
  if (aLower < bLower) return -1;
  if (aLower > bLower) return 1;
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function toPosixPath(value: string): string {
  return value.replace(/\\/g, '/');
}

function pathDepth(relativePath: string): number {
  let depth = 1;
  for (let i = 0; i < relativePath.length; i += 1) {
    if (relativePath.charCodeAt(i) === 47) depth += 1;
  }
  return depth;
}

function isCommonSourceFile(name: string): boolean {
  const lowerName = name.toLowerCase();
  if (COMMON_SOURCE_FILENAMES.has(lowerName)) return true;
  const dotIndex = lowerName.lastIndexOf('.');
  if (dotIndex < 0) return false;
  return COMMON_SOURCE_EXTENSIONS.has(lowerName.slice(dotIndex));
}

function scanWorkspace(root: string): WorkspaceFileEntry[] {
  const collected: WorkspaceFileEntry[] = [];
  const pending: DirectoryTask[] = [{ absolutePath: root, depth: 0 }];
  let nextDirectory = 0;
  let scanned = 0;

  // Breadth-first traversal keeps the scan budget focused on shallow entries.
  while (nextDirectory < pending.length && scanned < MAX_SCANNED_ENTRIES) {
    const current = pending[nextDirectory];
    nextDirectory += 1;
    if (current.depth > MAX_DEPTH) continue;

    let dirents: Dirent[] = [];
    try {
      dirents = readdirSync(current.absolutePath, { withFileTypes: true });
    } catch {
      continue;
    }
    dirents.sort((a, b) => compareText(a.name, b.name));

    for (const dirent of dirents) {
      if (scanned >= MAX_SCANNED_ENTRIES) break;
      scanned += 1;

      const isDir = dirent.isDirectory();
      if (isDir && IGNORED_DIR_NAMES.has(dirent.name.toLowerCase())) continue;

      const absolutePath = join(current.absolutePath, dirent.name);
      const relativePath = toPosixPath(relative(root, absolutePath));
      if (!relativePath || relativePath === '..' || relativePath.startsWith('../')) continue;

      collected.push({ path: relativePath, name: dirent.name, isDir });

      if (isDir && current.depth < MAX_DEPTH) {
        pending.push({ absolutePath, depth: current.depth + 1 });
      }
    }
  }

  return collected;
}

function fuzzyMatch(query: string, target: string): FuzzyMatch | null {
  let cursor = 0;
  for (let i = 0; i < query.length; i += 1) {
    const found = target.indexOf(query[i], cursor);
    if (found < 0) return null;
    cursor = found + 1;
  }

  const end = cursor - 1;
  let start = end;
  let queryIndex = query.length - 1;
  for (let i = end; i >= 0 && queryIndex >= 0; i -= 1) {
    if (target[i] === query[queryIndex]) {
      start = i;
      queryIndex -= 1;
    }
  }

  return { span: end - start + 1, start };
}

function pickFuzzyMatch(
  nameMatch: FuzzyMatch | null,
  pathMatch: FuzzyMatch | null,
): FuzzyMatch | null {
  if (!nameMatch) return pathMatch;
  if (!pathMatch) return nameMatch;
  if (nameMatch.span !== pathMatch.span) {
    return nameMatch.span < pathMatch.span ? nameMatch : pathMatch;
  }
  if (nameMatch.start !== pathMatch.start) {
    return nameMatch.start < pathMatch.start ? nameMatch : pathMatch;
  }
  return nameMatch;
}

function scoreEntry(entry: WorkspaceFileEntry, query: string): EntryScore | null {
  const name = entry.name.toLowerCase();
  const path = entry.path.toLowerCase();
  let tier: number;
  let fuzzySpan = 0;
  let fuzzyStart = 0;

  if (name === query) {
    tier = MATCH_TIER.exactName;
  } else if (name.startsWith(query)) {
    tier = MATCH_TIER.namePrefix;
  } else if (name.includes(query)) {
    tier = MATCH_TIER.nameContains;
  } else if (path.includes(query)) {
    tier = MATCH_TIER.pathContains;
  } else {
    const match = pickFuzzyMatch(fuzzyMatch(query, name), fuzzyMatch(query, path));
    if (!match) return null;
    tier = MATCH_TIER.fuzzy;
    fuzzySpan = match.span;
    fuzzyStart = match.start;
  }

  return {
    entry,
    depth: pathDepth(entry.path),
    tier,
    category: 0,
    fuzzySpan,
    fuzzyStart,
  };
}

function compareBrowseScores(a: EntryScore, b: EntryScore): number {
  if (a.depth !== b.depth) return a.depth - b.depth;
  if (a.category !== b.category) return a.category - b.category;
  return compareText(a.entry.path, b.entry.path);
}

function compareQueryScores(a: EntryScore, b: EntryScore): number {
  if (a.tier !== b.tier) return a.tier - b.tier;
  if (a.tier === MATCH_TIER.fuzzy) {
    if (a.fuzzySpan !== b.fuzzySpan) return a.fuzzySpan - b.fuzzySpan;
    if (a.fuzzyStart !== b.fuzzyStart) return a.fuzzyStart - b.fuzzyStart;
  }
  if (a.depth !== b.depth) return a.depth - b.depth;
  return compareText(a.entry.path, b.entry.path);
}

export function listWorkspaceFiles(
  workspacePath: string,
  query?: string,
  limit = DEFAULT_LIMIT,
): WorkspaceFileEntry[] {
  if (workspacePath.trim().length === 0) return [];

  const maxResults = Number.isFinite(limit)
    ? Math.max(0, Math.floor(limit))
    : DEFAULT_LIMIT;
  if (maxResults === 0) return [];

  const root = resolve(workspacePath);
  const entries = scanWorkspace(root);
  if (entries.length === 0) return [];

  const normalizedQuery = (query ?? '').trim().toLowerCase();
  const isBrowse = normalizedQuery.length === 0;
  const scored: EntryScore[] = [];

  for (const entry of entries) {
    if (isBrowse) {
      scored.push({
        entry,
        depth: pathDepth(entry.path),
        tier: 0,
        category: entry.isDir ? 0 : isCommonSourceFile(entry.name) ? 1 : 2,
        fuzzySpan: 0,
        fuzzyStart: 0,
      });
      continue;
    }

    const score = scoreEntry(entry, normalizedQuery);
    if (score) scored.push(score);
  }

  scored.sort(isBrowse ? compareBrowseScores : compareQueryScores);
  return scored.slice(0, maxResults).map((score) => score.entry);
}
