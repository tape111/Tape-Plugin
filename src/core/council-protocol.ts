import { AGENT_IDS, DEFAULT_AGENT_IDS as DEFAULT_PARTICIPANTS } from '../shared/agents';
import type { AgentId, CouncilEntry, CouncilStance } from '../shared/types';



const MAX_PROMPT_OUTPUT_CHARS = 2000;
const STANCE_TAG_RE = /\[\s*stance\s*[:：]\s*(approve|amend|object)\s*\]/i;

function isCouncilAgentId(value: unknown): value is AgentId {
  return typeof value === 'string' && (AGENT_IDS as string[]).includes(value);
}

export function clampCouncilRounds(value?: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 2;
  return Math.min(3, Math.max(1, Math.trunc(value)));
}

export function normalizeCouncilParticipants(list?: AgentId[]): AgentId[] {
  const participants: AgentId[] = [];
  if (Array.isArray(list)) {
    for (const candidate of list) {
      if (!isCouncilAgentId(candidate) || participants.includes(candidate)) continue;
      participants.push(candidate);
    }
  }
  return participants.length >= 2 ? participants : [...DEFAULT_PARTICIPANTS];
}

function truncateForPrompt(text: string, max = MAX_PROMPT_OUTPUT_CHARS): string {
  const normalized = typeof text === 'string' ? text : String(text ?? '');
  if (normalized.length <= max) return normalized;
  const marker = `\n…[truncated ${normalized.length - max} chars]`;
  return `${normalized.slice(0, Math.max(0, max - marker.length))}${marker}`;
}

const SHARED_CONTEXT_HEADING =
  'Shared pre-Council session context (identical for all participants; Round 1 proposals remain isolated):';

function normalizeSharedContext(sharedContext?: string): string {
  return typeof sharedContext === 'string' ? sharedContext.trim() : '';
}

/**
 * Parses a leading or standalone `[STANCE: approve|amend|object]` tag.
 * The tag (and its now-empty line) is removed from `cleanText`.
 * A missing tag defaults to `amend` so an unparseable critique never looks
 * like consensus.
 */
export function parseCouncilStance(text: string): { stance: CouncilStance; cleanText: string } {
  const source = typeof text === 'string' ? text : '';
  const lines = source.split(/\r?\n/);
  let stance: CouncilStance | null = null;
  const kept: string[] = [];

  for (const line of lines) {
    if (stance === null) {
      const match = STANCE_TAG_RE.exec(line);
      if (match && line.slice(0, match.index ?? 0).trim() === '') {
        stance = match[1].toLowerCase() as CouncilStance;
        const remainder = line.slice((match.index ?? 0) + match[0].length).trim();
        if (remainder) kept.push(remainder);
        continue;
      }
    }
    kept.push(line);
  }

  return {
    stance: stance ?? 'amend',
    cleanText: (stance === null ? source : kept.join('\n')).trim(),
  };
}

export function buildCouncilProposalPrompt(opts: {
  userPrompt: string;
  agent: AgentId;
  participants: AgentId[];
  sharedContext?: string;
}): string {
  const peers = opts.participants.filter((agent) => agent !== opts.agent);
  const peerList = peers.length > 0 ? peers.join(', ') : '(none)';
  const sharedContext = normalizeSharedContext(opts.sharedContext);

  // Stable role, isolation constraints, and the output template come first.
  // The first line keeps the "Round 1 (independent proposal)" marker.
  const parts: string[] = [
    `You are engine ${opts.agent}, participating in Round 1 (independent proposal) of a multi-agent Council.`,
    `The Council participants are: ${opts.participants.join(', ')}.`,
    `You are drafting independently and cannot see the other participants' proposals (${peerList}) yet.`,
    "Do NOT inspect Tape's data/sessions or data/jobs directories to peek at other participants' Round 1 proposals.",
    'Analyze the request in read-only / planning mode. Do NOT modify, create, or delete any files, and do not run commands that change the workspace.',
    '',
    'Produce a concise, structured proposal with exactly these sections:',
    '1. Core Approach — the recommended solution and why.',
    '2. Key Tradeoffs/Risks — alternatives considered, risks, and mitigations.',
    '3. Actionable Steps — an ordered, concrete implementation plan.',
    'Keep it focused and self-contained. Do not delegate work or ask other agents to act.',
  ];
  if (sharedContext) parts.push('', SHARED_CONTEXT_HEADING, sharedContext);
  parts.push('', 'User request:', opts.userPrompt);
  return parts.join('\n');
}

export function buildCouncilCritiquePrompt(opts: {
  userPrompt: string;
  agent: AgentId;
  round: number;
  maxRounds: number;
  previousEntries: Array<{ entry: CouncilEntry; finalFilePath?: string }>;
  sharedContext?: string;
  reusingRound1Thread?: boolean;
}): string {
  const reusingRound1Thread = opts.reusingRound1Thread === true;
  const sharedContext = reusingRound1Thread ? '' : normalizeSharedContext(opts.sharedContext);

  // Fixed review rules and the stance-tag contract stay at the front; the
  // request, shared background, and peer outputs are appended at the end.
  const parts: string[] = [
    `You are engine ${opts.agent}, reviewing peer responses in a multi-agent Council.`,
    "Review the other participants' previous-round responses below. Focus on concrete blind spots, conflicts, missing constraints, and improvements.",
    'Stay in read-only / planning mode. Do NOT modify, create, or delete any files.',
  ];
  if (reusingRound1Thread) {
    parts.push(
      'You are reusing your own native Round 1 thread from this Council: the shared pre-Council background is already in that thread, so it is not repeated here. Review only the peers\' latest replies below.',
    );
  }
  parts.push(
    '',
    'Start your reply on line 1 with exactly one stance tag: [STANCE: approve], [STANCE: amend], or [STANCE: object].',
    'Use approve when the current direction is safe and complete, amend when concrete changes are needed, and object when the approach is unsafe or wrong.',
    'After the tag, write a concise critique or revision — do not restate the whole proposal.',
    'Stay concise and concrete: name the conflict or gap, then state the revision you recommend.',
    '',
    `Round ${opts.round} of ${opts.maxRounds} (critique).`,
  );
  if (sharedContext) parts.push('', SHARED_CONTEXT_HEADING, sharedContext);
  parts.push('', 'User request:', opts.userPrompt, '', 'Previous round responses:');

  if (opts.previousEntries.length === 0) {
    parts.push('(none)');
  }
  opts.previousEntries.forEach(({ entry, finalFilePath }, index) => {
    parts.push(
      `--- Peer ${index + 1}: agent=${entry.agent}, round=${entry.round}, phase=${entry.phase}, stance=${entry.stance}, status=${entry.status} ---`,
    );
    if (entry.error) parts.push(`Error: ${entry.error}`);
    if (finalFilePath) parts.push(`Full output file: ${finalFilePath}`);
    parts.push(truncateForPrompt(entry.text || 'empty'));
  });

  return parts.join('\n');
}

export function buildCouncilVerdictPrompt(opts: {
  userPrompt: string;
  chairAgent: AgentId;
  converged: boolean;
  totalRounds: number;
  entries: Array<{ entry: CouncilEntry; finalFilePath?: string }>;
  sharedContext?: string;
  expectedAgents?: AgentId[];
  absentAgents?: AgentId[];
  quorumMet?: boolean;
}): string {
  const sharedContext = normalizeSharedContext(opts.sharedContext);
  const expectedAgents = Array.isArray(opts.expectedAgents)
    ? opts.expectedAgents.filter(isCouncilAgentId)
    : [];
  const absentAgents = Array.isArray(opts.absentAgents)
    ? opts.absentAgents.filter(isCouncilAgentId)
    : [];
  const incompleteQuorum = absentAgents.length > 0 || opts.quorumMet === false;

  // The chair role and the fixed Chinese four-section contract lead the prompt.
  const parts: string[] = [
    `You are the Council chair (engine ${opts.chairAgent}). Synthesize the multi-agent discussion into one final answer for the user.`,
    'Write the final structured synthesis in Chinese Markdown with exactly these four sections:',
    '1. 共识结论（可直接执行）',
    '2. 关键采纳与修订点',
    '3. 剩余分歧与需人工拍板项',
    '4. 推荐下一步行动',
    'Resolve conflicts, attribute the key points to the supporting agents, and clearly separate consensus from open disagreements. Do not edit files.',
    '',
    `The Council ${opts.converged ? 'converged early' : 'finished'} after ${opts.totalRounds} round(s).`,
  ];
  if (incompleteQuorum) {
    const seatList = absentAgents.length > 0 ? absentAgents.join(', ') : '未提供/unknown';
    const expectedList = expectedAgents.length > 0 ? ` (expected seats: ${expectedAgents.join(', ')})` : '';
    parts.push(
      '',
      'Quorum notice: not all expected Council seats completed this session.',
      `Absent/failed seats (未参与/缺席席位): ${seatList}${expectedList}.`,
      'You MUST explicitly declare every absent or failed seat in section 3 using the exact label 未参与/缺席席位.',
      'You MUST mark the consensus as `partial` (部分共识) rather than unanimous (全体一致). Never describe the result as unanimous.',
    );
  }
  if (sharedContext) parts.push('', SHARED_CONTEXT_HEADING, sharedContext);
  parts.push('', 'User request:', opts.userPrompt, '', 'Discussion transcript:');

  if (opts.entries.length === 0) {
    parts.push('(no entries)');
  }
  opts.entries.forEach(({ entry, finalFilePath }, index) => {
    parts.push(
      `--- Entry ${index + 1}: agent=${entry.agent}, round=${entry.round}, phase=${entry.phase}, stance=${entry.stance}, status=${entry.status} ---`,
    );
    if (entry.error) parts.push(`Error: ${entry.error}`);
    if (finalFilePath) parts.push(`Full output file: ${finalFilePath}`);
    parts.push(truncateForPrompt(entry.text || 'empty'));
  });

  return parts.join('\n');
}
