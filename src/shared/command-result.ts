import type { ChatMessage } from './types';

type CommandReceipt = NonNullable<ChatMessage['workspaceCommand']>;

/** Report facts that can be established from the command receipt. */
export function commandResultFacts(receipt: CommandReceipt, english = false): string | undefined {
  const { command, output, status } = receipt;
  if (status === 'canceled') return english
    ? 'The command was canceled or not approved. Completion could not be confirmed.'
    : '命令已取消或未获批准，本轮没有确认执行结果。';
  const text = output.replace(/\r/g, '').replace(/\x1b\[[0-9;]*m/g, '');
  const t = (zh: string, en: string) => english ? en : zh;
  const facts: string[] = [];
  const fullVerification = /^npm(?:\.cmd)?\s+run\s+verify\s*$/i.test(command) &&
    /^> npm run typecheck && npm run build && npm run test:all$/m.test(text) &&
    /^> npm run build:electron && npm run build:renderer$/m.test(text) &&
    /^(?:ℹ|#)\s+tests\s+\d+$/m.test(text);
  const typecheck = /(?:^|\n)> tsc(?:\.cmd)?\s+--noEmit\s*$/mi.test(text) ||
    /^(?:npx\s+)?tsc(?:\.cmd)?\s+--noEmit\s*$/i.test(command);
  const tsErrors = [...text.matchAll(/\berror TS\d+:\s*([^\n]+)/g)];
  if (typecheck && status === 'applied') facts.push(t(
    fullVerification ? 'TypeScript 类型检查通过。' : 'TypeScript 类型检查通过，未报告类型错误。该检查不生成构建产物。',
    fullVerification ? 'TypeScript type checking passed.' : 'TypeScript type checking passed with no reported type errors. This check emits no build artifacts.',
  ));
  if (typecheck && tsErrors.length) facts.push(t(
    `TypeScript 类型检查失败。首条诊断为 ${tsErrors[0][1].slice(0, 220)}`,
    `TypeScript type checking failed. The first diagnostic was ${tsErrors[0][1].slice(0, 220)}`,
  ));

  if (/^Built Electron main, preload, core, and IPC router bundles/m.test(text)) facts.push(t(
    'Electron 主进程、预加载、Core 和 IPC 四项构建已完成。',
    'The Electron main, preload, core, and IPC router bundles were built.',
  ));
  if (/vite v[^\n]+building for production/i.test(text) && (/built in .*s\s*$/m.test(text) || fullVerification)) facts.push(t(
    '桌面渲染端已完成生产构建。',
    'The desktop renderer production build completed.',
  ));
  if (/\bnpm(?:\.cmd)?\s+(?:run\s+)?(?:test(?::\w+)?|verify)\b|\bnode(?:\.exe)?\s+--test\b/i.test(command)) {
    const counts = Object.fromEntries([...text.matchAll(/^(?:ℹ|#)\s+(tests|pass|fail|skipped)\s+(\d+)\s*$/gm)]
      .map(([, key, count]) => [key, Number(count)]));
    if (counts.tests !== undefined && counts.pass !== undefined && counts.fail !== undefined) {
      const skipped = counts.skipped ?? 0;
      facts.push(t(
        `测试共 ${counts.tests} 项，${counts.pass} 项通过，${counts.fail} 项失败，${skipped} 项跳过。`,
        `Tests: ${counts.tests} total, ${counts.pass} passed, ${counts.fail} failed, ${skipped} skipped.`,
      ));
    }
  }
  if (status === 'applied' && /^git status --(?:short|porcelain)$/i.test(command)) {
    const changes = text.trim().split('\n').filter((line) => /^[ MADRCU?!]{2} /.test(line));
    if (changes.length) facts.push(t(
      `Git 状态列出了 ${changes.length} 条变动记录。`,
      `Git status listed ${changes.length} changed entries.`,
    ));
    else if (!text.trim()) facts.push(t('Git 未报告工作区变动。', 'Git reported a clean working tree.'));
  }
  return facts.length ? facts.join(' ') : undefined;
}

export function commandResultFallback(receipt: CommandReceipt, english = false): string {
  const code = receipt.exitCode;
  if (receipt.status === 'applied' && /\bnpm(?:\.cmd)?\s+run\s+typecheck\s*$/i.test(receipt.command)) {
    return english ? 'The project’s type-check script passed.' : '项目的类型检查脚本已通过。';
  }
  if (receipt.status === 'applied') return english
    ? 'The command completed successfully. The output did not identify a separate check result or build artifact.'
    : '命令已完成。输出中没有可单独确认的检查结果或构建产物。';
  if (receipt.status === 'canceled') return commandResultFacts(receipt, english)!;
  return english
    ? `The command did not complete${code === undefined ? '' : ` (exit code ${code})`}. The available evidence does not establish a cause.`
    : `命令未完成${code === undefined ? '' : `（退出码 ${code}）`}。现有记录不足以确定失败原因。`;
}
