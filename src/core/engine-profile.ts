import { mkdirSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import type { AgentId } from '../shared/agents';
import type { EngineConnectionMode } from '../shared/types';

export function engineProfilePath(dataDir: string, agent: AgentId): string {
  // Keep Claude's already isolated conversations in place on upgrade.
  if (agent === 'claude') return resolve(dataDir, 'claude-managed');
  return resolve(dataDir, 'engine-profiles', agent);
}

export const CODEX_PROFILE_OPTIONS = ['-c', 'cli_auth_credentials_store="file"'];

interface Connection {
  connectionMode?: EngineConnectionMode;
  credentialEnv?: string[];
}

export function codexProfileOptions(config: Connection): string[] {
  return config.connectionMode === 'local' ? [] : CODEX_PROFILE_OPTIONS;
}

/** Do not bind a resume ID. OpenCode additionally needs explicit ACP cleanup. */
export function canUseEphemeralThread(agent: AgentId, config: Connection): boolean {
  return (agent === 'codex' || agent === 'claude' || agent === 'opencode') && config.connectionMode === 'local';
}

function localHome(env: NodeJS.ProcessEnv): string {
  const home = process.platform === 'win32' ? env.USERPROFILE || env.HOME : env.HOME || env.USERPROFILE;
  return home && isAbsolute(home) ? home : homedir();
}

/** Paths used for reading metadata. All Tape writers must still use engineProfilePath. */
export function engineRuntimeHome(dataDir: string, agent: 'codex' | 'dsh', config: Connection,
  env: NodeJS.ProcessEnv = process.env): string {
  if (config.connectionMode !== 'local') return engineProfilePath(dataDir, agent);
  const explicit = agent === 'codex' ? env.CODEX_HOME : env.DSH_HOME;
  return explicit && isAbsolute(explicit) ? explicit : join(localHome(env), '.' + agent);
}

/** Launch only the selected vendor CLI in its own environment. Never move login
 * files, inject the whole parent environment or use a local home for Tape writes. */
export function engineRuntimeEnv(dataDir: string, agent: AgentId, config: Connection,
  inherited: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = engineProfileEnv(dataDir, agent, inherited, config.credentialEnv);
  if (config.connectionMode !== 'local') return env;
  const home = localHome(inherited);
  env.USERPROFILE = home;
  env.HOME = home;
  for (const name of ['APPDATA','LOCALAPPDATA','XDG_CONFIG_HOME','XDG_DATA_HOME','XDG_CACHE_HOME','XDG_STATE_HOME','XDG_CONFIG_DIRS']) {
    const path = inherited[name];
    if (path && isAbsolute(path)) env[name] = path;
    else delete env[name];
  }
  switch (agent) {
    case 'codex':
    case 'dsh':
      env[agent === 'codex' ? 'CODEX_HOME' : 'DSH_HOME'] = engineRuntimeHome(dataDir, agent, config, inherited);
      break;
    case 'anti':
      delete env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE;
      delete env.AGY_ACP_FORCE_FILE_STORAGE;
      delete env.GEMINI_CLI_HOME;
      if (inherited.GEMINI_CLI_HOME && isAbsolute(inherited.GEMINI_CLI_HOME)) env.GEMINI_CLI_HOME = inherited.GEMINI_CLI_HOME;
      break;
    case 'opencode':
      // Account storage lives with the vendor DB. The launch policy file must
      // never be written into the user's OpenCode configuration directory.
      delete env.OPENCODE_DB;
      if (inherited.OPENCODE_DB && isAbsolute(inherited.OPENCODE_DB)) env.OPENCODE_DB = inherited.OPENCODE_DB;
      env.OPENCODE_CONFIG_DIR = join(engineProfilePath(dataDir, agent), 'local-launch', 'opencode');
      env.XDG_CONFIG_HOME = join(engineProfilePath(dataDir, agent), 'local-launch');
      mkdirSync(env.OPENCODE_CONFIG_DIR, { recursive: true });
      break;
    case 'claude':
      // Local means the CLI's own login. Do not silently override it with a paid API key.
      for (const key of Object.keys(env)) if (key.toUpperCase() === 'ANTHROPIC_API_KEY') delete env[key];
      delete env.CLAUDE_CONFIG_DIR;
      if (inherited.CLAUDE_CONFIG_DIR && isAbsolute(inherited.CLAUDE_CONFIG_DIR)) env.CLAUDE_CONFIG_DIR = inherited.CLAUDE_CONFIG_DIR;
      break;
  }
  return env;
}

const runtimeEnvironment = new Set([
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE', 'COMSPEC', 'OS',
  'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'PROGRAMDATA', 'ALLUSERSPROFILE', 'PUBLIC',
  'USERNAME', 'USER', 'USERDOMAIN', 'LOGNAME', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE',
  'PROCESSOR_ARCHITEW6432', 'PROCESSOR_IDENTIFIER', 'PROCESSOR_LEVEL', 'PROCESSOR_REVISION',
  'LANG', 'LANGUAGE', 'TZ', 'TERM', 'COLORTERM', 'NO_COLOR', 'DISPLAY', 'WAYLAND_DISPLAY',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE', 'GIT_SSL_CAINFO',
]);

const providerEnvironment: Record<AgentId, readonly string[]> = {
  anti: ['GOOGLE_API_KEY', 'GEMINI_API_KEY'],
  codex: ['OPENAI_API_KEY', 'OPENAI_BASE_URL'],
  dsh: ['DEEPSEEK_API_KEY', 'DEEPSEEK_BASE_URL', 'DEEPSEEK_SEARCH_BASE_URL'],
  opencode: [],
  claude: ['ANTHROPIC_API_KEY'],
};

export function normalizeProviderCredentialEnv(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.flatMap((entry: unknown) => {
    const name = typeof entry === 'string' ? entry.trim().toUpperCase() : '';
    return /^[A-Z_][A-Z0-9_]{0,127}$/.test(name) && /(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIALS?)$/.test(name)
      ? [name] : [];
  }))].slice(0, 32);
}

/** Provide private persistent state without changing the requested workspace. */
export function engineProfileEnv(
  dataDir: string,
  agent: AgentId,
  inherited: NodeJS.ProcessEnv = process.env,
  credentialEnv?: string[],
): NodeJS.ProcessEnv {
  const root = engineProfilePath(dataDir, agent);
  const home = join(root, 'home');
  const config = join(root, 'config');
  const data = join(root, 'data');
  const cache = join(root, 'cache');
  const state = join(root, 'state');
  const tmp = join(root, 'tmp');
  const roaming = join(home, 'AppData', 'Roaming');
  const local = join(home, 'AppData', 'Local');
  for (const path of [home, config, data, cache, state, tmp, roaming, local]) {
    mkdirSync(path, { recursive: true });
  }

  const provider = new Set([...providerEnvironment[agent], ...(agent === 'opencode' ? normalizeProviderCredentialEnv(credentialEnv) : [])]);
  const env = Object.fromEntries(Object.entries(inherited).filter(([key]) => {
    const name = key.toUpperCase();
    return runtimeEnvironment.has(name) || /^LC_[A-Z_]+$/.test(name) || provider.has(name);
  }));
  Object.assign(env, {
    HOME: home, USERPROFILE: home, APPDATA: roaming, LOCALAPPDATA: local,
    TEMP: tmp, TMP: tmp, TMPDIR: tmp,
    XDG_CONFIG_HOME: config, XDG_DATA_HOME: data, XDG_CACHE_HOME: cache,
    XDG_STATE_HOME: state, XDG_CONFIG_DIRS: config, XDG_DATA_DIRS: data,
  });

  switch (agent) {
    case 'codex': env.CODEX_HOME = root; break;
    case 'anti':
      env.GEMINI_CLI_HOME = home;
      env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = '1';
      env.AGY_ACP_FORCE_FILE_STORAGE = '1';
      env.AGY_CLI_DISABLE_AUTO_UPDATE = 'true';
      break;
    case 'dsh':
      env.DSH_HOME = root;
      env.ELECTRON_RUN_AS_NODE = '1';
      env.ELECTRON_NO_ATTACH_CONSOLE = '1';
      break;
    case 'opencode':
      env.OPENCODE_DISABLE_AUTOUPDATE = 'true';
      env.OPENCODE_CONFIG_DIR = join(config, 'opencode');
      env.OPENCODE_DB = join(data, 'opencode', 'opencode.db');
      mkdirSync(env.OPENCODE_CONFIG_DIR, { recursive: true });
      mkdirSync(join(data, 'opencode'), { recursive: true });
      break;
    case 'claude':
      env.CLAUDE_CONFIG_DIR = root;
      env.DISABLE_AUTOUPDATER = '1';
      break;
  }
  return env;
}
