// Only these codes and the original enum can cross the status-only bridge.
// Free-form missing requirements stay in the host receipt and detailed view.
export const reasonLabels = {
  declared_partial: '成员报告本轮仍有缺项',
  declared_blocked: '成员报告本轮受阻',
  missing_receipt: '缺少指定工具的读取回执',
  read_blocked: '所需读取未成功',
  approval_blocked: '所需操作未获授权',
  progress_only: '只有进度说明，缺少结论',
  no_answer: '未收到最终答复',
  provider_error: '服务端返回错误',
  quota: '模型额度受限',
  tool_error: '工具调用未成功',
  peer_minimum: '首轮完整答复不足两份',
  first_round_incomplete: '本人首轮未完成',
  dependency: '前置任务未完成',
} as const;
export type ReasonCode = keyof typeof reasonLabels;
export type ReviewDiagnosis = {
  declaredOutcome?: 'PARTIAL' | 'BLOCKED';
  reasonCode?: ReasonCode;
  missingRequirement?: string;
};
