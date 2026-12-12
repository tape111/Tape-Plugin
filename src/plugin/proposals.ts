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
    'If a change is warranted, explain the finding and verification steps. Then append exactly one JSON array in a block starting with ```tape-suggestion and ending with ``` on its own line.',
    'Only the following project-relative paths are in scope: ' + JSON.stringify(files),
    'Use one exact, unique, nonempty before snippet per existing file. Use null only for a new file.',
    'Each entry has exactly three keys: path, before and after. Use the real path and exact content, never a placeholder.',
    'No commands, no edits on disk. Only the host can approve, apply and verify. Omit the block when no change is needed.',
  ].join('\n');
}

type Proposal = {
  sources: string[]; path: string; before: string | null; after: string; baseHash?: string;
  state: 'review' | 'conflict';
};

// Treat a generic JSON block as a candidate only when it looks like an edit.
// No attempt to repair JSON or infer paths, commands or permission from prose.
function candidate(text: string) {
  const fences = [...text.matchAll(/^[ \t]*```([^`\r\n]*)\r?$/gm)];
  const starts = fences.filter(m => /^(tape-suggestion|json)$/i.test(m[1].trim()));
  if (!starts.length) return;
  if (!starts.some(m => m[1].trim().toLowerCase() === 'tape-suggestion') &&
      !/"(?:before|after)"\s*:/.test(text)) return;
  if (starts.length !== 1 || fences.length !== 2 || starts[0] !== fences[0] || fences[1][1].trim()) {
    throw Error('Expected one complete suggestion block. Check the original reply.');
  }
  const [open, close] = fences;
  const body = text.slice(open.index! + open[0].length, close.index).trim();
  const explanation = [text.slice(0, open.index).trimEnd(), text.slice(close.index! + close[0].length).trimStart()]
    .filter(Boolean).join('\n\n');
  return { body, explanation, generic: open[1].trim().toLowerCase() === 'json' };
}

export function peerExcerpt(text: string) {
  // Never forward edits or ambiguous fences to another provider.
  return text.split(/^[ \t]*```(?:tape-suggestion|json)\b/im, 1)[0].slice(0, 1800);
}

export function collectProposals(plan: Plan, results: ReviewResult[], cwd: string, dataDir: string) {
  const changes: Proposal[] = [];
  const jsonSources: string[] = [];
  const rejected: Array<{source: string; reason: string}> = [];
  const files = plan.proposalFiles;
  if (!files) return;
  for (const row of results) {
    if (row.status !== 'completed' || !row.text || (plan.mode === 'discussion' && row.round !== 2)) continue;
    try {
      const block = candidate(row.text);
      if (!block) continue;
      if (row.truncated || /REDACTED|\*\*\*/.test(block.body)) throw Error();
      const edits: unknown = JSON.parse(block.body);
      if (!Array.isArray(edits) || !edits.length || edits.length > files.length) throw Error();
      for (const e of edits) {
        if (!e || Object.keys(e).sort().join(',') !== 'after,before,path' || !files.includes(e.path) ||
          !(e.before === null || (typeof e.before === 'string' && e.before.trim() && !e.before.includes('\0'))) ||
          typeof e.after !== 'string' || e.after.includes('\0') || (e.before === null && !e.after.trim())) throw Error();
      }
      // Use Tape's existing bounded, link-safe reader. No apply or command path is exposed.
      const batch = prepareWorkspaceEdits(cwd, dataDir, edits, files);
      if (batch.files.some(f => !f.next.trim())) throw Error();
      row.text = block.explanation;
      if (block.generic) jsonSources.push(row.id);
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
  return { applied: false, changes, rejected, jsonSources };
}
