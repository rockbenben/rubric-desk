import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

// Verify either the staged runtime (fast development check) or the actual NSIS payload
// (Windows CI). Both run outside the checkout so missing bundled dependencies must
// not silently resolve from the developer's node_modules. Extraction never installs the app.
const args = process.argv.slice(2);
assert(args.length === 0 || (args.length === 1 && args[0] === '--installer'), 'usage: verify-desktop-runtime.mjs [--installer]');
const installerMode = args[0] === '--installer';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubric-desk-desktop-'));
const extracted = path.join(tmp, 'installer contents');
const runtime = installerMode ? path.join(extracted, 'runtime') : path.join(tmp, 'runtime with spaces');

function digest(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function fileInventory(root, prefix = '') {
  return fs.readdirSync(path.join(root, prefix), { withFileTypes: true }).flatMap(entry => {
    const relative = path.join(prefix, entry.name);
    if (entry.isDirectory()) return fileInventory(root, relative);
    assert(entry.isFile(), 'unexpected packaged entry: ' + relative);
    return [[relative, digest(path.join(root, relative))]];
  });
}

function requireWindowsX64(file) {
  const binary = fs.readFileSync(file);
  assert.equal(binary.readUInt16LE(0), 0x5a4d, 'missing MZ header: ' + file);
  const offset = binary.readUInt32LE(0x3c);
  assert.equal(binary.readUInt32LE(offset), 0x4550, 'missing PE header: ' + file);
  assert.equal(binary.readUInt16LE(offset + 4), 0x8664, 'expected Windows x64 PE: ' + file);
}

function extractInstaller() {
  assert.equal(process.platform, 'win32', 'NSIS verification requires Windows');
  const release = path.resolve('src-tauri/target/x86_64-pc-windows-msvc/release');
  // Verify the production NSIS script actually includes both busy-file hooks
  // before Tauri can forcibly stop the running app or modify any payload.
  const nsisScript = fs.readFileSync(path.join(release, 'nsis/x64/installer.nsi'), 'utf8');
  assert.match(nsisScript, /!include[^\r\n]+installer-hooks\.nsh/);
  for (const hook of ['PREINSTALL', 'PREUNINSTALL']) {
    const start = nsisScript.indexOf(`!insertmacro NSIS_HOOK_${hook}`);
    const firstAction = nsisScript.indexOf('!insertmacro CheckIfAppIsRunning', start);
    assert(start >= 0 && firstAction > start, `${hook} must guard before process shutdown`);
  }
  const bundle = path.join(release, 'bundle/nsis');
  const installers = fs.readdirSync(bundle, { withFileTypes: true }).filter(entry => entry.isFile() && entry.name.endsWith('-setup.exe'));
  assert.equal(installers.length, 1, 'expected exactly one fresh NSIS installer');
  const installer = path.join(bundle, installers[0].name);
  const installed7zip = path.join(process.env.ProgramFiles || 'C:\\Program Files', '7-Zip', '7z.exe');
  const sevenZip = fs.existsSync(installed7zip) ? installed7zip : '7z';
  const result = spawnSync(sevenZip, ['x', '-y', '-bso0', '-bsp0', '-o' + extracted, installer], { stdio: 'inherit', windowsHide: true });
  assert.ifError(result.error);
  assert.equal(result.status, 0, 'NSIS extraction failed');
  const app = path.join(extracted, 'rubric-desk.exe');
  requireWindowsX64(app);
  requireWindowsX64(path.join(runtime, 'node.exe'));
  // Tauri patches the bundle type into the copy used by NSIS, so the installed
  // app need not have the same bytes as the unpatched cargo output.
  const version = JSON.parse(fs.readFileSync('package.json', 'utf8')).version;
  for (const executable of [app, installer]) {
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      '(Get-Item -LiteralPath $env:RUBRIC_VERIFY_PE).VersionInfo.ProductVersion'], {
        env: { ...process.env, RUBRIC_VERIFY_PE: executable }, encoding: 'utf8', windowsHide: true,
      });
    assert.ifError(result.error);
    assert.equal(result.status, 0, 'cannot inspect Windows version: ' + result.stderr);
    assert.equal(result.stdout.trim(), version, 'packaged version differs from package.json: ' + executable);
  }
  const expected = fileInventory(path.resolve('src-tauri/runtime'));
  const packaged = new Map(fileInventory(runtime));
  assert.equal(packaged.size, expected.length, 'packaged runtime file count differs from staging');
  for (const [relative, hash] of expected) {
    assert.equal(packaged.get(relative), hash, 'packaged runtime differs from staging: ' + relative);
  }
  console.log('NSIS installer: Windows x64 executable and ' + expected.length + ' runtime files verified, SHA-256 ' + digest(installer));
}
const children = new Set();
const unrelatedCwd = path.join(tmp, 'unrelated working directory');
fs.mkdirSync(unrelatedCwd);
async function start(db, managed) {
  const env = { ...process.env, PORT: '0', RUBRIC_DESK_DB_PATH: path.join(tmp, db),
    RUBRIC_DESK_DIST_DIR: path.join(runtime, 'dist'), RUBRIC_DESK_PARENT_STDIN: managed ? '1' : '0' };
  delete env.NODE_PATH;
  delete env.NODE_OPTIONS;
  delete env.DECISION_DESK_PARENT_STDIN;
  // The executable path is absolute. A missing system Node cannot hide a broken
  // bundled runtime; keep only OS tools on PATH for Windows-native helpers.
  if (process.platform === 'win32') {
    env.Path = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
    delete env.PATH;
    for (const key of Object.keys(env)) {
      if (key.toLowerCase() === 'path' && key !== 'Path') delete env[key];
    }
  } else {
    env.PATH = '';
  }
  const node = path.join(runtime, process.platform === 'win32' ? 'node.exe' : 'node');
  const child = spawn(node, [path.join(runtime, 'dist-server/server/index.js')], {
    cwd: unrelatedCwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  children.add(child);
  child.once('exit', () => children.delete(child));
  let log = '';
  child.stdout.on('data', chunk => { log += chunk; });
  child.stderr.on('data', chunk => { log += chunk; });
  child.on('error', error => { log += String(error); });
  for (let i = 0; i < 150; i++) {
    const port = /listening on 127\.0\.0\.1:(\d+)/.exec(log)?.[1];
    if (port) return { child, url: `http://127.0.0.1:${port}` };
    if (child.exitCode !== null) break;
    await sleep(100);
  }
  throw new Error(`Runtime failed to start: ${log}`);
}

async function stopManaged(child) {
  const closed = once(child, 'close');
  child.stdin.end();
  const [code] = await Promise.race([closed, sleep(5000, [-1], { ref: false })]);
  assert.equal(code, 0, 'managed server must exit cleanly on parent stdin EOF');
}

try {
  if (installerMode) extractInstaller();
  else fs.cpSync(path.resolve('src-tauri/runtime'), runtime, { recursive: true });
  const dev = await start('dev.sqlite', false);
  assert.equal((await fetch(`${dev.url}/api/health`)).status, 200);
  assert.equal((await fetch(`${dev.url}/api/desktop/health`)).status, 404);
  const desktop = await start('desktop.sqlite', true);
  const health = await fetch(`${desktop.url}/api/desktop/health`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true, engine: 'rubric-desk', desktopManaged: true });
  const page = await fetch(desktop.url);
  assert.equal(page.status, 200);
  const csp = JSON.parse(fs.readFileSync('src-tauri/tauri.conf.json', 'utf8')).app.security.csp;
  assert(csp.includes("script-src 'self'"), 'desktop CSP must reject inline/remote scripts');
  assert.equal(page.headers.get('content-security-policy'), csp, 'loopback frontend must use the shell CSP');
  const html = await page.text();
  const script = html.match(/<script[^>]+src="([^"]+)"/)?.[1];
  assert(script && (await fetch(new URL(script, desktop.url))).ok, 'built frontend assets must be served');
  const requestJson = (url, method, value) => fetch(url, {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value),
  });
  const mixedName = 'مراجعة カタカナ';
  const mixedText = 'Synthetic sample · 原文 العربية カタカナ · customer ticket';
  const created = await requestJson(`${desktop.url}/api/workspaces`, 'POST', { name: mixedName });
  assert.equal(created.status, 201);
  const { id } = await created.json();
  assert(id);
  assert.equal((await fetch(`${dev.url}/api/workspaces/${id}`)).status, 404, 'dev data must remain separate');
  const ingested = await requestJson(`${desktop.url}/api/workspaces/${id}/ingest`, 'POST', {
    files: [{ name: 'synthetic.txt', content: mixedText, kind: 'paste', mimeType: 'text/plain' }],
    splitMode: 'auto',
  });
  assert(ingested.ok, 'packaged runtime must accept mixed-script test material');
  assert.equal((await ingested.json()).insertedCount, 1);
  const arCatalog = JSON.parse(fs.readFileSync(path.join(runtime, 'dist-server/shared/messages.ar.json'), 'utf8'));
  const example = arCatalog['帮我挑出需要紧急退款或处理的投诉，按问题类型分类，再给紧急程度打分'];
  const synthesis = await requestJson(`${desktop.url}/api/workspaces/${id}/synthesize-rules`, 'POST', {
    goal: example, applyNow: true,
  });
  assert.equal(synthesis.status, 201);
  const draft = await synthesis.json();
  assert.equal(draft.engineUsed, 'local_heuristic', 'synthesis must remain offline');
  assert.deepEqual(draft.rules.map(rule => rule.questionType), ['noul', 'choice', 'score']);
  assert.ok(draft.rules.every(rule => rule.instructions.includes(example)), 'localized goal must remain verbatim');
  assert.deepEqual(Object.keys(draft.rules[1].choiceCriteria), ['primary_target', 'secondary_info', 'action_needed', 'other']);
  assert.deepEqual(draft.rules[2].scoreCriteria.map(level => level.split(' - ')[0]), ['0', '1', '2', '3']);
  assert.deepEqual(await (await fetch(`${desktop.url}/api/preferences/locale`)).json(), { locale: null });
  assert.deepEqual(await (await requestJson(`${desktop.url}/api/preferences/locale`, 'PUT', { locale: 'ar' })).json(), { locale: 'ar' });
  assert.deepEqual(await (await fetch(`${dev.url}/api/preferences/locale`)).json(), { locale: null }, 'desktop locale must not affect dev data');
  await stopManaged(desktop.child);
  const reopened = await start('desktop.sqlite', true);
  const persisted = await fetch(`${reopened.url}/api/workspaces/${id}`);
  assert.equal(persisted.status, 200);
  const persistedData = await persisted.json();
  assert.equal(persistedData.workspace.name, mixedName);
  assert.equal(persistedData.items[0].primaryText, mixedText);
  assert.deepEqual(await (await fetch(`${reopened.url}/api/preferences/locale`)).json(), { locale: 'ar' });
  const require = createRequire(path.join(runtime, 'package.json'));
  const XLSX = require('xlsx');
  for (const format of ['csv', 'json', 'md', 'xlsx']) {
    const result = await requestJson(`${reopened.url}/api/workspaces/${id}/export`, 'POST', { format, locale: 'ar' });
    assert.equal(result.status, 200);
    const filename = result.headers.get('content-disposition')?.split("filename*=UTF-8''")[1];
    assert.equal(filename && decodeURIComponent(filename), mixedName + '.' + format);
    if (format === 'xlsx') {
      const book = XLSX.read(Buffer.from(await result.arrayBuffer()), { type: 'buffer' });
      assert.deepEqual(book.SheetNames, [arCatalog['处理结果明细'], arCatalog['规则结论统计']]);
      assert.equal(XLSX.utils.sheet_to_json(book.Sheets[book.SheetNames[0]])[0][arCatalog['正文内容']], mixedText);
    } else if (format === 'json') {
      const exported = await result.json();
      assert.equal(exported.items[0].primaryText, mixedText);
      assert.deepEqual(Object.keys(exported.items[0].decisions), draft.rules.map(rule => rule.key));
    } else {
      const content = await result.text();
      assert.ok(content.includes(mixedText), 'export must preserve original text');
      if (format === 'csv') assert.ok(content.startsWith(arCatalog['条目ID']), 'CSV column names must use selected locale');
    }
  }
  await stopManaged(reopened.child);
  console.log('Desktop runtime: bundled Node only, unrelated working directory, independent data, localized offline rules and exports, readiness, assets and graceful reopen verified');
} finally {
  await Promise.all([...children].map(async child => {
    const closed = once(child, 'close').catch(() => {});
    child.kill();
    await Promise.race([closed, sleep(5000, undefined, { ref: false })]);
  }));
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}
