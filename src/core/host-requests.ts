import { prepareWorkspaceEdits } from './workspace-edits';
import { redactText } from './log';

export interface RequestedChange {
  path:string;
  before:string|null;
  after:string;
  baseHash?:string;
}

// The workspace reader enforces the same link, path, size and unique-match checks
// for a native tool submission and for a compatibility import. Never execute here.
export function validateRequests(raw:unknown, files:string[], cwd:string, dataDir:string):RequestedChange[] {
  if (!Array.isArray(raw) || !raw.length || raw.length>files.length ||
      JSON.stringify(raw).length>64000) throw Error('Invalid change count or size');
  for (const item of raw) {
    if (!item || typeof item!=='object' || Object.keys(item).sort().join(',')!=='after,before,path' ||
        !files.includes(item.path) ||
        !(item.before===null || (typeof item.before==='string' && item.before.trim() && !item.before.includes('\0'))) ||
        typeof item.after!=='string' || item.after.includes('\0') || (!item.after.trim() && item.before===null))
      throw Error('Invalid fields or target');
    for (const s of [item.path,item.before??'',item.after]) {
      if (/REDACTED|\*\*\*/.test(s) || redactText(s)!==s) throw Error('Redacted input');
    }
  }
  const batch=prepareWorkspaceEdits(cwd,dataDir,raw,files);
  if(batch.files.some(f=>!f.next.trim()))throw Error('Empty result');
  return batch.files.map(f=>f.change);
}

export type ReviewActivity={kind:'start'|'session'|'tool'|'reply'|'batch'|'usage';text?:string;tokens?:number;changes?:RequestedChange[];call?:string;state?:'running'|'done'|'error'};
export function hostRequests(files:string[],cwd:string,dataDir:string,notify?:(event:ReviewActivity)=>void) {
  let accepted:RequestedChange[]|undefined;
  let attempted=false;
  return {
    submit(value:unknown) {
      attempted=true;
      if (accepted) return {failed:true,text:'This review already submitted a batch. Nothing was applied. Do not resubmit.'};
      try {
        accepted=validateRequests(value,files,cwd,dataDir);
        notify?.({kind:'batch',changes:accepted});
        return {failed:false,text:JSON.stringify({status:'pending_host_review',count:accepted.length,applied:false})};
      } catch {
        return {failed:true,text:'Invalid targets, content or original text. No changes were queued or applied. Check the files and scope.'};
      }
    },
    receipt:()=>attempted ? {changes:accepted??[]} : undefined,
  };
}
