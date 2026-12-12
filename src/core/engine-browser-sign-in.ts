import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { SpawnSpec } from './runner';

export interface EngineBrowserSignIn {
  open(openBrowser: (url: string) => Promise<void>): Promise<{ requiresCode: true } | void>;
  submitCode?(code: string): Promise<void>;
  readonly closed: boolean;
  readonly finished: Promise<void>;
  close(): void;
}

/** The engine keeps its private profile. Only its local login page goes to Electron. */
export function startLocalBrowserSignIn(
  name: string,
  spec: Pick<SpawnSpec, 'command' | 'args' | 'cwd' | 'env'>,
  readAddress: (line: string) => URL | undefined,
  browserUrl?: (local: URL, signal: AbortSignal) => Promise<URL>,
): EngineBrowserSignIn {
  const child = spawn(spec.command, spec.args, {
    cwd: spec.cwd, env: spec.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const stdout = createInterface({ input: child.stdout });
  const stderr = createInterface({ input: child.stderr });
  const lifetime = new AbortController();
  const address = new Promise<URL>((resolve, reject) => {
    const timeout = setTimeout(() => close(new Error(name + ' 登录服务启动超时。')), 20_000);
    lifetime.signal.addEventListener('abort', () => {
      clearTimeout(timeout);
      reject(lifetime.signal.reason);
    }, { once: true });
    const onLine = (line: string) => {
      const url = readAddress(line);
      if (!url || url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port ||
          url.username || url.password) return;
      clearTimeout(timeout);
      stdout.off('line', onLine);
      stderr.off('line', onLine);
      resolve(url);
    };
    stdout.on('line', onLine);
    stderr.on('line', onLine);
  });
  function close(error = new Error(name + ' 登录服务已关闭。')) {
    if (lifetime.signal.aborted) return;
    lifetime.abort(error);
    stdout.close();
    stderr.close();
    child.kill();
  }
  child.on('error', () => close(new Error(name + ' 登录服务无法启动。')));
  const finished = new Promise<void>((resolve) => {
    child.once('close', () => {
      close();
      resolve();
    });
  });
  return {
    async open(openBrowser) {
      try {
        const local = await address;
        lifetime.signal.throwIfAborted();
        const url = browserUrl ? await browserUrl(local, lifetime.signal) : local;
        lifetime.signal.throwIfAborted();
        await openBrowser(url.href).catch(() => { throw new Error('无法打开系统浏览器。'); });
      } catch (error) {
        close();
        throw error;
      }
    },
    get closed() { return lifetime.signal.aborted; },
    finished,
    close,
  };
}
