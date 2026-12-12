import { AGENT_LABELS } from '../shared/agents';
import { names, seconds, styles, type Board, type Phase } from './board';
import { snapshot } from './snapshot';
import type { collectProposals } from './proposals';

type Suggestions = ReturnType<typeof collectProposals>;
const heading = { running:'协作进行中', completed:'回执已收齐', partial:'已收到部分回执', canceled:'已停止', timeout:'已超时', failed:'未收到有效回执' };
const evidence = {verified:'有读取回执', reported:'成员自述', blocked:'受阻', partial:'未完成'};
const css = `
body{font-size:13px}
main{max-width:520px;padding:clamp(14px,5vw,24px);margin:0 auto}
header{gap:6px;color:var(--ink)}.logo{font-size:13px}.logo i{border-radius:8px}
.mode{color:var(--sub);font-size:12px}
h1{font-weight:650;font-size:23px;margin:24px 0 5px}
h2{font-size:13px;margin:0;font-weight:650}
.meta{flex-wrap:wrap;gap:6px;justify-content:space-between}
.rail{margin:12px 0 0;height:5px}.rail i{border-radius:5px}
.section{display:flex;align-items:center;gap:8px;margin:24px 0 10px}
.section:after{content:'';height:1px;background:var(--line);flex:1}
.lane,.handoff{border-radius:14px;border:1px solid var(--line);padding:14px;background:var(--paper);margin-bottom:10px}
.person,.stage,.line{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.person b{font-size:14px;overflow-wrap:anywhere}.person .tag,.stage time{margin-left:auto}
.avatar{display:grid;place-items:center;font:bold 12px/1 ui-monospace,Consolas,monospace;width:29px;height:29px;border-radius:9px;background:var(--wash);color:var(--green)}
.anti,.opencode{background:var(--live);color:var(--blue)}
.dsh{background:color-mix(in srgb,#9371df 16%,var(--paper));color:color-mix(in srgb,#9665ea 67%,var(--ink))}
.tag{font-size:11px;padding:3px 8px;border-radius:6px;color:var(--green);background:var(--wash)}
.stage{color:var(--sub);font-size:12px;margin-top:11px;gap:6px}
.stage:before{content:'';display:block;width:7px;height:7px;border-radius:50%;background:var(--line)}
.stage.completed:before{background:var(--green)}.stage.running:before{background:var(--blue);animation:pulse 1.6s infinite}
.stage.failed:before,.stage.rate_limited:before{background:var(--amber)}
.stage strong{color:var(--ink);font-weight:500}.stage.failed strong,.stage.rate_limited strong{color:var(--amber)}
.stage small{font-size:11px}.stage small:before{content:'· ';color:var(--sub)}
.handoff{background:var(--wash);border-color:transparent}
.handoff.warn{background:var(--warn);color:var(--amber)}
.line{font-size:14px;font-weight:600}.line svg{width:17px;height:17px}
p{margin:6px 0 0;font-size:12px;line-height:1.7}
footer{font-size:11px;gap:6px;margin:18px 2px;color:var(--sub)}
@media(prefers-reduced-motion:reduce){.stage.running:before{animation:none}}
`;

function stage(p: Phase, round: number, discussion: boolean) {
  const label = discussion ? (round === 0 ? '独立分析' : '交叉讨论') : '';
  return `<div class="stage ${p.status}">${label}<strong>${names[p.status]}</strong>${p.evidence ? '<small>'+evidence[p.evidence]+'</small>' : ''}${p.ms ? '<time>'+seconds(p.ms)+'</time>' : ''}</div>`;
}

// Local file only. Render identifiers and counters from the whitelist. No model text, paths, or write actions.
export function sidebarPage(input: Board, suggestions?: Suggestions, replay = false) {
  const b = snapshot(input);
  const live = b.end === 'running';
  const discussion = b.mode === 'discussion';
  const phases = b.lanes.flatMap(l=>l.phases);
  const count = phases.filter(p=>p.status==='completed').length;
  const changes = suggestions?.changes ?? [];
  const lanes = b.lanes.map(({agent,phases},i)=>{
    const id = (discussion?'2.':'1.') + (i+1);
    const n = changes.filter(c=>c.sources.includes(id)).length;
    const rejected = suggestions?.rejected.some(r=>r.source===id);
    const chip = n ? n+' 项建议' : rejected ? '需复核' : '';
    const icon = {anti:'A',dsh:'D',codex:'C',claude:'Cl',opencode:'O'}[agent];
    return `<article class="lane"><div class="person"><span aria-hidden="true" class="avatar ${agent}">${icon}</span><b>${AGENT_LABELS[agent]}</b>${chip ? '<span class="tag">'+chip+'</span>' : ''}</div>${phases.map((p,r)=>stage(p,r,discussion)).join('')}</article>`;
  }).join('');
  const title = live ? '等待成员回执' : b.proposals ? b.proposals+' 项建议待主代理审阅' : b.rejected ? '建议未通过校验' : '未识别到修改建议';
  const note = [
    b.conflicts ? b.conflicts+' 项存在冲突，请逐项核对。' : '',
    b.rejected ? b.rejected+' 份建议需核对原始回执。' : '',
    live ? '成员只读。结束后在这里汇总修改建议。' : '插件未写入文件。审批和执行结果请看主对话。',
  ].join('');
  const time = new Date(b.updated).toLocaleTimeString('zh-CN',{hour12:false});
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
${live?'<meta http-equiv="refresh" content="2">':''}<title>Tape · 协作轨道${replay?' · 回放':''}</title>
<style>${styles}${css}</style></head><body><main>
<header><span class="logo"><i></i>TAPE</span><span class="mode">${replay?'回放 · ':''}${discussion?'两轮讨论':'Lead 分工'}</span></header>
<h1>${heading[b.end]}</h1><div class="meta"><span>${b.lanes.length} 位成员 · ${count} / ${phases.length} 份回执</span><time>${seconds(b.elapsed)}</time></div>
<div class="rail">${phases.map(p=>'<i class="'+p.status+'"></i>').join('')}</div>
<h2 class="section">成员轨道</h2>${lanes}
<h2 class="section">主代理审批</h2><section class="handoff${b.conflicts||b.rejected?' warn':''}">
<div class="line"><svg aria-hidden="true" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"><path d="M10 2 17 5v5q0 5-7 8-7-3-7-8V5Z"/><path d="m7 10 2 2 4-4"/></svg>${title}</div><p>${note}</p></section>
<footer><span>${replay?'历史回执 · 离线复核':live?'每 2 秒更新':'已停止刷新'}</span><span>更新于 ${time}</span></footer>
</main></body></html>`;
}
