import { prepareWorkspaceEdits, workspacePathKey, workspacePathParts } from '../core/workspace-edits';
import type { Plan, ReviewResult } from '../core/host-review';

export function proposalPaths(value: unknown): string[] | undefined {
  if (value === undefined) return;
  if (!Array.isArray(value) || !value.length || value.length > 8) throw Error('Expected 1–8 proposal files');
  const paths = value.map(p => {
    if (typeof p !== 'string' || p.length > 240) throw Error('Invalid proposal path');
    const parts = workspacePathParts(p);
    if (parts.some(s => s.startsWith('.')) || /^(?:credentials?|auth|secrets?|tokens?)[.]/i.test(parts.at(-1)!)) {
      throw Error('Do not request changes to hidden or credential files');
    }
    return parts.join('/');
  });
  if (new Set(paths.map(workspacePathKey)).size !== paths.length) throw Error('Duplicate proposal file');
  return paths;
}

export function proposalHint(files: string[]) {
  return [
    'If a change is warranted, explain the finding and verification steps. Append ONE fenced tape-suggestion JSON array.',
    'Only the following project-relative paths are in scope: ' + JSON.stringify(files),
    'Use one exact, unique, nonempty before snippet per existing file. Use null only for a new file.',
    'Example JSON shape: [{"path":"demo.ts","before":"return 0;","after":"return 1;"}].',
    'No commands, no edits on disk. Only the host can approve, apply and verify. Omit the block when no change is needed.',
  ].join('\n');
}

type Proposal = {
  sources: string[]; path: string; before: string | null; after: string; baseHash?: string;
  state: 'review' | 'conflict';
};

export function collectProposals(plan: Plan, results: ReviewResult[], cwd: string, dataDir: string) {
  const changes: Proposal[] = [];
  const rejected: Array<{source: string; reason: string}> = [];
  const files = plan.proposalFiles;
  if (!files) return;
  for (const row of results) {
    if (row.status !== 'completed' || !row.text || (plan.mode === 'discussion' && row.round !== 2)) continue;
    const pieces = row.text.split(/(?:^|\n)[ \t]*```tape-suggestion\b/i);
    if (pieces.length === 1) continue;
    row.text = pieces[0].trimEnd();
    try {
      const block = pieces[1].match(/^[ \t]*\r?\n([\s\S]+?)\r?\n```\s*$/);
      if (pieces.length !== 2 || row.truncated || !block || /REDACTED|\*\*\*/.test(block[1])) throw Error();
      const edits: unknown = JSON.parse(block[1]);
      if (!Array.isArray(edits) || !edits.length || edits.length > files.length) throw Error();
      for (const e of edits) {
        if (!e || Object.keys(e).sort().join(',') !== 'after,before,path' || !files.includes(e.path) ||
          !(e.before === null || (typeof e.before === 'string' && e.before.trim() && !e.before.includes('\0'))) ||
          typeof e.after !== 'string' || e.after.includes('\0') || (e.before === null && !e.after.trim())) throw Error();
      }
      // Use Tape's existing bounded, link-safe reader. No apply or command path is exposed.
      const batch = prepareWorkspaceEdits(cwd, dataDir, edits, files);
      if (batch.files.some(f => !f.next.trim())) throw Error();
      for (const { change } of batch.files) {
        const same = changes.filter(c => workspacePathKey(c.path) === workspacePathKey(change.path));
        const match = same.find(c => c.before === change.before && c.after === change.after && c.baseHash === change.baseHash);
        if (match) { match.sources.push(row.id); continue; }
        for (const c of same) c.state = 'conflict';
        changes.push({ ...change, sources: [row.id], state: same.length ? 'conflict' : 'review' });
      }
    } catch {
      rejected.push({source:row.id,reason:'Invalid, out of scope, redacted, stale or ambiguous. Recheck the original file.'});
    }
  }
  return { applied: false, changes, rejected };
}
