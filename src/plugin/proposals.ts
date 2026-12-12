import { validateRequests } from '../core/host-requests';
import { workspacePathKey, workspacePathParts } from '../core/workspace-edits';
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
    'If changes are warranted, first use the Tape workspace_action tool with requestChanges. Submit one array for the host. It only queues review. After a successful submission, summarize the findings, never submit twice.',
    'Only if that tool is unavailable, include the same array in one tape-suggestion JSON code block. Never put authorization in the reply.',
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

// Compatibility for older engines. A plain CSV/log fence can coexist with one tagged
// request. Never select between two machine-readable requests or use prose as consent.
function candidate(text:string) {
  const fences=[...text.matchAll(/^[ \t]*\x60\x60\x60([^\x60\r\n]*)\r?$/gm)];
  const blocks:{body:string;start:number;end:number;lang:string}[]=[];
  const malformed=()=>{throw Error('Ambiguous or incomplete suggestion blocks')};
  if(!fences.some(f=>/^(tape-suggestion|json)$/i.test(f[1].trim())))return;
  for(let n=0;n<fences.length;n+=2) {
    const open=fences[n],close=fences[n+1];
    if(!close||close[1].trim())return malformed();
    blocks.push({lang:open[1].trim().toLowerCase(),start:open.index!,end:close.index!+close[0].length,
      body:text.slice(open.index!+open[0].length,close.index).trim()});
  }
  const requests=blocks.filter(b=>b.lang==='tape-suggestion' || (b.lang==='json' && /"(?:before|after)"\s*:/.test(b.body)));
  if(!requests.length)return;
  const target=requests[0];
  if(requests.length!==1 || (target.lang==='json' && blocks.length!==1) ||
     blocks.some(b=>b!==target && (!['','text','csv','log','plaintext'].includes(b.lang) ||
        /"(?:path|before|after|edits|command)"\s*:/.test(b.body))))return malformed();
  const explanation=[text.slice(0,target.start).trimEnd(),text.slice(target.end).trimStart()].filter(Boolean).join('\n\n');
  return {body:target.body,explanation,generic:target.lang==='json'};
}

export function peerExcerpt(text: string) {
  // Never forward edits or ambiguous fences to another provider.
  return text.split(/^[ \t]*```(?:tape-suggestion|json)\b/im, 1)[0].slice(0, 1800);
}

export function collectProposals(plan: Plan, results: ReviewResult[], cwd: string, dataDir: string) {
  const changes: Proposal[] = [];
  const jsonSources: string[] = [];
  const nativeSources:string[]=[];
  const fallbackSources:string[]=[];
  const held:Array<{source:string;changes:NonNullable<ReviewResult['nativeRequest']>['changes']}>=[];
  const rejected: Array<{source: string; reason: string}> = [];
  const allowlist = plan.proposalFiles;
  if (!allowlist) return;
  const scoped = plan.workers?.some(w=>w.proposalFiles!==undefined);
  for (const row of results) {
    const receipt=row.nativeRequest;
    delete row.nativeRequest;
    if(plan.mode==='discussion' && row.round!==2)continue;
    // Resolve by the original one-based member number, never by response order.
    // A failed first round can leave gaps in the Council member IDs.
    const match = /^(1|2)\.([1-5])$/.exec(row.id);
    const worker = scoped && match && Number(match[1])===row.round ? plan.workers[Number(match[2])-1] : undefined;
    const files = !scoped ? allowlist : worker
      ? (worker.proposalFiles??allowlist).filter(p=>allowlist.includes(p)) : [];
    if(row.status!=='completed'){
      if(receipt?.changes.length) {
        if(receipt.changes.every(c=>files.includes(c.path))) held.push({source:row.id,changes:receipt.changes});
        else rejected.push({source:row.id,reason:'Draft outside this member’s proposal scope.'});
      }
      continue;
    }
    try {
      let batch;
      if(receipt) {
        // A rejected tool request must never silently fall back to a different text request.
        if(!receipt.changes.length)throw Error('No valid native request');
        batch=validateRequests(receipt.changes.map(({path,before,after})=>({path,before,after})),files,cwd,dataDir);
        if(batch.some((c,i)=>c.baseHash!==receipt.changes[i].baseHash))throw Error('Stale request');
        nativeSources.push(row.id);
      } else {
        // Evidence may itself contain JSON examples. A read-only member has no
        // compatibility submission channel, even when another member does.
        if(!files.length)continue;
        const block=candidate(row.text??'');
        if(!block)continue;
        if(row.truncated)throw Error('Incomplete response');
        batch=validateRequests(JSON.parse(block.body),files,cwd,dataDir);
        row.text=block.explanation;
        fallbackSources.push(row.id);
        if(block.generic)jsonSources.push(row.id);
      }
      for (const change of batch) {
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
  return { applied: false, changes, rejected, jsonSources, nativeSources, fallbackSources, held };
}
