import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { versionFromTag } from './release-version.mjs';

function stableVersion(tag) {
  const version = versionFromTag(tag, 'tauri');
  assert(!version.includes('-'), 'Invalid stable release tag');
  return version;
}

export function preserveDraftBody(pages, tag) {
  stableVersion(tag);
  assert(Array.isArray(pages) && pages.every(Array.isArray), 'Expected paginated releases');
  const matches = pages.flat().filter(release => release.tag_name === tag);
  assert(matches.length <= 1, 'Duplicate release for tag');
  if (matches.length === 0) return false;
  const draft = matches[0];
  assert(draft.draft === true && draft.prerelease === false, 'Not a stable draft');
  return typeof draft.body === 'string' && draft.body.trim().length > 0;
}

export async function verifyInstaller(directory, tag, expectedHash) {
  const version = stableVersion(tag);
  const expected = `RubricDesk_${version}_x64-setup.exe`;
  assert(/^[a-f0-9]{64}$/.test(expectedHash ?? ''), 'Missing verified installer digest');
  const files = fs.readdirSync(directory, { withFileTypes: true });
  assert(files.length === 1 && files[0].isFile() && files[0].name === expected, 'Unexpected installer inventory');
  const hash = createHash('sha256');
  const stream = fs.createReadStream(path.join(directory, expected));
  for await (const chunk of stream) hash.update(chunk);
  assert(stream.bytesRead > 0 && hash.digest('hex') === expectedHash, 'Installer digest differs from verified build');
  return `${expectedHash}  ${expected}\n`;
}

const isMain = import.meta.main ?? (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(import.meta.filename));
if (isMain) {
  const [mode, input] = process.argv.slice(2);
  if (mode === 'assets') {
    const sums = await verifyInstaller(input, process.env.TAG, process.env.INSTALLER_SHA256);
    fs.writeFileSync(path.join(input, 'SHA256SUMS'), sums);
  } else if (mode === 'notes') {
    const preserve = preserveDraftBody(JSON.parse(fs.readFileSync(input, 'utf8')), process.env.TAG);
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `preserve=${preserve}\n`);
    if (!preserve) fs.appendFileSync(process.env.GITHUB_OUTPUT, 'title=RubricDesk ' + process.env.TAG + '\nbody=Windows x64: download the NSIS setup.exe and verify SHA256SUMS. The installer is unsigned; updates are manual. No separate Node.js installation is needed.\n');
  } else throw new Error('Expected assets <directory> or notes <releases.json>');
}
