import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { codexProfileOptions, engineProfilePath } from './engine-profile';
import type { CodexEngineConfig } from '../shared/types';

// The CLI owns its authentication. Only pass process-local overrides: never
// copy credentials, edit the user's config or sweep existing native history.
export function codexRuntimeOptions(config: Pick<CodexEngineConfig,'connectionMode'>, dataDir: string): string[] {
  if (config.connectionMode !== 'local') return codexProfileOptions(config);
  const storage = join(engineProfilePath(dataDir, 'codex'), 'local-runtime');
  const logs = join(storage, 'logs');
  mkdirSync(logs, { recursive: true });
  return [
    // Keep the CLI's own index in place. Pointing sqlite_home at an empty
    // directory makes Codex backfill the user's existing threads into Tape.
    // Ephemeral thread/start + the checked reply are the persistence boundary.
    '-c', 'log_dir=' + JSON.stringify(logs),
    '-c', 'memories.generate_memories=false',
    '-c', 'memories.use_memories=false',
    '-c', 'history.persistence="none"',
  ];
}
