import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { shellDiagnostic } from './shell-diagnostics';
import { StringDecoder } from 'node:string_decoder';
import type { ApprovalCommand } from '../shared/types';
import { engineProfilePath } from './engine-profile';
import { killProcessTree } from './runner';
import { isInsideWorkspace, workspacePathKey, workspacePathParts, type WorkspaceCommandProposal } from './workspace-edits';

const MAX_OUTPUT_CHARS = 12_000;
const OUTPUT_START_CHARS = 2_000;
const OUTPUT_GAP = '\n\n（中间日志已省略）\n\n';
const MAX_RUNTIME_MS = 10 * 60_000;
const WORKSPACE_READ_ONLY = ['.git', '.agents'];
const PRIVATE_NAMES = ['.codex', '.aws', '.ssh', '.tape', '.env', '.env.*', '.npmrc', 'id_rsa', 'id_ed25519'];
const WORKSPACE_PRIVATE = [
  ...PRIVATE_NAMES.flatMap((name) => [name, `**/${name}`]),
  '*/**/.git', '*/**/.agents',
];
const ROUTINE_OUTPUTS: Readonly<Record<string, readonly string[]>> = {
  'npm.cmd run build': ['dist-electron', 'dist-renderer', 'node_modules/.vite-temp'],
  'npm.cmd run build:electron': ['dist-electron'],
  'npm.cmd run build:renderer': ['dist-renderer', 'node_modules/.vite-temp'],
  'npm.cmd run typecheck': [],
  'npm.cmd test': ['dist-electron'],
  'npm.cmd run test:all': [],
  'npm.cmd run verify': ['dist-electron', 'dist-renderer', 'node_modules/.vite-temp'],
};
const PROCESS_ENV_KEYS = new Set([
  'ALLUSERSPROFILE', 'APPDATA', 'COMSPEC', 'HOMEDRIVE', 'HOMEPATH', 'LOCALAPPDATA',
  'NUMBER_OF_PROCESSORS', 'OS', 'PATH', 'PATHEXT', 'PROCESSOR_ARCHITECTURE', 'PROGRAMDATA',
  'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'SYSTEMDRIVE', 'SYSTEMROOT', 'USERDOMAIN',
  'USERNAME', 'USERPROFILE', 'WINDIR',
]);

interface CommandPlan {
  workspace: string;
  requested: WorkspaceCommandProposal;
  workerScopes?: string[];
  codex: string;
  shell: string;
  unrestricted: boolean;
  workspaceWritable: boolean;
  approval: ApprovalCommand;
}

export interface CommandResult {
  status: 'applied' | 'failed' | 'canceled';
  exitCode?: number;
  output: string;
  stdout?: string;
  stderr?: string;
  error?: string;
}

function normalizeRelativeDirectory(path: string): string {
  const normalized = path.replace(/\\/g, '/').replace(/\/+$/, '');
  return normalized === '.' ? normalized : workspacePathParts(normalized.replace(/^\.\//, '')).join('/');
}

function normalizeWriteScope(path: string): string {
  // Vite's default config loader writes its bundled config here.
  const normalized = path.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  return normalized === 'node_modules/.vite-temp' ? normalized : normalizeRelativeDirectory(normalized);
}

function verifyDirectory(path: string, missingOkay = false): void {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat && missingOkay) {
    verifyDirectory(dirname(path));
    return;
  }
  if (!stat?.isDirectory() || stat.isSymbolicLink() || workspacePathKey(realpathSync.native(path)) !== workspacePathKey(path)) {
    throw new Error(`目录不存在、不是普通目录或经过链接：${path}`);
  }
}

function routineFingerprint(root: string, command: ApprovalCommand, approvedManifest?: string): string | undefined {
  const outputs = Object.hasOwn(ROUTINE_OUTPUTS, command.command) ? ROUTINE_OUTPUTS[command.command] : undefined;
  if (!outputs || command.cwd !== root || !command.writeScopes.every((scope) => outputs.includes(scope))) return;
  const path = join(root, 'package.json');
  const stats = lstatSync(path, { throwIfNoEntry: false });
  if (approvedManifest === undefined && (!stats?.isFile() || stats.isSymbolicLink() || stats.size > 256 * 1024)) return;
  try {
    const manifest = (approvedManifest ?? readFileSync(path, 'utf8')).replace(/^\uFEFF/, '');
    const name = command.command.replace(/^npm\.cmd (?:run )?/, '');
    const script = JSON.parse(manifest)?.scripts?.[name];
    if (typeof script !== 'string' || !script.trim()) return;
    return createHash('sha256').update('workspace-only-v1\n').update(manifest).digest('hex');
  } catch { return; }
}

export function prepareWorkspaceCommand(
  workspace: string, dataDir: string, codex: string, requested: WorkspaceCommandProposal, workerScopes?: string[],
  approvedManifest?: string, unrestricted = false, allowWorkspaceWrites = false,
): CommandPlan {
  if (process.platform !== 'win32') throw new Error('当前的命令执行器需要 Windows。');
  if (!unrestricted && (!isAbsolute(codex) || !/\.exe$/i.test(codex) || !lstatSync(codex, { throwIfNoEntry: false })?.isFile())) {
    throw new Error('请在 Tape 设置中指定支持 Windows MXC 的 Codex CLI 可执行文件。');
  }
  const root = realpathSync.native(workspace);
  const protectedRoot = realpathSync.native(dataDir);
  const cwd = resolve(root, normalizeRelativeDirectory(requested.cwd ?? '.'));
  verifyDirectory(cwd);
  const taskScopes = workerScopes?.map((path) => resolve(root, normalizeRelativeDirectory(path.replace(/[\\/]+$/, ''))));
  const writeScopes = [...new Map(requested.writeScopes.map(normalizeWriteScope).map((path) => [workspacePathKey(path), path])).values()];
  for (const scope of writeScopes) {
    const path = resolve(root, scope);
    if (isInsideWorkspace(path, protectedRoot) || isInsideWorkspace(protectedRoot, path)) {
      throw new Error(`命令写入范围与 Tape 数据目录重叠：${scope}`);
    }
    if (taskScopes?.length && !taskScopes.some((allowed) => isInsideWorkspace(path, allowed))) {
      throw new Error(`命令写入范围超出子任务授权：${scope}`);
    }
    verifyDirectory(path, true);
  }

  const classic = join(process.env.SystemRoot ?? 'C:/Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const powerShell = join(process.env.ProgramFiles ?? 'C:/Program Files', 'PowerShell/7/pwsh.exe');
  const modern = existsSync(powerShell);
  const shell = modern ? powerShell : classic;
  if (!existsSync(shell)) throw new Error('找不到 PowerShell。');
  const approval: ApprovalCommand = { command: requested.command, cwd, shell: modern ? 'PowerShell 7' : 'Windows PowerShell', writeScopes };
  const fingerprint = routineFingerprint(root, approval, approvedManifest);
  if (fingerprint) approval.recipeFingerprint = fingerprint;
  const workspaceWritable = allowWorkspaceWrites && Boolean(fingerprint) && requested.command !== 'npm.cmd run typecheck' &&
    !workerScopes?.length && !isInsideWorkspace(protectedRoot, root) && !isInsideWorkspace(root, protectedRoot);
  if (workspaceWritable) approval.workspaceWritable = true;
  return { workspace: root, requested, workerScopes, codex, shell, approval, unrestricted, workspaceWritable };
}

function shellArgs(plan: CommandPlan): string[] {
  const cwd = plan.approval.cwd.replaceAll("'", "''");
  const script = `$ErrorActionPreference = 'Stop'\n$ProgressPreference = 'SilentlyContinue'\nif ($ExecutionContext.SessionState.LanguageMode -eq 'FullLanguage') { [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); $OutputEncoding = [Console]::OutputEncoding }\nSet-Location -LiteralPath '${cwd}'\n${plan.approval.command}\n` +
    `if (!$?) { if ($LASTEXITCODE) { exit $LASTEXITCODE }; exit 1 }\n` +
    `if ($LASTEXITCODE) { exit $LASTEXITCODE }`;
  return ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];
}

function sandboxArgs(plan: CommandPlan, scratch: string): string[] {
  const name = `tape_${randomUUID().replaceAll('-', '')}`;
  const writeScopes = Object.fromEntries(plan.approval.writeScopes.map((path) => [path, 'write']));
  const protectedScopes = Object.fromEntries(WORKSPACE_READ_ONLY.map((path) => [path, 'read']));
  const privateScopes = Object.fromEntries(WORKSPACE_PRIVATE.map((path) => [path, 'deny']));
  const permissions = { ':root': 'deny', ':minimal': 'read', ':workspace_roots': {
    '.': plan.workspaceWritable ? 'write' : 'read', ...writeScopes, ...protectedScopes, ...privateScopes,
  }, [scratch]: 'write', glob_scan_max_depth: 8 };
  const toml = (entries: typeof permissions[':workspace_roots'] | typeof permissions): string => `{${Object.entries(entries)
    .map(([path, value]) => `${JSON.stringify(path)}=${typeof value === 'object' ? toml(value) : JSON.stringify(value)}`).join(',')}}`;
  return [
    '-c', 'windows.sandbox=mxc', 'sandbox', '--include-managed-config', '--permission-profile', name,
    '-c', `permissions.${name}={filesystem=${toml(permissions)},network={enabled=false}}`,
    '-C', plan.workspace, '--', plan.shell, ...shellArgs(plan),
  ];
}

export async function probeWorkspaceCommand(workspace: string, dataDir: string, findCodex: () => string) {
  if (process.platform !== 'win32') return { status: 'blocked', reason: 'platform' } as const;
  const marker = `tape-probe-${randomUUID()}`;
  let plan: CommandPlan;
  try {
    plan = prepareWorkspaceCommand(workspace, dataDir, findCodex(), {
      command: `Write-Output '${marker}'`, cwd: '.', writeScopes: [],
    });
  } catch (cause) {
    return { status: 'blocked', reason: 'setup', detail: String(cause instanceof Error ? cause.message : cause) } as const;
  }
  try {
    const result = await executeWorkspaceCommand(plan, dataDir, AbortSignal.timeout(8_000));
    if (result.status === 'applied' && result.output.split(/\r?\n/).includes(marker)) {
      return { status: 'ready', shell: plan.approval.shell } as const;
    }
    return {
      status: 'unverified', reason: result.status === 'canceled' ? 'timeout' : 'probe',
      detail: result.error || result.output || undefined,
    } as const;
  } catch (cause) {
    return { status: 'unverified', reason: 'probe', detail: String(cause instanceof Error ? cause.message : cause) } as const;
  }
}

export async function executeWorkspaceCommand(
  plan: CommandPlan, dataDir: string, signal: AbortSignal, onOutput?: (tail: string) => void,
): Promise<CommandResult> {
  if (signal.aborted) return { status: 'canceled', output: '' };
  // Re-resolve the command and directories from the approved plan before starting it.
  const checked = prepareWorkspaceCommand(plan.workspace, dataDir, plan.codex, plan.requested, plan.workerScopes, undefined,
    plan.unrestricted, plan.workspaceWritable);
  if (JSON.stringify(checked.approval) !== JSON.stringify(plan.approval) || checked.workspace !== plan.workspace ||
    checked.shell !== plan.shell || checked.workspaceWritable !== plan.workspaceWritable) {
    throw new Error('命令目录或执行环境在审核后发生变化。');
  }
  const scratch = mkdtempSync(join(realpathSync.native(dataDir), 'command-'));
  try {
    for (const scope of plan.approval.writeScopes) {
      const directory = resolve(plan.workspace, scope);
      if (!existsSync(directory)) mkdirSync(directory);
      verifyDirectory(directory);
    }
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => PROCESS_ENV_KEYS.has(key.toUpperCase())));
    const codexHome = engineProfilePath(dataDir, 'codex');
    mkdirSync(codexHome, { recursive: true });
    Object.assign(env, {
      CODEX_HOME: codexHome, TEMP: scratch, TMP: scratch, npm_config_cache: join(scratch, 'npm-cache'),
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(scratch, 'gitconfig'), GIT_OPTIONAL_LOCKS: '0',
    });

    return await new Promise<CommandResult>((settle) => {
      const child = spawn(plan.unrestricted ? plan.shell : plan.codex,
        plan.unrestricted ? shellArgs(plan) : sandboxArgs(plan, scratch), {
        cwd: plan.workspace, env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      });
      const stdout = new StringDecoder('utf8');
      const stderr = new StringDecoder('utf8');
      const channels = { stdout: '', stderr: '' };
      let output = '';
      let outputStart = '';
      let truncated = false;
      let stopping = false;
      let timedOut = false;
      let lastOutput = 0;
      const append = (text: string, channel: 'stdout' | 'stderr') => {
        channels[channel] = (channels[channel] + text).slice(-MAX_OUTPUT_CHARS);
        output += text;
        if (truncated || output.length > MAX_OUTPUT_CHARS) {
          if (!truncated) outputStart = output.slice(0, OUTPUT_START_CHARS);
          output = output.slice(-(MAX_OUTPUT_CHARS - OUTPUT_START_CHARS - OUTPUT_GAP.length));
          truncated = true;
        }
        if (text && Date.now() - lastOutput >= 500) {
          lastOutput = Date.now();
          try { onOutput?.(output.slice(-1200)); } catch { /* UI observers cannot interrupt command execution. */ }
        }
      };
      child.stdout?.on('data', (chunk: Buffer) => append(stdout.write(chunk), 'stdout'));
      child.stderr?.on('data', (chunk: Buffer) => append(stderr.write(chunk), 'stderr'));
      const stop = () => {
        if (stopping) return;
        stopping = true;
        killProcessTree(child.pid, child);
      };
      const timer = setTimeout(() => { timedOut = true; stop(); }, MAX_RUNTIME_MS);
      signal.addEventListener('abort', stop, { once: true });
      if (signal.aborted) stop();
      let spawnError: string | undefined;
      child.once('error', (error) => { spawnError = error.message; });
      child.once('close', (code) => {
        signal.removeEventListener('abort', stop);
        clearTimeout(timer);
        append(stdout.end(), 'stdout');
        append(stderr.end(), 'stderr');
        const status = signal.aborted ? 'canceled' : !timedOut && !spawnError && code === 0 ? 'applied' : 'failed';
        settle({
          status, exitCode: code ?? undefined,
          error: spawnError ?? (timedOut ? '命令超过 10 分钟执行时限。' : code && status === 'failed' ? [`退出码 ${code}`, shellDiagnostic(outputStart + output)].filter(Boolean).join(' · ') : undefined),
          output: truncated ? outputStart.trimEnd() + OUTPUT_GAP + output.trimStart() : output.trim(),
          stdout: channels.stdout.trim(), stderr: channels.stderr.trim(),
        });
      });
    });
  } finally {
    try { rmSync(scratch, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* a locked temp file must not change the command result */ }
  }
}
