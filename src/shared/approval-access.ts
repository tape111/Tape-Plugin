import type { ApprovalMode, WriteExecutionPolicy } from './types';

export type EngineAccessMapping = {
  antiMode: 'accept-edits' | 'auto' | 'plan';
  codexSandbox: 'read-only' | 'workspace-write' | 'danger-full-access';
  dshPermissionMode: 'read-only' | 'workspace-write' | 'danger-full-access';
};

export function localApprovalMode(mode: ApprovalMode | undefined): 'read-only' | 'workspace' | 'ask' | 'ai-auto' {
  if (mode === 'ask' || mode === 'read-only' || mode === 'ai-auto') return mode;
  return mode === 'full-access' ? 'ask' : 'workspace';
}

export type DesktopApprovalMode = 'workspace' | 'ai-auto' | 'full-access';

export function desktopApprovalMode(mode?: ApprovalMode): DesktopApprovalMode {
  return mode === 'ai-auto' ? 'ai-auto' : 'workspace';
}

const chineseAuthorization = [
  /^我(?:现在|在此|已经)?(?:完全|无条件)(?:批准|同意|授权|允许)你[的得]?(?:全部|所有|一切)?(?:行为|操作|行动|命令|工作|任务)$/,
  /^我(?:现在|在此|已经)?(?:批准|同意|授权|允许)你[的得]?(?:后续|接下来的)?(?:全部|所有|一切)(?:行为|操作|行动|命令|工作|任务)$/,
  /^(?:我|现在)?(?:全权授权(?:给你)?|给你全权|给你(?:完全|全部|所有)权限)$/,
  /^(?:请)?(?:给你|给本(?:次)?会话|授予你|授予本(?:次)?会话|切换到|设为|开启|打开|启用)(?:完全访问(?:权限)?|完全权限|全部权限|全权限)$/,
  /^你(?:现在)?可以全权(?:决定并)?(?:处理|执行)(?:本(?:次)?会话的)?(?:后续)?(?:全部|所有|一切)?(?:操作|命令|任务)?$/,
  /^你(?:现在)?可以自行(?:决定并)?(?:处理|执行)(?:本(?:次)?会话的)?(?:后续)?(?:全部|所有|一切)(?:操作|命令|任务)$/,
  /^(?:后面|后续|接下来)?(?:都)?(?:由你|交给你|你来|你)(?:全权|全程自主)(?:处理|执行|决定)$/,
  /^我(?:同意|允许|授权)你(?:全权|全程自主)(?:处理|执行|决定)(?:后续(?:任务|操作))?$/,
  /^(?:我授权你|你可以)(?:直接)?(?:继续|执行|运行)(?:执行|运行)?(?:下去)?(?:不用|不必|无需)(?:再|逐项|每次)?(?:问我|询问|确认|审批)$/,
  /^(?:本(?:次)?会话|后续|接下来)(?:的)?(?:全部|所有|一切)(?:操作|任务|命令)(?:我都批准|都批准|都授权给你)$/,
];
const chineseContinuation = /^(?:请|你可以)?(?:直接|一直)?(?:继续(?:执行|运行|做下去)?|(?:执行|运行)下去|(?:后续|之后|接下来)?(?:都)?(?:不用|不必|无需|不需要)(?:再|逐项|逐一|每次)?(?:问我|询问|确认|审批))$/;
const englishAuthorization = [
  /^(?:please )?(?:enable|turn on|switch to) full (?:local )?(?:access|permissions)(?: for (?:you|this chat))?$/i,
  /^i (?:fully |hereby )?(?:grant|give) (?:you|this chat) (?:full|unrestricted) (?:access|permissions)$/i,
  /^i (?:fully |hereby )?(?:authorize|approve|allow) (?:all (?:of )?your (?:actions|operations|commands)|you to (?:perform|take|run) (?:all|any) (?:actions|operations|commands))$/i,
  /^(?:i (?:fully |hereby )?(?:authorize|allow) you to|you can|you may|please) (?:continue|proceed|keep going) without (?:asking(?: me)?|further approval)$/i,
];
const englishContinuation = /^(?:please )?(?:continue|proceed|keep going|do not ask (?:me )?again)$/i;

// Recognize explicit authorization in the sender's own words. Quoted passages,
// questions, conditions and messages that mention approval as a subject stay chat text.
export function isFullAccessAuthorization(message: string): boolean {
  const text = message.normalize('NFKC').trim().replace(/[。.!！]+$/, '').trim();
  if (!text || text.length > 160 || /[?？\n"'“”‘’「」『』`]/.test(text)) return false;
  const chinese = /[\u3400-\u9fff]/.test(text);
  const clauses = (chinese ? text.replace(/\s+/g, '') : text).split(/[,，。.!！;；]/)
    .map((clause) => (chinese ? clause.replace(/(?:就行|就好|即可|吧|了)$/, '') : clause.trim())).filter(Boolean);
  const [authorization, ...continuation] = clauses;
  const patterns = chinese ? chineseAuthorization : englishAuthorization;
  const followUp = chinese ? chineseContinuation : englishContinuation;
  return Boolean(authorization && patterns.some((pattern) => pattern.test(authorization)) &&
    continuation.every((clause) => followUp.test(clause)));
}

/** Native jobs share a read-only ceiling. Tape applies authorized edits separately. */
export function mapApprovalModeToEngineAccess(
  _mode: ApprovalMode,
  _legacyWritePolicy?: WriteExecutionPolicy,
): EngineAccessMapping {
  return { antiMode: 'plan', codexSandbox: 'read-only', dshPermissionMode: 'read-only' };
}

/** Unified Chinese label for any engine's access value. */
export function formatAccessLabel(access: string | undefined): string {
  if (access === 'plan' || access === 'read-only') return '只读';
  if (access === 'accept-edits') return '受控编辑';
  if (access === 'workspace-write') return '沙箱写入';
  if (access === 'auto' || access === 'danger-full-access') return '本机完全权限';
  return access || '默认';
}
