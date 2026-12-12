import { readFileSync, lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline';
import { version } from '../../package.json';
import { snapshot, validId, idPattern } from './snapshot';
import { styles } from './board';

const uri='ui://tape/board-'+version+'.html';
const resource={uri,name:'Tape tracks',mimeType:'text/html;profile=mcp-app'};
const inputSchema={type:'object',required:['runId'],additionalProperties:false,
  properties:{runId:{type:'string',pattern:idPattern,description:'Run ID returned by Tape --tracks'},
    board:{type:'object',description:'Optional final board copied verbatim from this review, for hosts with separate temporary directories. Never send results or prompts.'}}};
const annotations={readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false};
const tools=[
  {name:'tape_tracks',title:'Tape · 协作轨道',description:'Show the status of an existing Tape run. Does not launch models or approve work.',inputSchema,annotations,
    _meta:{ui:{resourceUri:uri},'openai/outputTemplate':uri,'openai/widgetAccessible':true}},
  {name:'tape_refresh',title:'Refresh Tape status',description:'Refresh the current tracks widget.',inputSchema,annotations,
    _meta:{ui:{visibility:['app']},'openai/widgetAccessible':true}},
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
function resourceText() {
  const code=readFileSync(join(import.meta.dirname,'widget.js'),'utf8').replaceAll('</script','<\\/script');
  return '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>'+styles+
    `body{background:transparent}main{padding:12px}h1{font-size:20px}.title{margin:11px 0 8px}.rail{margin-bottom:13px}
    .sheet .grid{padding:8px 10px}.chip{padding:5px 3px}footer,.notice{margin-top:10px}.notice{font-size:13px}
    .actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}.actions:has(button:not([hidden])){margin-top:10px}
    button{color:var(--ink);background:var(--paper);font:inherit;font-size:13px;border:1px solid var(--line);padding:5px 12px;border-radius:9px;cursor:pointer}
    button:hover,button[aria-pressed=true]{background:var(--wash);color:var(--green)}button:disabled{opacity:.6;cursor:wait}
    </style><main><section id="board" aria-live="polite">正在读取协作轨道…</section>
    <div class="actions"><button id="filter" hidden>只看异常</button><button id="refresh" hidden>刷新</button></div></main><script>`+code+'</script></html>';
}

type Request = {id?:string|number;method:string;params?:{protocolVersion?:string;uri?:string;name?:string;arguments?:Record<string,unknown>}};
function dispatch({method,params}:Request) {
  switch(method) {
    case 'initialize': return {protocolVersion:params?.protocolVersion || '2025-06-18',
      serverInfo:{name:'tape-tracks',version},capabilities:{tools:{},resources:{}}};
    case 'ping':return {};
    case 'tools/list':return {tools};
    case 'resources/list':return {resources:[resource]};
    case 'resources/templates/list':return {resourceTemplates:[]};
    case 'resources/read':
      if(params?.uri!==uri)throw Error();
      return {contents:[{...resource,text:resourceText(),_meta:{ui:{prefersBorder:true,csp:{connectDomains:[],resourceDomains:[]}}}}]};
    case 'tools/call':
      if(!tools.some(t=>t.name===params?.name))throw Error();
      try{
        const args=params?.arguments;
        if(!args || !validId(args.runId) || Object.keys(args).some(k=>k!=='runId' && k!=='board'))throw Error();
        let board,offline=false;
        try{board=readBoard(args.runId);}catch{
          if(params?.name!=='tape_tracks' || !args.board)throw Error();
          board=snapshot(args.board);
          if(board.runId!==args.runId || board.end==='running')throw Error();
          offline=true;
        }
        const rows=board.lanes.map((l,i)=>(i+1)+' '+l.agent+' · '+l.phases.map(p=>p.status).join(' → '));
        return { structuredContent:{...board,offline},content:[{type:'text',text:['Tape '+board.mode+' · '+board.end+(offline?' · snapshot':''),...rows].join('\n')}] };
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
  if(!req || (typeof req.id!=='number' && typeof req.id!=='string'))continue;
  try {reply({jsonrpc:'2.0',id:req.id,result:dispatch(req)});}
  catch {reply({jsonrpc:'2.0',id:req.id,error:{code:-32601,message:'Unknown method or resource'}});}
}
