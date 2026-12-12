import { TAPE_VERSION } from '../shared/version';
import { spawn } from 'node:child_process';
import type { AgentId, ModelOption, RefreshInfo } from '../shared/types';
import { parseCodexRateLimits, type CodexQuotaSnapshot } from './discovery';
import { engineRuntimeEnv } from './engine-profile';
import { codexRuntimeOptions } from './codex-runtime';

type RecordData = Record<string,unknown>;
function object(v:unknown):RecordData {
  return v && typeof v==='object' && !Array.isArray(v) ? v as RecordData : {};
}
function label(v:unknown) {
  return typeof v==='string' && v.length<=220 && !/[\u0000-\u001f]/.test(v) ? v.trim() : '';
}
export function parseCatalog(list:unknown):ModelOption[] {
  if(!Array.isArray(list)) return [];
  const models=new Map<string,ModelOption>();
  for(const row of list.slice(0,2000)){
    const m=object(row);
    const id=label(m.model)||label(m.id)||label(m.slug);
    if(!id || m.hidden===true || m.visibility==='hide' || m.visibility==='hidden' || models.has(id))continue;
    models.set(id,{id,label:label(m.displayName)||label(m.display_name)||label(m.name)||id});
  }
  return [...models.values()];
}

export function nativeLimits(raw:unknown):CodexQuotaSnapshot {
  const result=object(raw);
  const byId=object(result.rateLimitsByLimitId);
  const primary=object(result.rateLimits ?? byId.codex);
  const parsed=parseCodexRateLimits(primary);
  if(!primary.credits)delete parsed.balanceText;
  const first=label(primary.limitId)||'codex';
  for(const [id,entry] of Object.entries(byId).slice(0,32)){
    if(id===first && parsed.quotaLines.length)continue;
    const name=label(object(entry).limitName)||label(id);
    for(const line of parseCodexRateLimits(object(entry)).quotaLines)parsed.quotaLines.push({...line,group:name});
  }
  return parsed;
}

export interface CodexCatalog {models?:ModelOption[];quota?:CodexQuotaSnapshot}
// Metadata only: no workspace, thread/start, resume, model turn, or permission grant.
export async function queryCodexCatalog(exe:string,dataDir:string,signal?:AbortSignal,config: Pick<import('../shared/types').CodexEngineConfig,'connectionMode'> = {}):Promise<CodexCatalog>{
  const env=engineRuntimeEnv(dataDir,'codex',config);
  if(signal?.aborted)return {};
  return new Promise(resolve=>{
    const child=spawn(exe,[...codexRuntimeOptions(config,dataDir),'app-server','--listen','stdio://'],{
      env,cwd:env.HOME,windowsHide:true,stdio:['pipe','pipe','ignore']
    });
    const result:CodexCatalog={};
    const pages:ModelOption[]=[];
    let buffer='',done=false,modelsDone=false,limitsDone=false,started=false,id=10;
    const finish=()=>{
      if(done)return;
      done=true;
      clearTimeout(timer);
      signal?.removeEventListener('abort',finish);
      child.stdin.end();
      if(child.exitCode===null)child.kill();
      resolve(result);
    };
    const timer=setTimeout(finish,12000);
    signal?.addEventListener('abort',finish,{once:true});
    const send=(msg:unknown)=>{if(!done && !child.stdin.destroyed)child.stdin.write(JSON.stringify(msg)+'\n');};
    function page(cursor?:string){
      send({id,method:'model/list',params:{includeHidden:false,limit:100,cursor}});
    }
    function receive(line:string){
      let msg:RecordData;
      try {msg=object(JSON.parse(line));}catch{return;}
      if(msg.method)return;
      if(msg.id===1 && !started){
        if(!msg.result)return finish();
        started=true;
        send({method:'initialized'});
        page();
        send({id:2,method:'account/rateLimits/read'});
      } else if(started && msg.id===id && !modelsDone){
        const response=object(msg.result);
        pages.push(...parseCatalog(response.data));
        const cursor=label(response.nextCursor);
        if(cursor && id<19){id++;page(cursor);return;}
        if(!msg.error && !cursor && pages.length)result.models=parseCatalog(pages.map(m=>({id:m.id,name:m.label})));
        modelsDone=true;
      }else if(started && msg.id===2 && !limitsDone){
        const quota=nativeLimits(msg.result);
        if(quota.quotaLines.length || quota.balanceText)result.quota=quota;
        limitsDone=true;
      }
      if(modelsDone && limitsDone)finish();
    }
    child.on('error',finish);
    child.on('close',finish);
    child.stdin.on('error',finish);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data',(chunk:string)=>{
      buffer+=chunk;
      if(buffer.length>2_000_000)return finish();
      let index;
      while(!done && (index=buffer.indexOf('\n'))!==-1){
        const line=buffer.slice(0,index);
        buffer=buffer.slice(index+1);
        receive(line);
      }
    });
    send({id:1,method:'initialize',params:{clientInfo:{name:'tape',title:'Tape',version: TAPE_VERSION},capabilities:{experimentalApi:false}}});
  });
}

export async function apiCatalog(agent:'claude'|'dsh',key:string,signal?:AbortSignal) {
  const models:ModelOption[]=[];
  const timeout=AbortSignal.timeout(9000);
  const headers:Record<string,string>=agent==='claude' ? {'x-api-key':key,'anthropic-version':'2023-06-01'} : {Authorization:'Bearer '+key};
  const endpoint=new URL(agent==='claude'?'https://api.anthropic.com/v1/models?limit=100':'https://api.deepseek.com/models');
  for(let page=0;page<10;page++){
    const res=await fetch(endpoint.href,{headers,redirect:'error',signal:signal?AbortSignal.any([timeout,signal]):timeout});
    if(!res.ok)throw Error(res.status===401||res.status===403?'credentials':'offline');
    const data=object(await res.json());
    models.push(...parseCatalog(data.data));
    const cursor=label(data.last_id);
    if(agent!=='claude'||!data.has_more)break;
    if(!cursor || page===9)throw Error('incomplete');
    endpoint.searchParams.set('after_id',cursor);
  }
  if(!models.length)throw Error('empty');
  return models;
}

type RefreshJob = 'anti'|'codex'|'dsh'|'opencode'|'claude'|'antiModels'|'dshModels';
export class RefreshTracker {
  private jobs=new Map<RefreshJob,Promise<unknown>>();
  private history=new Map<AgentId,Partial<Record<'models'|'quota',RefreshInfo>>>();
  private generation=new AbortController();
  active(agent: AgentId) {
    return this.jobs.has(agent) || agent === 'anti' && this.jobs.has('antiModels') ||
      agent === 'dsh' && this.jobs.has('dshModels');
  }
  get signal(){return this.generation.signal;}
  reset(){
    this.generation.abort();
    this.generation=new AbortController();
    this.jobs.clear();
    this.history.clear();
  }
  once<T>(key:RefreshJob,start:()=>Promise<T>):Promise<T>{
    const busy=this.jobs.get(key);
    if(busy)return busy as Promise<T>;
    const request=start().finally(()=>{if(this.jobs.get(key)===request)this.jobs.delete(key);});
    this.jobs.set(key,request);
    return request;
  }
  mark(agent:AgentId,field:'quota'|'models',source:RefreshInfo['source'],issue?:RefreshInfo['issue'],updatedAt?:string){
    const now=new Date().toISOString();
    const info=this.history.get(agent) ?? {};
    const previous=info[field];
    const retain=issue==='offline' && previous?.updatedAt && source==='unavailable';
    info[field]={
      checkedAt:now,source:retain?previous.source:source,
      updatedAt:retain?previous.updatedAt:updatedAt ?? (source==='native'||source==='api'?now:undefined),
      stale:!!retain||source==='cache'||source==='history'||!!(issue && updatedAt),
      issue,
    };
    this.history.set(agent,info);
  }
  info(agent:AgentId,field:'quota'|'models'){return this.history.get(agent)?.[field];}
}
