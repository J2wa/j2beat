import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import ts from 'typescript';

// Compile without a bundler or tsx resolver, as the deployed Node function runs.
const root = mkdtempSync(new URL('../.runtime-test-', import.meta.url).pathname);
function collectTsFiles(relDir) {
  const dirUrl = new URL('../' + relDir + '/', import.meta.url);
  const out = [];
  for (const entry of readdirSync(dirUrl, { withFileTypes: true })) {
    const child = relDir + '/' + entry.name;
    if (entry.isDirectory()) out.push(...collectTsFiles(child));
    else if (entry.name.endsWith('.ts')) out.push(child);
  }
  return out;
}

try {
  const files = ['src/constants.ts', 'src/knowledgeBase.ts',
    ...['api', 'server', 'shared'].flatMap(collectTsFiles)];
  for (const file of files) {
    const output = join(root, file.replace(/\.ts$/, '.js'));
    mkdirSync(join(output, '..'), { recursive: true });
    writeFileSync(output, ts.transpileModule(readFileSync(new URL('../'+file, import.meta.url), 'utf8'),
      { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText);
  }
  const endpoints = [
    join(root, 'api/annotate.js'),
    join(root, 'api/audio.js'),
    join(root, 'api/expire-imports.js'),
    join(root, 'api/humanize.js'),
    join(root, 'api/manual.js'),
    join(root, 'api/optimize.js'),
    join(root, 'api/refine-segment.js'),
    join(root, 'api/runs.js'),
    join(root, 'api/status.js'),
    join(root, 'api/upload.js'),
  ];
  const check = spawnSync(process.execPath, ['--input-type=module', '-e',
    "for (const path of "+JSON.stringify(endpoints)+") { const {default: handler} = await import(path); if(typeof handler !== 'function') throw Error('Missing API handler: ' + path); }"],
    { encoding: 'utf8', env: {...process.env, NODE_OPTIONS:''} });
  assert.equal(check.status, 0, check.stderr);
  console.log('Passed compiled API and swarm imports under native Node ESM.');
} finally { rmSync(root, { recursive: true, force: true }); }
