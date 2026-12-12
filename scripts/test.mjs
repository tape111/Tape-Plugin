import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { bundle, widget } from './build.mjs';

await bundle('test/exports.ts', 'build/test-core.mjs');
copyFileSync(resolve(import.meta.dirname,'..',widget),resolve(import.meta.dirname,'../build/widget.js'));
const home = mkdtempSync(join(tmpdir(), 'tape-plugin-tests-'));
try {
  const result = spawnSync(process.execPath, ['--test', 'test/engine-connection.test.mjs', 'test/native-local-profile.test.mjs', 'test/distribution.test.mjs', 'test/plugin.test.mjs', 'test/worker-runtime.test.mjs', 'test/workbench-view.test.mjs'], {
    cwd: resolve(import.meta.dirname, '..'), stdio: 'inherit',
    env: { ...process.env, TAPE_USER_HOME: home },
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(home, { recursive: true, force: true, maxRetries: 3 });
}
