import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { AGENT_IDS } from '../shared/agents';
import { discoverManagedCodex, findLatestCodexExe } from '../core/detect';
import { EngineManager } from '../core/engine-manager';
import { parseHostPlan, runHostPlan } from '../core/host-review';
import { createLogger, redactText } from '../core/log';
import { trackView, recordHost } from './tracks';
import { validId } from './snapshot';
import { preflight, summarize } from './report';
import { collectProposals } from './proposals';
import { sealBatch } from './confirmation';
import { version } from '../../package.json';

async function inputJSON() {
  let body = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    body += chunk;
    if (body.length > 64000) throw new Error('Plan exceeds 64000 characters');
  }
  return JSON.parse(body.replace(/^\uFEFF/, ''));
}

async function main() {
  const option = process.argv[2];
  const ticket=process.argv[3];
  if(option==='--record' && process.argv.length===4 && validId(ticket))return recordHost(ticket,await inputJSON());
  const tracks=option==='--tracks'||option==='--workbench';
  if (process.argv.length > 4 || (ticket!==undefined && (!tracks||!validId(ticket))) ||
      (option && !tracks && !['--engines', '--plan', '--version'].includes(option))) throw new Error('Use --version, --engines or submit JSON on stdin with --plan, --workbench [ticket], --tracks [ticket] or no flag');
  if (option === '--version') return {name:'tape', version};
  const plan = option === '--engines' ? undefined : parseHostPlan(await inputJSON());
  const cwd = process.cwd();
  if (!findLatestCodexExe()) await discoverManagedCodex('');
  const root = tmpdir();
  const dataDir = mkdtempSync(join(root, 'tape-review-'));
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  let timer: NodeJS.Timeout | undefined;
  let timedOut=false;
  let finished=false;
  let manager: EngineManager | undefined;
  let view: ReturnType<typeof trackView> | undefined;
  try {
    const hub = manager = new EngineManager({ appRoot: import.meta.dirname, defaultWorkspace: cwd, dataDir,
      initialConnectionMode: 'local', disableBackgroundServices: true, logToFile: false,
      // Normal shutdown of the shared engine manager logs a desktop cancellation warning.
      logger: createLogger('tape-plugin', { mirrorStderr: process.env.TAPE_PLUGIN_DEBUG === '1' }) });
    const config = hub.getConfig();
    for (const agent of AGENT_IDS) config.engines[agent].enabled = true;
    hub.saveConfig(config);
    const engines = hub.getEngineStatuses().map(({agent, installed, transport}) => ({
      agent, detected: !!installed && transport !== 'cli', transport,
    }));
    if (!plan) return { engines };
    const preview = preflight(plan, engines.filter(e=>e.detected).map(e=>e.agent));
    if (option === '--plan') return preview;
    // Never substitute a missing engine. Avoid spending quota on an impossible discussion.
    if (!preview.canStart) return { ...preview, error:'Not enough requested engines available', results:[], status:'failed', summary:summarize(plan,[]) };
    const session = hub.createSession(cwd, preview.members.find(m=>m.detected)!.agent);
    if (tracks) {
      try {
        view = trackView(plan,ticket,option==='--workbench');
        console.error('Tape run: '+view.runId+'\nTracks: '+view.path+'\nSidebar: '+view.sidebar);
      } catch {
        if(ticket||plan.mode==='meeting')throw Error('Track ticket is already used or unavailable. No model was launched.');
        console.error('Unable to create tracks. Review continues.');
      }
    }
    timer=setTimeout(()=>{timedOut=true;controller.abort();}, preview.timeoutSeconds*1000);
    const report = await runHostPlan(plan, cwd, (worker, prompt, targets,id) => {
      if (preview.missing.includes(worker.agent)) throw Error('Unavailable engine: '+worker.agent);
      return hub.runHostReview(session.id, worker.agent, prompt, worker.model, controller.signal, targets,worker.effort,
        event=>{if(id)view?.activity(id,event);}, [plan.prompt,worker.prompt].filter(Boolean).join('\n\n'));
    }, controller.signal, view?.update, view?.receipt);
    const proposals = collectProposals(plan,report.results,cwd,dataDir);
    const summary = summarize(plan, report.results, timedOut?'timeout':controller.signal.aborted?'canceled':undefined, proposals);
    const board = view?.finish(summary.status, report.results, proposals);
    let confirmation;
    if(board && proposals && !controller.signal.aborted && !timedOut) {
      try { confirmation=sealBatch(board.runId,proposals); }
      catch { console.error('Native confirmation unavailable. No authorization was granted.'); }
    }
    finished=true;
    return { ...report, status:summary.status, summary, applied:false, proposals, confirmation, tracks:view?.path, sidebar:view?.sidebar, runId:view?.runId, board };
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    manager?.shutdown();
    clearTimeout(timer);
    if (!finished) view?.finish('failed',[]);
    if (dirname(dataDir) === root && basename(dataDir).startsWith('tape-review-')) {
      try { rmSync(dataDir, {recursive:true,force:true,maxRetries:3}); }
      catch { console.error('Temporary review data retained: ' + dataDir); }
    }
  }
}

try { console.log(JSON.stringify(await main())); }
catch (error) {
  console.log(JSON.stringify({ error: error instanceof SyntaxError ? 'Malformed JSON plan' : redactText(String(error)) }));
  process.exitCode = 1;
}
