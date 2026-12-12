import { TAPE_VERSION } from '../../shared/version';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { CODEX_PROFILE_OPTIONS } from '../engine-profile';
import type { EngineBrowserSignIn } from '../engine-browser-sign-in';
import { jsonRpcTurn, wireText } from '../native-turn';

export function startCodexSignIn(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): EngineBrowserSignIn {
  const child = spawn(command, [...CODEX_PROFILE_OPTIONS, 'app-server', '--listen', 'stdio://'], {
    cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
  });
  const lines = createInterface({ input: child.stdout });
  let loginId = '';
  let closed = false;
  let resolveUrl!: (url: string) => void;
  let rejectUrl!: (error: Error) => void;
  let resolveFinished!: () => void;
  const authUrl = new Promise<string>((resolve, reject) => { resolveUrl = resolve; rejectUrl = reject; });
  const finished = new Promise<void>((resolve) => { resolveFinished = resolve; });
  const close = (error = new Error('Codex 登录窗口已关闭。')) => {
    if (closed) return;
    closed = true;
    clearTimeout(expiry);
    rejectUrl(error);
    connection.close();
    lines.close();
    child.kill();
  };
  const connection = jsonRpcTurn({
    write: (message) => child.stdin.write(JSON.stringify(message) + '\n'),
    emit: () => {},
    ready: () => {},
    finish: (error) => close(new Error(error ?? 'Codex 无法开始浏览器登录。')),
  }, (rpc) => ({
    async start() {
      await rpc.call('initialize', { clientInfo: { name: 'tape', version: TAPE_VERSION } });
      rpc.notify('initialized', {});
      const response = await rpc.call('account/login/start', { type: 'chatgpt' });
      loginId = wireText(response.loginId);
      const url = URL.parse(wireText(response.authUrl));
      if (!loginId || !url || url.protocol !== 'https:' || url.username || url.password) {
        throw new Error('Codex 没有返回有效的浏览器登录链接。');
      }
      resolveUrl(url.href);
    },
    async steer() {},
    notify(method, params) {
      if (loginId && method === 'account/login/completed' && params.loginId === loginId) close();
    },
  }));
  const expiry = setTimeout(() => close(new Error('Codex 登录已超时，请重试。')), 10 * 60_000);
  const processClosed = () => close(new Error('Codex 登录进程已退出，请重试。'));
  child.on('error', processClosed);
  child.once('close', () => {
    processClosed();
    resolveFinished();
  });
  child.stdin.on('error', processClosed);
  lines.on('line', connection.receive);
  connection.start();

  return {
    async open(openBrowser: (url: string) => Promise<void>) {
      try {
        const url = await authUrl;
        if (closed) throw new Error('Codex 登录窗口已关闭，请重试。');
        await openBrowser(url).catch(() => { throw new Error('无法打开系统浏览器。'); });
      } catch (error) {
        close();
        throw error;
      }
    },
    get closed() { return closed; },
    close,
    finished,
  };
}
