import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import type {
  AiApprovalReview, ApprovalActor, ApprovalAuditEntry, ApprovalDecision, ApprovalRequest, ApprovalResolveOptions,
  ApprovalRule,
} from '../shared/types';
import { conversationReuseBlock } from '../shared/approval-reuse';
import { newId, nowIso, readJson, writeJsonAtomic } from './fsjson';
import { checkHardApprovalRedlines } from './ai-guardian';

export { formatAccessLabel, mapApprovalModeToEngineAccess } from '../shared/approval-access';

type ApprovalInput = Omit<ApprovalRequest, 'id' | 'createdAt'> & {
  taskPreapproved?: boolean;
  workspacePreapproved?: boolean;
  fullAccessPreapproved?: boolean;
  allowConversationFullAccess?: boolean;
};
type ApprovalAudits = { audit: ApprovalAuditEntry; followUpAudit?: ApprovalAuditEntry };
type ApprovalResult =
  | (ApprovalAudits & {
      decision: ApprovalDecision;
      canceled?: false;
      approvedTaskIds?: string[];
      approvedFilePaths?: string[];
      allowNetworkAccess?: boolean;
    })
  | { decision: 'deny'; canceled: true };

interface ApprovalState {
  rules: ApprovalRule[];
  audit: ApprovalAuditEntry[];
}

interface PendingEntry {
  request: ApprovalRequest;
  allowConversationFullAccess: boolean;
  finish: (result: ApprovalResult) => void;
}

type ApprovalGrant = Pick<ApprovalResolveOptions, 'allowNetworkAccess'>;

const AUDIT_LIMIT = 150;
const PENDING_TIMEOUT_MS = 15 * 60 * 1000;
const decisions = new Set<ApprovalDecision>(['allow_once', 'allow_session', 'allow_workspace', 'deny']);

function workspaceKey(path: string): string {
  let absolute = resolve(path);
  try {
    absolute = realpathSync.native(absolute);
  } catch {
    // Stored rules remain manageable after a workspace is removed.
  }
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
}

export class ApprovalBroker {
  private readonly filePath: string;
  private state: ApprovalState;
  private readonly sessionGrants = new Map<string, Map<string, ApprovalGrant>>();
  private readonly fullAccess = new Map<string, string>();
  private readonly taskGrants = new Map<string, { sessionId: string; operations: Set<string> }>();
  private readonly pending = new Map<string, PendingEntry>();

  constructor(dataDir: string, private readonly events: {
    onRequested?: (request: ApprovalRequest) => void;
    onResolved?: (entry: ApprovalAuditEntry, request: ApprovalRequest, followUp?: ApprovalAuditEntry) => void;
    onCanceled?: (request: ApprovalRequest, entry?: ApprovalAuditEntry, followUp?: ApprovalAuditEntry) => void;
    /**
     * Optional AI guardian. Only invoked for requests carrying
     * `aiAutoReview: true` (i.e. sessions running in `ai-auto` mode).
     * Returning `null`/throwing safely falls back to a human decision.
     */
    autoReviewer?: (
      request: ApprovalRequest,
      signal?: AbortSignal,
    ) => Promise<AiApprovalReview | null>;
  } = {}) {
    this.filePath = resolve(dataDir, 'approvals.json');
    const saved = readJson<Partial<ApprovalState> | null>(this.filePath, null) ?? {};
    this.state = {
      rules: Array.isArray(saved.rules) ? saved.rules : [],
      audit: Array.isArray(saved.audit) ? saved.audit.slice(-AUDIT_LIMIT) : [],
    };
  }

  private sessionKey(request: ApprovalRequest): string {
    return JSON.stringify([request.workspacePath, request.agent, request.kind, request.ruleKey]);
  }

  private findRule(request: ApprovalRequest): ApprovalRule | undefined {
    if (request.details.fileChanges) return undefined;
    return this.state.rules.find((rule) =>
      rule.workspacePath === request.workspacePath && rule.kind === request.kind &&
      rule.ruleKey === request.ruleKey && (!rule.agent || rule.agent === request.agent) &&
      (rule.scopeVersion === 1 || (request.kind !== 'lead_write_dispatch' && request.kind !== 'permission_escalation')));
  }

  private operationKeys(request: ApprovalRequest): string[] {
    return (request.details.fileChanges ?? []).map(({ path, before }) => JSON.stringify([
      request.workspacePath, request.kind, before === null ? 'create' : 'edit',
      process.platform === 'win32' ? path.toLowerCase() : path,
    ]));
  }

  finishTask(messageId: string): void {
    this.taskGrants.delete(messageId);
  }

  recordOutcome(auditId: string, outcome: NonNullable<ApprovalAuditEntry['outcome']>): ApprovalAuditEntry | undefined {
    const existing = this.state.audit.find((entry) => entry.id === auditId);
    if (!existing || existing.outcome) return existing;
    const updated = { ...existing, outcome };
    this.persist({ ...this.state, audit: this.state.audit.map((entry) => entry === existing ? updated : entry) });
    return updated;
  }

  private persist(state: ApprovalState): void {
    writeJsonAtomic(this.filePath, state);
    this.state = state;
  }

  private record(
    request: ApprovalRequest, decision: ApprovalDecision, note?: string, matchedRuleId?: string,
    rules = this.state.rules,
    extras?: {
      approvedTaskIds?: string[];
      deniedTaskIds?: string[];
      approvedFilePaths?: string[];
      allowNetworkAccess?: boolean;
      aiReview?: AiApprovalReview;
      actor?: ApprovalActor;
      outcome?: ApprovalAuditEntry['outcome'];
      includeFollowUpCommand?: boolean;
    },
  ): ApprovalAudits {
    const aiReview = extras?.aiReview ?? request.aiReview;
    const entry: ApprovalAuditEntry = {
      id: newId('approval-audit'), requestId: request.id, sessionId: request.sessionId,
      agent: request.agent, kind: request.kind, title: request.title, decision,
      ...(note?.trim() ? { note: note.trim() } : {}),
      ruleKey: request.ruleKey, workspacePath: request.workspacePath, decidedAt: nowIso(),
      messageId: request.messageId,
      jobId: request.jobId,
      actor: extras?.actor ?? { channel: 'desktop' },
      operationPaths: request.details.fileChanges?.map(({ path }) => path),
      approvedFilePaths: decision === 'deny' ? undefined : extras?.approvedFilePaths ?? request.details.fileChanges?.map(({ path }) => path),
      command: request.details.command,
      nativeTool: request.details.nativeTool,
      ...(extras?.outcome ? { outcome: extras.outcome } : {}),
      ...(matchedRuleId ? { matchedRuleId } : {}),
      ...(extras?.approvedTaskIds !== undefined ? { approvedTaskIds: extras.approvedTaskIds } : {}),
      ...(extras?.deniedTaskIds !== undefined ? { deniedTaskIds: extras.deniedTaskIds } : {}),
      ...(extras?.allowNetworkAccess !== undefined
        ? { allowNetworkAccess: extras.allowNetworkAccess }
        : {}),
      ...(aiReview ? { aiReview } : {}),
    };
    const followUp = request.details.followUpCommand;
    let followUpAudit: ApprovalAuditEntry | undefined;
    if (followUp) {
      const completeSelection = !extras?.approvedFilePaths || extras.approvedFilePaths.length === request.details.fileChanges?.length;
      const approved = decision !== 'deny' && completeSelection && extras?.includeFollowUpCommand !== false;
      const skipped = !completeSelection ? '文件未全部获批，终端命令未执行。' : '本次仅批准文件修改，终端命令未执行。';
      const reason = extras?.outcome?.error ?? skipped;
      followUpAudit = {
        id: newId('approval-audit'), requestId: request.id, sessionId: request.sessionId,
        messageId: request.messageId, jobId: request.jobId, agent: request.agent,
        kind: 'command_exec', title: '审核终端命令', decision: approved ? decision : 'deny',
        ruleKey: this.commandApprovalKey(followUp.command), workspacePath: request.workspacePath,
        decidedAt: entry.decidedAt, actor: entry.actor, command: followUp.command,
        ...(aiReview ? { aiReview } : {}),
        ...(approved && matchedRuleId ? { matchedRuleId } : {}),
        ...(approved ? {} : { outcome: { status: 'canceled', paths: [], error: reason } }),
      };
    }
    this.persist({ rules, audit: [...this.state.audit, entry, ...(followUpAudit ? [followUpAudit] : [])].slice(-AUDIT_LIMIT) });
    return followUpAudit ? { audit: entry, followUpAudit } : { audit: entry };
  }

  private notify<T extends unknown[]>(callback: ((...args: T) => void) | undefined, ...args: T): void {
    try {
      callback?.(...structuredClone(args));
    } catch {
      // Delivery observers cannot change a committed decision or prevent cancellation.
    }
  }

  /** Runs the optional reviewer but resolves promptly when the caller aborts. */
  private reviewWithAbort(
    reviewer: (request: ApprovalRequest, signal?: AbortSignal) => Promise<AiApprovalReview | null>,
    request: ApprovalRequest,
    signal?: AbortSignal,
  ): Promise<AiApprovalReview | null> {
    if (!signal) return reviewer(request);
    if (signal.aborted) return Promise.resolve(null);
    return new Promise<AiApprovalReview | null>((resolve, reject) => {
      let settled = false;
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(null);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      Promise.resolve()
        .then(() => reviewer(request, signal))
        .then(
          (review) => {
            if (settled) return;
            settled = true;
            signal.removeEventListener('abort', onAbort);
            resolve(review);
          },
          (error: unknown) => {
            if (settled) return;
            settled = true;
            signal.removeEventListener('abort', onAbort);
            reject(error);
          },
        );
    });
  }

  private commandApprovalKey({ command, cwd, shell, writeScopes, recipeFingerprint }: NonNullable<ApprovalRequest['details']['command']>): string {
    return JSON.stringify([command, cwd, shell, [...writeScopes].sort(), recipeFingerprint]);
  }

  private conversationApprovalKeys(request: ApprovalRequest, selected?: string[], includeFollowUpCommand = true): string[] {
    const { details } = request;
    if (conversationReuseBlock(request, includeFollowUpCommand) || checkHardApprovalRedlines(request).matched) return [];
    const commandKey = (command: NonNullable<typeof details.command>) => `conversation:${JSON.stringify([
      request.workspacePath, 'command_exec', this.commandApprovalKey(command),
    ])}`;
    if (request.kind === 'command_exec' && details.command && !details.fileChanges) {
      return [commandKey(details.command)];
    }
    if (request.kind !== 'workspace_write' || details.command || details.commandPreview) return [];
    const keys = (details.fileChanges ?? [])
      .filter(({ path }) => !selected || selected.includes(path))
      .map(({ path, before }) => `conversation:${JSON.stringify([
        request.workspacePath, request.kind, before === null ? 'create' : 'edit',
        process.platform === 'win32' ? path.toLowerCase() : path,
      ])}`);
    if (includeFollowUpCommand && details.followUpCommand) keys.push(commandKey(details.followUpCommand.command));
    return keys;
  }

  revokeConversationApprovals(sessionId: string): { removedCount: number } {
    const grants = this.sessionGrants.get(sessionId);
    const keys = [...(grants?.keys() ?? [])].filter((key) => key.startsWith('conversation:['));
    for (const key of keys) grants?.delete(key);
    return { removedCount: keys.length };
  }

  async request(input: ApprovalInput, signal?: AbortSignal): Promise<ApprovalResult> {
    if (signal?.aborted) return { decision: 'deny', canceled: true };
    const { taskPreapproved, workspacePreapproved, fullAccessPreapproved, allowConversationFullAccess = true, ...details } = structuredClone(input);
    const request: ApprovalRequest = {
      ...details, workspacePath: workspaceKey(input.workspacePath),
      id: newId('approval'), createdAt: nowIso(),
    };
    if (fullAccessPreapproved || (allowConversationFullAccess && this.hasFullAccess(request.sessionId, request.workspacePath))) {
      const result = this.recordFullAccessApproval(request);
      this.notify(this.events.onResolved, result.audit, request, result.followUpAudit);
      return result;
    }
    const remembered = this.sessionGrants.get(request.sessionId);
    const conversationKeys = this.conversationApprovalKeys(request);
    if (conversationKeys.length && conversationKeys.every((key) => remembered?.has(key))) {
      const decision = 'allow_session';
      const audits = this.record(request, decision, undefined, `conversation:${request.sessionId}`,
        this.state.rules, { actor: { channel: 'rule' }, allowNetworkAccess: false });
      this.notify(this.events.onResolved, audits.audit, request, audits.followUpAudit);
      return { decision, ...structuredClone(audits) };
    }
    // A miss or revocation in this mode returns to the human approval queue.
    const conversationMode = remembered?.has('conversation:manual');
    const operationKeys = this.operationKeys(request);
    const taskId = request.taskId ?? request.messageId;
    const taskGrant = taskId ? this.taskGrants.get(taskId) : undefined;
    const taskApproved = operationKeys.length > 0 && !request.details.followUpCommand &&
      request.risk !== 'high' && taskGrant?.sessionId === request.sessionId &&
      operationKeys.every((key) => taskGrant.operations.has(key));
    const taskCommand = request.details.followUpCommand?.command ?? request.details.command;
    const taskOperationAllowed = taskCommand
      ? request.risk !== 'high' && request.details.followUpCommand?.risk !== 'high' &&
          (Boolean(taskCommand.recipeFingerprint) || (workspacePreapproved && taskCommand.writeScopes.length === 0))
      : operationKeys.length > 0 && request.risk === 'low';
    const hardStop = checkHardApprovalRedlines(request).matched;
    if (hardStop) request.individualApproval = true;
    if (!hardStop && !conversationMode && (taskApproved || ((taskPreapproved || workspacePreapproved) && taskOperationAllowed))) {
      const decision = taskApproved ? 'allow_session' : 'allow_once';
      const audits = this.record(request, decision, undefined, undefined, this.state.rules, {
        actor: { channel: !taskApproved && workspacePreapproved ? 'workspace' : 'task' },
      });
      this.notify(this.events.onResolved, audits.audit, request, audits.followUpAudit);
      return { decision, ...structuredClone(audits) };
    }
    const sessionKey = this.sessionKey(request);
    const canRemember = !hardStop && !conversationMode && request.kind !== 'native_tool' && !request.details.command &&
      !request.details.followUpCommand && request.details.requestedAccess !== 'danger-full-access' &&
      !request.details.requestedNetworkAccess && request.details.networkAccess !== 'enabled' && request.risk !== 'high';
    const sessionGrant = canRemember ? remembered?.get(sessionKey) : undefined;
    const rule = canRemember && !sessionGrant ? this.findRule(request) : undefined;
    const grant = sessionGrant ?? rule;
    if (grant && grant.allowNetworkAccess !== true) {
      const decision = sessionGrant ? 'allow_session' : 'allow_workspace';
      const matchedRuleId = rule?.id ?? `session:${request.sessionId}:${sessionKey}`;
      const scope = { allowNetworkAccess: grant.allowNetworkAccess, actor: { channel: 'rule' } as const };
      const { audit } = this.record(request, decision, undefined, matchedRuleId, this.state.rules, scope);
      this.notify(this.events.onResolved, audit, request);
      return { decision, audit: structuredClone(audit), ...scope };
    }

    const reviewer = request.aiAutoReview && !conversationMode && this.events.autoReviewer;
    return new Promise<ApprovalResult>((finish) => {
      const cancel = () => this.cancel(request.id, '审批已取消');
      const timeout = setTimeout(() => this.cancel(request.id, '审批已过期'), PENDING_TIMEOUT_MS);
      timeout.unref();
      const reviewController = reviewer ? new AbortController() : undefined;
      if (reviewController) request.aiReviewPending = true;
      this.pending.set(request.id, {
        request,
        allowConversationFullAccess,
        finish: (result) => {
          this.pending.delete(request.id);
          clearTimeout(timeout);
          signal?.removeEventListener('abort', cancel);
          reviewController?.abort();
          finish(result);
        },
      });
      signal?.addEventListener('abort', cancel, { once: true });
      this.notify(this.events.onRequested, request);
      if (!reviewer || !reviewController) return;
      const mayAutoApprove = !hardStop && request.risk !== 'high' && request.details.followUpCommand?.risk !== 'high' &&
        request.kind !== 'native_tool' && request.details.requestedAccess !== 'danger-full-access' &&
        !request.details.requestedNetworkAccess && request.details.networkAccess !== 'enabled';
      const resolveReview = (review: AiApprovalReview | null) => {
        const pending = this.pending.get(request.id);
        if (!pending || reviewController.signal.aborted) return;
        delete request.aiReviewPending;
        if (review?.verdict === 'approve' && mayAutoApprove && !this.sessionGrants.get(request.sessionId)?.has('conversation:manual')) {
          try {
            const audits = this.record(request, 'allow_once', `AI 自动审核通过：${review.reason}`,
              undefined, this.state.rules, { aiReview: review, actor: { channel: 'ai' } });
            pending.finish({ decision: 'allow_once', ...structuredClone(audits) });
            this.notify(this.events.onResolved, audits.audit, request, audits.followUpAudit);
            return;
          } catch { /* keep the request available for a human decision */ }
        }
        request.aiReview = review?.verdict === 'escalate' ? review : {
          verdict: 'escalate', agent: request.aiReviewer?.agent ?? request.agent,
          reason: !mayAutoApprove ? '该操作需要人工确认' : 'AI 审核未完成，请人工确认',
        };
        this.notify(this.events.onRequested, request);
      };
      void this.reviewWithAbort(reviewer, request, reviewController.signal).then(resolveReview, () => resolveReview(null));
    });
  }

  hasFullAccess(sessionId: string, workspace: string): boolean {
    return this.fullAccess.get(sessionId) === workspaceKey(workspace);
  }

  setFullAccess(sessionId: string, workspace: string, enabled: boolean): number {
    if (!enabled) {
      this.fullAccess.delete(sessionId);
      return 0;
    }
    this.fullAccess.set(sessionId, workspaceKey(workspace));
    let approved = 0;
    for (const pending of this.pending.values()) {
      const { request } = pending;
      if (!pending.allowConversationFullAccess || request.sessionId !== sessionId ||
          !this.hasFullAccess(sessionId, request.workspacePath)) continue;
      const result = this.recordFullAccessApproval(request);
      pending.finish(result);
      this.notify(this.events.onResolved, result.audit, request, result.followUpAudit);
      approved++;
    }
    return approved;
  }

  private recordFullAccessApproval(request: ApprovalRequest): ApprovalAudits & { decision: 'allow_once' } {
    const decision = 'allow_once';
    const audits = this.record(request, decision, 'Full access authorized for this chat / 当前会话已授权完全权限',
      undefined, this.state.rules, { actor: { channel: 'full-access' }, includeFollowUpCommand: Boolean(request.details.followUpCommand) });
    return { decision, ...structuredClone(audits) };
  }

  resolve(
    requestId: string,
    decision: ApprovalDecision,
    note?: string,
    options?: ApprovalResolveOptions,
    actor?: ApprovalActor,
  ): { ok: boolean; error?: string } {
    const pending = this.pending.get(requestId);
    if (!pending) return { ok: false, error: 'Approval request is no longer pending' };
    if (!decisions.has(decision) || (note !== undefined && typeof note !== 'string')) {
      return { ok: false, error: 'Invalid approval decision or note' };
    }
    const { request } = pending;
    if (request.details.command && decision !== 'allow_once' && decision !== 'deny') {
      return { ok: false, error: '终端命令仅支持单次确认。' };
    }
    if (request.details.followUpCommand && decision !== 'deny' &&
        (decision !== 'allow_once' || (actor && actor.channel !== 'desktop'))) {
      return { ok: false, error: '文件和后续命令请在桌面端确认。' };
    }
    if (request.kind === 'native_tool' && (options?.allowNetworkAccess || options?.reuseConversation ||
        (decision !== 'allow_once' && decision !== 'deny') || (actor && actor.channel !== 'desktop'))) {
      return { ok: false, error: '原生工具须在桌面端逐次确认。' };
    }
    const operationKeys = this.operationKeys(request);
    const taskId = request.taskId ?? request.messageId;
    const requestedFiles = options?.approvedFilePaths;
    const approvedFilePaths = decision !== 'deny' && Array.isArray(requestedFiles) && request.details.fileChanges
      ? request.details.fileChanges.filter(({ path }) => requestedFiles.includes(path)).map(({ path }) => path)
      : undefined;
    if (approvedFilePaths?.length === 0) return { ok: false, error: '请先选择要批准的文件。' };
    const includeFollowUpCommand = Boolean(request.details.followUpCommand && options?.includeFollowUpCommand !== false &&
      (!approvedFilePaths || approvedFilePaths.length === request.details.fileChanges?.length));
    if (options?.reuseConversation === true) {
      const keys = this.conversationApprovalKeys(request, approvedFilePaths, includeFollowUpCommand);
      if (decision !== 'allow_once' || !keys.length || options.allowNetworkAccess ||
          (actor && actor.channel !== 'desktop')) {
        return { ok: false, error: '此请求须逐次确认 / This request requires individual approval.' };
      }
      let audits: ApprovalAudits;
      try {
        audits = this.record(request, 'allow_session', '在本对话记住所选操作 / Remember selected actions in this chat',
          undefined, this.state.rules, { actor, approvedFilePaths, allowNetworkAccess: false, includeFollowUpCommand });
      } catch (error) {
        return { ok: false, error: `Could not save approval: ${(error as Error).message}` };
      }
      const grants = this.sessionGrants.get(request.sessionId) ?? new Map<string, ApprovalGrant>();
      grants.set('conversation:manual', {});
      for (const key of keys) grants.set(key, { allowNetworkAccess: false });
      this.sessionGrants.set(request.sessionId, grants);
      pending.finish({ decision: 'allow_session', ...structuredClone(audits), approvedFilePaths });
      this.notify(this.events.onResolved, audits.audit, request, audits.followUpAudit);
      return { ok: true };
    }
    if (operationKeys.length && decision === 'allow_workspace') {
      return { ok: false, error: '文件修改仅支持本次或当前任务授权。' };
    }
    if (operationKeys.length && decision === 'allow_session' && (!taskId || request.risk === 'high')) {
      return { ok: false, error: '本项修改仅支持单次确认。' };
    }
    if (decision === 'deny') {
      if (request.kind !== 'native_tool') this.revokeConversationApprovals(request.sessionId);
    } else if (request.risk === 'high' || request.details.requestedNetworkAccess ||
        request.details.networkAccess === 'enabled' || options?.allowNetworkAccess ||
        this.sessionGrants.get(request.sessionId)?.has('conversation:manual')) {
      decision = 'allow_once';
    }
    const taskIds = (request.details.tasks ?? []).flatMap((task) => task.id ? [task.id] : []);
    const requestedApprovedTasks = options?.approvedTaskIds;
    const approvedTaskIds = decision !== 'deny' && Array.isArray(requestedApprovedTasks)
      ? taskIds.filter((id) => requestedApprovedTasks.includes(id))
      : undefined;
    const requestedAllowNetwork = options?.allowNetworkAccess;
    const allowNetworkAccess = !request.details.command && !operationKeys.length && typeof requestedAllowNetwork === 'boolean'
      ? requestedAllowNetwork
      : undefined;
    const deniedTaskIds = approvedTaskIds === undefined ? undefined : taskIds.filter((id) => !approvedTaskIds.includes(id));
    if (taskIds.length > 0 && approvedTaskIds?.length === 0) {
      return { ok: false, error: 'Select at least one task or deny the request' };
    }
    if (decision !== 'deny' &&
        ((deniedTaskIds?.length ?? 0) > 0 ||
          request.details.requestedAccess === 'danger-full-access')) {
      decision = 'allow_once';
    }
    const outcome: ApprovalAuditEntry['outcome'] = decision === 'deny' &&
      (request.details.fileChanges || request.details.command || request.details.nativeTool)
      ? { status: 'canceled', paths: [], error: '审批被拒绝，操作未执行。' }
      : undefined;
    const extras = { actor, approvedTaskIds, deniedTaskIds, approvedFilePaths, outcome, includeFollowUpCommand,
      allowNetworkAccess: decision === 'deny' ? undefined : allowNetworkAccess };
    let rules = this.state.rules;
    const existing = decision === 'allow_workspace' ? this.findRule(request) : undefined;
    if (decision === 'allow_workspace' && !existing) {
      rules = [...rules, {
        id: newId('approval-rule'), workspacePath: request.workspacePath, kind: request.kind,
        ruleKey: request.ruleKey, label: request.ruleLabel, agent: request.agent, createdAt: nowIso(),
        scopeVersion: 1,
        ...(allowNetworkAccess === undefined ? {} : { allowNetworkAccess }),
      }];
    }

    let audits: ApprovalAudits;
    try {
      audits = this.record(request, decision, note, existing?.id, rules, extras);
    } catch (error) {
      return { ok: false, error: `Could not save approval: ${(error as Error).message}` };
    }
    if (decision === 'allow_session' && operationKeys.length && taskId) {
      const grant = this.taskGrants.get(taskId) ?? { sessionId: request.sessionId, operations: new Set<string>() };
      operationKeys.forEach((key, index) => {
        const path = request.details.fileChanges?.[index].path;
        if (!approvedFilePaths || (path && approvedFilePaths.includes(path))) grant.operations.add(key);
      });
      this.taskGrants.set(taskId, grant);
    } else if (decision === 'allow_session') {
      const grants = this.sessionGrants.get(request.sessionId) ?? new Map<string, ApprovalGrant>();
      grants.set(this.sessionKey(request), { allowNetworkAccess });
      this.sessionGrants.set(request.sessionId, grants);
    }
    pending.finish({
      decision,
      ...structuredClone(audits),
      approvedFilePaths,
      ...(extras?.approvedTaskIds !== undefined ? { approvedTaskIds: extras.approvedTaskIds } : {}),
      ...(extras?.allowNetworkAccess !== undefined
        ? { allowNetworkAccess: extras.allowNetworkAccess }
        : {}),
    });
    this.notify(this.events.onResolved, audits.audit, request, audits.followUpAudit);
    return { ok: true };
  }

  private cancel(requestId: string, note = '审批已取消'): void {
    const pending = this.pending.get(requestId);
    if (!pending) return;
    pending.finish({ decision: 'deny', canceled: true });
    let audits: ApprovalAudits | undefined;
    if (pending.request.details.fileChanges || pending.request.details.command || pending.request.details.nativeTool) {
      try {
        audits = this.record(pending.request, 'deny', note, undefined, this.state.rules,
          { actor: { channel: 'task' }, outcome: { status: 'canceled', paths: [], error: note } });
      } catch { /* cancellation must still release the waiting job */ }
    }
    this.notify(this.events.onCanceled, pending.request, audits?.audit, audits?.followUpAudit);
  }

  cancelForSession(sessionId: string): void {
    for (const { request } of [...this.pending.values()]) {
      if (request.sessionId === sessionId) this.cancel(request.id);
    }
  }

  forgetSession(sessionId: string): void {
    this.fullAccess.delete(sessionId);
    this.cancelForSession(sessionId);
    this.sessionGrants.delete(sessionId);
    for (const [id, task] of this.taskGrants) if (task.sessionId === sessionId) this.finishTask(id);
  }

  cancelAll(): void {
    this.taskGrants.clear();
    for (const requestId of [...this.pending.keys()]) this.cancel(requestId);
  }

  listPendingApprovals(): ApprovalRequest[] {
    return structuredClone([...this.pending.values()].map((entry) => entry.request));
  }

  listApprovalRules(workspacePath?: string): ApprovalRule[] {
    const key = workspacePath === undefined ? undefined : workspaceKey(workspacePath);
    return this.state.rules.filter((rule) => key === undefined || rule.workspacePath === key).map((rule) => ({
      ...rule, inactive: rule.kind === 'lead_write_dispatch' || rule.kind === 'permission_escalation',
    }));
  }

  removeApprovalRule(ruleId: string): { ok: boolean } {
    const rules = this.state.rules.filter((rule) => rule.id !== ruleId);
    if (rules.length === this.state.rules.length) return { ok: false };
    this.persist({ ...this.state, rules });
    return { ok: true };
  }

  clearApprovalRules(workspacePath?: string): { ok: boolean; removedCount: number } {
    const key = workspacePath === undefined ? undefined : workspaceKey(workspacePath);
    const rules = key === undefined ? [] : this.state.rules.filter((rule) => rule.workspacePath !== key);
    const removedCount = this.state.rules.length - rules.length;
    if (removedCount) this.persist({ ...this.state, rules });
    return { ok: true, removedCount };
  }

  listApprovalAudit(limit = AUDIT_LIMIT): ApprovalAuditEntry[] {
    const count = Number.isFinite(limit) ? Math.max(0, Math.trunc(limit)) : AUDIT_LIMIT;
    return structuredClone(this.state.audit.slice().reverse().slice(0, count));
  }
}
