import { render, type Board } from './board';
import { snapshot } from './snapshot';
import { version } from '../../package.json';

const root=document.querySelector<HTMLElement>('#board')!;
const filter=document.querySelector<HTMLButtonElement>('#filter')!;
const refresh=document.querySelector<HTMLButtonElement>('#refresh')!;
let board:Board|undefined;
let offline=false;
let onlyIssues=false;
let next=2;
let pending=0;
let timer=0;
let disconnected=false;
const send=(value:object)=>window.parent.postMessage({jsonrpc:'2.0',...value},'*');

function paint() {
  if(!board)return;
  root.innerHTML=render(board);
  if(offline)root.querySelector('footer span')!.textContent='离线快照 · 仅展示状态';
  if(disconnected)root.querySelector('h1')!.textContent='刷新失败，保留上次进度';
  const issues=board.lanes.map(l=>l.phases.some(p=>['failed','rate_limited','canceled','skipped'].includes(p.status)));
  filter.hidden=!issues.includes(true);
  if(filter.hidden)onlyIssues=false;
  filter.textContent=onlyIssues?'显示全部':'只看异常';
  filter.setAttribute('aria-pressed',String(onlyIssues));
  root.querySelectorAll<HTMLElement>('.sheet .grid:not(.cap)').forEach((row,i)=>{
    if(onlyIssues&&!issues[i])row.style.display='none';
  });
  refresh.hidden=board.end!=='running';
  refresh.disabled=!!pending;
  refresh.textContent=pending?'刷新中…':'刷新';
}
function accept(raw:unknown){
  let data:Board;
  try{data=snapshot(raw);}catch{return;}
  if(board && (data.runId!==board.runId || data.updated<board.updated))return;
  window.clearTimeout(timer);
  disconnected=false;pending=0;board=data;offline=(raw as {offline?:boolean}).offline===true;paint();
  if(board.end==='running' && Date.now()-board.updated<15000)timer=window.setTimeout(request,3000);
}
function request(){
  if(!board || board.end!=='running' || pending)return;
  window.clearTimeout(timer);
  refresh.disabled=true;
  pending=next++;
  send({id:pending,method:'tools/call',params:{name:'tape_refresh',arguments:{runId:board.runId}}});
  timer=window.setTimeout(()=>{pending=0;disconnected=true;paint();},8000);
}
filter.onclick=()=>{onlyIssues=!onlyIssues;paint();};
refresh.onclick=request;
window.addEventListener('message',event=>{
  if(event.source!==window.parent || event.data?.jsonrpc!=='2.0')return;
  const {id,method,params,result}=event.data;
  if(id===1 && result)send({method:'ui/notifications/initialized',params:{}});
  if(method==='ui/notifications/tool-result')accept(params?.structuredContent);
  if(pending && id===pending){
    pending=0;window.clearTimeout(timer);disconnected=true;
    if(!result?.isError)accept(result?.structuredContent);
    if(disconnected)paint();
  }
  if(method==='ui/resource-teardown'){
    window.clearTimeout(timer);pending=0;send({id,result:{}});
  }
});
new ResizeObserver(()=>send({method:'ui/notifications/size-changed',params:{height:document.body.scrollHeight}})).observe(document.body);
send({id:1,method:'ui/initialize',params:{protocolVersion:'2026-01-26',appInfo:{name:'Tape tracks',version},appCapabilities:{}}});
