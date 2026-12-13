import { readdirSync, readFileSync, lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline';
import { version } from '../../package.json';
import { snapshot, validId, idPattern } from './snapshot';
import { councilNotice,phaseReason } from './board';
import { widgetPage } from './sidebar';
import {readDetails} from './details';
import {randomUUID} from 'node:crypto';
import {confirmationTool,openBatch,claimBatch,selectionForm} from './confirmation';

const uri='ui://tape/board-'+version+'.html';
const resource={uri,name:'Tape tracks',mimeType:'text/html;profile=mcp-app'};
const inputSchema={type:'object',required:['runId'],additionalProperties:false,
  properties:{runId:{type:'string',pattern:idPattern,description:'Exact ticket from this task’s --plan, or runId returned by its --workbench or --tracks invocation.'},
    board:{type:'object',description:'Optional final board copied verbatim from this review, for hosts with separate temporary directories. Never send results or prompts.'}}};
const annotations={readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false};
const panelMeta=(type:'thread'|'global')=>({ui:{resourceUri:uri},'openai/ui':{entrypoints:[{type}]},
  'openai/outputTemplate':uri,'openai/widgetAccessible':true});
const tools=[
  {name:'tape_tracks',title:'Tape · 协作轨道',description:'Show the status of an existing Tape run. Does not launch models or approve work.',inputSchema,annotations,
    _meta:{ui:{resourceUri:uri},'openai/outputTemplate':uri,'openai/widgetAccessible':true}},
  {name:'tape_panel',title:'Tape · 对话轨道',description:'Bind this thread panel to a Tape Lead, Meeting (会议) or Council (议会) run. Use the new --plan ticket as runId before dispatch. Waiting does not guarantee visibility. Never select a prior task to show a new run. Does not dispatch or authorize work.',
    inputSchema:{...inputSchema,required:[]},annotations,_meta:panelMeta('thread')},
  {name:'tape_open',title:'Tape · 协作轨道',description:'Open the local Tape tracks workspace.',inputSchema:{type:'object',properties:{},additionalProperties:false},
    annotations,_meta:panelMeta('global')},
  {name:'tape_recent',title:'Recent Tape runs',description:'List recent local status snapshots for the panel only.',
    inputSchema:{type:'object',properties:{},additionalProperties:false},annotations,_meta:{ui:{visibility:['app']},'openai/widgetAccessible':true}},
  {name:'tape_refresh',title:'Refresh Tape status',description:'Refresh the current tracks widget.',inputSchema,annotations,
    _meta:{ui:{visibility:['app']},'openai/widgetAccessible':true}},
  confirmationTool,
];
function readBoard(id:unknown) {
  if(!validId(id)) throw Error();
  const root=realpathSync.native(tmpdir());
  const folder=join(root,'tape-tracks-'+id);
  const path=join(folder,'status.json');
  if(!lstatSync(folder).isDirectory() || realpathSync.native(folder)!==folder) throw Error();
  const stat=lstatSync(path);
  if(!stat.isFile() || stat.nlink!==1 || stat.size>8192 || realpathSync.native(path)!==path) throw Error();
  const board=snapshot(JSON.parse(readFileSync(path,'utf8')));
  if(board.runId!==id) throw Error();
  return board;
}
function panelDetails(board:ReturnType<typeof snapshot>){
  try{
    const dir=join(realpathSync.native(tmpdir()),'tape-tracks-'+board.runId);
    const path=join(dir,'details.json'),stat=lstatSync(path);
    if(!stat.isFile()||stat.size>1536000||stat.nlink!==1||realpathSync.native(path)!==path)return;
    return readDetails(JSON.parse(readFileSync(path,'utf8')),board);
  }catch{return;}
}
// Opt-in only, scoped to local status files. No task text or workspace paths.
function recent() {
  const dirs=readdirSync(tmpdir(),{withFileTypes:true})
    .filter(d=>d.isDirectory() && d.name.startsWith('tape-tracks-') && validId(d.name.slice(12)));
  const latest=dirs.flatMap(d=>{
    try{return [{name:d.name,updated:lstatSync(join(tmpdir(),d.name)).mtimeMs}];}catch{return [];}
  }).sort((a,b)=>b.updated-a.updated).slice(0,24);
  return latest.flatMap(d=>{
    try { return [readBoard(d.name.slice(12))]; } catch { return []; }
  }).sort((a,b)=>b.updated-a.updated).slice(0,12);
}

type Request = {id?:string|number;method:string;params?:{protocolVersion?:string;uri?:string;name?:string;arguments?:Record<string,unknown>;
  requestId?:string|number;capabilities?:{elicitation?:{form?:unknown;url?:unknown}}};result?:{action?:unknown;content?:Record<string,unknown>}};
let forms=false;
const active=new Map<string,{parent:Request['id'];finish:(answer?:Request['result'])=>void}>();
function elicit(req:Request) {
  const fail=(message:string)=>reply({jsonrpc:'2.0',id:req.id,result:{isError:true,content:[{type:'text',text:message}]}});
  if(!forms)return fail('This client has no MCP form support. No selection or authorization.');
  try {
    if(active.size>=8)throw Error();
    const batch=openBatch(req.params?.arguments??{});
    const form=selectionForm(batch);
    claimBatch(batch);
    const id='tape-'+randomUUID();
    const finish=(answer?:Request['result'])=>{
      if(!active.delete(id))return;
      clearTimeout(timeout);
      const decision=form.decide(answer);
      reply({jsonrpc:'2.0',id:req.id,result:{structuredContent:decision,content:[{type:'text',text:JSON.stringify(decision)}]}});
    };
    const timeout=setTimeout(finish,Math.min(120000,batch.expires-Date.now()));
    active.set(id,{parent:req.id,finish});
    reply({jsonrpc:'2.0',id,method:'elicitation/create',params:form.params});
  }catch{fail('Invalid, expired, unavailable or already requested batch. No authorization. Do not retry.');}
}
function dispatch({method,params}:Request) {
  switch(method) {
    case 'initialize': {
      const el=params?.capabilities?.elicitation;
      forms=!!el && typeof el==='object' && (Object.hasOwn(el,'form')||Object.keys(el).length===0);
      return {protocolVersion:params?.protocolVersion || '2025-06-18',
      serverInfo:{name:'tape-tracks',version},capabilities:{tools:{},resources:{}}};
    }
    case 'ping':return {};
    case 'tools/list':return {tools};
    case 'resources/list':return {resources:[resource]};
    case 'resources/templates/list':return {resourceTemplates:[]};
    case 'resources/read':
      if(params?.uri!==uri)throw Error();
      return {contents:[{...resource,text:widgetPage(),_meta:{'openai/ui':{preferredDisplayMode:'fullscreen',availableDisplayModes:['inline','fullscreen']},ui:{prefersBorder:true,csp:{connectDomains:[],resourceDomains:[]}}}}]};
    case 'tools/call':
      if(!tools.some(t=>t.name===params?.name))throw Error();
      try{
        const args=params?.arguments??{};
        const name=params?.name;
        if(name==='tape_recent' || name==='tape_open' || (name==='tape_panel' && !Object.keys(args).length)){
          if(Object.keys(args).length)throw Error();
          return {structuredContent:name==='tape_recent'?{recent:recent()}:{picker:true},
            content:[{type:'text',text:'Tape · 协作轨道'}]};
        }
        if(!args || !validId(args.runId) || Object.keys(args).some(k=>k!=='runId' && k!=='board'))throw Error();
        let board,offline=false;
        try{board=readBoard(args.runId);}catch{
          if(name==='tape_panel' && args.board===undefined) return {
            structuredContent:{waiting:true,runId:args.runId}, content:[{type:'text',text:'Tape · '+args.runId+' · 等待派发。请核对本轮编号。此状态无法确认面板是否已显示。'}]};
          if((name!=='tape_tracks' && name!=='tape_panel') || !args.board)throw Error();
          board=snapshot(args.board);
          if(board.runId!==args.runId || board.end==='running')throw Error();
          offline=true;
        }
        const rows=board.lanes.map((l,i)=>(i+1)+' '+l.agent+' · '+l.phases.map(p=>[p.status,phaseReason(p)].filter(Boolean).join(' ')).join(' → '));
        const notice=councilNotice(board);
        if(notice)rows.push(notice);
        const details=offline?undefined:panelDetails(board);
        return { ...(details?{_meta:{tapeDetails:details}}:{}),structuredContent:{...board,offline},content:[{type:'text',text:['Tape '+board.mode+' · '+board.end+(offline?' · snapshot':''),...rows].join('\n')}] };
      }catch{
        return {isError:true,content:[{type:'text',text:'Track unavailable. Use the local HTML link or the original review summary.'}]};
      }
    default:throw Error();
  }
}
const reply=(value:unknown)=>process.stdout.write(JSON.stringify(value)+'\n');
for await(const line of createInterface({input:process.stdin,crlfDelay:Infinity})) {
  let req:Request;
  try { if(line.length>131072) throw Error(); req=JSON.parse(line); }
  catch {reply({jsonrpc:'2.0',id:null,error:{code:-32700,message:'Invalid JSON'}}); continue;}
  if(req?.method==='notifications/cancelled') {
    for(const pending of active.values())if(req.params?.requestId===pending.parent)pending.finish();
    continue;
  }
  if(!req || (typeof req.id!=='number' && typeof req.id!=='string'))continue;
  if(!req.method) {
    if(typeof req.id==='string')active.get(req.id)?.finish(req.result);
    continue;
  }
  if(req.method==='tools/call' && req.params?.name==='tape_confirm'){elicit(req);continue;}
  try {reply({jsonrpc:'2.0',id:req.id,result:dispatch(req)});}
  catch {reply({jsonrpc:'2.0',id:req.id,error:{code:-32601,message:'Unknown method or resource'}});}
}
for(const pending of active.values())pending.finish();
