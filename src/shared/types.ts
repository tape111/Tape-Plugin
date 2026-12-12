import type { AgentId } from './agents';
export type { AgentId } from './agents';

export type ChatMode = 'direct' | 'lead' | 'council' | 'meeting';

export type ApprovalMode = 'read-only' | 'workspace' | 'ask' | 'ai-auto' | 'trust-task' | 'full-access';
/**
 * How a `full-access` turn is actually executed. `direct` runs with the
 * engine's native unrestricted access; `sandbox` keeps writes inside the
 * engine sandbox until the user explicitly escalates once.
 */
export type WriteExecutionPolicy = 'direct' | 'sandbox';
export type ApprovalKind = 'lead_write_dispatch' | 'permission_escalation' | 'workspace_write' | 'command_exec' | 'native_tool';
export type ApprovalRisk = 'low' | 'medium' | 'high';
export type ApprovalDecision = 'allow_once' | 'allow_session' | 'allow_workspace' | 'deny';

export type ApprovalResolveOptions = {
  approvedTaskIds?: string[];
  approvedFilePaths?: string[];
  allowNetworkAccess?: boolean;
  reuseConversation?: boolean;
  includeFollowUpCommand?: boolean;
};

export interface ApprovalFileChange {
  path: string;
  before: string | null;
  after: string;
  baseHash?: string;
}

export interface ApprovalCommand {
  command: string;
  cwd: string;
  shell: string;
  writeScopes: string[];
  workspaceWritable?: boolean;
  recipeFingerprint?: string;
}

export interface NativeToolApproval {
  action: 'external_directory' | 'webfetch' | 'command_execution' | 'file_change' | 'network_access' | 'permissions';
  target: string;
}

export type ApprovalActor =
  | { channel: 'desktop' | 'ai' | 'workspace' | 'task' | 'rule' | 'full-access' }
  | { channel: 'telegram'; userId: string; chatId: string };

/** Deterministic or AI-guardian verdict attached to an approval request/audit. */
export interface AiApprovalReview {
  verdict: 'approve' | 'escalate';
  agent: AgentId;
  model?: string;
  reason: string;
  /** Identifier of the deterministic hard rule that forced escalation. */
  hardRule?: string;
}

export interface TaskReviewEngine {
  agent: AgentId;
  model?: string;
}

export interface ApprovalRequest {
  id: string;
  sessionId: string;
  sessionTitle?: string;
  messageId?: string;
  jobId?: string;
  taskId?: string;
  agent: AgentId;
  kind: ApprovalKind;
  risk: ApprovalRisk;
  title: string;
  summary: string;
  workspacePath: string;
  ruleKey: string;
  ruleLabel: string;
  details: {
    writeScopes?: string[];
    tasks?: Array<{
      title: string;
      agent: AgentId;
      writeScopes?: string[];
      kind: 'task' | 'review';
      id?: string;
      risk?: ApprovalRisk;
    }>;
    deniedActions?: string[];
    commandPreview?: string;
    command?: ApprovalCommand;
    followUpCommand?: { command: ApprovalCommand; risk: ApprovalRisk };
    nativeTool?: NativeToolApproval;
    currentAccess?: string;
    requestedAccess?: string;
    reason?: string;
    requestedNetworkAccess?: boolean;
    networkAccess?: 'enabled' | 'disabled' | 'default';
    fileChanges?: ApprovalFileChange[];
  };
  /** Present when this request was routed through the AI guardian. */
  aiReview?: AiApprovalReview;
  aiReviewPending?: boolean;
  /** Supplied by the broker when the hard rules require a separate human decision. */
  individualApproval?: boolean;
  /** Internal hint: only `ai-auto` sessions should invoke the auto reviewer. */
  aiAutoReview?: boolean;
  aiReviewer?: TaskReviewEngine;
  createdAt: string;
}

export interface ApprovalRule {
  id: string;
  workspacePath: string;
  kind: ApprovalKind;
  ruleKey: string;
  label: string;
  agent?: AgentId;
  scopeVersion?: 1;
  inactive?: boolean;
  allowNetworkAccess?: boolean;
  createdAt: string;
}

export interface ApprovalAuditEntry {
  id: string;
  requestId: string;
  sessionId: string;
  agent: AgentId;
  kind: ApprovalKind;
  title: string;
  decision: ApprovalDecision;
  note?: string;
  ruleKey: string;
  workspacePath: string;
  decidedAt: string;
  matchedRuleId?: string;
  approvedTaskIds?: string[];
  deniedTaskIds?: string[];
  allowNetworkAccess?: boolean;
  aiReview?: AiApprovalReview;
  messageId?: string;
  jobId?: string;
  actor?: ApprovalActor;
  operationPaths?: string[];
  approvedFilePaths?: string[];
  command?: ApprovalCommand;
  nativeTool?: NativeToolApproval;
  outcome?: {
    status: 'applied' | 'failed' | 'canceled' | 'partial';
    paths: string[];
    createdPaths?: string[];
    artifactPaths?: string[];
    error?: string;
    exitCode?: number;
  };
}

export interface ApprovalConfig {
  defaultMode: ApprovalMode;
  desktopFullAccessByDefault?: boolean;
  requireLeadWriteApproval: boolean;
  autoPromptOnBlocked: boolean;
  /** Execution policy applied to `full-access` turns across all engines. */
  writeExecutionPolicy?: WriteExecutionPolicy;
  /** Engine used for AI auto-review in `ai-auto` mode (default `dsh`). */
  aiGuardianAgent?: AgentId;
  /** Fast read-only model used for AI auto-review (default `deepseek-flash`). */
  aiGuardianModel?: string;
}

export type AgentHealthState = 'idle' | 'running' | 'rate_limited' | 'error' | 'unconfigured';

/**
 * Normalized reason a subtask, council entry, or chat message failed. Optional
 * and additive so existing persisted records remain valid.
 */
export type FailureKind =
  | 'spawn_error'
  | 'approval_blocked'
  | 'rate_limited'
  | 'empty_output_exit_0'
  | 'lock_conflict'
  | 'canceled'
  | 'unknown';

export interface TokenUsage {
  /** Size of the latest request, when inputTokens covers multiple requests. */
  lastInputTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  thinkingTokens?: number;
  totalTokens?: number;
}

export interface WorkspaceReadReceipt {
  source: 'workspace_action' | 'native-read';
  operation: 'checkPath' | 'listDirectory' | 'read';
  status: 'completed' | 'blocked';
  summary: string;
}

export interface ToolEventItem {
  workspaceRead?: WorkspaceReadReceipt;
  id: string;
  ts: string;
  label: string;
  detail?: string;
  status?: 'running' | 'done' | 'error';
  filePaths?: string[];
  isCommand?: boolean;
  exitCode?: number;
}

export type ToolActionCategory = 'read' | 'search' | 'edit' | 'command' | 'web' | 'subtask' | 'approval' | 'other';

export type ToolEventMeta = Pick<ToolEventItem, 'filePaths' | 'isCommand' | 'exitCode' | 'workspaceRead'> & { id?: string };

export interface MessageBlock {
  id: string;
  type: 'thinking' | 'tool' | 'text';
  text?: string;
  tool?: ToolEventItem & { category?: ToolActionCategory };
  ts: string;
  finishedAt?: string;
  durationMs?: number;
}

export interface GuidancePosition {
  blockId?: string;
  blockIndex: number;
  textLength: number;
}

export interface QuotaLine {
  group: string;
  window: string;
  remaining: string;
  resetAt: string;
}

export interface ModelOption {
  id: string;
  label: string;
  group?: string;
}

export interface ExternalTaskItem {
  id: string;
  title: string;
  owner: string;
  status: string;
  note?: string;
  acceptance?: string;
  artifacts?: string[];
  updatedAt?: string;
  rev?: number;
}

export interface ExternalAgentThread {
  agent: AgentId;
  id: string;
  title: string;
  cwd?: string;
  status?: string;
  model?: string;
  updatedAt?: string;
  archived?: boolean;
  totalTokens?: number;
}

export interface ExternalDiscoverySnapshot {
  workspacePath: string;
  taskboardPath?: string;
  taskCounts: { total: number; doing: number; blocked: number; done: number };
  tasks: ExternalTaskItem[];
  threads: ExternalAgentThread[];
  warnings?: { agent: AgentId; detail: string }[];
  refreshedAt: string;
}

export type EngineConnectionMode = 'local' | 'isolated';

interface EngineConnection {
  /** Missing on pre-dual-mode installs, which always used Tape profiles. */
  connectionMode?: EngineConnectionMode;
}

export interface AntiEngineConfig extends EngineConnection {
  enabled?: boolean;
  exePath: string;
  defaultModel: string;
  defaultEffort: '' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  defaultMode: 'accept-edits' | 'auto' | 'plan';
  sandbox: boolean;
  maxConcurrent: number;
  timeoutMs: number;
}

export interface CodexEngineConfig extends EngineConnection {
  enabled?: boolean;
  exePath: string;
  autoDiscover: boolean;
  defaultModel: string;
  defaultSandbox: 'read-only' | 'workspace-write' | 'danger-full-access';
  defaultReasoningEffort?: '' | 'low' | 'medium' | 'high' | 'xhigh';
  /** 允许 Codex workspace-write 沙箱访问网络，用于 SSH / git / API。 */
  allowNetworkAccess?: boolean;
  maxConcurrent: number;
  timeoutMs: number;
}

export interface DshEngineConfig extends EngineConnection {
  enabled?: boolean;
  exePath: string;
  cliPath: string;
  profile: string;
  patchPath: string;
  defaultModel?: string;
  apiKey?: string;
  balanceApiBase?: string;
  maxConcurrent: number;
  timeoutMs: number;
}

export interface ManagedCliEngineConfig extends EngineConnection {
  enabled: boolean;
  exePath: string;
  defaultModel: string;
  maxConcurrent: number;
  timeoutMs: number;
}

export interface OpenCodeEngineConfig extends ManagedCliEngineConfig {
  credentialEnv?: string[];
}

export interface AppDefaultsConfig {
  chatMode?: ChatMode;
  activeAgent?: AgentId;
  leadMaxRounds?: number;
  leadMaxDelegations?: number;
  councilParticipants?: AgentId[];
  councilChair?: AgentId;
  councilMaxRounds?: number;
  handoffBudgetChars?: number;
  councilBudgetChars?: number;
  autoCheckpoint?: boolean;
  autoCompactThread?: boolean;
  autoCompactThresholdPct?: number;
  meetingConfig?: Partial<MeetingConfig>;
}

export interface RuntimeInfoSnapshot {
  appVersion: string;
  electronVersion: string;
  nodeVersion: string;
  platform: string;
  dataDir: string;
  configPath: string;
  crashLogPath: string;
  crashLogExists: boolean;
  sessionCount: number;
  jobCount: number;
  logsDir?: string;
  secretStorageEncrypted?: boolean;
}

export interface ExportDiagnosticsResult {
  ok: boolean;
  filePath?: string;
  canceled?: boolean;
  error?: string;
}

export type ExternalImportMode = 'native' | 'bind-thread';

export interface AppUiConfig {
  chatFontSize?: number;
  compactLayout?: boolean;
  reduceMotion?: boolean;
  keyboardShortcuts?: boolean;
  /** The profile has already been offered the first-run guide. */
  setupGuideShown?: boolean;
  workbenchDock?: 'right' | 'bottom' | 'left' | 'top';
  autoOpenTracks?: boolean;
  defaultExternalImportMode?: ExternalImportMode;
  /** Hide the window instead of quitting when it is closed (default true). */
  minimizeToTray?: boolean;
  /** Collapse tool/action blocks by default in the timeline (default true). */
  autoCollapseActions?: boolean;
  followUpBehavior?: 'queue' | 'redirect';
}

export interface TelegramBotConfig {
  enabled: boolean;
  botToken?: string;
  allowedChatIds?: string[];
  defaultWorkspace?: string;
  defaultAgent?: AgentId;
  approvalMode?: ApprovalMode;
}

export interface FeishuBotConfig {
  enabled: boolean;
  webhookUrl?: string;
  secret?: string;
  notifyOnComplete?: boolean;
  notifyOnApproval?: boolean;
  notifyOnSchedule?: boolean;
}

export interface GenericWebhookBotConfig {
  enabled: boolean;
  url?: string;
  notifyOnComplete?: boolean;
  notifyOnApproval?: boolean;
  notifyOnSchedule?: boolean;
}

export interface BotConfig {
  telegram?: TelegramBotConfig;
  feishu?: FeishuBotConfig;
  genericWebhook?: GenericWebhookBotConfig;
}

export interface BotStatusSnapshot {
  telegram: {
    state: 'stopped' | 'connecting' | 'connected' | 'error';
    botUsername?: string;
    lastError?: string;
    lastActivityAt?: string;
  };
  feishu: { enabled: boolean; lastSentAt?: string; lastError?: string };
  genericWebhook: { enabled: boolean; lastSentAt?: string; lastError?: string };
}

export interface ExternalImportOptions {
  mode?: ExternalImportMode;
  title?: string;
  cwd?: string;
  destination?: 'tape-workspace' | 'source-workspace';
}

export interface AppConfig {
  defaultWorkspace: string;
  recentWorkspaces: string[];
  notificationsEnabled?: boolean;
  defaults?: AppDefaultsConfig;
  approvals?: ApprovalConfig;
  ui?: AppUiConfig;
  /** Optional remote-control bridge configuration (Telegram / Feishu / webhook). */
  bots?: BotConfig;
  engines: {
    anti: AntiEngineConfig;
    codex: CodexEngineConfig;
    dsh: DshEngineConfig;
    opencode: OpenCodeEngineConfig;
    claude: ManagedCliEngineConfig;
  };
}

export type ScheduledTaskKind = 'cron' | 'interval' | 'once';

export interface ScheduleAttempt {
  startedAt: string;
  finishedAt?: string;
  status: 'running' | 'completed' | 'failed';
  sessionId?: string;
  messageId?: string;
  error?: string;
}

export interface ScheduledTask {
  history?: ScheduleAttempt[];
  id: string;
  name: string;
  enabled: boolean;
  kind: ScheduledTaskKind;
  cron?: string;
  intervalMinutes?: number;
  runAt?: string;
  workspacePath: string;
  mode: 'direct' | 'lead';
  agent: AgentId;
  model?: string;
  approvalMode: ApprovalMode;
  prompt: string;
  sessionId?: string;
  lastRunAt?: string;
  lastStatus?: 'completed' | 'failed' | 'running';
  lastError?: string;
  nextRunAt?: string;
  runCount: number;
  createdAt: string;
  updatedAt: string;
}

export type ScheduledTaskInput = Omit<
  ScheduledTask,
  | 'history'
  | 'id'
  | 'runCount'
  | 'createdAt'
  | 'updatedAt'
  | 'lastRunAt'
  | 'lastStatus'
  | 'lastError'
  | 'nextRunAt'
> & { id?: string };

export interface TapeMcpServer {
  id: string;
  name: string;
  enabled: boolean;
  transport: 'stdio' | 'http';
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  description?: string;
  syncedEngines?: AgentId[];
  updatedAt: string;
}

export interface TapeSkillItem {
  id: string;
  name: string;
  description: string;
  filePath: string;
  dirPath: string;
  source: 'tape' | 'workspace' | 'engine';
  engine?: AgentId | 'shared';
  enabled: boolean;
  updatedAt?: string;
}

export interface TapePluginCommand {
  id: string;
  title: string;
  prompt: string;
  mode?: ChatMode;
  agent?: AgentId;
}

export interface TapePluginItem {
  id: string;
  name: string;
  version: string;
  description: string;
  dirPath: string;
  enabled: boolean;
  commands?: TapePluginCommand[];
  scheduleTemplates?: Array<{ name: string; cron: string; prompt: string }>;
}

export interface ExtensionsSnapshot {
  skillsDir: string;
  mcpFilePath: string;
  pluginsDir: string;
  skills: TapeSkillItem[];
  mcpServers: TapeMcpServer[];
  plugins: TapePluginItem[];
  lastSyncedAt?: string;
}

export interface McpSyncResult {
  ok: boolean;
  synced: AgentId[];
  errors: Partial<Record<AgentId, string>>;
  syncedAt: string;
}

export type ValueSource = 'reported' | 'configured' | 'default' | 'adaptive' | 'unknown';

export interface ModelEffortMetadata {
  /** Model and effort applied or reported for this turn. */
  model?: string;
  requestedModel?: string;
  modelSource?: ValueSource;
  effort?: string;
  requestedEffort?: string;
  effortSource?: ValueSource;
}

type TrackStatus = 'queued' | 'running' | 'completed' | 'failed' | 'canceled' | 'rate_limited';

export type TaskOutcome = 'reported' | 'verified' | 'blocked' | 'partial';

interface TrackAttempt extends ModelEffortMetadata {
  outcome?: TaskOutcome;
  attemptNo: number;
  agent?: AgentId;
  status: Exclude<TrackStatus, 'queued' | 'running'>;
  text: string;
  thinking?: string;
  blocks?: MessageBlock[];
  toolEvents?: ToolEventItem[];
  usage?: TokenUsage;
  error?: string;
  failureKind?: FailureKind;
  jobId?: string;
  artifactPath?: string;
  durationMs?: number;
  startedAt?: string;
  finishedAt?: string;
}

export type LeadSubtaskAttempt = TrackAttempt;

export interface LeadSubtask extends ModelEffortMetadata {
  outcome?: TaskOutcome;
  id: string;
  planId?: string;
  round: number;
  agent: AgentId;
  kind: 'task' | 'review';
  access?: 'read' | 'write';
  networkAccess?: 'enabled' | 'disabled';
  writeScopes?: string[];
  dependsOn?: string[];
  contextMode?: 'fresh' | 'handoff';
  artifactPath?: string;
  queueReason?: string;
  title: string;
  prompt: string;
  status: TrackStatus;
  text: string;
  thinking?: string;
  blocks?: MessageBlock[];
  attempts?: LeadSubtaskAttempt[];
  toolEvents?: ToolEventItem[];
  usage?: TokenUsage;
  error?: string;
  failureKind?: FailureKind;
  jobId?: string;
  durationMs?: number;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
}

export type CouncilStance = 'propose' | 'approve' | 'amend' | 'object';
export type CouncilPhase = 'proposing' | 'critiquing' | 'verdict' | 'done';

type CouncilContextMode = 'original-replay' | 'original-snapshot' | 'current-context';

export interface CouncilEntryAttempt extends TrackAttempt {
  stance: CouncilStance;
  contextMode?: CouncilContextMode;
}

export interface CouncilEntry extends ModelEffortMetadata {
  id: string;
  round: number;
  phase: 'propose' | 'critique';
  agent: AgentId;
  stance: CouncilStance;
  status: TrackStatus;
  text: string;
  thinking?: string;
  blocks?: MessageBlock[];
  contextMode?: CouncilContextMode;
  attempts?: CouncilEntryAttempt[];
  toolEvents?: ToolEventItem[];
  usage?: TokenUsage;
  error?: string;
  failureKind?: FailureKind;
  accessMode?: 'enforced-read-only' | 'unrestricted';
  networkAccess?: 'enabled' | 'disabled';
  artifactPath?: string;
  jobId?: string;
  durationMs?: number;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
}

export type MeetingPacing = 'relay' | 'blind' | 'auto';
export type MeetingMentionTarget = AgentId | 'all' | 'user';
export type MeetingStopReason = 'converged' | 'max_turns' | 'speaker_failed' | 'canceled' | 'completed';

export interface MeetingConfig {
  members: AgentId[];
  host?: AgentId | null;
  pacing: MeetingPacing;
  relayRounds?: number;
  autoMaxTurns: number;
  conciseMode: boolean;
  roles?: Partial<Record<AgentId, string>>;
}

export interface MeetingStateSnapshot {
  sessionId: string;
  meetingRunId: string;
  status: 'running' | 'paused' | 'idle';
  pacing: MeetingPacing;
  activeAgent?: AgentId;
  activeAgents?: AgentId[];
  queuedAgents: AgentId[];
  turnIndex: number;
  maxTurns: number;
  statusText?: string;
  stopReason?: MeetingStopReason;
}

export interface MeetingQuotePreview {
  messageId: string;
  author: string;
  agent?: AgentId;
  excerpt: string;
}

export type RunKind = 'direct' | 'lead' | 'council' | 'meeting';

export type RunStatus = TrackStatus;

export interface RunRecord {
  runId: string;
  sessionId: string;
  messageId: string;
  kind: RunKind;
  status: RunStatus;
  primaryAgent: AgentId;
  participants?: AgentId[];
  chairAgent?: AgentId;
  parentRunId?: string;
  expectedAgents?: AgentId[];
  round?: number;
  maxRounds?: number;
  trackCount: number;
  activeTrackCount: number;
  createdAt: string;
  updatedAt: string;
  finishedAt?: string;
  durationMs?: number;
  error?: string;
  text?: string;
  artifactPath?: string;
  toolEvents?: ToolEventItem[];
}

export interface WorkspaceFileEntry {
  path: string;
  name: string;
  isDir: boolean;
}

export interface BlackboardDecision {
  id: string;
  text: string;
  pinned: boolean;
  source: 'user' | 'auto';
  createdAt: string;
  updatedAt: string;
}

export interface BlackboardCheckpoint {
  id: string;
  fromIndex: number;
  toIndex: number;
  messageIds: string[];
  summary: string;
  generator: 'dsh' | 'deterministic';
  digest: string;
  createdAt: string;
}

export interface BlackboardArtifactPointer {
  id: string;
  label: string;
  path: string;
  agent?: AgentId;
  kind: 'subtask' | 'council' | 'file' | 'other';
  summary?: string;
  createdAt: string;
}

export interface SessionBlackboard {
  goal?: string;
  currentTask?: string;
  decisions: BlackboardDecision[];
  modifiedFiles: string[];
  lastBuildStatus?: {
    ok: boolean;
    command?: string;
    summary: string;
    at: string;
    source?: 'tool' | 'command' | 'manual';
    stale?: boolean;
  };
  artifacts: BlackboardArtifactPointer[];
  openBlockers: string[];
  checkpoints: BlackboardCheckpoint[];
  updatedAt: string;
}

export type MemoryCategory = 'convention' | 'command' | 'constraint' | 'architecture' | 'preference' | 'note';

export interface WorkspaceMemoryEntry {
  id: string;
  text: string;
  enabled: boolean;
  source: 'tape' | 'agents_md' | 'claude_md';
  filePath: string;
  category?: MemoryCategory;
  updatedAt?: string;
}

export interface ExternalMemorySourceInfo {
  source: 'agents_md' | 'claude_md';
  path: string;
  enabled: boolean;
  preview: string;
  chars: number;
}

export interface WorkspaceMemorySnapshot {
  workspacePath: string;
  tapeMemoryPath: string;
  entries: WorkspaceMemoryEntry[];
  externalFiles: ExternalMemorySourceInfo[];
  compiledText: string;
  compiledDigest: string;
  updatedAt: string;
}

/** Global personal habits stored in `~/.tape/user-preferences.md`. */
export interface UserPreferencesSnapshot {
  filePath: string;
  entries: WorkspaceMemoryEntry[];
  compiledText: string;
  compiledDigest: string;
  updatedAt?: string;
}

export interface MemorySuggestion {
  id: string;
  text: string;
  category: MemoryCategory;
  reason: string;
  dismissed?: boolean;
  accepted?: boolean;
}

export interface ImageAttachment {
  id: string;
  name: string;
  mimeType: string;
  path: string;
  sizeBytes: number;
  dataUrl?: string;
}

export interface ComposerAttachment {
  id: string;
  kind: 'image' | 'file' | 'folder' | 'git-diff';
  name: string;
  path: string;
  mimeType?: string;
  sizeBytes?: number;
  previewDataUrl?: string;
  excerpt?: string;
}

export interface PickComposerAttachmentsOptions {
  mode?: 'any' | 'image' | 'folder';
  workspacePath?: string;
}

export interface QueuedPromptItem {
  /** Auto-dispatch only after this turn and any intervening work finish successfully. */
  afterMessageId?: string;
  contextPrefix?: string;
  meetingConfig?: Partial<MeetingConfig>;
  replyToMessageId?: string;
  routing?: {
    models: Partial<Record<AgentId, string>>;
    approvalMode?: ApprovalMode;
    aiReviewer?: TaskReviewEngine;
    leadWorkerRouting?: LeadWorkerRouting;
    antiEffort?: ReasoningEffort;
    codexReasoningEffort?: SendMessageOptions['codexReasoningEffort'];
    leadMaxRounds?: number;
    leadMaxDelegations?: number;
    councilMaxRounds?: number;
    participants?: AgentId[];
    chairAgent?: AgentId;
  };
  id: string;
  text: string;
  createdAt: string;
  attachments?: ImageAttachment[];
  fileAttachments?: ComposerAttachment[];
  referencedSessionIds?: string[];
  mode?: ChatMode;
  agent?: AgentId;
}

export interface SessionReferenceRef {
  sessionId: string;
  title: string;
  workspacePath?: string;
}

export interface DiscoveredCapabilityItem {
  id: string;
  kind: 'mcp' | 'skill' | 'rule';
  name: string;
  scope: 'global' | 'workspace';
  engine: AgentId | 'shared';
  path?: string;
  detail?: string;
}

export interface CapabilitiesSnapshot {
  workspacePath: string;
  items: DiscoveredCapabilityItem[];
  refreshedAt: string;
}

/**
 * Exact pointer to a message whose full text was preserved outside the prompt
 * budget, so a summarized context entry can be expanded losslessly later.
 */
export interface LosslessMessagePointer {
  messageId: string;
  path: string;
  totalChars: number;
}

export interface ContextReceipt {
  source: 'direct' | 'lead' | 'council' | 'meeting';
  sessionId?: string;
  totalSessionMessages: number;
  scannedRange: { startIndex: number; endIndex: number };
  includedMessageIds: string[];
  omittedCount: number;
  pinnedIncluded: boolean;
  /** Per-message coverage state: delivered in full, or summarized with an exact pointer */
  coverageStates?: Record<string, 'full' | 'summary_with_pointer'>;
  losslessPointers?: LosslessMessagePointer[];
  /** Digest of the full pinnedContext actually delivered (only set when delivered unclipped) */
  pinnedDigest?: string;
  /** Digest of workspace memory rules delivered in the static prefix */
  workspaceMemoryDigest?: string;
  workspaceMemoryCount?: number;
  referencedSessionIds?: string[];
  blackboardIncluded?: boolean;
  checkpointCount?: number;
  attachmentCount?: number;
  truncated: boolean;
  truncationReasons: string[];
  deliveredChars: number;
  budgetChars: number;
  capsuleDigest: string;
  deliveredTo: AgentId[];
  round1PeerIsolated?: boolean;
  createdAt: string;
}

export interface ChatMessage extends ModelEffortMetadata {
  id: string;
  clientRequestId?: string;
  nativeGuidance?: { jobId: string; messageId: string; agent: AgentId; position?: GuidancePosition };
  runId?: string;
  parentRunId?: string;
  role: 'user' | 'assistant' | 'system';
  agent?: AgentId;
  text: string;
  thinking?: string;
  blocks?: MessageBlock[];
  approvals?: ApprovalAuditEntry[];
  operationContinuation?: boolean;
  workspaceCommand?: {
    workspacePath: string;
    command: string;
    status: 'applied' | 'failed' | 'canceled';
    exitCode?: number;
    output: string;
    analysis?: string;
  };
  toolEvents?: ToolEventItem[];
  usage?: TokenUsage;
  status?: TrackStatus;
  error?: string;
  failureKind?: FailureKind;
  artifactPath?: string;
  sourceUntrusted?: boolean;
  networkAccess?: 'enabled' | 'disabled';
  interruptionReason?: 'steered';
  councilAbsentAgents?: AgentId[];
  councilQuorumMet?: boolean;
  councilSnapshotId?: string;
  councilSnapshotOrigin?: { sessionId: string; messageId: string };
  jobId?: string;
  engineSessionId?: string;
  mode?: ChatMode;
  contextReceipt?: ContextReceipt;
  attachments?: ImageAttachment[];
  fileAttachments?: ComposerAttachment[];
  referencedSessions?: SessionReferenceRef[];
  memorySuggestions?: MemorySuggestion[];
  leadRound?: number;
  leadMaxRounds?: number;
  leadMaxDelegations?: number;
  subtasks?: LeadSubtask[];
  councilRound?: number;
  councilMaxRounds?: number;
  councilParticipants?: AgentId[];
  councilExpectedAgents?: AgentId[];
  councilChair?: AgentId;
  councilPhase?: CouncilPhase;
  councilConverged?: boolean;
  councilConvergenceKind?: 'unanimous' | 'partial' | 'none';
  councilEntries?: CouncilEntry[];
  /** Meeting 2.0 group-chat metadata. Optional and additive on legacy messages. */
  meetingRunId?: string;
  meetingTurnIndex?: number;
  meetingPacing?: MeetingPacing;
  meetingRole?: string;
  meetingPassed?: boolean;
  meetingSummary?: boolean;
  replyToMessageId?: string;
  replyToPreview?: MeetingQuotePreview;
  mentions?: MeetingMentionTarget[];
  /** Per-agent model map captured for a Lead run so retries replay the same routing. */
  models?: Partial<Record<AgentId, string>>;
  aiReviewer?: TaskReviewEngine;
  leadWorkerRouting?: LeadWorkerRouting;
  createdAt: string;
  finishedAt?: string;
  durationMs?: number;
}

export interface ThreadSyncState {
  agent: AgentId;
  /** Message IDs actually delivered to (or produced by) this native engine thread */
  coveredMessageIds: string[];
  /** Highest session message index already covered by this native thread */
  lastCoveredIndex: number;
  /** Per-message coverage state for this native thread */
  coverageStates?: Record<string, 'full' | 'summary_with_pointer'>;
  /** Highest session message index folded into a compacted summary */
  compactedWatermarkIndex?: number;
  /** Digest of pinnedContext already delivered to this thread (avoids resending unchanged pinnedContext) */
  pinnedDigest?: string;
  /** Digest of workspace memory already delivered to this thread */
  workspaceMemoryDigest?: string;
  updatedAt: string;
}

/**
 * Commit record for a completed external-thread history import. Its presence
 * (with status `completed`) is the only proof that a takeover finished; an
 * engine binding or a timeline banner alone must never be treated as success.
 */
export interface ExternalImportState {
  agent: AgentId;
  externalSessionId: string;
  status: 'completed';
  mode?: ExternalImportMode;
  /** Number of user/assistant turns copied from the native transcript. */
  messageCount: number;
  importedAt: string;
}

export type LeadWorkerRouting = Partial<Record<AgentId, { model?: string; effort?: ReasoningEffort }>>;

export interface TaskWorkerRoute extends TaskReviewEngine {
  effort?: ReasoningEffort;
}

export interface SessionPreferences {
  approvalMode?: ApprovalMode;
  chatMode?: ChatMode;
  activeAgent?: AgentId;
  leadAgent?: AgentId;
  selectedModels?: Partial<Record<AgentId, string>>;
  leadWorkerRouting?: LeadWorkerRouting;
  antiMode?: 'accept-edits' | 'auto' | 'plan';
  antiEffort?: ReasoningEffort;
  codexSandbox?: 'read-only' | 'workspace-write' | 'danger-full-access';
  codexReasoningEffort?: '' | 'low' | 'medium' | 'high' | 'xhigh';
  councilParticipants?: AgentId[];
  councilChair?: AgentId;
  councilMaxRounds?: number;
  meetingConfig?: Partial<MeetingConfig>;
}

export interface ChatSession {
  id: string;
  title: string;
  workspacePath: string;
  activeAgent: AgentId;
  /** Per-conversation model/runtime habits; absent on legacy sessions. */
  preferences?: SessionPreferences;
  pinned?: boolean;
  archived?: boolean;
  /** Manual sidebar position; absent on legacy sessions. Lower values sort first. */
  sortOrder?: number;
  engineSessions: Partial<Record<AgentId, string>>;
  engineSessionModes?: Partial<Record<AgentId, EngineConnectionMode>>;
  /** Active native bindings were created under a Tape-owned runtime profile. */
  engineProfileVersion?: 1;
  attachedExternalSessions?: Partial<Record<AgentId, string>>;
  contextCursors?: Partial<Record<AgentId, number>>;
  /** Per-native-thread context coverage ledger (replaces lossy AgentId-only cursor) */
  threadSyncStates?: Record<string, ThreadSyncState>;
  /** Completed external-takeover imports keyed by `${agent}:${externalSessionId}`. */
  externalImports?: Record<string, ExternalImportState>;
  pinnedContext?: string;
  blackboard?: SessionBlackboard;
  messages: ChatMessage[];
  promptQueue?: QueuedPromptItem[];
  createdAt: string;
  updatedAt: string;
}

/** Metadata patch accepted by the session store and the IPC bridge. */
export type SessionMetaPatch = Partial<
  Pick<
    ChatSession,
    'title' | 'workspacePath' | 'activeAgent' | 'pinned' | 'archived' | 'preferences' | 'promptQueue'
  >
>;

export interface SessionSummary {
  id: string;
  title: string;
  workspacePath: string;
  activeAgent: AgentId;
  /** Session-scoped runtime habits, mirrored here so the sidebar cache stays current. */
  preferences?: SessionPreferences;
  pinned?: boolean;
  archived?: boolean;
  /** Manual sidebar position; absent until the user drags sessions. */
  sortOrder?: number;
  messageCount: number;
  updatedAt: string;
  hasRunning: boolean;
  lastStatus?: 'completed' | 'failed' | 'canceled' | 'rate_limited';
}

export type RefreshSource = 'native' | 'api' | 'cache' | 'history' | 'builtin' | 'unavailable' | 'unsupported';
export interface RefreshInfo {
  source: RefreshSource;
  checkedAt: string;
  updatedAt?: string;
  stale?: boolean;
  issue?: 'offline' | 'credentials' | 'expired' | 'empty' | 'unsupported';
}

export type ClientAction = 'check' | 'update' | 'enable' | 'disable';
export interface ClientMaintenance {
  kind: 'standalone' | 'managed' | 'external';
  automatic: boolean;
  busy?: boolean;
  checkedAt?: string;
  version?: string;
  result?: 'checked' | 'updated' | 'unchanged' | 'failed' | 'deferred';
}

export interface EngineStatusSnapshot {
  client?: ClientMaintenance;
  modelRefresh?: RefreshInfo;
  quotaRefresh?: RefreshInfo;
  estimatedReset?: boolean;
  agent: AgentId;
  displayName: string;
  state: AgentHealthState;
  activeJobs: number;
  queuedJobs: number;
  configured: boolean;
  enabled?: boolean;
  transport?: 'acp' | 'app-server' | 'dsh' | 'cli' | 'stream-json';
  installed?: boolean;
  detectedPath: string;
  lastError?: string;
  rateLimitUntil?: string;
  todayCalls: number;
  todayUnreportedCalls?: number;
  todayInputTokens: number;
  todayOutputTokens: number;
  todayCachedTokens: number;
  todayDurationMs: number;
  quotaLines?: QuotaLine[];
  planLabel?: string;
  balanceText?: string;
  quotaNote?: string;
  models?: ModelOption[];
}

export interface JobRecordSummary {
  jobId: string;
  agent: AgentId;
  sessionId: string;
  messageId: string;
  label: string;
  cwd: string;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'canceled' | 'rate_limited';
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  exitCode: number | null;
  error: string | null;
  engineSessionId: string | null;
  usage?: TokenUsage;
}

export type ReasoningEffort = '' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface SendMessageOptions {
  clientRequestId?: string;
  approvalMode?: ApprovalMode;
  aiReviewer?: TaskReviewEngine;
  sessionId: string;
  agent: AgentId;
  prompt: string;
  freshEngineSession?: boolean;
  model?: string;
  antiMode?: 'accept-edits' | 'auto' | 'plan';
  antiEffort?: ReasoningEffort;
  codexSandbox?: 'read-only' | 'workspace-write' | 'danger-full-access';
  codexReasoningEffort?: '' | 'low' | 'medium' | 'high' | 'xhigh';
  attachments?: ImageAttachment[];
  fileAttachments?: ComposerAttachment[];
  referencedSessionIds?: string[];
  queuedItemId?: string;
  allowNetworkAccess?: boolean;
}

export interface SendLeadOptions {
  clientRequestId?: string;
  approvalMode?: ApprovalMode;
  aiReviewer?: TaskReviewEngine;
  leadWorkerRouting?: LeadWorkerRouting;
  sessionId: string;
  leadAgent: AgentId;
  prompt: string;
  parentRunId?: string;
  maxRounds?: number;
  maxDelegations?: number;
  model?: string;
  models?: Partial<Record<AgentId, string>>;
  antiMode?: 'accept-edits' | 'auto' | 'plan';
  antiEffort?: ReasoningEffort;
  codexSandbox?: 'read-only' | 'workspace-write' | 'danger-full-access';
  codexReasoningEffort?: '' | 'low' | 'medium' | 'high' | 'xhigh';
  attachments?: ImageAttachment[];
  fileAttachments?: ComposerAttachment[];
  referencedSessionIds?: string[];
  queuedItemId?: string;
  allowNetworkAccess?: boolean;
}

export interface SendCouncilOptions {
  clientRequestId?: string;
  approvalMode?: ApprovalMode;
  sessionId: string;
  prompt: string;
  participants: AgentId[];
  chairAgent: AgentId;
  maxRounds?: number;
  models?: Partial<Record<AgentId, string>>;
  /** Legacy Antigravity override. A unified approval mode takes precedence. */
  antiMode?: 'accept-edits' | 'auto' | 'plan';
  antiEffort?: ReasoningEffort;
  codexReasoningEffort?: '' | 'low' | 'medium' | 'high' | 'xhigh';
  attachments?: ImageAttachment[];
  fileAttachments?: ComposerAttachment[];
  referencedSessionIds?: string[];
  queuedItemId?: string;
}

export interface SendMeetingOptions {
  clientRequestId?: string;
  sessionId: string;
  prompt: string;
  members?: AgentId[];
  host?: MeetingConfig['host'];
  pacing?: MeetingPacing;
  relayRounds?: number;
  autoMaxTurns?: number;
  conciseMode?: boolean;
  roles?: Partial<Record<AgentId, string>>;
  replyToMessageId?: string;
  mentions?: MeetingMentionTarget[];
  continueRound?: boolean;
  summaryOnly?: boolean;
  summaryAgent?: AgentId;
  models?: Partial<Record<AgentId, string>>;
  approvalMode?: ApprovalMode;
  antiMode?: 'accept-edits' | 'auto' | 'plan';
  antiEffort?: ReasoningEffort;
  codexReasoningEffort?: '' | 'low' | 'medium' | 'high' | 'xhigh';
  attachments?: ImageAttachment[];
  fileAttachments?: ComposerAttachment[];
  referencedSessionIds?: string[];
  queuedItemId?: string;
}

export interface NativeSteerTarget {
  jobId: string;
  messageId: string;
  agent: AgentId;
  label: string;
}

export interface NativeGuidanceInput {
  sessionId: string;
  jobId: string;
  clientRequestId: string;
  prompt: string;
  fileAttachments?: ComposerAttachment[];
  referencedSessionIds?: string[];
}

export interface SteerActiveRunOptions extends Omit<SendMessageOptions, 'agent' | 'freshEngineSession'> {
  leadWorkerRouting?: LeadWorkerRouting;
  mode?: ChatMode;
  agent?: AgentId;
  maxRounds?: number;
  maxDelegations?: number;
  models?: Partial<Record<AgentId, string>>;
  participants?: AgentId[];
  chairAgent?: AgentId;
  queuedItemId?: string;
}

export interface SteerActiveRunResult {
  session: ChatSession;
  messageId: string;
  jobId?: string;
  runId?: string;
}

export interface HubStreamEvent {
  type:
    | 'session_updated'
    | 'message_delta'
    | 'message_thinking'
    | 'message_tool'
    | 'message_status'
    | 'approval_requested'
    | 'approval_resolved'
    | 'approval_outcome'
    | 'lead_subtask_updated'
    | 'council_entry_updated'
    | 'meeting_state'
    | 'engine_status'
    | 'schedule_updated'
    | 'bot_status'
    | 'job_event';
  sessionId?: string;
  messageId?: string;
  agent?: AgentId;
  jobId?: string;
  ts: string;
  payload: Record<string, unknown>;
}

export interface HealthProbeResult {
  agent: AgentId;
  ok: boolean;
  version?: string;
  path?: string;
  detail: string;
  transport?: EngineStatusSnapshot['transport'];
  quotaLines?: QuotaLine[];
  authStatus?: 'signed-out' | 'credential-stored' | 'unknown';
}

export type GitFileStatusKind = 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked';
export type GitDiffScope = 'all' | 'staged' | 'unstaged';

export interface GitChangedFile {
  path: string;
  status: GitFileStatusKind;
  staged: boolean;
  unstaged?: boolean;
  additions: number;
  deletions: number;
  binary?: boolean;
}

export interface WorkspaceGitStatusSnapshot {
  workspacePath: string;
  isGitRepo: boolean;
  branch?: string;
  headSha?: string;
  clean: boolean;
  files: GitChangedFile[];
  totalAdditions: number;
  totalDeletions: number;
  error?: string;
  refreshedAt: string;
}

export interface FileDiffResult {
  workspacePath: string;
  path: string;
  status: GitFileStatusKind;
  diff: string;
  truncated: boolean;
  binary?: boolean;
  error?: string;
}

export interface RevertFileResult {
  ok: boolean;
  path: string;
  action?: 'checkout' | 'unstage_and_checkout' | 'deleted_untracked';
  error?: string;
}

export interface CompactThreadResult {
  session: ChatSession;
  agent: AgentId;
  previousEngineSessionId?: string;
  checkpointCreated: boolean;
  reason: 'manual' | 'auto_threshold';
}

export type FilePreviewKind =
  | 'image'
  | 'svg'
  | 'html'
  | 'markdown'
  | 'code'
  | 'text'
  | 'binary'
  | 'directory'
  | 'missing';

export interface FilePreviewEntry {
  name: string;
  isDir: boolean;
  path: string;
}

export interface FilePreviewResult {
  ok: boolean;
  path: string;
  name: string;
  ext: string;
  kind: FilePreviewKind;
  sizeBytes?: number;
  content?: string;
  dataUrl?: string;
  entries?: FilePreviewEntry[];
  truncated?: boolean;
  lineStart?: number;
  lineEnd?: number;
  error?: string;
}

export interface CreateWorkspaceFolderOptions {
  parentDir: string;
  folderName: string;
  initGit?: boolean;
}

export interface CreateWorkspaceFolderResult {
  ok: boolean;
  path?: string;
  gitInitialized?: boolean;
  error?: string;
}

export interface AgentHubApi {
  desktop(id:string, workspace:string, op:import('./desktop-tools').DesktopOperation):Promise<import('./desktop-tools').DesktopResult>;
  onTerminal(listener:(event:import('./desktop-tools').TerminalUpdate)=>void):()=>void;
  getBootstrap: () => Promise<{
    config: AppConfig;
    sessions: SessionSummary[];
    engines: EngineStatusSnapshot[];
    jobs: JobRecordSummary[];
  }>;
  listSessions: () => Promise<SessionSummary[]>;
  reorderSessions: (orderedIds: string[]) => Promise<SessionSummary[]>;
  getSession: (sessionId: string) => Promise<ChatSession | null>;
  createSession: (workspacePath?: string, activeAgent?: AgentId) => Promise<ChatSession>;
  duplicateSession: (sessionId: string, beforeMessageId?: string) => Promise<ChatSession>;
  deleteSession: (sessionId: string) => Promise<{ ok: boolean }>;
  updateSessionMeta: (sessionId: string, patch: SessionMetaPatch) => Promise<ChatSession>;
  updateSessionQueue: (sessionId: string, queue: QueuedPromptItem[], expected?: QueuedPromptItem[]) => Promise<ChatSession>;
  dispatchQueuedPrompt: (sessionId: string, itemId: string, redirect?: boolean) => Promise<{ session: ChatSession }>;
  resetEngineSession: (sessionId: string, agent: AgentId) => Promise<ChatSession>;
  sendMessage: (options: SendMessageOptions) => Promise<{
    session: ChatSession;
    jobId: string;
    messageId: string;
  }>;
  sendLeadTask: (options: SendLeadOptions) => Promise<{
    session: ChatSession;
    messageId: string;
    runId: string;
  }>;
  steerActiveRun: (options: SteerActiveRunOptions) => Promise<SteerActiveRunResult>;
  getNativeSteerTargets: (sessionId: string) => Promise<NativeSteerTarget[]>;
  steerNativeTurn: (options: NativeGuidanceInput) => Promise<ChatMessage>;
  cancelLeadRun: (messageId: string) => Promise<{ canceled: boolean }>;
  sendCouncilTask: (options: SendCouncilOptions) => Promise<{
    session: ChatSession;
    messageId: string;
    runId: string;
  }>;
  cancelCouncilRun: (messageId: string) => Promise<{ canceled: boolean }>;
  sendMeetingMessage: (options: SendMeetingOptions) => Promise<{
    session: ChatSession;
    meetingRunId: string;
    userMessageId?: string;
  }>;
  continueMeetingRound: (
    options: Omit<SendMeetingOptions, 'prompt' | 'continueRound'> & { prompt?: string },
  ) => Promise<{ session: ChatSession; meetingRunId: string }>;
  pauseMeetingRun: (sessionId: string) => Promise<{ paused: boolean }>;
  resumeMeetingRun: (sessionId: string) => Promise<{ resumed: boolean }>;
  cancelMeetingRun: (sessionId: string) => Promise<{ canceled: boolean }>;
  summarizeMeeting: (options: {
    sessionId: string;
    agent?: AgentId;
    models?: Partial<Record<AgentId, string>>;
    antiEffort?: ReasoningEffort;
    codexReasoningEffort?: '' | 'low' | 'medium' | 'high' | 'xhigh';
    pinToBlackboard?: boolean;
  }) => Promise<{ session: ChatSession; messageId: string }>;
  insertMeetingDivider: (sessionId: string, label?: string) => Promise<ChatSession>;
  cancelJob: (jobId: string) => Promise<{ canceled: boolean; status: string }>;
  cancelAllJobs: () => Promise<{ ok: boolean }>;
  listPendingApprovals: () => Promise<ApprovalRequest[]>;
  revokeConversationApprovals: (sessionId: string) => Promise<{ removedCount: number }>;
  getConversationFullAccess: (sessionId: string) => Promise<boolean>;
  setConversationFullAccess: (sessionId: string, enabled: boolean, authorization?: string) => Promise<{ approvedCount: number }>;
  resolveApproval: (
    requestId: string,
    decision: ApprovalDecision,
    note?: string,
    options?: ApprovalResolveOptions,
  ) => Promise<{ ok: boolean; error?: string }>;
  listApprovalRules: (workspacePath?: string) => Promise<ApprovalRule[]>;
  removeApprovalRule: (ruleId: string) => Promise<{ ok: boolean }>;
  clearApprovalRules: (workspacePath?: string) => Promise<{ ok: boolean; removedCount: number }>;
  listApprovalAudit: (limit?: number) => Promise<ApprovalAuditEntry[]>;
  getEngines: () => Promise<EngineStatusSnapshot[]>;
  maintainClient: (agent: AgentId, action: ClientAction, english?: boolean) => Promise<ClientMaintenance | null>;
  probeEngine: (agent: AgentId, liveCheck?: boolean | 'account') => Promise<HealthProbeResult>;
  openEngineSignIn: (agent: AgentId) => Promise<{ requiresCode: true } | void>;
  submitEngineSignInCode: (agent: AgentId, code: string) => Promise<void>;
  probeWorkspaceCommand: () => Promise<
    | { status: 'ready'; shell: string }
    | { status: 'blocked'; reason: 'platform' | 'setup'; detail?: string }
    | { status: 'unverified'; reason: 'timeout' | 'probe'; detail?: string }
  >;
  refreshAgyQuota: () => Promise<QuotaLine[]>;
  refreshAllQuotasAndModels: () => Promise<EngineStatusSnapshot[]>;
  discoverExternalTasks: (workspacePath?: string) => Promise<ExternalDiscoverySnapshot>;
  attachExternalSession: (
    sessionId: string,
    agent: AgentId,
    externalSessionId: string,
    meta?: ExternalImportOptions,
  ) => Promise<ChatSession>;
  importExternalSession: (
    agent: AgentId,
    externalSessionId: string,
    workspacePath: string,
    options?: ExternalImportOptions,
  ) => Promise<ChatSession>;
  listRuns: (sessionId?: string, limit?: number) => Promise<RunRecord[]>;
  retryLeadSubtask: (sessionId: string, messageId: string, subtaskId: string, routing?: TaskWorkerRoute) => Promise<ChatSession>;
  retryCouncilEntry: (
    sessionId: string,
    messageId: string,
    entryId: string,
    mode?: 'original' | 'current',
  ) => Promise<ChatSession>;
  listWorkspaceFiles: (workspacePath: string, query?: string, limit?: number) => Promise<WorkspaceFileEntry[]>;
  truncateSessionMessages: (sessionId: string, keepCount: number) => Promise<ChatSession>;
  setPinnedContext: (sessionId: string, pinnedContext: string) => Promise<ChatSession>;
  getWorkspaceMemory: (workspacePath: string) => Promise<WorkspaceMemorySnapshot>;
  saveWorkspaceMemoryEntry: (
    workspacePath: string,
    entry: { id?: string; text: string; enabled?: boolean; category?: MemoryCategory },
  ) => Promise<WorkspaceMemorySnapshot>;
  deleteWorkspaceMemoryEntry: (workspacePath: string, entryId: string) => Promise<WorkspaceMemorySnapshot>;
  getUserPreferences: () => Promise<UserPreferencesSnapshot>;
  saveUserPreference: (entry: {
    id?: string;
    text: string;
    enabled?: boolean;
    category?: MemoryCategory;
  }) => Promise<UserPreferencesSnapshot>;
  deleteUserPreference: (entryId: string) => Promise<UserPreferencesSnapshot>;
  toggleExternalMemorySource: (
    workspacePath: string,
    source: 'agents_md' | 'claude_md',
    enabled: boolean,
  ) => Promise<WorkspaceMemorySnapshot>;
  bootstrapWorkspaceMemory: (
    workspacePath: string,
  ) => Promise<{ memory: WorkspaceMemorySnapshot; addedCount: number }>;
  pruneWorkspaceMemory: (
    workspacePath: string,
  ) => Promise<{
    removedCount: number;
    keptCount: number;
    state: WorkspaceMemorySnapshot;
  }>;
  updateSessionBlackboard: (
    sessionId: string,
    patch: { goal?: string; addDecision?: string; removeDecisionId?: string; toggleDecisionId?: string },
  ) => Promise<ChatSession>;
  compactSessionBlackboard: (sessionId: string) => Promise<ChatSession>;
  compactEngineThread: (sessionId: string, agent: AgentId) => Promise<CompactThreadResult>;
  dismissMemorySuggestion: (
    sessionId: string,
    messageId: string,
    suggestionId: string,
    accept: boolean,
  ) => Promise<{ session: ChatSession; memory?: WorkspaceMemorySnapshot }>;
  saveAttachment: (input: { name: string; mimeType: string; base64: string }) => Promise<ImageAttachment>;
  pickComposerAttachments: (opts?: PickComposerAttachmentsOptions) => Promise<ComposerAttachment[]>;
  getPathForFile: (file: File) => string;
  describeDroppedAttachments: (paths: string[]) => Promise<ComposerAttachment[]>;
  discoverCapabilities: (workspacePath?: string) => Promise<CapabilitiesSnapshot>;
  getGitStatus: (workspacePath: string) => Promise<WorkspaceGitStatusSnapshot>;
  getFileDiff: (workspacePath: string, relPath: string, scope?: GitDiffScope) => Promise<FileDiffResult>;
  revertWorkspaceFile: (
    workspacePath: string,
    relPath: string,
    opts?: { allowDeleteUntracked?: boolean },
  ) => Promise<RevertFileResult>;
  exportSessionMarkdown: (
    sessionId: string,
    destination?: 'file' | 'clipboard',
  ) => Promise<{ ok: boolean; filePath?: string; canceled?: boolean }>;
  getConfig: () => Promise<AppConfig>;
  markSetupGuideShown: () => Promise<void>;
  saveConfig: (config: AppConfig) => Promise<AppConfig>;
  resetConfig: () => Promise<AppConfig>;
  autoDetectPaths: () => Promise<AppConfig>;
  pickWorkspaceFolder: (title?: string) => Promise<string | null>;
  pickDirectory: (opts?: { title?: string; defaultPath?: string }) => Promise<string | null>;
  createWorkspaceFolder: (options: CreateWorkspaceFolderOptions) => Promise<CreateWorkspaceFolderResult>;
  updateTape: (action: import('./tape-update').TapeUpdateAction, english?: boolean) => Promise<import('./tape-update').TapeUpdateState>;
  getRuntimeInfo: () => Promise<RuntimeInfoSnapshot>;
  exportDiagnostics: () => Promise<ExportDiagnosticsResult>;
  openRuntimePath: (
    target: 'dataDir' | 'crashLog' | 'workspace' | 'logsDir',
    workspacePath?: string,
  ) => Promise<{ ok: boolean; error?: string }>;
  readFilePreview: (
    rawTarget: string,
    opts?: { workspacePath?: string; workspaceImageOnly?: boolean },
  ) => Promise<FilePreviewResult>;
  openExternalTarget: (
    rawTarget: string,
    mode: 'open' | 'reveal' | 'browser',
    opts?: { workspacePath?: string },
  ) => Promise<{ ok: boolean; error?: string }>;
  listJobs: (limit?: number) => Promise<JobRecordSummary[]>;
  setThemeOverlay: (theme: 'dark' | 'light') => Promise<void>;
  listSchedules: () => Promise<ScheduledTask[]>;
  saveSchedule: (input: ScheduledTaskInput) => Promise<ScheduledTask>;
  deleteSchedule: (id: string) => Promise<{ ok: boolean }>;
  toggleSchedule: (id: string, enabled: boolean) => Promise<ScheduledTask | null>;
  runScheduleNow: (
    id: string,
  ) => Promise<{ ok: boolean; sessionId?: string; error?: string }>;
  getBotStatus: () => Promise<BotStatusSnapshot>;
  testBotConnection: (
    channel: 'telegram' | 'feishu' | 'genericWebhook',
  ) => Promise<{ ok: boolean; detail: string }>;
  restartBotBridge: () => Promise<BotStatusSnapshot>;
  getExtensions: (workspacePath?: string) => Promise<ExtensionsSnapshot>;
  importSkillFolder: (srcDir?: string, title?: string) => Promise<TapeSkillItem | null>;
  importSkillUrl: (rawUrl: string, customName?: string) => Promise<TapeSkillItem>;
  toggleSkill: (id: string, enabled: boolean) => Promise<TapeSkillItem | null>;
  deleteSkill: (id: string) => Promise<{ ok: boolean }>;
  saveMcpServer: (input: TapeMcpServer) => Promise<TapeMcpServer>;
  importMcpJson: (rawJson: string) => Promise<TapeMcpServer[]>;
  deleteMcpServer: (id: string) => Promise<{ ok: boolean }>;
  toggleMcpServer: (id: string, enabled: boolean) => Promise<TapeMcpServer | null>;
  syncMcpToEngines: () => Promise<McpSyncResult>;
  testMcpServer: (id: string) => Promise<{ ok: boolean; detail: string }>;
  importPluginFolder: (srcDir?: string, title?: string) => Promise<TapePluginItem | null>;
  togglePlugin: (id: string, enabled: boolean) => Promise<TapePluginItem | null>;
  deletePlugin: (id: string) => Promise<{ ok: boolean }>;
  onEvent: (listener: (event: HubStreamEvent) => void) => () => void;
}
