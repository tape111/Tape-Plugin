import { execFile } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';

export interface DetectedBinaries {
  antiExe: string;
  codexExe: string;
  dshExe: string;
  dshCliPath: string;
}

// The desktop app can move its bundled CLI with each Store update while an
// older per-user CLI remains installed. Resolve only this user's registered
// package. Never enumerate other WindowsApps directories or run arbitrary PATH entries.
function isStoreCodex(path: string): boolean {
  if (!path || process.platform !== 'win32' || !isAbsolute(path)) return false;
  const prefix = resolve(process.env.ProgramFiles || 'C:\\Program Files', 'WindowsApps').toLowerCase() + '\\';
  const full = resolve(path).toLowerCase();
  return full.startsWith(prefix) &&
    /^openai\.codex_\d+\.\d+\.\d+\.\d+_(?:x64|arm64)__2p2nqsd0c76g0\\app\\resources\\codex\.exe$/.test(full.slice(prefix.length));
}

function isManagedCodex(path: string): boolean {
  if (isStoreCodex(path)) return true;
  const root = join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'OpenAI', 'Codex', 'bin');
  const prefix = resolve(root).toLowerCase() + '\\';
  const full = resolve(path).toLowerCase();
  return isAbsolute(path) && full.startsWith(prefix) && /^(?:[a-z0-9._-]+\\)?codex\.exe$/i.test(full.slice(prefix.length));
}

function readOutput(file: string, args: string[]): Promise<string> {
  return new Promise(resolveOutput => {
    execFile(file, args, { windowsHide: true, timeout: 4000, maxBuffer: 8192, encoding: 'utf8',
      cwd: process.env.SystemRoot || 'C:\\Windows' },
      (error, stdout) => resolveOutput(error ? '' : stdout.trim()));
  });
}

export function newerCodexVersion(candidate: string, current: string): boolean {
  const parse = (s: string) => /^codex-cli\s+(\d+)\.(\d+)\.(\d+)(-[\w.-]+)?$/i.exec(s.trim());
  const a = parse(candidate);
  const b = parse(current);
  if (!a) return false;
  if (!b) return true;
  for (const part of [1, 2, 3]) {
    if (+a[part] !== +b[part]) return +a[part] > +b[part];
  }
  return !a[4] && !!b[4];
}

let checked: { until: number; request: Promise<string>; local: string } | undefined;
let preferred: string | undefined;

export async function discoverManagedCodex(current: string, force = false): Promise<string> {
  if (process.platform !== 'win32' || (current && !isManagedCodex(current))) return current;
  const local = findLocalCodex();
  if (local && !isManagedCodex(local) && !current) return local;
  if (!checked || force || checked.local !== local || Date.now() >= checked.until) {
    const request = (async () => {
      const shell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const root = await readOutput(shell, ['-NoProfile', '-NonInteractive', '-Command',
        '(Get-AppxPackage -Name OpenAI.Codex).InstallLocation']);
      const store = join(root, 'app', 'resources', 'codex.exe');
      if (!isStoreCodex(store) || !existsSync(store)) return '';
      const [a,b] = await Promise.all([
        readOutput(store, ['--version']),
        local && isManagedCodex(local) ? readOutput(local, ['--version']) : '',
      ]);
      return newerCodexVersion(a,b) ? store : b ? local : '';
    })();
    checked = { request, until: Date.now() + 15 * 60_000, local };
  }
  const selected = await checked.request;
  if (selected && existsSync(selected)) preferred = selected;
  return selected && existsSync(selected) ? selected : current;
}

export function findLatestCodexExe(): string {
  return preferred && existsSync(preferred) ? preferred : findLocalCodex();
}

function findLocalCodex(): string {
  const localAppData = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
  const binRoot = join(localAppData, 'OpenAI', 'Codex', 'bin');
  if (existsSync(binRoot)) {
    const candidates: Array<{ path: string; mtimeMs: number }> = [];
    try {
      for (const entry of readdirSync(binRoot, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          const candidate = join(binRoot, entry.name, 'codex.exe');
          if (existsSync(candidate)) {
            candidates.push({ path: candidate, mtimeMs: statSync(candidate).mtimeMs });
          }
        } else if (entry.name.toLowerCase() === 'codex.exe') {
          const candidate = join(binRoot, entry.name);
          candidates.push({ path: candidate, mtimeMs: statSync(candidate).mtimeMs });
        }
      }
    } catch {
      // ignore fs errors
    }
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    if (candidates.length > 0) return candidates[0].path;
  }

  const fallbacks = [
    join(localAppData, 'Programs', 'Codex', 'codex.exe'),
    join(homedir(), 'AppData', 'Roaming', 'npm', 'codex.cmd'),
  ];
  for (const fb of fallbacks) {
    if (existsSync(fb)) return fb;
  }
  // A packaged host may redirect LOCALAPPDATA and lack Get-AppxPackage.
  // Accept only the existing Store resource directory with the known publisher.
  if (process.platform === 'win32') {
    for (const dir of (process.env.PATH ?? '').split(delimiter)) {
      if (!isAbsolute(dir)) continue;
      const candidate = join(dir, 'codex.exe');
      if (isStoreCodex(candidate) && existsSync(candidate)) return candidate;
    }
  }
  return '';
}

export function findAgyExe(): string {
  const localAppData = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
  const candidates = [
    join(localAppData, 'agy', 'bin', 'agy.exe'),
    join(homedir(), 'AppData', 'Local', 'agy', 'bin', 'agy.exe'),
    join(homedir(), '.local', 'bin', 'agy.exe'),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return '';
}

export function findDshPaths(): { exePath: string; cliPath: string } {
  const local = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
  const roots = [
    join(local, 'Programs', 'dsharness'),
    join(local, 'Programs', 'DeepSeek Harness'),
    ...(process.env.ProgramFiles ? [join(process.env.ProgramFiles, 'DeepSeek Harness')] : []),
    'D:\\dsharness',
  ];
  for (const r of roots) {
    if (!r) continue;
    const exePath = join(r, 'DeepSeek Harness.exe');
    const cliPath = join(
      r,
      'resources',
      'app.asar',
      'dsh',
      'node_modules',
      '@deepseek-ai',
      'dsh-desktop-host',
      'lib',
      'cli.js',
    );
    if (existsSync(exePath)) {
      return { exePath, cliPath };
    }
  }
  return { exePath: '', cliPath: '' };
}

function stagedOpenCodeCli(roaming: string): string {
  // OpenCode Desktop starts its staged binary, which it does not add to PATH.
  const root = join(roaming, 'ai.opencode.desktop', 'cli');
  const builds: Array<{ path: string; version: number[] }> = [];
  try {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      const match = /^(\d+)\.(\d+)\.(\d+)-(x64|arm64)$/.exec(entry.name);
      if (!entry.isDirectory() || !match || match[4] !== process.arch) continue;
      const path = join(root, entry.name, 'opencode-cli.exe');
      if (existsSync(path)) builds.push({ path, version: match.slice(1, 4).map(Number) });
    }
  } catch {
    return '';
  }
  builds.sort((a, b) => b.version[0] - a.version[0] ||
    b.version[1] - a.version[1] || b.version[2] - a.version[2]);
  return builds[0]?.path ?? '';
}

/** Follow a vendor-managed install on restart while preserving custom executable paths. */
export function managedReplacement(agent: 'codex' | 'opencode', path: string, candidate: string) {
  if (!path || !candidate || process.platform !== 'win32') return path;
  if (agent === 'codex') {
    if (!isManagedCodex(path) || !isManagedCodex(candidate) || !existsSync(candidate)) return path;
    // A local fallback detected before the async Store probe is not proof of an upgrade.
    if (isStoreCodex(path) && existsSync(path) && candidate !== preferred) return path;
    return candidate;
  }
  const root = join(process.env.APPDATA || join(homedir(),'AppData','Roaming'),'ai.opencode.desktop','cli');
  const matches = (value: string) => {
    const prefix = resolve(root).toLowerCase() + '\\';
    const full = resolve(value).toLowerCase();
    if (!full.startsWith(prefix)) return false;
    const tail = full.slice(prefix.length);
    return /^\d+\.\d+\.\d+-(?:x64|arm64)\\opencode-cli\.exe$/i.test(tail);
  };
  return matches(path) && matches(candidate) && existsSync(candidate) ? candidate : path;
}

export function findOpenCodeExe(): string {
  const name = process.platform === 'win32' ? 'opencode.exe' : 'opencode';
  const windowsCandidates: string[] = [];
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
    const roaming = process.env.APPDATA || join(homedir(), 'AppData', 'Roaming');
    const staged = stagedOpenCodeCli(roaming);
    if (staged) return staged;
    const npmRoot = join(roaming, 'npm', 'node_modules');
    const packageName = process.arch === 'arm64' ? 'cli-windows-arm64' : 'cli-windows-x64';
    for (const packageRoot of [npmRoot, join(npmRoot, '@opencode', 'cli', 'node_modules')]) {
      for (const candidate of [packageName, packageName + '-baseline']) {
        windowsCandidates.push(join(packageRoot, '@opencode', candidate, 'bin', name));
      }
    }
    for (const app of ['ai.opencode.desktop', 'OpenCode', '@opencodedesktop', '@opencode-aidesktop']) {
      windowsCandidates.push(join(local, 'Programs', app, 'resources', 'opencode-cli.exe'));
    }
  }
  const dirs = [
    ...(process.env.PATH || '').split(delimiter).map((dir) => dir.replace(/^"|"$/g, '')),
    join(homedir(), '.opencode', 'bin'),
    join(homedir(), '.local', 'bin'),
    join(homedir(), 'scoop', 'shims'),
  ];
  return [...windowsCandidates, ...dirs.filter(isAbsolute).map((dir) => join(dir, name))].find(existsSync) ?? '';
}

export function findClaudeExe(): string {
  const name = process.platform === 'win32' ? 'claude.exe' : 'claude';
  const dirs = [
    join(homedir(), '.local', 'bin'),
    ...(process.env.PATH || '').split(delimiter).map((dir) => dir.replace(/^"|"$/g, '')),
  ];
  if (process.platform === 'win32') {
    const roaming = process.env.APPDATA || join(homedir(), 'AppData', 'Roaming');
    const npm = join(roaming, 'npm', 'node_modules', '@anthropic-ai');
    for (const root of [npm, join(npm, 'claude-code', 'node_modules', '@anthropic-ai')]) {
      const platform = join(root, 'claude-code-win32-' + process.arch);
      dirs.push(platform, join(platform, 'bin'));
    }
  }
  return dirs.filter(isAbsolute).map((dir) => join(dir, name)).find((path) => {
    try { return statSync(path).isFile(); } catch { return false; }
  }) ?? '';
}

export function detectAllBinaries(appRoot: string): DetectedBinaries & { dshPatchPath: string } {
  const dsh = findDshPaths();
  return {
    antiExe: findAgyExe(),
    codexExe: findLatestCodexExe(),
    dshExe: dsh.exePath,
    dshCliPath: dsh.cliPath,
    dshPatchPath: resolve(appRoot, 'config', 'dsh-headless-auth.yml'),
  };
}
