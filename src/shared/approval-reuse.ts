import type { ApprovalRequest } from './types';

export function conversationReuseBlock(request: ApprovalRequest, includeFollowUpCommand = true): string | undefined {
  const { details, kind, risk } = request;
  if (kind === 'native_tool') return '原生工具须逐次确认。';
  if (request.individualApproval) return '此操作触发安全规则，须单独确认。';
  if (kind === 'permission_escalation' || details.requestedAccess) return '权限升级须逐次确认。';
  if (details.networkAccess !== 'disabled' || details.requestedNetworkAccess) return '复用要求明确禁止联网。';
  if (risk === 'high') return '高风险操作须逐次确认。';
  if (includeFollowUpCommand && details.followUpCommand?.risk === 'high') {
    return '高风险命令须逐次确认。仅批准文件时可记住。';
  }
  const concrete = (kind === 'workspace_write' && details.fileChanges?.length && !details.command && !details.commandPreview) ||
    (kind === 'command_exec' && details.command && !details.fileChanges);
  if (!concrete || details.tasks?.length || details.deniedActions?.length) return '复用需要明确的文件或命令范围。';
}

/** Collect only disjoint, visible file proposals for the same user turn. */
export function fileApprovalBatch(requests: readonly ApprovalRequest[], active: ApprovalRequest,
  selections: Readonly<Record<string, string[]>> = {}): ApprovalRequest[] {
  if (!active.messageId || !active.workspacePath || !requests.some(r => r.id === active.id)) return [];
  const batch: ApprovalRequest[] = [];
  const paths = new Set<string>();
  for (const request of [active, ...requests.filter(item => item.id !== active.id)]) {
    const { details, id } = request;
    const files = details.fileChanges;
    const eligible = request.kind === 'workspace_write' && request.risk === 'low' &&
      request.sessionId === active.sessionId && request.messageId === active.messageId &&
      request.workspacePath === active.workspacePath && !request.aiReviewPending && !request.aiReview &&
      !details.followUpCommand && !details.nativeTool && !conversationReuseBlock(request) &&
      files?.length && files.every(f => !selections[id] || selections[id].includes(f.path));
    if (!eligible) {
      if (id === active.id) return [];
      continue;
    }
    const keys = files.map(f => f.path.replace(/\\/g, '/').toLowerCase());
    if (keys.some(key => !key || paths.has(key)) || new Set(keys).size !== keys.length) {
      if (id === active.id) return [];
      continue;
    }
    batch.push(request);
    keys.forEach(key => paths.add(key));
  }
  return batch.length > 1 ? batch : [];
}
