import { providerFailure } from '../shared/provider-notice';
import type { LeadSubtask, ToolEventItem, TaskOutcome } from '../shared/types';
import { redactText } from './log';

export const workerOutcomeHint = [
  'Report actual results, including any unverified work. Use the final line TAPE_OUTCOME=BLOCKED only if the requested goal could not be attempted, or TAPE_OUTCOME=PARTIAL if part remains unmet.',
  'Omit that line on success and when submitting a Tape proposal. A successful negative existence check or a completed review that finds defects is a valid result.',
].join(' ');

const marker = /(?:^|\n)[ \t]*TAPE_OUTCOME=(PARTIAL|BLOCKED)[ \t]*$/;

/** Only clear, standalone progress notices. A short result or a requested quotation is valid. */
export function progressOnly(text: string, prompt = ''): boolean {
  const line = text.trim().replace(/[.。…!！]+$/, '').trim();
  if (!line || line.length > 85 || /[\r\n]/.test(line) || prompt.includes(line)) return false;
  return /^(?:好的[，, ]*)?(?:我(?:会|将|来)?先|我(?:将|会|来)|(?:我)?(?:准备|正在|马上|即将|开始)(?:先)?)(?:检查|查看|核对|分析|读取|查询|测试|执行|运行|确认|排查|验证|处理|看一下|看看)(?:一下)?[^，,。.!！:：;；？?\n]{0,42}$/u.test(line) &&
    !/(?:已|完成|结果|发现|成功|失败|报错|如下|存在|通过|没有|无法|不需要|建议|正常|异常|\d+\s*项)/.test(line) ||
    /^(?:I(?:'ll| will| am going to)|I'm preparing to|Preparing to|Starting to) (?:first )?(?:check|inspect|review|read|verify|run|test|investigate)(?: [^.!?;:,\n]{1,48})?$/i.test(line);
}
const requiresBridge = (prompt: string) =>
  /workspace_action|checkPath|listDirectory/i.test(prompt) &&
  /(?:仅使用|必须使用|只允许|不要替代|不以其他工具|实际调用|验证.{0,10}(?:桥接|工具)|use only|must use|no fallback)/i.test(prompt) &&
  !/(?:若缺失则用|若不可用则用|优先检查|if unavailable.{0,15}use|otherwise use)/i.test(prompt);

export function assessWorker(worker: Pick<LeadSubtask,'prompt'|'toolEvents'|'text'|'status'|'failureKind'>) {
  const raw = worker.text.trimEnd();
  const declared = marker.exec(raw)?.[1];
  const text = raw.replace(marker,'').trimEnd();
  const events=worker.toolEvents ?? [];
  const reads=events.flatMap(t=>t.workspaceRead ? [t.workspaceRead] : []);
  const verified=reads.some(r=>r.status==='completed');
  const bridgeReads = reads.filter(r => r.status === 'completed' && r.source === 'workspace_action');
  const useful = verified || events.some(t=>!t.workspaceRead && t.status==='done' && (t.exitCode===undefined || t.exitCode===0));
  let outcome: TaskOutcome | undefined;
  let reason: string | undefined;
  const providerError = providerFailure(text);
  if (providerError && (worker.status === 'completed' || worker.status === 'failed')) {
    return { text, outcome: useful ? 'partial' as const : 'blocked' as const, reason: providerError };
  }
  if ((worker.status === 'completed' || worker.status === 'failed') && progressOnly(text, worker.prompt)) {
    return { text, outcome: useful ? 'partial' as const : 'blocked' as const, reason: '引擎只返回了进度说明，缺少最终结果。' };
  }
  if (worker.status==='failed' && worker.failureKind==='approval_blocked') outcome=useful?'partial':'blocked';
  if (worker.status==='completed') {
    const required = requiresBridge(worker.prompt);
    const requested = ['checkPath', 'listDirectory'].filter(name => worker.prompt.toLowerCase().includes(name.toLowerCase()));
    const missing = required && (!bridgeReads.length || requested.some(name => !bridgeReads.some(r => r.operation === name)));
    // Keep failed attempts visible. A later successful retry must not inherit the initial error.
    const last = events.at(-1);
    const unresolved = last?.status === 'error' && !verified;
    const failedRead = reads.some((r, i) => r.status === 'blocked' &&
      !reads.slice(i + 1).some(later => later.status === 'completed' && later.operation === r.operation));
    if (missing) {
      outcome=useful?'partial':'blocked';
      reason='未取得任务要求的 Tape 工具回执。';
    } else if (declared || !text && !useful || unresolved && !text ||
        (!useful && !verified && /^(?:我)?(?:无法执行|未能执行|权限被拒绝|I (?:cannot|could not) (?:run|execute|access)|unable to execute)/i.test(text))) {
      outcome=declared==='PARTIAL' || useful ? 'partial':'blocked';
    } else if (failedRead || (unresolved && !useful && /(?:拒绝|被拦截|未成功|denied|blocked|unable to)/i.test(text))) {
      outcome=useful?'partial':'blocked';
    } else if (verified) {
      outcome='verified'; // A read was independently observed, not a certificate for the entire task.
    } else outcome='reported';
  }
  if(outcome==='blocked')reason ??= '任务受阻，未能完成目标。';
  if(outcome==='partial')reason ??= '任务仅部分完成，请核对剩余项目。';
  return {text,outcome,reason};
}

// Only metadata produced by Tape. Never re-inject full terminal output as instructions.
export function workerEvidence(events: ToolEventItem[] = []) {
  const reads = events.flatMap(event=>event.workspaceRead ? [event.workspaceRead] : []);
  const tools = events.filter(e=>!e.workspaceRead && e.status && e.status!=='running');
  if(!reads.length && !tools.length)return;
  return {
    workspaceReads:reads.slice(-16).map(({source,operation,status,summary})=>({
      source,operation,status,summary:redactText(summary).slice(0,480),
    })),
    toolCount:tools.length,errors:tools.filter(t=>t.status==='error').length,
    recent:tools.slice(-6).map(({label,status,exitCode})=>({tool:redactText(label).slice(0,90),status,exitCode})),
  };
}
