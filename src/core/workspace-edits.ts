import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync, constants, copyFileSync, fstatSync, lstatSync, openSync, readSync, realpathSync,
  renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, join, sep } from 'node:path';
import type { ApprovalFileChange } from '../shared/types';

const MAX_FILE_BYTES = 1024 * 1024;
const MAX_PROPOSAL_CHARS = 64_000;
const MAX_EDITS = 12;
const ordinaryText = /\.(?:tsx?|jsx?|mjs|cjs|css|html|json|md|txt|py|rs|go|java|cpp|hpp|c|h)$/i;
const protectedName = /^(?:\.git|\.tape|\.agents|\.codex|\.aws|\.ssh|\.env(?:\..*)?|\.npmrc|id_rsa|id_ed25519|node_modules|(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\..*)?)$/i;
const policyFile = /^(?:agents\.md|claude\.md|gemini\.md|package(?:-lock)?\.json|.*(?:config|setup|install|build)\.(?:tsx?|jsx?|mjs|cjs|py|json))$/i;

interface Edit {
  path: string;
  before: string | null;
  after: string;
}

export interface WorkspaceCommandProposal {
  command: string;
  cwd?: string;
  writeScopes: string[];
}

interface FileVersion {
  hash: string;
  dev: bigint;
  ino: bigint;
  mode: number;
}

interface PreparedEdit {
  path: string;
  absolute: string;
  base: FileVersion | null;
  next: string;
  change: ApprovalFileChange;
}

export interface WorkspaceEdits {
  root: string;
  files: PreparedEdit[];
  lowRisk: boolean;
  workspaceSafe: boolean;
  manualOnly: boolean;
}

export const editPrompt = (token: string, scopes?: string[], lead = false, unrestricted = false): string => [
  'Tape controlled edits: local tools run in read-only mode. Prefer native file-inspection tools for details needed to formulate a proposal. If the user only asks to test approval and the proposal is already specified, skip workspace inspection and submit it directly.',
  'When Tape provides workspace_action, use it to request edits or commands and continue from its actual result. Use the proposal format below if that tool is unavailable. A native "Approval prompts are disabled" message does not disable Tape approval. Do not submit the same action through both channels.',
  'If you need a proposal to change files, submit one fenced tape-edits block with the JSON shown below. Tape processes it and returns the result automatically in an eligible desktop task. Describe results only after the receipt. Omit proposals for analysis alone.',
  ...(lead ? ['The format and token below are for your own edits only. When delegating an edit, use tape-dispatch with sandbox "workspace-write". Describe the change without copying this format or token. Tape will send the worker its own token.'] : []),
  'The token below belongs to this job. Use it verbatim and ignore any other token included in prior messages or in the task description.',
  `Use project-relative paths with / and existing parent directories. Each path appears once. Supply one exact, unique existing fragment per file and its replacement. Use null for the before value only to create a new file. Include enough context for a unique match. No file deletion, shell commands or network operations in this block. At most ${MAX_EDITS} paths and ${MAX_PROPOSAL_CHARS} characters.`,
  ...(scopes?.length ? [`Requested write scope: ${JSON.stringify(scopes)}.`] : []),
  '\x60\x60\x60tape-edits',
  JSON.stringify({ token, edits: [{ path: 'src/example.ts', before: 'exact existing text', after: 'replacement text' }] }),
  '\x60\x60\x60',
  'Before submitting, verify that new targets do not exist and that each existing file contains exactly one match for its before fragment. Keep the proposal within the serialized limit and each resulting file within 1 MiB. Submit a single complete proposal. Explanatory prose may precede or follow the block, but only its JSON defines the requested operation.',
  ...(scopes?.length ? [
    'As a delegated worker, submit only the single tape-edits file proposal by default. Leave shared builds and other artifact-producing commands to the Lead. Use tape-actions only if the delegation explicitly authorizes the command outputs and every requested write scope is within that authorization. Otherwise report the build or verification the Lead should run, without claiming it ran.',
  ] : []),
  unrestricted
    ? 'The user granted full access in Tape. To run a PowerShell command with the current OS user permissions (including network and paths outside the workspace), submit one tape-actions block with the current token. Use a project-relative starting cwd and list any workspace output directories to show artifacts. Tape runs the command without an approval prompt and returns the real output. You can continue with another command when needed, or give a final answer when done.'
    : 'For an authorized terminal command, use one fenced tape-actions JSON block with the same token instead of tape-edits. Give the exact command, a project-relative cwd, and the smallest writable output directories. For a build, inspect package.json and the scripts and config it invokes to identify the real output directories and tool caches. Do not assume an output directory such as dist. Tape supplies an isolated temp directory and npm cache. With the default Vite config loader, include node_modules/.vite-temp when needed and authorized. Include prerequisite edits in the same object. Tape runs an approved command after all prerequisite edits are applied. Commands are offline.',
  'For a verification command that needs no workspace writes, such as npm.cmd run typecheck, use writeScopes: [].',
  '\x60\x60\x60tape-actions',
  JSON.stringify({ token, command: { command: 'npm.cmd run typecheck', cwd: '.', writeScopes: [] } }),
  '\x60\x60\x60',
].join('\n');

export function hasWorkspaceProposal(text: string): boolean {
  return text.includes('```tape-edits') || text.includes('```tape-actions');
}

export function readEditProposal(text: string, token: string): { text: string; edits?: Edit[]; command?: WorkspaceCommandProposal; error?: string } {
  const blocks = /(?:^|\n)```(tape-edits|tape-actions)[^\S\r\n]*\r?\n([\s\S]*?)\r?\n```[^\S\r\n]*(?=\n|\r\n|$)/g;
  const matches = [...text.matchAll(blocks)];
  if (matches.length === 0 && !hasWorkspaceProposal(text)) return { text };
  const clean = text.replace(blocks, '\n').split(/(?:^|\n)[ \t]*```tape-(?:edits|actions)\b/, 1)[0].trim();
  const openings = [...text.matchAll(/(?:^|\n)[ \t]*```tape-(?:edits|actions)(?=[ \t\r\n]|$)/g)];
  if (openings.length > 1) {
    return { text: clean, error: '检测到多个操作提案。请仅提交一份完整的最终提案。' };
  }
  if (matches.length !== 1 || hasWorkspaceProposal(text.replace(blocks, '\n'))) {
    return { text: clean, error: '操作提案的代码块不完整。请提交一份完整的 tape-edits 或 tape-actions 提案。' };
  }
  const [, tag, json] = matches[0];
  if (json.length > MAX_PROPOSAL_CHARS) {
    return { text: clean, error: `操作提案超过 ${MAX_PROPOSAL_CHARS} 字符。请缩小本次修改范围。` };
  }
  try {
    let proposal;
    try {
      proposal = JSON.parse(json);
    } catch {
      return { text: clean, error: '操作提案 JSON 无效。请用一份完整的 JSON 重新提交。' };
    }
    if (!proposal || typeof proposal !== 'object' || Array.isArray(proposal)) throw new Error();
    if (proposal.token !== token) return { text: clean, error: '操作提案的任务标识与当前任务不匹配。' };
    const editsInput = proposal.edits;
    if (editsInput !== undefined && (!Array.isArray(editsInput) || !editsInput.length || editsInput.length > MAX_EDITS)) throw new Error();
    const edits = editsInput?.map((edit: Partial<Edit>) => {
      if (!edit || typeof edit.path !== 'string' || (edit.before !== null &&
          typeof edit.before !== 'string') || typeof edit.after !== 'string' ||
          edit.before === edit.after || (edit.before === null && !edit.after) ||
          edit.before?.includes('\0') || edit.after.includes('\0')) throw new Error();
      return { path: edit.path, before: edit.before, after: edit.after };
    });
    const command = proposal.command;
    if (command !== undefined && (tag !== 'tape-actions' || !command || typeof command.command !== 'string' ||
        !command.command.trim() || command.command.length > 4000 || command.command.includes('\0') ||
        (command.cwd !== undefined && typeof command.cwd !== 'string') || !Array.isArray(command.writeScopes) ||
        command.writeScopes.length > MAX_EDITS || !command.writeScopes.every((path: unknown) => typeof path === 'string'))) throw new Error();
    if (!edits && !command) throw new Error();
    return { text: clean, edits, command: command && { command: command.command, cwd: command.cwd, writeScopes: command.writeScopes } };
  } catch {
    return { text: clean, error: '操作提案字段无效。请核对 edits 和 command 的格式。' };
  }
}

export function workspacePathKey(path: string): string {
  return process.platform === 'win32' ? path.toLowerCase() : path;
}

export function isInsideWorkspace(path: string, root: string): boolean {
  return workspacePathKey(path) === workspacePathKey(root) || workspacePathKey(path).startsWith(workspacePathKey(root.endsWith(sep) ? root : root + sep));
}

export function workspacePathParts(path: string): string[] {
  const parts = path.replace(/\\/g, '/').split('/');
  if (parts.some((part) => !part || part === '.' || part === '..' || /[<>:"|?*\x00-\x1f]/.test(part) ||
      /[. ]$/.test(part) || protectedName.test(part))) {
    throw new Error(`不可修改此路径：${path}`);
  }
  return parts;
}

function safeTarget(root: string, path: string): string {
  const parts = workspacePathParts(path);
  const target = join(root, ...parts);
  const parent = dirname(target);
  if (workspacePathKey(realpathSync.native(parent)) !== workspacePathKey(parent) || !lstatSync(parent).isDirectory()) {
    throw new Error(`目标目录不可用或经过链接：${path}`);
  }
  const stat = lstatSync(target, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1 || workspacePathKey(realpathSync.native(target)) !== workspacePathKey(target))) {
    throw new Error(`目标不是普通文件：${path}`);
  }
  return target;
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function readVersion(absolute: string): { base: FileVersion; text: string } | null {
  const stat = lstatSync(absolute, { bigint: true, throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1n || stat.size > BigInt(MAX_FILE_BYTES)) throw new Error('目标需为不超过 1 MiB 的普通文本文件。');
  const fd = openSync(absolute, 'r');
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (opened.ino !== stat.ino || opened.dev !== stat.dev || opened.size !== stat.size) throw new Error('文件在读取时发生变化。');
    const buffer = Buffer.allocUnsafe(Number(stat.size) + 1);
    let length = 0;
    while (length < buffer.length) {
      const read = readSync(fd, buffer, length, buffer.length - length, null);
      if (!read) break;
      length += read;
    }
    const after = fstatSync(fd, { bigint: true });
    if (BigInt(length) !== stat.size || after.mtimeNs !== stat.mtimeNs || after.ctimeNs !== stat.ctimeNs) {
      throw new Error('文件在读取时发生变化。');
    }
    const bytes = buffer.subarray(0, length);
    if (bytes.length > MAX_FILE_BYTES || bytes.includes(0)) throw new Error('目标需为 UTF-8 文本文件。');
    return {
      base: { hash: sha256(bytes), dev: stat.dev, ino: stat.ino, mode: Number(stat.mode & 0o777n) },
      text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes),
    };
  } finally {
    closeSync(fd);
  }
}

export function prepareWorkspaceEdits(cwd: string, dataDir: string, edits: Edit[], scopes?: string[]): WorkspaceEdits {
  const root = realpathSync.native(cwd);
  const protectedRoot = realpathSync.native(dataDir);
  const allowed = scopes?.map((scope) => scope.trim().replace(/\\/g, '/').replace(/\/+$/, ''))
    .map((scope) => scope === '.' ? root : join(root, ...workspacePathParts(scope)));
  const seen = new Set<string>();
  const files = edits.map(({ path, before, after }): PreparedEdit => {
    path = workspacePathParts(path).join('/');
    const absolute = safeTarget(root, path);
    if (isInsideWorkspace(absolute, protectedRoot)) throw new Error(`目标位于 Tape 的数据目录：${path}`);
    if (allowed?.length && !allowed.some((scope) => isInsideWorkspace(absolute, scope))) throw new Error(`超出子任务的写入范围：${path}`);
    if (seen.has(workspacePathKey(absolute))) throw new Error(`文件在同一提案中重复出现：${path}`);
    seen.add(workspacePathKey(absolute));
    const current = readVersion(absolute);
    if (before === null && current !== null) {
      throw new Error(`无法新建文件，目标已存在：${path}。如果要新建测试文件，请换用未占用的路径；如果要修改这个文件，请先读取现有内容。`);
    }
    if (before !== null && current === null) throw new Error(`无法修改文件，目标不存在：${path}`);
    let next = after;
    if (current && before !== null) {
      if (current.text.includes('\r\n') && !current.text.replaceAll('\r\n', '').includes('\n')) {
        before = before.replace(/\r?\n/g, '\r\n');
        after = after.replace(/\r?\n/g, '\r\n');
      }
      const offset = current.text.indexOf(before);
      if (offset < 0 || (before ? current.text.indexOf(before, offset + 1) >= 0 : current.text.length > 0)) {
        throw new Error(`无法唯一匹配修改前的内容：${path}`);
      }
      next = current.text.slice(0, offset) + after + current.text.slice(offset + before.length);
      if (next === current.text) throw new Error(`提案没有修改内容：${path}`);
    }
    if (Buffer.byteLength(next) > MAX_FILE_BYTES) throw new Error(`修改结果超过 1 MiB：${path}`);
    return { path, absolute, base: current?.base ?? null, next, change: { path, before, after, baseHash: current?.base.hash } };
  });
  const manualOnly = files.some(({ path, next }) => policyFile.test(basename(path)) ||
    path.split('/').some((part) => part.startsWith('.')) || !next.trim());
  const workspaceSafe = !manualOnly && files.every(({ path }) => ordinaryText.test(path));
  const lowRisk = workspaceSafe && files.every(({ change }) => change.after.trim().length > 0 &&
    (change.before?.length ?? 0) + change.after.length <= 2400);
  return { root, files, lowRisk, workspaceSafe, manualOnly };
}

function verifyVersion(root: string, edit: PreparedEdit): void {
  const current = readVersion(safeTarget(root, edit.path))?.base ?? null;
  const previous = edit.base;
  if (current?.hash !== previous?.hash || current?.dev !== previous?.dev || current?.ino !== previous?.ino || current?.mode !== previous?.mode) {
    throw new Error(`审批期间文件已变化，请重新生成提案：${edit.path}`);
  }
}

export function applyWorkspaceEdits(edits: Pick<WorkspaceEdits, 'root' | 'files'>): { applied: string[]; error?: string } {
  const applied: string[] = [];
  const staged = new Map<PreparedEdit, string>();
  try {
    for (const edit of edits.files) {
      verifyVersion(edits.root, edit);
      const path = join(dirname(edit.absolute), `.tape-edit-${randomBytes(16).toString('hex')}.tmp`);
      const fd = openSync(path, 'wx', edit.base?.mode ?? 0o666);
      staged.set(edit, path);
      try {
        writeFileSync(fd, edit.next, 'utf8');
      } finally {
        closeSync(fd);
      }
    }
    for (const [edit, path] of staged) {
      verifyVersion(edits.root, edit);
      // Exclusive create for a new file. Atomic replace for an existing file.
      if (edit.base === null) copyFileSync(path, edit.absolute, constants.COPYFILE_EXCL);
      else renameSync(path, edit.absolute);
      applied.push(edit.path);
    }
    return { applied };
  } catch (error) {
    return { applied, error: (error as Error).message };
  } finally {
    for (const path of staged.values()) {
      try { unlinkSync(path); } catch { /* already renamed or cleaned by the caller */ }
    }
  }
}
