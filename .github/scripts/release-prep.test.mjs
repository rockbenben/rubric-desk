import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { preserveDraftBody, verifyInstaller } from './release-prep.mjs';

const tag = 'v0.1.0';
const draft = { tag_name: tag, draft: true, prerelease: false, body: '## 新版说明\n原样保留。' };
test('existing nonempty draft body survives, including later pages', () => {
  assert.equal(preserveDraftBody([[{ ...draft, tag_name: 'v0.0.1' }], [draft]], tag), true);
  assert.equal(preserveDraftBody([[{ ...draft, body: ' \n ' }]], tag), false);
  assert.equal(preserveDraftBody([[]], tag), false);
  assert.equal(preserveDraftBody([[{ ...draft, tag_name: 'v0.0.1' }]], tag), false);
});
test('published, duplicate, prerelease and malformed entries cannot become a draft', () => {
  assert.throws(() => preserveDraftBody([[{ ...draft, draft: false }]], tag), /Not a stable draft/);
  assert.throws(() => preserveDraftBody([[{ ...draft, prerelease: true }]], tag), /Not a stable draft/);
  assert.throws(() => preserveDraftBody([[draft], [draft]], tag), /Duplicate/);
  assert.throws(() => preserveDraftBody({}, tag), /paginated/);
  assert.throws(() => preserveDraftBody([[draft]], 'v0.1.0-beta'), /Invalid/);
});
test('verified installer hash and exact inventory are required before staging', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rubric-release-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const name = 'RubricDesk_0.1.0_x64-setup.exe';
  const content = Buffer.from('synthetic validated artifact');
  const hash = createHash('sha256').update(content).digest('hex');
  fs.writeFileSync(path.join(dir, name), content);
  assert.equal(await verifyInstaller(dir, tag, hash), `${hash}  ${name}\n`);
  await assert.rejects(verifyInstaller(dir, tag, '0'.repeat(64)), /digest differs/);
  await assert.rejects(verifyInstaller(dir, 'v0.1.1', hash), /inventory/);
  await assert.rejects(verifyInstaller(dir, tag, ''), /Missing verified/);
  fs.writeFileSync(path.join(dir, 'old-setup.exe'), content);
  await assert.rejects(verifyInstaller(dir, tag, hash), /inventory/);
  fs.unlinkSync(path.join(dir, 'old-setup.exe'));
  fs.writeFileSync(path.join(dir, name), '');
  await assert.rejects(verifyInstaller(dir, tag, createHash('sha256').update('').digest('hex')), /digest differs/);
});
