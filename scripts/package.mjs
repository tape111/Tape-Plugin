import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { entry, server, widget, buildPlugin } from './build.mjs';

const root = resolve(import.meta.dirname, '..');
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const dist = join(root, 'dist');
mkdirSync(dist, {recursive: true});
const stage = mkdtempSync(join(dist, 'stage-'));
const dir = join(stage, 'contents');
const file = 'Tape-Plugin-' + version + '.zip';

await buildPlugin();
const contents = [
  '.agents/plugins/marketplace.json', 'plugins/tape/plugin.json',
  'plugins/tape/skills/tape-review/SKILL.md', 'plugins/tape/skills/tape-review/agents/openai.yaml',
  entry, server, widget, 'plugins/tape/mcp.json', 'plugins/tape/THIRD_PARTY_NOTICES.txt', 'README.md', 'README.en.md', 'docs/guide.md', 'docs/guide.en.md', 'assets/tape-plugin.svg', 'LICENSE', 'NOTICE',
  'assets/screens/lead.png', 'assets/screens/council.png', 'assets/screens/meeting.png', 'assets/screens/diff.png',
];
for (const path of contents) cpSync(join(root, path), join(dir, path));

// Always archive a fresh directory so a repeated build cannot retain old files.
const zip = join(stage, file);
if (process.platform === 'win32') {
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.IO.Compression.FileSystem',
    'Add-Type -AssemblyName System.IO.Compression',
    '$archive = [IO.Compression.ZipFile]::Open($env:TAPE_ZIP, [IO.Compression.ZipArchiveMode]::Create)',
    `try {
      foreach ($item in (Get-ChildItem -LiteralPath $env:TAPE_STAGE -Recurse -Force -File | Sort-Object FullName)) {
        $name = $item.FullName.Substring($env:TAPE_STAGE.Length + 1).Replace([char]92, [char]47)
        $item.LastWriteTime = [DateTime]::new(2000, 1, 1, 0, 0, 0)
        [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive, $item.FullName, $name)
      }
    } finally { $archive.Dispose() }`,
  ].join('; ')], { windowsHide: true, env: { ...process.env, TAPE_STAGE: dir, TAPE_ZIP: zip } });
} else {
  execFileSync('zip', ['-q', zip, ...contents], {cwd:dir});
}
const hash = createHash('sha256').update(readFileSync(zip)).digest('hex');
renameSync(zip, join(dist, file));
rmSync(stage, {recursive: true, force: true, maxRetries: 3});
writeFileSync(join(dist, 'SHA256SUMS.txt'), hash + '  ' + file + '\n');
console.log(file, hash);
