import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const runtimeDir = path.join(root, 'src-tauri', 'runtime');
const serverDeps = ['cors', 'express', 'mammoth', 'pdf-parse', 'sql.js', 'xlsx'];

fs.rmSync(runtimeDir, { recursive: true, force: true });
fs.mkdirSync(path.join(runtimeDir, 'dist-server'), { recursive: true });
fs.mkdirSync(path.join(runtimeDir, 'node_modules'), { recursive: true });

fs.cpSync(path.join(root, 'dist'), path.join(runtimeDir, 'dist'), { recursive: true });
fs.cpSync(path.join(root, 'dist-server', 'server'), path.join(runtimeDir, 'dist-server', 'server'), { recursive: true });
fs.cpSync(path.join(root, 'dist-server', 'shared'), path.join(runtimeDir, 'dist-server', 'shared'), { recursive: true });

fs.writeFileSync(
  path.join(runtimeDir, 'package.json'),
  JSON.stringify({ name: 'decision-desk-runtime', private: true, type: 'module' }, null, 2) + '\n',
);

const seen = new Set();
const queue = [...serverDeps];
while (queue.length > 0) {
  const name = queue.shift();
  if (!name || seen.has(name)) continue;
  const src = path.join(root, 'node_modules', name);
  if (!fs.existsSync(src)) continue;
  seen.add(name);
  const dest = path.join(runtimeDir, 'node_modules', name);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.cpSync(src, dest, { recursive: true });
  const pkgPath = path.join(src, 'package.json');
  if (fs.existsSync(pkgPath)) {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    for (const dep of Object.keys({ ...(pkg.dependencies || {}), ...(pkg.optionalDependencies || {}) })) {
      if (!seen.has(dep)) queue.push(dep);
    }
  }
}

const nodeBinName = process.platform === 'win32' ? 'node.exe' : 'node';
fs.copyFileSync(process.execPath, path.join(runtimeDir, nodeBinName));
console.log(`Staged desktop runtime (${seen.size} server packages + ${nodeBinName}) in src-tauri/runtime`);
