export const AGENT_CATALOG = {
  anti: { name: 'Antigravity', short: 'Antigravity', role: '统筹规划与落地执行', protocol: 'acp', effort: 'anti', history: true, extensions: true, defaultEnabled: true },
  codex: { name: 'Codex', short: 'Codex', role: '方案评审与深度推理', protocol: 'app-server', effort: 'codex', history: true, extensions: true, defaultEnabled: true },
  dsh: { name: 'DeepSeek Harness', short: 'DSH', role: '长程任务与批量验证', protocol: 'dsh', effort: null, history: true, extensions: true, defaultEnabled: true },
  opencode: { name: 'OpenCode', short: 'OpenCode', role: '可切换模型服务的编程代理', protocol: 'acp', effort: null, history: true, extensions: false, defaultEnabled: false },
  claude: { name: 'Claude Agent', short: 'Claude', role: '通过官方接口运行 Claude', protocol: 'stream-json', effort: null, history: true, extensions: false, defaultEnabled: false },
} as const;

export type AgentId = keyof typeof AGENT_CATALOG;
export const AGENT_IDS = Object.keys(AGENT_CATALOG) as AgentId[];
export const DEFAULT_AGENT_IDS = AGENT_IDS.filter((agent) => AGENT_CATALOG[agent].defaultEnabled);
export const EXTENSION_AGENT_IDS = AGENT_IDS.filter((agent) => AGENT_CATALOG[agent].extensions);

export function isAgentId(value: unknown): value is AgentId {
  return typeof value === 'string' && Object.hasOwn(AGENT_CATALOG, value);
}

export function agentValues<T>(getValue: (agent: AgentId) => T): Record<AgentId, T> {
  return Object.fromEntries(AGENT_IDS.map((agent) => [agent, getValue(agent)])) as Record<AgentId, T>;
}

export const AGENT_LABELS = agentValues((agent) => AGENT_CATALOG[agent].short);

export function selectableAgents(
  engines: ReadonlyArray<{ agent: AgentId; enabled?: boolean }>,
  active?: AgentId,
): AgentId[] {
  const enabled = new Map(engines.map((engine) => [engine.agent, engine.enabled]));
  return AGENT_IDS.filter((agent) => agent === active || (enabled.get(agent) ?? AGENT_CATALOG[agent].defaultEnabled));
}
