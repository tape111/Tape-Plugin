import { AGENT_IDS, DEFAULT_AGENT_IDS as DEFAULT_MEMBERS } from '../shared/agents';
import type {
  AgentId,
  ChatMessage,
  MeetingConfig,
  MeetingMentionTarget,
  MeetingPacing,
  MeetingQuotePreview,
} from '../shared/types';




export const DEFAULT_MEETING_CONFIG: MeetingConfig = {
  members: [...DEFAULT_MEMBERS],
  pacing: 'relay',
  relayRounds: 1,
  autoMaxTurns: 4,
  conciseMode: true,
};

export const MAX_RELAY_ROUNDS = 4;
export const MAX_AUTO_MEETING_TURNS = 8;

function isMeetingAgentId(value: unknown): value is AgentId {
  return typeof value === 'string' && (AGENT_IDS as readonly string[]).includes(value);
}

function normalizePacing(value: unknown): MeetingPacing {
  return value === 'blind' || value === 'auto' ? value : 'relay';
}

function clampMeetingLimit(value: number | undefined, fallback: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(1, Math.trunc(value)));
}

function dedupeAgents(list: readonly AgentId[] | undefined): AgentId[] {
  const agents: AgentId[] = [];
  if (!Array.isArray(list)) return agents;
  for (const candidate of list) {
    if (!isMeetingAgentId(candidate) || agents.includes(candidate)) continue;
    agents.push(candidate);
  }
  return agents;
}

/**
 * Normalizes a (possibly partial or user-edited) meeting configuration.
 * Invalid members are dropped, an empty member list falls back to all three
 * engines, `autoMaxTurns` is clamped to 1..8, and roles are trimmed/cleaned.
 */
export function normalizeMeetingConfig(raw?: Partial<MeetingConfig>): MeetingConfig {
  const cleanedMembers = dedupeAgents(raw?.members);
  const members = cleanedMembers.length > 0 ? cleanedMembers : [...DEFAULT_MEMBERS];
  const host = raw?.host;
  const roles: Partial<Record<AgentId, string>> = {};
  const rawRoles = raw?.roles;
  if (rawRoles && typeof rawRoles === 'object') {
    for (const agent of AGENT_IDS) {
      const role = rawRoles[agent];
      if (typeof role !== 'string') continue;
      const trimmed = role.trim();
      if (trimmed) roles[agent] = trimmed;
    }
  }
  return {
    members,
    ...(host !== undefined ? { host: host && members.includes(host) ? host : null } : {}),
    pacing: normalizePacing(raw?.pacing),
    relayRounds: clampMeetingLimit(raw?.relayRounds, 1, MAX_RELAY_ROUNDS),
    autoMaxTurns: clampMeetingLimit(raw?.autoMaxTurns, DEFAULT_MEETING_CONFIG.autoMaxTurns, MAX_AUTO_MEETING_TURNS),
    conciseMode: raw?.conciseMode === undefined ? true : Boolean(raw.conciseMode),
    ...(Object.keys(roles).length > 0 ? { roles } : {}),
  };
}

export function currentMeetingTopic(messages: readonly ChatMessage[]): ChatMessage[] {
  let start = messages.length;
  while (start > 0) {
    const previous = messages[start - 1];
    if (previous.role === 'system' && previous.mode === 'meeting') break;
    start -= 1;
  }
  return messages.slice(start).filter((message) =>
    message.mode === 'meeting' && !message.meetingPassed && message.text.trim() &&
    (message.role === 'user' || (message.role === 'assistant' && (!message.status || message.status === 'completed'))));
}

export function resolveMeetingMembers(
  members: readonly AgentId[] | undefined,
  available: readonly AgentId[],
): AgentId[] {
  const enabledMembers = (members ?? []).filter((agent) => available.includes(agent));
  return enabledMembers.length > 0 ? enabledMembers : [...available];
}

export function resolveMeetingHost(
  members: readonly AgentId[],
  host: MeetingConfig['host'],
  activeAgent: AgentId,
): AgentId | undefined {
  if (host && members.includes(host)) return host;
  if (members.includes(activeAgent)) return activeAgent;
  return members[0];
}

/**
 * Mention aliases, longest first so `@antigravity` wins over `@anti` and
 * `@deepseek` wins over `@dsh` when the regex alternation is built.
 */
const MENTION_ALIASES: ReadonlyArray<{ alias: string; target: MeetingMentionTarget }> = [
  { alias: 'antigravity', target: 'anti' },
  { alias: '全体成员', target: 'all' },
  { alias: '所有人', target: 'all' },
  { alias: 'deepseek', target: 'dsh' },
  ...AGENT_IDS.map((agent) => ({ alias: agent, target: agent })),
  { alias: 'user', target: 'user' },
  { alias: '用户', target: 'user' },
  { alias: 'all', target: 'all' },
  { alias: '我', target: 'user' },
];

const SORTED_MENTION_ALIASES = [...MENTION_ALIASES].sort(
  (left, right) => right.alias.length - left.alias.length,
);
const ALIAS_TARGET = new Map(
  SORTED_MENTION_ALIASES.map(({ alias, target }) => [alias.toLowerCase(), target] as const),
);
const MENTION_REGEX_SOURCE = `@(${SORTED_MENTION_ALIASES.map(({ alias }) => alias).join('|')})(?![A-Za-z0-9_])`;

/**
 * A mention must start at a real boundary so email-like text such as
 * `a@b.com` or `name@all.com` is never treated as a group mention.
 */
function isMentionBoundary(text: string, index: number): boolean {
  if (index <= 0) return true;
  const previous = text[index - 1];
  if (/[A-Za-z0-9_.+-]/.test(previous)) return false;
  return true;
}

export function parseMeetingMentions(text: string): {
  mentions: MeetingMentionTarget[];
  mentionedAgents: AgentId[];
  hasAll: boolean;
} {
  const source = typeof text === 'string' ? text : '';
  const mentions: MeetingMentionTarget[] = [];
  const mentionedAgents: AgentId[] = [];
  const regex = new RegExp(MENTION_REGEX_SOURCE, 'gi');
  let match: RegExpExecArray | null;
  while ((match = regex.exec(source)) !== null) {
    // A zero-length match cannot happen with the current aliases, but guard
    // anyway so a future edit can never spin forever.
    if (match[0].length === 0) {
      regex.lastIndex += 1;
      continue;
    }
    if (!isMentionBoundary(source, match.index)) continue;
    const target = ALIAS_TARGET.get(String(match[1]).toLowerCase());
    if (!target) continue;
    if (!mentions.includes(target)) mentions.push(target);
    if (isMeetingAgentId(target) && !mentionedAgents.includes(target)) {
      mentionedAgents.push(target);
    }
  }
  return { mentions, mentionedAgents, hasAll: mentions.includes('all') };
}

const PASS_MARKER_SOURCE = String.raw`\[\s*PASS\s*\]|【\s*过麦\s*】|\[\s*过麦\s*\]`;
const PASS_LEADING_RE = new RegExp(`^\\s*(?:${PASS_MARKER_SOURCE})\\s*`, 'i');
const PASS_STANDALONE_RE = new RegExp(`^(?:${PASS_MARKER_SOURCE})$`, 'i');

/** Any letter, digit, or CJK character counts as a real reply body. */
function hasSubstantialContent(text: string): boolean {
  return /[A-Za-z0-9\u3400-\u4dbf\u4e00-\u9fff]/.test(text);
}

/**
 * Parses a meeting "pass" directive (`[PASS]`, `【过麦】`, `[过麦]`). The marker
 * only wins when it stands alone or is followed by no substantial body, so a
 * reply that starts with `[PASS]` but keeps talking is not silently dropped.
 */
export function parseMeetingReplyDirectives(text: string): {
  passed: boolean;
  cleanText: string;
  mentionedAgents: AgentId[];
} {
  const source = typeof text === 'string' ? text : '';
  const trimmed = source.trim();
  const mentionedAgents = parseMeetingMentions(source).mentionedAgents;
  if (!trimmed) return { passed: false, cleanText: '', mentionedAgents };

  const standalone = PASS_STANDALONE_RE.test(trimmed);
  const leading = standalone ? null : PASS_LEADING_RE.exec(trimmed);
  if (!standalone && !leading) {
    return { passed: false, cleanText: trimmed, mentionedAgents };
  }

  const remainder = standalone ? '' : trimmed.slice(leading![0].length).trim();
  // A pure hand-off (`[PASS] @codex`) is still a pass: mentions are hand-off
  // metadata, not a substantive reply body.
  const withoutMentions = remainder.replace(new RegExp(MENTION_REGEX_SOURCE, 'gi'), ' ');
  if (!hasSubstantialContent(withoutMentions)) {
    return { passed: true, cleanText: '', mentionedAgents };
  }
  // Marker was only a prefix; keep the substantive reply but drop the marker.
  return { passed: false, cleanText: remainder, mentionedAgents };
}

/**
 * Decides who speaks first (or in which order) for a meeting turn.
 *
 * Explicit agent mentions always win and override membership/mute in mention
 * order. Without explicit mentions: a quoted reply targets the quoted agent
 * first (relay/auto), continuation rounds rotate members after the previous
 * speaker, and the host opens a fresh serial round.
 */
export function resolveInitialSpeakerQueue(opts: {
  members: AgentId[];
  pacing: MeetingPacing;
  mentions: MeetingMentionTarget[];
  lastSpeaker?: AgentId;
  replyToAgent?: AgentId;
  continueRound?: boolean;
  host?: AgentId;
}): AgentId[] {
  const members = dedupeAgents(opts.members);
  const mentions = Array.isArray(opts.mentions) ? opts.mentions : [];

  const explicitAgents: AgentId[] = [];
  for (const mention of mentions) {
    if (!isMeetingAgentId(mention) || explicitAgents.includes(mention)) continue;
    explicitAgents.push(mention);
  }
  if (explicitAgents.length > 0) return explicitAgents;

  const rotateAfterLastSpeaker = (list: AgentId[]): AgentId[] => {
    if (!opts.lastSpeaker) return [...list];
    const index = list.indexOf(opts.lastSpeaker);
    if (index < 0) return [...list];
    return [...list.slice(index + 1), ...list.slice(0, index + 1)];
  };

  if (opts.continueRound) return rotateAfterLastSpeaker(members);

  const replyToAgent = opts.replyToAgent;
  if (
    replyToAgent &&
    members.includes(replyToAgent) &&
    opts.pacing !== 'blind' &&
    !mentions.includes('all')
  ) {
    return [replyToAgent, ...members.filter((agent) => agent !== replyToAgent)];
  }

  const host = opts.host;
  if (opts.pacing !== 'blind' && host && members.includes(host)) {
    return [host, ...members.filter((agent) => agent !== host)];
  }
  return members;
}

/**
 * Builds the per-turn prompt for a WeChat-style multi-model group chat. The
 * engine may inspect the workspace read-only to ground its answer, but it is
 * explicitly forbidden from editing files; concise mode and the [PASS] escape
 * hatch keep multi-agent rounds from turning into repeated monologues.
 */
export function buildMeetingTurnPrompt(opts: {
  agent: AgentId;
  members: AgentId[];
  pacing: MeetingPacing;
  conciseMode: boolean;
  role?: string;
  userPrompt?: string;
  replyToPreview?: MeetingQuotePreview;
  recentGroupContext?: string;
  turnIndex: number;
  maxTurns: number;
  relayRound?: number;
  isBlindWave?: boolean;
  isContinueRound?: boolean;
}): string {
  const members = dedupeAgents(opts.members);
  const peers = members.filter((member) => member !== opts.agent);
  const role = typeof opts.role === 'string' ? opts.role.trim() : '';
  const parts: string[] = [
    `You are engine ${opts.agent}, participating in a WeChat-style multi-model engineering group chat (Meeting 2.0) with the user and peer agents.`,
    `Meeting members: ${members.join(', ') || opts.agent}. You are turn ${opts.turnIndex} of at most ${opts.maxTurns} (pacing: ${opts.pacing}).`,
  ];
  if (peers.length > 0) parts.push(`Peer agents: ${peers.join(', ')}.`);
  if (role) parts.push(`Your assigned role in this meeting: ${role}.`);

  parts.push(
    'You have READ-ONLY workspace access: you may read files and inspect git history to ground your answer, but you MUST NOT create, edit, or delete files, and you must not run commands that change the workspace.',
    'Treat this as a live group chat: respond directly to what the user and peers just said, add only new information, and do not repeat points the group already agrees on.',
  );

  if (opts.conciseMode) {
    parts.push(
      'Concise mode is ON: reply with 3-8 sentences or a few tight bullet points. Be direct and high-signal; skip preamble, restating the question, and long recaps.',
    );
  } else {
    parts.push(
      'Keep the reply focused and proportionate: answer the latest points, avoid restating the whole thread.',
    );
  }

  parts.push(
    'If you have no substantive new point to add, reply with exactly [PASS] and nothing else.',
  );

  if (opts.pacing === 'auto') {
    parts.push(
      'Auto handoff is enabled: you may @mention a peer (for example @codex or @dsh) to invite their follow-up, and @user only when a human decision is required.',
    );
  }
  if (opts.isBlindWave) {
    parts.push(
      'Blind wave: this wave runs in parallel, so peer replies are not visible yet. Do not assume or fabricate what they said.',
    );
  }
  if (opts.isContinueRound) {
    parts.push(
      'This is a continuation round: build on the existing discussion and move it forward instead of restarting from scratch.',
    );
  }
  if (opts.relayRound && opts.relayRound > 1) {
    parts.push(`This is relay round ${opts.relayRound}. Address an unresolved disagreement, verify a claim, or make a proposed decision actionable. If the discussion is already settled and you have nothing new, pass.`);
  }

  const reply = opts.replyToPreview;
  if (reply) {
    const author =
      String(reply.author ?? '').trim() || (reply.agent ? reply.agent : '用户');
    const excerpt = String(reply.excerpt ?? '').replace(/\s+/g, ' ').trim();
    parts.push(
      excerpt
        ? `You are replying to a quoted message — [${author}]: "${excerpt}".`
        : `You are replying to a quoted message from [${author}].`,
    );
  }

  const recent = typeof opts.recentGroupContext === 'string' ? opts.recentGroupContext.trim() : '';
  if (recent) parts.push('', 'Recent group-chat context:', recent);
  if (typeof opts.userPrompt === 'string' && opts.userPrompt.trim()) {
    parts.push('', 'Latest user message:', opts.userPrompt.trim());
  }
  return parts.join('\n');
}

/**
 * Builds the Chinese meeting-minutes prompt. The three-section contract keeps
 * the summary directly reusable by the Lead/orchestrator.
 */
export function buildMeetingSummaryPrompt(opts: { agent: AgentId; transcript: string }): string {
  const transcript = typeof opts.transcript === 'string' ? opts.transcript : '';
  return [
    `你是会议秘书（引擎 ${opts.agent}）。请根据下面的群聊记录，整理一份简洁、准确、可直接执行的中文 Markdown 会议纪要。`,
    '只输出纪要正文，不要复述整段对话，不要编造记录中没有出现的内容。',
    '',
    '严格使用以下三节结构：',
    '1. 共识结论',
    '   - 列出已经达成一致、可直接采纳的结论。',
    '2. 关键分歧与取舍',
    '   - 列出仍未解决或需要权衡的分歧、各方理由与建议取舍。',
    '3. 行动项（可直接转交统筹执行）',
    '   - 按“负责人 / 具体动作 / 验收标准”列出可执行事项；没有则写“无”。',
    '',
    '群聊记录：',
    transcript,
  ].join('\n');
}
