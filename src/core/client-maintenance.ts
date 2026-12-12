import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { AgentId, ClientMaintenance } from '../shared/types';
import { engineProfileEnv } from './engine-profile';
import { readJson, writeJsonAtomic } from './fsjson';

export function clientKind(agent: AgentId, path: string): ClientMaintenance['kind'] {
  if (!path || process.platform !== 'win32') return 'external';
  const local = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
  const known = agent === 'anti' ? [join(local,'agy','bin','agy.exe'), join(homedir(),'.local','bin','agy.exe')]
    : agent === 'claude' ? [join(homedir(),'.local','bin','claude.exe')]
    : agent === 'opencode' ? [join(homedir(),'.opencode','bin','opencode.exe')] : [];
  if (known.some(p => p.toLowerCase() === resolve(path).toLowerCase())) return 'standalone';
  if (agent === 'dsh' || agent === 'codex' || (agent === 'opencode' && /[\\/]opencode-cli\.exe$/i.test(path))) return 'managed';
  return 'external';
}

export function parseClientVersion(text: string) {
  return text.match(/\b(v?\d+\.\d+\.\d+(?:\.\d+)?(?:-[a-z0-9.-]+)?)/i)?.[1];
}

type RecordEntry = Pick<ClientMaintenance,'version'|'checkedAt'|'result'> & {
  path: string; automatic?: boolean; attempted?: number;
};
type Run = (command:string,args:string[],opts:{env:NodeJS.ProcessEnv; cwd:string; timeoutMs:number}) =>
  Promise<{code:number;stdout:string;stderr:string}>;

// No executable path, arguments, package manager, or update URL come from the IPC caller.
export class ClientUpdates {
  private readonly file: string;
  private entries: Partial<Record<AgentId, RecordEntry>>;
  private readonly pending = new Set<AgentId>();
  constructor(private readonly dir: string, private readonly run: Run) {
    this.file = resolve(dir, 'client-updates.json');
    this.entries = readJson(this.file, {}) || {};
  }

  private entry(agent: AgentId, path: string): RecordEntry {
    const found = this.entries[agent];
    return found?.path === path ? found : { path };
  }
  info(agent: AgentId, path: string): ClientMaintenance {
    const { automatic, version, checkedAt, result } = this.entry(agent,path);
    const kind = clientKind(agent,path);
    return {kind, version, checkedAt, result, automatic:kind === 'standalone' && automatic === true, busy:this.pending.has(agent)};
  }
  reset() {
    writeJsonAtomic(this.file,{});
    this.entries = {};
  }
  due(agent: AgentId, path: string, now = Date.now()) {
    const previous = this.entry(agent,path).attempted ?? 0;
    return this.info(agent,path).automatic && !this.pending.has(agent) && now - previous >= 86_400_000;
  }
  private persist(agent: AgentId, entry: RecordEntry) {
    const next = {...this.entries,[agent]:entry};
    writeJsonAtomic(this.file,next);
    this.entries = next;
  }
  setAutomatic(agent: AgentId, path: string, enabled: boolean) {
    if (enabled && clientKind(agent,path) !== 'standalone') throw Error('Unsupported installation');
    this.persist(agent,{...this.entry(agent,path),automatic:enabled});
  }
  async execute(agent: AgentId, path: string, upgrade: boolean) {
    const state = this.info(agent,path);
    if (!path || state.busy || (upgrade && state.kind !== 'standalone')) throw Error('Client unavailable');
    const entry = {...this.entry(agent,path)};
    this.pending.add(agent);
    try {
      if (upgrade) {
        entry.attempted = Date.now();
        this.persist(agent,entry);
      }
      const env = engineProfileEnv(this.dir,agent);
      for (const key of Object.keys(env)) if (/(_KEY|_TOKEN|_SECRET|_PASSWORD)$/i.test(key)) delete env[key];
      const cwd = env.HOME!;
      const version = async () => {
        if (!/\.exe$/i.test(path)) return;
        const useFile = agent === 'dsh' || state.kind === 'external' ||
          (agent === 'codex' && !/[\\/]codex\.exe$/i.test(path));
        const command = useFile ? join(process.env.SystemRoot || 'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe') : path;
        const args = useFile ? ['-NoProfile','-NonInteractive','-Command','(Get-Item -LiteralPath $env:TAPE_CLIENT_FILE).VersionInfo.ProductVersion'] : ['--version'];
        const {code,stdout,stderr} = await this.run(command,args,{env:{...env,TAPE_CLIENT_FILE:path},cwd,timeoutMs:8000});
        return code === 0 ? parseClientVersion(stdout + '\n' + stderr) : undefined;
      };
      if (upgrade && realpathSync.native(path).toLowerCase() !== resolve(path).toLowerCase()) throw Error('Redirected executable');
      const before = await version();
      if (!before) throw Error('Version unavailable');
      entry.version = before;
      entry.result = 'checked';
      if (upgrade) {
        // Keep provider session/config directories isolated. Never install via shell or npm.
        const updateEnv = {...env};
        delete updateEnv.AGY_CLI_DISABLE_AUTO_UPDATE;
        delete updateEnv.OPENCODE_DISABLE_AUTOUPDATE;
        delete updateEnv.DISABLE_AUTOUPDATER;
        const response = await this.run(path, [agent === 'opencode' ? 'upgrade' : 'update'], {
          cwd,env:updateEnv,timeoutMs:120000,
        });
        const after = await version();
        if (after) entry.version = after;
        entry.result = response.code !== 0 || !after ? 'failed' : before === after ? 'unchanged' : 'updated';
      }
    } catch {
      entry.result = 'failed';
    } finally {
      this.pending.delete(agent);
      entry.checkedAt = new Date().toISOString();
      this.persist(agent,{...entry, automatic:this.entry(agent,path).automatic});
    }
    return this.info(agent,path);
  }
}
