import type { AgentId, EngineStatusSnapshot, LeadSubtask } from '../../shared/types';
import { useLocale, type useUiCopy } from '../utils/locale';

export type SignalState = 'blocked' | 'partial' | 'reported' | 'idle' | 'queued' | 'running' | 'waiting' | 'completed' | 'unread' | 'failed' | 'limited' | 'stopped' | 'offline';

const labels: Record<SignalState, readonly [string, string]> = {
  blocked: ['受阻', 'Blocked'],
  partial: ['部分完成', 'Partial'],
  reported: ['已返回', 'Reported'],
  idle: ['空闲', 'Idle'],
  queued: ['排队中', 'Queued'],
  running: ['运行中', 'Working'],
  waiting: ['等待审批', 'Needs approval'],
  completed: ['已完成', 'Done'],
  unread: ['完成未读', 'New result'],
  failed: ['失败', 'Failed'],
  limited: ['额度受限', 'Rate limited'],
  stopped: ['已停止', 'Stopped'],
  offline: ['未配置', 'Unavailable'],
};

export function signalLabel(state: SignalState, locale: 'zh-CN' | 'en-US') {
  return labels[state][locale === 'en-US' ? 1 : 0];
}

type Outcome = LeadSubtask['outcome'];
type Ui = ReturnType<typeof useUiCopy>;

export function resultLabel(outcome: Outcome, fallback: string) {
  return outcome && outcome !== 'verified' ? labels[outcome][0] : fallback;
}

export function trackCounts(items: Pick<LeadSubtask, 'status' | 'outcome' | 'queueReason'>[], ui: Ui) {
  const counts = { blocked: 0, partial: 0, reported: 0, failed: 0, completed: 0, skipped: 0 };
  for (const task of items) {
    if (task.queueReason?.startsWith('依赖跳过：')) counts.skipped++;
    else if (task.outcome && task.outcome !== 'verified') counts[task.outcome]++;
    else if (task.status === 'failed' || task.status === 'rate_limited') counts.failed++;
    else if (task.status === 'completed') counts.completed++;
  }
  return [
    [counts.blocked, ui('受阻')], [counts.partial, ui('部分完成')], [counts.failed, ui('失败')],
    [counts.skipped, ui('已跳过')], [counts.reported, ui('已返回')], [counts.completed, ui('已完成')],
  ] as const;
}

export function queueLabel(value: string | undefined, ui: Ui): string {
  const reason = value?.trim();
  if (!reason) return ui('排队等待');
  const slots = /^等待 (\S+) 并发槽位 \((\d+)\/(\d+)\)$/.exec(reason);
  if (slots) return ui('等待 {0} 并发名额（{1}/{2}）', slots[1], slots[2], slots[3]);
  if (reason.startsWith('等待前置任务: ')) return ui('等待前置任务：{0}', reason.slice('等待前置任务: '.length));
  const starting = /^等待 (\S+) 进程启动$/.exec(reason);
  if (starting) return ui('等待 {0} 进程启动', starting[1]);
  if (reason.startsWith('等待写锁 (')) return ui('等待写锁 {0}', reason.slice(5));
  return ui(reason);
}

export function trackSignal(status: LeadSubtask['status'], waiting = false, outcome?: Outcome): SignalState {
  if ((status === 'completed' || status === 'failed') && outcome && outcome !== 'verified') return outcome;
  if (waiting && (status === 'running' || status === 'queued')) return 'waiting';
  if (status === 'rate_limited') return 'limited';
  if (status === 'canceled') return 'stopped';
  return status;
}

export function engineSignal(engine?: EngineStatusSnapshot, waiting = false): SignalState {
  if (waiting) return 'waiting';
  if (engine?.state === 'rate_limited') return 'limited';
  if (engine?.state === 'error') return 'failed';
  if (engine?.activeJobs || engine?.state === 'running') return 'running';
  if (engine?.queuedJobs) return 'queued';
  return engine?.configured ? 'idle' : 'offline';
}

export function TaskSignal({ agent, state, showLabel = false }: {
  agent?: AgentId;
  state: SignalState;
  showLabel?: boolean;
}) {
  const { locale } = useLocale();
  const label = signalLabel(state, locale);

  return (
    <span className="task-state" data-state={state} data-agent={agent} title={label}
      role={showLabel ? undefined : 'img'} aria-label={showLabel ? undefined : label}>
      <span key={state} className="task-signal" aria-hidden="true"><i /><i /><i /></span>
      {showLabel && <span className="task-state-label">{label}</span>}
    </span>
  );
}
