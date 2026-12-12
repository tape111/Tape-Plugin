import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { EngineBrowserSignIn } from '../engine-browser-sign-in';
import { requireIsolatedAgy } from './anti-adapter';

export function startAntiBrowserSignIn(command: string, cwd: string, env: NodeJS.ProcessEnv): EngineBrowserSignIn {
  requireIsolatedAgy(command, env);
  const child = spawn(command, ['login', '--no-browser'], {
    cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const stdout = createInterface({ input: child.stdout });
  const stderr = createInterface({ input: child.stderr });
  let closed = false;
  let redirect: URL | undefined;
  let accept!: (url?: URL) => void;
  let reject!: (error: Error) => void;
  const authorization = new Promise<URL | undefined>((resolve, rejectAttempt) => {
    accept = resolve;
    reject = rejectAttempt;
  });
  const startupTimeout = setTimeout(() => close(new Error('Antigravity 未返回登录链接，请重试。')), 20_000);
  const expiration = setTimeout(() => close(new Error('Antigravity 登录已超时，请重新打开登录。')), 10 * 60_000);

  function close(error = new Error('Antigravity 登录请求已关闭，请重新打开登录。')) {
    if (closed) return;
    closed = true;
    clearTimeout(startupTimeout);
    clearTimeout(expiration);
    reject(error);
    stdout.close();
    stderr.close();
    child.kill();
  }

  function readAddress(line: string) {
    const url = URL.parse(line.trim());
    if (url?.origin !== 'https://accounts.google.com' || !/^\/o\/oauth2\/(?:v2\/)?auth$/.test(url.pathname) ||
        url.username || url.password || url.searchParams.get('response_type') !== 'code' ||
        url.searchParams.get('code_challenge_method') !== 'S256') return;
    const callback = URL.parse(url.searchParams.get('redirect_uri') ?? '');
    if (callback?.origin !== 'https://antigravity.google' || callback.username || callback.password) return;
    redirect = callback;
    clearTimeout(startupTimeout);
    stdout.off('line', readAddress);
    stderr.off('line', readAddress);
    accept(url);
  }

  stdout.on('line', readAddress);
  stderr.on('line', readAddress);
  child.on('error', () => close(new Error('无法启动 Antigravity 登录。')));
  child.stdin.on('error', () => close());
  const exit = new Promise<number | null>((resolve) => {
    child.once('close', (code) => {
      if (code === 0) accept();
      close(new Error('Antigravity 未能完成登录。请重新打开登录，较旧的 CLI 请先升级。'));
      resolve(code);
    });
  });

  return {
    async open(openBrowser) {
      const url = await authorization;
      if (!url) return;
      if (closed) throw new Error('Antigravity 登录请求已关闭，请重新打开登录。');
      try {
        await openBrowser(url.href);
        return { requiresCode: true };
      } catch {
        close();
        throw new Error('无法打开系统浏览器。');
      }
    },
    async submitCode(input) {
      if (closed || !redirect || child.stdin.writableEnded) {
        throw new Error('Antigravity 登录请求不可用，请重新打开登录。');
      }
      const value = input.trim();
      const callback = value.startsWith('https://') ? URL.parse(value) : null;
      const validCode = /^[A-Za-z0-9._~/-]+$/.test(value);
      const validCallback = callback && callback.origin === redirect.origin && callback.pathname === redirect.pathname &&
        !callback.username && !callback.password && callback.searchParams.has('code');
      if (value.length > 8192 || /\s/.test(value) || (!validCode && !validCallback)) {
        throw new Error('请填写 Google 返回的授权码或完整回调地址。');
      }
      child.stdin.end(value + '\n');
      if (await exit !== 0) throw new Error('Antigravity 未接受本次授权，请重新打开登录后重试。');
    },
    get closed() { return closed; },
    finished: exit.then(() => {}),
    close,
  };
}
