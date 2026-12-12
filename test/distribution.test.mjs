import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, cpSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const json = path => JSON.parse(readFileSync(join(root, path), 'utf8'));
const entry = 'plugins/tape/skills/tape-review/scripts/review.mjs';

test('catalog, skill and generated entry form a complete install', () => {
  const catalog = json('.agents/plugins/marketplace.json');
  const plugin = json('plugins/tape/plugin.json');
  assert.equal(catalog.plugins.length, 1);
  assert.equal(catalog.plugins[0].name, plugin.name);
  assert.equal(catalog.plugins[0].source.path, './plugins/tape');
  assert.equal(plugin.version, json('package.json').version);
  assert.ok(readFileSync(join(root, entry), 'utf8').startsWith('// Tape Plugin ' + plugin.version + ' '));
  for (const file of ['SKILL.md', 'agents/openai.yaml']) {
    assert.ok(existsSync(join(root, 'plugins/tape/skills/tape-review', file)));
  }
});

test('entry runs in a fresh project without desktop data, packages or credentials', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tape-distribution-'));
  t.after(() => rmSync(dir, { recursive:true, force:true, maxRetries:3 }));
  const script = join(dir, 'review.mjs');
  cpSync(join(root, entry), script);
  const run = (args, input) => spawnSync(process.execPath, [script, ...args], {
    input, cwd:dir, encoding:'utf8', timeout:20000, windowsHide:true,
    env:{ PATH:process.env.PATH, SystemRoot:process.env.SystemRoot, WINDIR:process.env.WINDIR,
      HOME:dir, USERPROFILE:dir, TEMP:dir, TMP:dir, APPDATA:dir, LOCALAPPDATA:dir, TAPE_USER_HOME:dir },
  });
  const probe = run(['--engines']);
  assert.equal(probe.status, 0, probe.stderr);
  assert.doesNotMatch(probe.stderr, /canceling all jobs/);
  assert.deepEqual(JSON.parse(probe.stdout).engines.map(e=>e.agent).sort(), ['anti','claude','codex','dsh','opencode']);
  for (const input of ['not JSON', JSON.stringify({mode:'lead', prompt:'test', workers:[{agent:'codex',write:true}]})]) {
    const bad = run([], input);
    assert.equal(bad.status, 1);
    assert.ok(JSON.parse(bad.stdout).error);
  }
});
