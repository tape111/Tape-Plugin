import { lstatSync, opendirSync, realpathSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { artifactKind } from '../shared/artifact-kind';
import { isInsideWorkspace, workspacePathKey } from './workspace-edits';

const MAX_ENTRIES = 1600;
const MAX_DEPTH = 7;
const MAX_ARTIFACTS = 12;

interface Snapshot {
  files: ReadonlyMap<string, { path: string; version: string }>;
  complete: boolean;
}

/** Inspect approved output directories without reading files or following links. */
export function snapshotCommandArtifacts(workspace: string, scopes: readonly string[]): Snapshot {
  const paths = new Map<string, { path: string; version: string }>();
  let budget = MAX_ENTRIES;
  function scan(dir: string, depth: number): void {
    if (depth > MAX_DEPTH || budget <= 0 || !isInsideWorkspace(dir, workspace)) return;
    try {
      if (!lstatSync(dir).isDirectory() || workspacePathKey(realpathSync.native(dir)) !== workspacePathKey(dir)) return;
      const entries = opendirSync(dir);
      try {
        while (budget > 0) {
          const entry = entries.readSync();
          if (!entry) break;
          budget -= 1;
          if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.isSymbolicLink()) continue;
          const target = resolve(dir, entry.name);
          if (entry.isDirectory()) {
            scan(target, depth + 1);
          } else if (entry.isFile() && artifactKind(entry.name)) {
            const stat = lstatSync(target);
            if (!stat.isFile() || stat.nlink !== 1) continue;
            const path = relative(workspace, target).replaceAll('\\', '/');
            paths.set(workspacePathKey(path), { path, version: `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}` });
          }
        }
      } finally {
        entries.closeSync();
      }
    } catch {
      // Files may be missing or move while the workspace is being inspected.
    }
  }

  for (const scope of scopes) {
    if (scope.split(/[\\/]/).some((part) => part.startsWith('.') || part === 'node_modules')) continue;
    scan(resolve(workspace, scope), 0);
  }
  return { files: paths, complete: budget > 0 };
}

export function changedCommandArtifacts(before: Snapshot, after: Snapshot): string[] {
  return [...after.files.entries()]
    .filter(([key, item]) => {
      const previous = before.files.get(key);
      return previous ? previous.version !== item.version : before.complete;
    })
    .map(([, item]) => item.path)
    .sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b))
    .slice(0, MAX_ARTIFACTS);
}
