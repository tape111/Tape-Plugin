import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { snapshot } from './snapshot';
import type { Board } from './board';
import type {Details} from './details';

let bundle: string | undefined;
function widgetCode() {
  return bundle ??= readFileSync(join(import.meta.dirname,'widget.js'),'utf8')
    .replaceAll('</script','<\\/script').replaceAll('\r\n','\n');
}

// Both views use the same locally bundled React surface. Only the MCP frame has a host bridge.
export function widgetPage(raw?:Board, replay=false, details?:Details) {
  const b=raw ? snapshot(raw) : undefined;
  const code=widgetCode();
  const sha=createHash('sha256').update(code).digest('base64');
  const policy=b ? `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-${sha}'; base-uri 'none'; form-action 'none'">` : '';
  const data=b ? ' data-board="'+encodeURIComponent(JSON.stringify({...b,details}))+'"' : '';
  const counts=b?.lanes.map(l=>l.changes?l.changes+' 项建议':'').filter(Boolean);
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
${policy}${b?.end==='running'?'<meta http-equiv="refresh" content="2">':''}
<title>Tape · 协作轨道${replay?' · 回放':''}</title></head><body style="margin:0">
<main id="root"${data}${replay?' data-replay="true"':''}>正在读取轨道…</main>
<noscript>${counts?.join(' · ')??''} ${b?.proposals ? b.proposals+' 项建议待主代理审阅' : ''}</noscript>
<script>${code}</script></body></html>`;
}
export const sidebarPage=(board:Board,replay=false,details?:Details)=>widgetPage(board,replay,details);
