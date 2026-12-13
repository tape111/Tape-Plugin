import { AGENT_LABELS, type AgentId } from '../shared/agents';
import { reasonLabels, type ReviewDiagnosis } from '../shared/review-reason';

export const names = {
  waiting: '等待', queued: '排队', running: '进行中', completed: '已返回',
  canceled: '已停止', failed: '未完成', rate_limited: '限流', skipped: '已跳过',
};
export type Phase = Pick<ReviewDiagnosis,'declaredOutcome'|'reasonCode'> & { status: keyof typeof names; ms: number; evidence?: 'verified' | 'reported' | 'blocked' | 'partial';
  tokens?: number; reads?: number; tools?: number; errors?: number; stance?: 'approve'|'amend'|'object' };
export type Board = {
  runId: string; mode: 'lead' | 'discussion' | 'meeting'; updated: number; elapsed: number;
  end: 'running' | 'completed' | 'partial' | 'failed' | 'canceled' | 'timeout';
  lanes: {agent: AgentId; phases: Phase[]; dependsOn?:number[]; changes?:number; rejected?:number; held?:number; conflicts?:number; submission?:'native'|'fallback'}[];
  proposals: number; conflicts: number; rejected: number;
};

export function phaseReason(p:Phase) {
  const reason=p.reasonCode && reasonLabels[p.reasonCode];
  return [reason,p.declaredOutcome].filter(Boolean).join(' · ');
}

export function councilNotice(b:Board) {
  if(b.mode!=='discussion' || b.end==='running' || !b.lanes.some(l=>l.phases[1].status==='skipped'))return '';
  if(b.end==='timeout'||b.end==='canceled')return b.end==='timeout'?'已超时，剩余质询未派发。':'协作已停止，剩余质询未派发。';
  const complete=b.lanes.filter(l=>l.phases[0].status==='completed').length;
  const count='首轮收到 '+complete+' / '+b.lanes.length+' 份完整答复';
  return count+(complete<2?'，交叉质询至少需要 2 份，已跳过第二轮。':'，只有首轮完成的成员进入交叉质询。');
}

export const styles = `
*{box-sizing:border-box}
:root{color-scheme:light dark;--bg:#f5f6f1;--paper:#fffefa;--ink:#193b33;--sub:#586960;--line:#dfe6df;--green:#216b4e;--wash:#e4f1e8;--amber:#91461f;--warn:#fff1dc;--blue:#345c96;--live:#eaf0fb}
@media(prefers-color-scheme:dark){:root{--bg:#171d1b;--paper:#202825;--ink:#e6f0e8;--sub:#adbbb4;--line:#39443f;--green:#91e5be;--wash:#1e4030;--amber:#ffc68e;--warn:#493429;--blue:#a2c7ff;--live:#253956}}
body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.55 "Segoe UI","Microsoft YaHei UI",sans-serif}
main{max-width:760px;margin:auto;padding:clamp(14px,4vw,30px)}
header,footer,.row,.title,.meta{display:flex;align-items:center;gap:10px}
header,footer,.title{justify-content:space-between}header,.meta,footer,.cap{font-size:12px;color:var(--sub)}
.logo{letter-spacing:.12em;color:var(--ink);font-weight:800;display:flex;gap:9px;align-items:center}
.logo i{background:var(--ink);width:24px;height:24px;border-radius:7px;position:relative}
.logo i:before{content:'';position:absolute;inset:5px;background:var(--paper);clip-path:polygon(18% 0,100% 0,87% 21%,66% 21%,42% 76%,65% 76%,53% 99%,11% 99%,45% 21%,5% 21%)}
.title{margin:18px 0 8px;flex-wrap:wrap}
h1{font-size:clamp(20px,4vw,27px);margin:0;letter-spacing:-.025em}
time,.num,.k{font-family:ui-monospace,Consolas,monospace;font-variant-numeric:tabular-nums}
.rail{display:flex;gap:4px;margin:0 0 19px}.rail i{height:5px;border-radius:2px;background:var(--line);flex:1}
.rail .completed{background:var(--green)}.rail .failed,.rail .rate_limited{background:var(--amber)}.rail .running{background:var(--blue);animation:pulse 1.6s infinite}
@keyframes pulse{50%{opacity:.4}}@media(prefers-reduced-motion:reduce){.rail .running{animation:none}}
.grid{display:grid;align-items:center;gap:9px;grid-template-columns:minmax(120px,1.25fr) repeat(var(--rounds),minmax(80px,1fr))}
.sheet{background:var(--paper);border:1px solid var(--line);border-radius:16px;overflow:hidden}
.sheet .grid{padding:13px 16px}.sheet .grid+.grid{border-top:1px solid var(--line)}
.cap{text-align:center}.cap span:first-child{text-align:left}
.row{font-weight:600;min-width:0;overflow-wrap:anywhere}.num{color:var(--sub);font-size:11px;font-weight:400}
.chip{padding:7px 4px;border-radius:9px;color:var(--sub);text-align:center;background:var(--bg);font-size:13px}
.chip small{display:block;font-size:11px}.chip.completed{color:var(--green);background:var(--wash)}
.chip.running{color:var(--blue);background:var(--live)}.chip.failed,.chip.rate_limited,.notice{color:var(--amber);background:var(--warn)}
.notice{padding:10px 13px;margin-top:12px;border-radius:10px}footer{margin-top:13px;flex-wrap:wrap}
@media(max-width:480px){main{padding:12px}.grid{gap:6px;grid-template-columns:minmax(86px,1.25fr) repeat(var(--rounds),minmax(68px,1fr))}.sheet .grid{padding:10px 8px}.row{font-size:12px;display:block}.num{display:block}.chip{font-size:12px}}
`;

export const seconds = (ms: number) => ms < 60000 ? (ms/1000).toFixed(1)+'s' : Math.floor(ms/60000)+'m '+Math.floor(ms/1000%60)+'s';
export function render(b: Board) {
  const next = b.mode === 'discussion';
  const all = b.lanes.flatMap(l => l.phases);
  const count = (s: Phase['status']) => all.filter(p=>p.status===s).length;
  const held = b.lanes.reduce((n,l)=>n+(l.held??0),0);
  const head = { running:'协作进行中', completed:'已收齐回执', partial:'部分结果可用', canceled:'协作已停止', timeout:'已到时间上限', failed:'未收到有效结果' };
  const stale = b.end === 'running' && Date.now() - b.updated > 15000;
  const evidence = {verified:'有读取回执', reported:'模型自述', partial:'部分完成', blocked:'受阻'};
  const rows = b.lanes.map(({agent,phases},i)=>`<div class="grid"><div class="row"><span class="num">0${i+1}</span>${AGENT_LABELS[agent]}</div>${phases.map(p=>
    `<div class="chip ${p.status}">${names[p.status]}<small>${phaseReason(p) || (p.evidence ? evidence[p.evidence] : '')} ${p.ms ? seconds(p.ms) : ''}</small></div>`).join('')}</div>`).join('');
  const notes = [
    councilNotice(b) || (count('skipped') ? '已跳过 '+count('skipped')+' 项未满足条件的任务。' : ''),
    b.proposals ? '待主代理审阅 '+b.proposals+' 项修改'+(b.conflicts ? '，含 '+b.conflicts+' 项冲突' : '')+'。尚未写入。' : '',
    b.rejected ? b.rejected+' 份建议未通过原文或范围检查。' : '',
    held ? held+' 项草稿暂存待复核。' : '',
  ].filter(Boolean);
  return `<header><span class="logo"><i></i>TAPE</span><span>${next?'两轮讨论':b.mode==='meeting'?'接力会议':'分工检查'} · ${b.lanes.length} 位成员</span></header>
    <div class="title"><h1>${stale?'等待状态更新':head[b.end]}</h1><div class="meta">已返回 ${count('completed')} / ${all.length}<time>${seconds(b.elapsed)}</time></div></div>
    <div class="rail">${all.map(p=>'<i class="'+p.status+'"></i>').join('')}</div>
    <div class="sheet" style="--rounds:${next?2:1}"><div class="grid cap"><span>参与引擎</span><span>${b.mode==='meeting'?'依次发言':'独立分析'}</span>${next?'<span>交叉讨论</span>':''}</div>${rows}</div>
    ${notes.length?'<div class="notice">'+notes.join(' ')+'</div>':''}
    <footer><span>只读协作 · 主代理审批</span><span>更新于 ${new Date(b.updated).toLocaleTimeString('zh-CN',{hour12:false})}</span></footer>`;
}
