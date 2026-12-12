import { lstatSync, opendirSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { checkWorkspacePath, testPathArgument } from './workspace-files';
import { isInsideWorkspace, workspacePathKey } from './workspace-edits';
import { redactText } from './log';

type FileStatus = { path: string; exists: boolean };
type ReadPlan = { paths: string[]; count?: boolean; limit?: number; manifest?: boolean };
export type WorkspaceFacts = Partial<FileStatus> & {
  directory?: string; paths?: FileStatus[]; entries?: string[]; count?: number; truncated?: boolean;
  packageName?: string | null; file?: FileStatus;
};

/** Recognize a bounded set of questions about the workspace. Never execute the input.
 * Parse the whole request before inspecting the filesystem. Unsupported syntax
 * returns no receipt, so a partial answer cannot be mistaken for running a script.
 */
function planRead(command: string, cwd: string): ReadPlan | undefined {
  if (!command || command.length > 4000 || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(command)) return;
  const parts = command.trim().replace(/;$/, '').split(/;|\r?\n/);
  if (parts.length > 8) return;
  const plan: ReadPlan = { paths: [] };
  for (const part of parts) {
    const text = part.trim();
    const path = testPathArgument(text);
    if (path) { plan.paths.push(path); continue; }
    if (!plan.manifest && /^Select-String\s+-Path\s+package\.json\s+-Pattern\s+'"?name"?'\s*\|\s*Select-Object\s+-First\s+1$/i.test(text)) {
      plan.manifest = true;
      continue;
    }
    const count = /^\(\s*(Get-ChildItem\b[^|()]*?)(?:\s*\|\s*Measure-Object)?\s*\)\.Count$/i.exec(text);
    const listing = (count?.[1] ?? text).trim();
    const local = /^Get-ChildItem(?:\s+-Force)?(?:\s+-Name(?:\s*\|\s*Select-Object\s+-First\s+([1-9]\d?))?)?$/i.exec(listing);
    const at = /^Get-ChildItem\s+(?:(?:-LiteralPath|-Path)\s+)?(?:"([^"$\x60]+)"|'([^']+)'|((?!-)[^\s|;&<>()\x60$'"]+))\s+-Name(?:\s*\|\s*Select-Object\s+-First\s+([1-9]\d?))?$/i.exec(listing);
    if (!local && (!at || workspacePathKey(resolve(cwd, at[1] ?? at[2] ?? at[3])) !== workspacePathKey(cwd))) return;
    if (count) {
      if (plan.count || /\s-Force\b/i.test(listing)) return;
      plan.count = true;
    } else {
      if (plan.limit) return;
      plan.limit = Math.min(40, Number(local?.[1] ?? at?.[4] ?? 40));
    }
  }
  return plan;
}

function readDirectory(cwd: string, plan: ReadPlan, protectedDirectory?: string): WorkspaceFacts {
  const entries: string[] = [];
  const protectedRoot = protectedDirectory && realpathSync.native(protectedDirectory);
  const physical = realpathSync.native(cwd);
  let scanned = 0, visible = 0;
  const dir = opendirSync(cwd);
  try {
    // One snapshot for both outputs. Never report a lower bound as an exact count.
    for (;;) {
      const entry = dir.readSync();
      if (!entry) break;
      if (++scanned > 512) break;
      if (entry.name.startsWith('.') || (!entry.isFile() && !entry.isDirectory())) continue;
      if (protectedRoot && isInsideWorkspace(join(physical, entry.name), protectedRoot)) continue;
      visible++;
      if (plan.limit && entries.length < plan.limit) entries.push(redactText(entry.name));
      if (!plan.count && visible > (plan.limit ?? 0)) break;
    }
  } finally { dir.closeSync(); }
  return {
    ...(plan.limit ? { entries } : {}),
    ...(plan.count && scanned <= 512 ? { count: visible } : {}),
    ...(scanned > 512 || (plan.limit && visible > plan.limit) ? { truncated: true } : {}),
  };
}

export function workspaceReadFacts(command: string, workspace: string, directory = '.', protectedDirectory?: string): WorkspaceFacts | undefined {
  const cwd = resolve(workspace, directory);
  const plan = planRead(command, cwd);
  if (!plan || !checkWorkspacePath(workspace, '.', protectedDirectory, directory)?.exists) return;
  try {
    if (!lstatSync(cwd).isDirectory() && workspacePathKey(cwd) !== workspacePathKey(resolve(workspace))) return;
    const paths: FileStatus[] = [];
    for (const path of plan.paths) {
      const checked = checkWorkspacePath(workspace, path, protectedDirectory, directory);
      if (!checked) return;
      paths.push({ path: redactText(checked.path), exists: checked.exists });
    }
    const facts: WorkspaceFacts = plan.count || plan.limit ? readDirectory(cwd, plan, protectedDirectory) : {};
    if (plan.manifest) {
      const file = join(cwd, 'package.json');
      if (!checkWorkspacePath(workspace, 'package.json', protectedDirectory, directory)?.exists) return;
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 256 * 1024) return;
      const name = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')).name;
      facts.packageName = typeof name === 'string' ? redactText(name.slice(0,240)) : null;
    }
    if (paths.length === 1) return plan.manifest ? { ...facts, file: paths[0] } : { ...paths[0], ...facts };
    return paths.length ? { ...facts, paths } : facts;
  } catch { return; }
}
export function describeWorkspaceRead(result: WorkspaceFacts): string {
  return [
    result.path && (result.path + (result.exists ? ' 已存在。' : ' 不存在。')),
    ...[...(result.paths ?? []), ...(result.file ? [result.file] : [])].map(p => p.path + (p.exists ? ' 已存在。' : ' 不存在。')),
    result.directory && `目录 ${result.directory}。`,
    result.count !== undefined && `可见目录项共 ${result.count} 个。`,
    result.entries && result.count !== result.entries.length && `已读取 ${result.entries.length} 个目录项。`,
    result.entries?.length && `名称示例 ${JSON.stringify(result.entries.slice(0, 5)).slice(0, 240)}。`,
    'packageName' in result && '已检查项目名称。',
    result.truncated && '只展示部分结果。',
  ].filter(Boolean).join('').slice(0, 800);
}

/** Data only. Never accept a command, edit or second option on the read channel. */
export function readWorkspaceOption(args: Record<string, unknown>, workspace: string, protectedDirectory: string) {
  if (Object.keys(args).length !== 1) return;
  const operation = Object.hasOwn(args, 'checkPath') ? 'checkPath' : Object.hasOwn(args, 'listDirectory') ? 'listDirectory' : undefined;
  if (!operation) return;
  const path = args[operation];
  if (typeof path !== 'string') return;
  const checked = checkWorkspacePath(workspace, path, protectedDirectory);
  if (!checked) return;
  if (operation === 'checkPath') return { path: redactText(checked.path), exists: checked.exists };
  if (!checked.exists) return;
  const listing = workspaceReadFacts('Get-ChildItem -Name; (Get-ChildItem -Name).Count', workspace, checked.path, protectedDirectory);
  return listing && { directory: redactText(checked.path), ...listing };
}
