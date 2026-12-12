import {createRoot} from 'react-dom/client';
import {useState} from 'react';
import {History, RefreshCw, ChevronRight, ChevronLeft} from 'lucide-react';
import {TapeLogo} from '../renderer/components/TapeLogo';
import desktop from '../renderer/components/desktop.css';
import styles from './workbench.css';
import {Workbench, modeName, clock, endLabel} from './workbench';
import {snapshot, validId} from './snapshot';
import type {Board} from './board';
import {readDetails,type Details} from './details';
import {version} from '../../package.json';

const mount=document.getElementById('root')!;
const local=!!mount.dataset.board;
const root=createRoot(mount);
const sheet=document.createElement('style');
sheet.textContent=desktop+'\n'+styles;
document.head.append(sheet);
const media=matchMedia('(prefers-color-scheme:dark)');
function theme(value?:unknown){
  document.documentElement.dataset.theme=value==='dark'||value==='light'?value:media.matches?'dark':'light';
}
theme();
media.onchange=()=>theme();

let board:Board|undefined;
let details:Details|undefined;
let boundId:string|undefined;
let recent:Board[]|undefined;
let offline=false;
let problem='';
let timer=0, serial=1, pending=0, deadline=0;
let disposed=false;
const send=(message:object)=>{if(!local)window.parent.postMessage({jsonrpc:'2.0',...message},'*');};
function stop(){window.clearTimeout(timer);pending=0;}
function paint(){if(!disposed) root.render(<Panel current={board} history={recent} warning={problem} busy={!!pending}/>);}
function select(value:Board){
  stop();recent=undefined;offline=false;board=undefined;boundId=value.runId;accept(value);request();
}
function accept(raw:unknown){
  let data:Board;
  try {data=snapshot(raw);}catch {problem='无法读取本轮轨道';paint();return;}
  if(boundId && data.runId!==boundId)return;
  if(board && data.updated<board.updated)return;
  stop();problem='';board=data;boundId=data.runId;
  details=readDetails((raw as {details?:unknown}).details,data);
  offline=(raw as {offline?:boolean}).offline===true;
  if(board.end==='running'){
    if(Date.now()-board.updated>20000)problem='状态更新中断，以下是最后一次回执';
    else if(!local)timer=window.setTimeout(()=>request(),2500);
  }else if(!local&&!offline&&details&&!details.host){
    // Worker completion precedes --record. Give the host time to apply and
    // verify changes even when there is no second tape_panel call.
    const age=Date.now()-board.updated;
    if(age>=0&&age<120000)timer=window.setTimeout(()=>request(),age<30000?5000:15000);
  }
  paint();
}
function request(history=false){
  if(local||disposed||pending||(!history&&!boundId))return;
  stop();pending=++serial;
  send({id:pending,method:'tools/call',params:{name:history?'tape_recent':'tape_refresh',arguments:history?{}:{runId:boundId}}});
  timer=window.setTimeout(()=>{pending=0;problem='连接超时，请刷新';paint();},8000);
  paint();
}
function receive(data:any){
  if(!data || disposed)return;
  if(data.picker){stop();board=undefined;boundId=undefined;recent=[];problem='';request(true);return;}
  if(data.waiting && validId(data.runId)){
    if(board && boundId===data.runId)return;
    stop();board=undefined;recent=undefined;boundId=data.runId;deadline=Date.now()+120000;
    problem='';paint();timer=window.setTimeout(()=>request(),900);return;
  }
  if(Array.isArray(data.recent)){
    try{recent=data.recent.slice(0,12).map(snapshot);problem='';}catch{problem='运行记录格式异常';}
    paint();return;
  }
  accept(data);
}
function Panel({current,history,warning,busy}:{current?:Board;history?:Board[];warning:string;busy:boolean}){
  const [listing,setListing]=useState(false);
  const showList=!!history && (listing||!current);
  const showRefresh=!local||(!mount.dataset.replay&&!!details&&!details.host&&current?.end!=='running');
  return <div className="app-frame">
    <header className="top">
      <TapeLogo size={22}/><b>协作轨道</b>
      {current&&!showList&&<span className="mode">{modeName(current)}</span>}
      <span className="push"/>
      {!local && current && (showList
        ? <button className="quiet" onClick={()=>{setListing(false);if(current.end==='running'||(details&&!details.host))request();}}><ChevronLeft size={14}/>返回</button>
        : <button title="最近运行" aria-label="最近运行" disabled={busy} onClick={()=>{setListing(true);request(true);}}><History size={16}/></button>)}
      {showRefresh&&<button aria-label="刷新轨道" title="刷新轨道" disabled={busy} onClick={()=>{
        if(local){window.location.reload();return;}
        if(!current)deadline=Date.now()+120000;
        request(showList);
      }}><RefreshCw size={14} className={busy?'spinning':''}/></button>}
    </header>
    {warning&&<p role="status" className="warning">{warning}</p>}
    {showList ? <section className="history">
      <h2>本机最近运行</h2>
      {history!.map(b=><button key={b.runId} onClick={()=>{setListing(false);select(b);}}>
        <span><b>{modeName(b)} · {b.lanes.length} 位成员</b><small>{clock(b.updated,true)} · {b.runId.slice(0,6)}</small></span>
        <span className="push"/><small>{b.end==='running'&&Date.now()-b.updated>20000?'更新中断':endLabel(b)}</small><ChevronRight size={14}/>
      </button>)}
      {!history!.length&&<p>{busy?'正在读取…':'未找到本机轨道。可在主对话中发起 Tape 分工、会议或议会。'}</p>}
    </section> : current ? <Workbench key={current.runId} board={current} details={details}
    source={mount.dataset.replay?'历史回放':offline?'离线快照':local?'本地轨道':'轨道面板'} local={local}/>
      : <div className="empty"><TapeLogo size={32}/><b>{boundId?'等待主代理派发':'正在连接轨道'}</b>
          {boundId&&<small>本轮 {boundId.slice(0,8)} · 面板不会发起模型请求</small>}</div>}
  </div>;
}

if(local){
  receive(JSON.parse(decodeURIComponent(mount.dataset.board!)));
}else{
  window.addEventListener('message',event=>{
    if(event.source!==window.parent||event.data?.jsonrpc!=='2.0'||disposed)return;
    const {id,method,result,params}=event.data;
    if(id===1&&result){theme(result.hostContext?.theme);send({method:'ui/notifications/initialized',params:{}});}
    if(method==='ui/notifications/host-context-changed')theme(params?.theme);
    if(method==='ui/notifications/tool-result'){
      const data=params?.structuredContent;
      if(data?.runId&&validId(data.runId)&&data.runId!==boundId){
        stop();board=undefined;recent=undefined;boundId=data.runId;
      }
      receive(params?._meta?.tapeDetails?{...data,details:params._meta.tapeDetails}:data);
    }
    if(pending && id===pending){
      stop();
      if(!result?.isError && result?.structuredContent)receive({...result.structuredContent,details:result._meta?.tapeDetails});
      else if(!board && boundId && Date.now()<deadline){
        timer=window.setTimeout(()=>request(),1800);paint();
      }else{problem='暂时无法读取轨道，请核对任务是否启动或查看主对话。';paint();}
    }
    if(method==='ui/resource-teardown'){stop();disposed=true;observer.disconnect();send({id,result:{}});}
  });
  const observer=new ResizeObserver(()=>send({method:'ui/notifications/size-changed',params:{height:Math.ceil(mount.getBoundingClientRect().height)}}));
  observer.observe(mount);
  paint();
  send({id:1,method:'ui/initialize',params:{protocolVersion:'2026-01-26',appInfo:{name:'Tape tracks',version},appCapabilities:{}}});
}
