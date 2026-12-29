import { analyzeDecline } from '../server/declineAnalysis.js';
import { confirmAction } from '../src/confirmAction.js';
import { createLatestFileRead } from '../shared/latestFileRead.js';
import { createWorkspaceSelection, selectedWorkspaceDetail } from '../shared/workspaceSelection.js';
import { inputCoverage } from '../shared/inputCoverage.js';
import { reviewTrends } from '../server/reviewTrends.js';
import { dailyReviews } from '../server/engine/dailyReviews.js';
import type { DailyReviews, ExamplePool, PriorityReview } from '../shared/learning.js';
import { groupMaterials, prepareBacktest } from '../server/engine/backtestPlan.js';
import { runPairs } from '../server/backtest.js';
import type { RankingEvent, RankingPlan, SupplementPlan } from '../shared/backtest.js';
import { mistakeKind, shuffleMaterials, splitCount, summarize, type TestEvent, type TestPlan } from '../shared/backtest.js';
import { once } from 'node:events';
import { addExample, exampleDestination, prediction, type TemplateStats } from '../shared/learning.js';
import { parseCapture } from '../shared/capture.js';
import { createApp } from '../server/index.js';
import { presets, type QuickRecord } from '../shared/quick.js';
import {
  BATCH_MAX_FILE_BYTES,
  classifyQuickFile,
  decodeTextBuffer,
  QUICK_MAX_IMAGE_BYTES,
  QUICK_MAX_TEXT_BYTES,
  resolveBatchMediaKind,
  resolveEffectiveMimeType,
  routeSingleDroppedFile,
} from '../shared/inputLimits.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { WorkbenchDB } from '../server/db.js';
import * as XLSX from 'xlsx';
import { previewParse } from '../server/parsers/index.js';
import { preprocessRawFiles } from '../server/parsers/documentExtractor.js';
import { scanLocalPath } from '../server/parsers/localScanner.js';
import { recommendActions } from '../server/recommender/index.js';
import { synthesizeRulesFromGoal } from '../server/recommender/goalParser.js';
import { buildCloudPayload, previewCloudPayload } from '../server/engine/payloadBuilder.js';
import { compileQuestions, normalizeAnswer } from '../server/engine/questionBuilder.js';
import { BatchRunner } from '../server/engine/batchRunner.js';
import { LocalMockDecisionAdapter } from '../server/adapters/localMockAdapter.js';
import { LocalDecisionAdapter } from '../server/adapters/localDecision.js';
import { modelHttpError, resolveModelId } from '../server/adapters/geminiDecision.js';
import { resolveDecisionModel } from '../server/adapters/registry.js';
import {
  buildRedactedSampleSnippets,
  completeOpenAICompatEndpoint,
  isUnsupportedTemperatureError,
  parseProviderSettingsJson,
  refineRulesWithExternalLlm,
  shouldOmitTemperature,
  synthesizeRulesWithD2,
} from '../server/recommender/ruleRefiner.js';
import { findProviderPreset, PROVIDER_PRESETS } from '../shared/providerPresets.js';
import { exportAsCsv, exportAsJson, exportAsMarkdown, exportAsXlsx } from '../server/exporters/index.js';

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rubric-desk-verify-'));
  const dbPath = path.join(tmpDir, 'verify.sqlite');
  const db = new WorkbenchDB(dbPath);
  await db.init();
  const runner = new BatchRunner(db);

  // The same request fence guards both global drop routing and attachment
  // reading, including slow success, slow failure and an explicit reset.
  const readFence = createLatestFileRead();
  const firstRead = readFence.begin();
  const latestRead = readFence.begin();
  assert.equal(firstRead.isCurrent(), false);
  assert.equal(latestRead.isCurrent(), true);
  assert.equal(readFence.isCurrent(firstRead.id), false);
  assert.equal(readFence.isCurrent(latestRead.id), true);
  assert.ok(latestRead.id > firstRead.id);
  readFence.invalidate();
  assert.equal(latestRead.isCurrent(), false);
  assert.equal(readFence.begin().isCurrent(), true);
  // Reproduce changing the dropdown from a loaded A to B before B's request
  // resolves. Rename, delete, and steps receive only the guarded detail.
  const selection = createWorkspaceSelection();
  const detailA = { workspace: { id: 'A', name: 'Original A' } };
  const detailB = { workspace: { id: 'B', name: 'Target B' } };
  selection.select('A');
  const pendingA = selection.begin('A')!;
  assert.equal(selectedWorkspaceDetail(selection.selectedId, detailA), detailA);
  selection.select('B');
  assert.equal(selectedWorkspaceDetail(selection.selectedId, detailA), null);
  assert.equal(pendingA.isCurrent(), false); // stale success or error ignored
  assert.equal(selection.begin('A'), null); // old component cannot launch another load
  const failedB = selection.begin('B')!;
  assert.equal(failedB.isCurrent(), true); // current failure may show Retry
  assert.equal(selectedWorkspaceDetail(selection.selectedId, detailA), null);
  const retryB = selection.begin('B')!;
  assert.equal(failedB.isCurrent(), false);
  assert.equal(retryB.isCurrent(), true);
  assert.equal(selectedWorkspaceDetail(selection.selectedId, detailB)?.workspace.name, 'Target B');
  selection.select('A');
  assert.equal(retryB.isCurrent(), false);
  assert.equal(pendingA.isCurrent(), false); // A→B→A must not resurrect first A request
  assert.equal(selection.begin('A')!.isCurrent(), true);

  console.log('1. Checking messy freeform text, chat log, and multi-file folder parsing...');
  const messyFeedback = `
订单 SY-2001：收到货发现外壳开裂，希望立刻退款并补发。联系手机 13812345678，邮箱 user_test@example.com，证件 110101199001011234。

订单 SY-2002：包装不错，使用流畅，建议增加快捷键。

订单 SY-2003：重复扣款 199 元，请尽快核实退回！

订单 SY-2004：请问支持 macOS 和 Windows 双平台吗？

订单 SY-2005：昨晚更新后打开大文件直接崩溃，影响今天汇报。
  `.trim();

  const feedbackPreview = previewParse(
    [{ name: 'synthetic_feedback.txt', content: messyFeedback, kind: 'paste' }],
    'auto',
  );
  assert.equal(feedbackPreview.detectedStructure, 'freeform_paragraphs');
  assert.equal(feedbackPreview.totalItems, 5);

  const chatPreview = previewParse(
    [
      {
        name: 'team_chat.txt',
        content: `[2026-12-20 10:00] 小林: 今天下午把导出模块修好。\n[2026-12-20 10:02] 小周: 好的，我来做验收。`,
        kind: 'paste',
      },
    ],
    'auto',
  );
  assert.equal(chatPreview.detectedStructure, 'chat_log');
  assert.equal(chatPreview.totalItems, 2);

  const folderPreview = previewParse(
    [
      { name: 'note_a.md', relativePath: 'docs/note_a.md', content: '# 会议纪要\n确定下周发布。', kind: 'folder_entry' },
      { name: 'note_b.txt', relativePath: 'docs/note_b.txt', content: '临时草稿占位', kind: 'folder_entry' },
    ],
    'auto',
  );
  assert.equal(folderPreview.detectedStructure, 'folder_collection');
  assert.equal(folderPreview.totalItems, 2);

  console.log('2. Checking immutable raw source storage and workspace ingest...');
  const ws = db.createWorkspace('合成数据验收工作区');
  const raw = db.saveRawSource({
    workspaceId: ws.id,
    kind: 'paste',
    name: 'synthetic_feedback.txt',
    relativePath: 'pasted-content',
    mimeType: 'text/plain',
    byteSize: Buffer.byteLength(messyFeedback, 'utf8'),
    rawContent: messyFeedback,
  });
  const items = db.insertMaterialItems(ws.id, raw.id, feedbackPreview.items);
  assert.equal(items.length, 5);
  assert.equal(db.listRawSources(ws.id).length, 1);

  console.log('3. Checking proactive action recommendations & 1-sentence NL goal synthesis...');
  const recs = recommendActions(items, feedbackPreview.detectedStructure);
  assert.ok(recs.length >= 2);
  assert.equal(recs[0].id, 'rec_feedback_triage');

  const synthesized = synthesizeRulesFromGoal('帮我筛出需要立即退款的投诉，按问题类型分类，再给紧急程度打分');
  assert.equal(synthesized.rules.length, 3);
  assert.ok(synthesized.rules.some((r) => r.questionType === 'noul'));
  assert.ok(synthesized.rules.some((r) => r.questionType === 'choice'));
  assert.ok(synthesized.rules.some((r) => r.questionType === 'score'));

  console.log('4. Checking noul + choice + score rule compilation with positive/negative examples...');
  const createdRules = recs[0].scheme.rules.map((r) => db.createRule(ws.id, r));
  const { questions } = compileQuestions(createdRules);
  assert.equal(Object.keys(questions).length, 3);
  assert.equal(questions.needs_urgent_followup.type, 'noul');
  assert.ok(questions.needs_urgent_followup.instructions.includes('正例示范'));
  assert.ok(questions.needs_urgent_followup.instructions.includes('反例示范'));
  assert.equal(questions.issue_category.type, 'choice');
  assert.equal(questions.urgency_score.type, 'score');

  console.log('5. Checking explicit cloud-field disclosure & local PII redaction (raw intact)...');
  const redactedConfig = {
    ...ws.cloudConfig,
    piiRedaction: { maskPhone: true, maskEmail: true, maskIdCard: true },
  };
  const payloadPreview = previewCloudPayload({
    item: items[0],
    config: redactedConfig,
    model: 'gemini-decision-2',
    adapterMode: 'mock',
    questionCount: createdRules.length,
  });
  assert.ok(payloadPreview.sentFieldNames.includes('正文内容 (primaryText)'));
  assert.ok(payloadPreview.localOnlyFieldNames.some((s) => s.includes('raw_sources')));
  assert.ok(payloadPreview.redactionSummary.phoneCount >= 1);
  assert.ok(payloadPreview.redactionSummary.emailCount >= 1);
  assert.ok(payloadPreview.redactionSummary.idCardCount >= 1);
  assert.ok(!payloadPreview.payloadText.includes('13812345678'));
  assert.ok(!payloadPreview.payloadText.includes('user_test@example.com'));
  assert.ok(!payloadPreview.payloadText.includes('110101199001011234'));
  assert.ok(db.listRawSources(ws.id)[0].preview.includes('13812345678'));
  assert.ok(items[0].primaryText.includes('13812345678'));

  console.log('6. Checking multimodal image/PDF attachment parsing & ContentBlock[] payload...');
  const tinyPngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==';
  const imgPreview = previewParse(
    [
      {
        name: 'receipt_sample.png',
        mimeType: 'image/png',
        content: '',
        base64Data: tinyPngBase64,
        size: 68,
        kind: 'file',
      },
    ],
    'auto',
  );
  assert.equal(imgPreview.totalItems, 1);
  assert.equal(imgPreview.items[0].attachments.length, 1);
  assert.equal(imgPreview.items[0].attachments[0].base64Data, tinyPngBase64);

  const syntheticImgItem = {
    ...items[0],
    attachments: imgPreview.items[0].attachments,
  };
  const builtMultimodal = buildCloudPayload(syntheticImgItem, {
    ...ws.cloudConfig,
    includeAttachments: true,
  });
  assert.ok(Array.isArray(builtMultimodal.input));
  assert.equal(builtMultimodal.sentAttachments.length, 1);
  assert.ok(builtMultimodal.input.some((b) => b.type === 'image' && b.mime_type === 'image/png'));

  const onlyImage = { ...items[0], ...imgPreview.items[0] };
  const scan = { ...onlyImage, mimeType: 'application/pdf', primaryText: '-- 1 of 2 --\n\n-- 2 of 2 --',
    attachments: [{ ...onlyImage.attachments[0], kind: 'pdf' as const, mimeType: 'application/pdf' }] };
  const noText = { ...redactedConfig, includeTitle: false, includePrimaryText: false, selectedFields: [] };
  assert.equal(inputCoverage([onlyImage, scan], redactedConfig).missing, 2);
  assert.equal(inputCoverage([onlyImage, scan], { ...noText, includeAttachments: true }).missing, 0);
  assert.equal(buildCloudPayload(onlyImage, noText).payloadText, '');
  assert.equal(buildCloudPayload(scan, noText).input, '');
  const onlyPixels = buildCloudPayload(onlyImage, { ...noText, includeAttachments: true });
  assert.ok(Array.isArray(onlyPixels.input));
  assert.deepEqual(onlyPixels.input.map(block => block.type), ['image']);
  const longItem = { ...items[0], primaryText: '日常事项。'.repeat(900) + '末尾异常' };
  const limited = { ...redactedConfig, maxTextChars: 3000 };
  assert.deepEqual(inputCoverage([longItem], limited), { missing: 0, truncated: 1, longest: 4504 });
  assert.ok(!buildCloudPayload(longItem, limited).payloadText.includes('末尾异常'));
  assert.ok(buildCloudPayload(longItem, { ...limited, maxTextChars: 4504 }).payloadText.endsWith('末尾异常'));
  const reversal = { ...longItem, primaryText: '初报异常' + '甲'.repeat(59992) + '复核结案' + '超出上限' };
  assert.ok(!buildCloudPayload(reversal, limited).payloadText.includes('复核结案'));
  assert.ok(buildCloudPayload(reversal, { ...limited, maxTextChars: 90000 }).payloadText.endsWith('复核结案'));
  assert.equal(inputCoverage([reversal], { ...limited, maxTextChars: 90000 }).truncated, 1);
  const boundary = { ...longItem, primaryText: '甲'.repeat(2994) + '13812345678', fields: { 摘要: '乙'.repeat(594) + 'hello@example.org' } };
  const clipped = buildCloudPayload(boundary, { ...limited, selectedFields: ['摘要'] });
  assert.doesNotMatch(clipped.payloadText, /138123|hello@/);
  assert.ok(boundary.primaryText.endsWith('13812345678'));

  console.log('7. Checking Trial Run -> Batch Run -> Pause/Resume -> Incremental Skip -> Example Version Bump...');
  const trialOut = await runner.runTrial(ws.id, undefined, 2);
  assert.equal(trialOut.evaluatedItems, 2);
  assert.equal(trialOut.results.length, 6);

  assert.equal(runner.startBatch(ws.id, 'incremental'), true);
  runner.pause();
  assert.equal(runner.getSnapshot().status, 'paused');
  runner.resume();
  await runner.waitForIdle();

  const snap1 = runner.getSnapshot();
  assert.equal(snap1.done, 3);
  assert.equal(snap1.skipped, 2);
  assert.equal(snap1.failed, 0);

  assert.equal(runner.startBatch(ws.id, 'incremental'), true);
  await runner.waitForIdle();
  assert.equal(runner.getSnapshot().skipped, 5);
  assert.equal(runner.getSnapshot().done, 0);

  db.updateWorkspace(ws.id, { cloudConfig: { ...ws.cloudConfig, maxTextChars: 1200 } });
  assert.equal(runner.startBatch(ws.id, 'incremental'), true);
  await runner.waitForIdle();
  assert.equal(runner.getSnapshot().done, 5);
  db.saveHumanReview({
    workspaceId: ws.id, itemId: items[0].id, ruleId: createdRules[0].id,
    overrideVerdict: '旧结论', status: 'overridden', note: '',
  });
  assert.equal(db.listHumanReviews(ws.id).length, 1);
  const updatedRule = db.updateRule(createdRules[0].id, {
    examples: [
      ...createdRules[0].examples,
      { id: 'ex_trial_1', polarity: 'positive', text: '外壳开裂要求退款补发' },
    ],
  });
  assert.equal(updatedRule?.version, 2);
  assert.equal(db.listHumanReviews(ws.id).length, 0);
  assert.equal(runner.startBatch(ws.id, 'incremental'), true);
  await runner.waitForIdle();
  assert.equal(runner.getSnapshot().done, 5);
  assert.equal(runner.getSnapshot().skipped, 0);

  assert.equal(db.listHumanReviews(ws.id).length, 0);
  db.updateItemStatus(items[4].id, 'failed', 'simulated transient error');
  assert.equal(runner.startBatch(ws.id, 'retry_failed'), true);
  await runner.waitForIdle();
  assert.equal(runner.getSnapshot().done, 1);
  assert.equal(db.getMaterialItem(items[4].id)?.status, 'done');

  console.log('8. Checking Human Review override, CSV/JSON/MD Export, and Scheme Reuse...');
  db.saveHumanReview({
    workspaceId: ws.id,
    itemId: items[0].id,
    ruleId: createdRules[0].id,
    overrideVerdict: '是 (人工确认高优)',
    status: 'overridden',
    note: '已核对订单开裂照片',
  });

  const bundle = {
    items: db.listMaterialItems(ws.id),
    rules: db.listRules(ws.id),
    results: db.listDecisionResults(ws.id),
    reviews: db.listHumanReviews(ws.id),
  };
  const csv = exportAsCsv(bundle);
  const json = exportAsJson(bundle);
  const md = exportAsMarkdown(bundle, ws.name);
  assert.ok(csv.includes('人工确认高优'));
  assert.ok(JSON.parse(json).count === 5);
  assert.ok(md.includes('AI 材料处理导出报告'));

  const savedScheme = db.saveScheme({
    name: '可复用反馈分诊方案',
    description: '合成验收保存方案',
    category: '反馈与工单',
    selectedFields: ['来源'],
    rules: recs[0].scheme.rules,
  });
  assert.equal(db.listSchemes().length, 1);
  assert.equal(db.listSchemes()[0].id, savedScheme.id);

  console.log('9. Checking XLSX / DOCX / PDF extraction and read-only local directory scanner...');
  const localScanDir = path.join(tmpDir, 'synthetic-local-folder');
  fs.mkdirSync(localScanDir, { recursive: true });

  const wb = XLSX.utils.book_new();
  const wsSheet = XLSX.utils.json_to_sheet([
    { 工单号: 'XL-001', 客户留言: '屏幕闪烁无法使用，要求换货', 渠道: '官网' },
    { 工单号: 'XL-002', 客户留言: '物流很快，体验满意', 渠道: '小程序' },
  ]);
  XLSX.utils.book_append_sheet(wb, wsSheet, '工单');
  const xlsxBuf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
  fs.writeFileSync(path.join(localScanDir, 'tickets.xlsx'), xlsxBuf);
  fs.writeFileSync(path.join(localScanDir, 'meeting.md'), '# 周会纪要\n下周三完成版本发布验收。', 'utf8');

  const xlsxPreprocessed = await preprocessRawFiles([
    {
      name: 'tickets.xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      content: '',
      base64Data: xlsxBuf.toString('base64'),
      kind: 'file',
    },
  ]);
  const xlsxPreview = previewParse(xlsxPreprocessed, 'auto');
  assert.equal(xlsxPreview.totalItems, 2);
  assert.ok(xlsxPreview.detectedFields.includes('工单号'));
  assert.ok(xlsxPreview.items[0].primaryText.includes('屏幕闪烁'));

  const docxBase64 = 'UEsDBBQAAAAIAM6UlV2F+Ddc5QAAAKcBAAATAAAAW0NvbnRlbnRfVHlwZXNdLnhtbH2Qy07DMBBF9/0Ky1sUO7BACCXpgscSWJQPGNmTxMIvedxS/p5JC0VClKV1H8dzu/U+eLHDQi7FXl6qVgqMJlkXp16+bh6bG7keVt3mIyMJ9kbq5VxrvtWazIwBSKWMkZUxlQCVn2XSGcwbTKiv2vZamxQrxtrUpUMOKyG6exxh66t42LNyRBf0JMXd0bvgegk5e2egsq530f4CNV8QxcmDh2aX6YINUp+DLOJ5xk/0mRcpzqJ4gVKfILBRv6ditU1mGzis/m/647dpHJ3BU35pyyUZJOKpg1cnJYCL31d0+jD88AlQSwMEFAAAAAgAzpSVXTzDyG+oAAAAHQEAAAsAAABfcmVscy8ucmVsc42POw7CMBBE+5zC2p5sQoEQwkmDkNKicADL3jgR8Ue2+d0eFxQEUVDu7Mwbzb59mJndKMTJWQ51WQEjK52arOZw7o+rLbRNsT/RLFK2xHHykeWMjRzGlPwOMcqRjIil82TzZ3DBiJTPoNELeRGacF1VGwyfDGgKxhZY1ikOoVM1sP7p6R+8G4ZJ0sHJqyGbfrR8OTJZBE2Jw90FheotlxkLmFfiYmbzAlBLAwQUAAAACADOlJVdoz6EysoAAAATAQAAEQAAAHdvcmQvZG9jdW1lbnQueG1sNY/LasQwDEX38xXC+4nTLIYSksyi0B9oh65dW3lALBnZmTR/Xzswm8MVgnOl7v7nV3iixIWpV29VrQDJslto6tXj+/P6riAmQ86sTNirA6O6D5dubx3bzSMlyAaK7d6rOaXQah3tjN7EigNS3o0s3qQ8yqR3FheELcaYC/yqm7q+aW8WUsMFIFt/2R0lnkMYMqQgDV8HpRnTYuEnS+CDKYmxCZq6ubXwkKmcIjhu5MCuZosIlmlcxKOrOl0UhXIynG36VVfS653hH1BLAQIUAxQAAAAIAM6UlV2F+Ddc5QAAAKcBAAATAAAAAAAAAAAAAACAAQAAAABbQ29udGVudF9UeXBlc10ueG1sUEsBAhQDFAAAAAgAzpSVXTzDyG+oAAAAHQEAAAsAAAAAAAAAAAAAAIABFgEAAF9yZWxzLy5yZWxzUEsBAhQDFAAAAAgAzpSVXaM+hMrKAAAAEwEAABEAAAAAAAAAAAAAAIAB5wEAAHdvcmQvZG9jdW1lbnQueG1sUEsFBgAAAAADAAMAuQAAAOACAAAAAA==';
  const docxPreprocessed = await preprocessRawFiles([
    {
      name: 'contract.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      content: '',
      base64Data: docxBase64,
      kind: 'file',
    },
  ]);
  assert.ok(docxPreprocessed[0].content.includes('Synthetic Word Contract 2026'));

  const pdfBase64 = 'JVBERi0xLjMKJZOMi54gUmVwb3J0TGFiIEdlbmVyYXRlZCBQREYgZG9jdW1lbnQgaHR0cDovL3d3dy5yZXBvcnRsYWIuY29tCjEgMCBvYmoKPDwKL0YxIDIgMCBSCj4+CmVuZG9iagoyIDAgb2JqCjw8Ci9CYXNlRm9udCAvSGVsdmV0aWNhIC9FbmNvZGluZyAvV2luQW5zaUVuY29kaW5nIC9OYW1lIC9GMSAvU3VidHlwZSAvVHlwZTEgL1R5cGUgL0ZvbnQKPj4KZW5kb2JqCjMgMCBvYmoKPDwKL0NvbnRlbnRzIDcgMCBSIC9NZWRpYUJveCBbIDAgMCAzMDAgMTQ0IF0gL1BhcmVudCA2IDAgUiAvUmVzb3VyY2VzIDw8Ci9Gb250IDEgMCBSIC9Qcm9jU2V0IFsgL1BERiAvVGV4dCAvSW1hZ2VCIC9JbWFnZUMgL0ltYWdlSSBdCj4+IC9Sb3RhdGUgMCAvVHJhbnMgPDwKCj4+IAogIC9UeXBlIC9QYWdlCj4+CmVuZG9iago0IDAgb2JqCjw8Ci9QYWdlTW9kZSAvVXNlTm9uZSAvUGFnZXMgNiAwIFIgL1R5cGUgL0NhdGFsb2cKPj4KZW5kb2JqCjUgMCBvYmoKPDwKL0F1dGhvciAoYW5vbnltb3VzKSAvQ3JlYXRpb25EYXRlIChEOjIwMjYxMjIxMTgzODI4KzAwJzAwJykgL0NyZWF0b3IgKFJlcG9ydExhYiBQREYgTGlicmFyeSAtIHd3dy5yZXBvcnRsYWIuY29tKSAvS2V5d29yZHMgKCkgL01vZERhdGUgKEQ6MjAyNjEyMjExODM4MjgrMDAnMDAnKSAvUHJvZHVjZXIgKFJlcG9ydExhYiBQREYgTGlicmFyeSAtIHd3dy5yZXBvcnRsYWIuY29tKSAKICAvU3ViamVjdCAodW5zcGVjaWZpZWQpIC9UaXRsZSAodW50aXRsZWQpIC9UcmFwcGVkIC9GYWxzZQo+PgplbmRvYmoKNiAwIG9iago8PAovQ291bnQgMSAvS2lkcyBbIDMgMCBSIF0gL1R5cGUgL1BhZ2VzCj4+CmVuZG9iago3IDAgb2JqCjw8Ci9GaWx0ZXIgWyAvQVNDSUk4NURlY29kZSAvRmxhdGVEZWNvZGUgXSAvTGVuZ3RoIDEyNAo+PgpzdHJlYW0KR2FwUWgwRT1GLDBVXEgzVFxwTllUXlFLaz90Yz5JUCw7VyNVMV4yM2loUEVNXz9DVDMhSzNIMz1Xa1dsVGdmazotcy48N0tdRlVyIkJYYE5BPkdOJS03YT8nUS91WCpWWlB0PWJWVSYkWjRvWDQ1ZTdaPiEjV1FsRHV+PmVuZHN0cmVhbQplbmRvYmoKeHJlZgowIDgKMDAwMDAwMDAwMCA2NTUzNSBmIAowMDAwMDAwMDczIDAwMDAwIG4gCjAwMDAwMDAxMDQgMDAwMDAgbiAKMDAwMDAwMDIxMSAwMDAwMCBuIAowMDAwMDAwNDA0IDAwMDAwIG4gCjAwMDAwMDA0NzIgMDAwMDAgbiAKMDAwMDAwMDc2OCAwMDAwMCBuIAowMDAwMDAwODI3IDAwMDAwIG4gCnRyYWlsZXIKPDwKL0lEIApbPGE1ZTMxZTZlMjU3NmQzOTY2MTAwMWZkYjRjMjVhMzkzPjxhNWUzMWU2ZTI1NzZkMzk2NjEwMDFmZGI0YzI1YTM5Mz5dCiUgUmVwb3J0TGFiIGdlbmVyYXRlZCBQREYgZG9jdW1lbnQgLS0gZGlnZXN0IChodHRwOi8vd3d3LnJlcG9ydGxhYi5jb20pCgovSW5mbyA1IDAgUgovUm9vdCA0IDAgUgovU2l6ZSA4Cj4+CnN0YXJ0eHJlZgoxMDQxCiUlRU9GCg==';
  const pdfPreprocessed = await preprocessRawFiles([
    {
      name: 'invoice.pdf',
      mimeType: 'application/pdf',
      content: '',
      base64Data: pdfBase64,
      kind: 'file',
    },
  ]);
  assert.ok(pdfPreprocessed[0].content.includes('Synthetic Invoice 2026'));
  assert.equal(pdfPreprocessed[0].base64Data, pdfBase64);

  const scanned = scanLocalPath(localScanDir);
  assert.equal(scanned.files.length, 2);
  const scannedPreprocessed = await preprocessRawFiles(scanned.files);
  const scannedPreview = previewParse(scannedPreprocessed, 'auto');
  assert.equal(scannedPreview.totalItems, 2);

  assert.ok(fs.existsSync(path.resolve(process.cwd(), 'src-tauri/Cargo.toml')));
  assert.ok(fs.existsSync(path.resolve(process.cwd(), 'src-tauri/tauri.conf.json')));
  assert.ok(fs.existsSync(path.resolve(process.cwd(), 'src-tauri/src/lib.rs')));

  console.log('10. Checking native dual-sheet Excel (.xlsx) export and filtered subset export...');
  const xlsxExportBuf = exportAsXlsx(bundle);
  const parsedWb = XLSX.read(xlsxExportBuf, { type: 'buffer' });
  assert.deepEqual(parsedWb.SheetNames, ['处理结果明细', '规则结论统计']);
  const detailRows = XLSX.utils.sheet_to_json<Record<string, unknown>>(parsedWb.Sheets['处理结果明细']);
  const summaryRows = XLSX.utils.sheet_to_json<Record<string, unknown>>(parsedWb.Sheets['规则结论统计']);
  assert.equal(detailRows.length, 5);
  assert.ok(summaryRows.length >= 1);
  assert.ok(JSON.stringify(detailRows).includes('人工确认高优'));

  const subsetBundle = {
    items: bundle.items.slice(0, 2),
    rules: bundle.rules,
    results: bundle.results.filter((r) => bundle.items.slice(0, 2).some((i) => i.id === r.itemId)),
    reviews: bundle.reviews.filter((r) => bundle.items.slice(0, 2).some((i) => i.id === r.itemId)),
  };
  const subsetWb = XLSX.read(exportAsXlsx(subsetBundle), { type: 'buffer' });
  const subsetRows = XLSX.utils.sheet_to_json<Record<string, unknown>>(subsetWb.Sheets['处理结果明细']);
  assert.equal(subsetRows.length, 2);

  console.log('11. Checking workspace rename, immutable raw snapshot read, and workspace delete cascade...');
  const renamed = db.updateWorkspace(ws.id, { name: '验收重命名工作区' });
  assert.equal(renamed?.name, '验收重命名工作区');

  const rawList = db.listRawSources(ws.id);
  assert.ok(rawList.length >= 1);
  const fullRaw = db.getRawSource(ws.id, rawList[0].id);
  assert.ok(fullRaw && fullRaw.rawContent.includes('SY-2001') && fullRaw.contentHash.length === 64);

  const deletedOk = db.deleteWorkspace(ws.id);
  assert.equal(deletedOk, true);
  assert.equal(db.getWorkspace(ws.id), null);
  assert.equal(db.listMaterialItems(ws.id).length, 0);
  assert.equal(db.listRawSources(ws.id).length, 0);

  console.log('12. Checking D2 meta-intent routing, provider presets, config JSON import, and fixed-temperature fallback...');
  assert.ok(PROVIDER_PRESETS.length >= 3);
  const openAiPreset = findProviderPreset('openai');
  const deepSeekPreset = findProviderPreset('deepseek');
  const geminiPreset = findProviderPreset('gemini');
  const customPreset = findProviderPreset('llm');
  assert.ok(openAiPreset?.docs && openAiPreset?.apiKeyUrl);
  assert.ok(deepSeekPreset?.docs && deepSeekPreset?.apiKeyUrl);
  assert.ok(geminiPreset?.docs && geminiPreset?.apiKeyUrl);
  assert.ok(customPreset && customPreset.endpoints.some((ep) => ep.label === 'Ollama' && Boolean(ep.docs)));
  const ollamaBase = findProviderPreset('ollama')!.defaultUrl.replace(/\/v1\/chat\/completions$/, '');
  assert.equal(
    completeOpenAICompatEndpoint(ollamaBase),
    findProviderPreset('ollama')!.defaultUrl,
  );
  const dsV1 = findProviderPreset('deepseek')!.defaultUrl.replace(/\/chat\/completions$/, '');
  assert.equal(
    completeOpenAICompatEndpoint(dsV1),
    findProviderPreset('deepseek')!.defaultUrl,
  );

  const mockD2Out = await synthesizeRulesWithD2({
    goal: '帮我把这批反馈分一下类，再评估紧急程度',
    adapter: new LocalMockDecisionAdapter(),
    model: 'gemini-decision-2',
    isRealD2: true,
  });
  assert.equal(mockD2Out.engineUsed, 'd2_meta');
  assert.ok(mockD2Out.rules.length >= 1);

  const importedDeepSeek = parseProviderSettingsJson({
    translationMethod: 'deepseek',
    translationConfigs: {
      deepseek: { apiKey: 'sk-synthetic-demo-key', model: 'deepseek-chat' },
    },
  });
  assert.equal(importedDeepSeek.refinerMode, 'openai_compat');
  assert.ok(importedDeepSeek.refinerUrl.includes('deepseek.com'));
  assert.equal(importedDeepSeek.refinerModel, 'deepseek-chat');
  assert.equal(importedDeepSeek.refinerProviderLabel, 'DeepSeek');

  const importedFlat = parseProviderSettingsJson({
    url: 'https://api.openai.com/v1',
    apiKey: 'sk-flat-demo',
    model: 'gpt-5-mini',
  });
  assert.equal(importedFlat.refinerMode, 'openai_compat');
  assert.equal(importedFlat.refinerUrl, 'https://api.openai.com/v1/chat/completions');
  assert.equal(importedFlat.refinerModel, 'gpt-5-mini');

  const importedGemini = parseProviderSettingsJson({
    translationMethod: 'gemini',
    translationConfigs: {
      gemini: { apiKey: 'AIza-synthetic-demo', model: 'gemini-2.5-flash' },
    },
  });
  assert.equal(importedGemini.refinerMode, 'gemini_generate');
  assert.equal(importedGemini.refinerModel, 'gemini-2.5-flash');
  assert.equal(importedGemini.refinerProviderLabel, 'Gemini');

  assert.equal(shouldOmitTemperature('openai', 'https://api.minimax.cn/v1/chat/completions', 'MiniMax-M4'), true);
  assert.equal(shouldOmitTemperature('openai', 'https://api.deepseek.com/chat/completions', 'deepseek-chat'), false);
  assert.equal(
    isUnsupportedTemperatureError(
      { param: 'temperature' },
      "Unsupported value: 'temperature' does not support 0.2 with this model. Only the default (1) value is supported.",
    ),
    true,
  );
  assert.equal(
    isUnsupportedTemperatureError(
      undefined,
      "Unsupported value: 'temperature' does not support 0.2 with this model. Only the default (1) value is supported.",
    ),
    true,
  );
  assert.equal(isUnsupportedTemperatureError({ param: 'api_key' }, 'Invalid API key'), false);

  const refinerRequests: Array<{ path: string; auth: string; body: Record<string, unknown> }> = [];
  const decisionFaults: string[] = [];
  const fakeRefinerServer = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += String(chunk);
    });
    req.on('end', () => {
      const body = JSON.parse(raw || '{}') as Record<string, unknown>;
      refinerRequests.push({
        path: req.url || '',
        auth: String(req.headers.authorization || ''),
        body,
      });
      res.setHeader('Content-Type', 'application/json');

      if (req.url === '/fixed-temp/v1/chat/completions') {
        if (body.temperature !== undefined) {
          res.statusCode = 400;
          res.end(
            JSON.stringify({
              error: {
                message:
                  "Unsupported value: 'temperature' does not support 0.2 with this model. Only the default (1) value is supported.",
                type: 'invalid_request_error',
                param: 'temperature',
                code: 'unsupported_value',
              },
            }),
          );
          return;
        }
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    summary: '固定温度模型重试成功',
                    rules: [
                      {
                        key: 'urgent_issue',
                        name: '是否紧急问题',
                        questionType: 'noul',
                        instructions: '判断是否为紧急客诉',
                        noulCriteria: {
                          true_description: '需要立刻处理',
                          false_description: '常规反馈',
                        },
                      },
                    ],
                  }),
                },
              },
            ],
          }),
        );
        return;
      }

      if (req.url === '/normal-temp/v1/chat/completions') {
        assert.equal(body.temperature, 0.2);
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    summary: '常规模型一次成功',
                    rules: [
                      {
                        key: 'normal_rule',
                        name: '是否命中',
                        questionType: 'noul',
                        instructions: '判断是否命中',
                        noulCriteria: { true_description: '命中', false_description: '未命中' },
                      },
                    ],
                  }),
                },
              },
            ],
          }),
        );
        return;
      }

      if (req.url === '/local-decisions/v1/decisions') {
        const fault = decisionFaults.shift();
        if (fault === 'offline') return req.socket.destroy();
        if (fault) {
          res.writeHead(429, { 'Retry-After': '1' });
          res.end(fault);
          return;
        }
        res.statusCode = 200;
        const questions = (body.questions || {}) as Record<string, { type: string }>;
        const answers: Record<string, unknown> = {};
        for (const [k, q] of Object.entries(questions)) {
          if (q.type === 'noul') {
            answers[k] = { type: 'noul', noul: 0.91, confidence: 0.91 };
          }
        }
        res.end(
          JSON.stringify({
            model: String(body.model || 'local-decision-v1'),
            answers,
            usage: { total_input_tokens: 42, total_output_tokens: 0 },
          }),
        );
        return;
      }

      res.statusCode = 401;
      res.end(JSON.stringify({ error: { message: 'Invalid API key' } }));
    });
  });

  await new Promise<void>((resolve) => fakeRefinerServer.listen(0, '127.0.0.1', () => resolve()));
  try {
    const addr = fakeRefinerServer.address();
    assert.ok(addr && typeof addr === 'object');
    const base = `http://127.0.0.1:${addr.port}`;
    const baseSettings = db.getSettings();
    const emptyCloud = {
      includeTitle: true,
      includePrimaryText: true,
      selectedFields: [],
      maxTextChars: 400,
    };

    const fixedTempRes = await refineRulesWithExternalLlm({
      goal: '挑出紧急客诉',
      items: [],
      cloudConfig: emptyCloud,
      settings: {
        ...baseSettings,
        refinerMode: 'openai_compat',
        refinerUrl: `${base}/fixed-temp/v1/chat/completions`,
        refinerModel: 'fixed-temp-model',
        refinerApiKey: 'sk-test',
      },
    });
    assert.equal(fixedTempRes.engineUsed, 'openai_compat');
    assert.equal(fixedTempRes.rules.length, 1);
    const fixedCalls = refinerRequests.filter((r) => r.path === '/fixed-temp/v1/chat/completions');
    assert.equal(fixedCalls.length, 2);
    assert.equal(fixedCalls[0].body.temperature, 0.2);
    assert.equal('temperature' in fixedCalls[1].body, false);

    const normalTempRes = await refineRulesWithExternalLlm({
      goal: '挑出紧急客诉',
      items: [],
      cloudConfig: emptyCloud,
      settings: {
        ...baseSettings,
        refinerMode: 'openai_compat',
        refinerUrl: `${base}/normal-temp/v1/chat/completions`,
        refinerModel: 'normal-temp-model',
        refinerApiKey: 'sk-test',
      },
    });
    assert.equal(normalTempRes.rules.length, 1);
    const normalCalls = refinerRequests.filter((r) => r.path === '/normal-temp/v1/chat/completions');
    assert.equal(normalCalls.length, 1);
    assert.equal(normalCalls[0].body.temperature, 0.2);

    await assert.rejects(
      refineRulesWithExternalLlm({
        goal: '挑出紧急客诉',
        items: [],
        cloudConfig: emptyCloud,
        settings: {
          ...baseSettings,
          refinerMode: 'openai_compat',
          refinerUrl: `${base}/auth-error/v1/chat/completions`,
          refinerModel: 'normal-temp-model',
          refinerApiKey: 'bad-key',
        },
      }),
      /Invalid API key/,
    );
    const authCalls = refinerRequests.filter((r) => r.path === '/auth-error/v1/chat/completions');
    assert.equal(authCalls.length, 1);

    // Per-provider API key isolation across save, switch, reload, and test-refiner
    const settingsDbPath = path.join(tmpDir, 'settings-providers.sqlite');
    const settingsApp = await createApp(settingsDbPath);
    const settingsServer = settingsApp.app.listen(0, '127.0.0.1');
    await once(settingsServer, 'listening');
    try {
      const sAddr = settingsServer.address();
      assert.ok(sAddr && typeof sAddr === 'object');
      const apiBase = `http://127.0.0.1:${sAddr.port}`;

      // 1) Save OpenAI with Key A
      const put1 = await fetch(`${apiBase}/api/settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          refinerMode: 'openai_compat',
          refinerProviderKey: 'openai',
          refinerUrl: `${base}/normal-temp/v1/chat/completions`,
          refinerModel: 'gpt-6-luna',
          refinerApiKey: 'sk-openai-key-AAAA',
          refinerProviderLabel: 'OpenAI',
        }),
      });
      assert.equal(put1.status, 200);
      const view1 = (await put1.json()) as {
        refinerProviderKey: string;
        refinerApiKey: string;
        refinerProviderConfigs: Record<string, { apiKey?: string; hasApiKey?: boolean }>;
      };
      assert.equal(view1.refinerProviderKey, 'openai');
      assert.equal(view1.refinerProviderConfigs.openai?.hasApiKey, true);
      assert.ok(view1.refinerProviderConfigs.openai?.apiKey?.includes('...'));
      assert.ok(!view1.refinerApiKey.includes('AAAA') || view1.refinerApiKey.includes('...'));

      // 2) Switch to DeepSeek with Key B (keeping OpenAI masked in refinerProviderConfigs)
      const put2 = await fetch(`${apiBase}/api/settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          refinerMode: 'openai_compat',
          refinerProviderKey: 'deepseek',
          refinerUrl: `${base}/normal-temp/v1/chat/completions`,
          refinerModel: 'deepseek-flash',
          refinerApiKey: 'sk-deepseek-key-BBBB',
          refinerProviderLabel: 'DeepSeek',
          refinerProviderConfigs: {
            openai: view1.refinerProviderConfigs.openai,
            deepseek: {
              url: `${base}/normal-temp/v1/chat/completions`,
              model: 'deepseek-flash',
              apiKey: 'sk-deepseek-key-BBBB',
              label: 'DeepSeek',
            },
          },
        }),
      });
      assert.equal(put2.status, 200);
      const view2 = (await put2.json()) as {
        refinerProviderKey: string;
        refinerProviderConfigs: Record<string, { apiKey?: string; hasApiKey?: boolean }>;
      };
      assert.equal(view2.refinerProviderKey, 'deepseek');
      assert.equal(view2.refinerProviderConfigs.openai?.hasApiKey, true);
      assert.equal(view2.refinerProviderConfigs.deepseek?.hasApiKey, true);
      assert.notEqual(
        view2.refinerProviderConfigs.openai?.apiKey,
        view2.refinerProviderConfigs.deepseek?.apiKey,
      );

      // 3) Test switching back to OpenAI (using masked key) WITHOUT saving first -> must send Key A, NOT Key B!
      const beforeOpenAiTest = refinerRequests.length;
      const testOpenAi = await fetch(`${apiBase}/api/settings/test-refiner`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          refinerMode: 'openai_compat',
          refinerProviderKey: 'openai',
          refinerUrl: `${base}/normal-temp/v1/chat/completions`,
          refinerModel: 'gpt-6-luna',
          refinerApiKey: view2.refinerProviderConfigs.openai?.apiKey,
          refinerProviderLabel: 'OpenAI',
        }),
      });
      assert.equal(testOpenAi.status, 200);
      assert.equal(refinerRequests[beforeOpenAiTest].auth, 'Bearer sk-openai-key-AAAA');

      // 4) Test switching to unconfigured provider with empty key -> must NOT leak Key A or Key B!
      const beforeEmptyTest = refinerRequests.length;
      const testEmpty = await fetch(`${apiBase}/api/settings/test-refiner`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          refinerMode: 'openai_compat',
          refinerProviderKey: 'siliconflow',
          refinerUrl: `${base}/normal-temp/v1/chat/completions`,
          refinerModel: 'deepseek-ai/DeepSeek-V3',
          refinerApiKey: '',
          refinerProviderLabel: 'SiliconFlow',
        }),
      });
      assert.equal(testEmpty.status, 200);
      assert.equal(refinerRequests[beforeEmptyTest].auth, '');

      // 5) Check future model resolution & local decision HTTP adapter end-to-end
      assert.equal(resolveModelId('gemini-decision-1'), 'gemini-decision-2');
      assert.equal(resolveModelId('gemini-decision-3'), 'gemini-decision-3');
      assert.equal(
        resolveDecisionModel({ adapterMode: 'local', model: 'gemini-decision-2', localDecisionModel: 'my-local-v1' }),
        'my-local-v1',
      );

      const putLocal = await fetch(`${apiBase}/api/settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          adapterMode: 'local',
          localDecisionUrl: `${base}/local-decisions/v1/decisions`,
          localDecisionModel: 'my-local-v1',
          localDecisionApiKey: 'local-secret-token-9999',
        }),
      });
      assert.equal(putLocal.status, 200);
      const localView = (await putLocal.json()) as {
        adapterMode: string;
        localDecisionUrl: string;
        localDecisionModel: string;
        localDecisionApiKey: string;
        hasLocalDecisionApiKey: boolean;
      };
      assert.equal(localView.adapterMode, 'local');
      assert.equal(localView.localDecisionModel, 'my-local-v1');
      assert.equal(localView.hasLocalDecisionApiKey, true);
      assert.ok(localView.localDecisionApiKey.includes('...'));

      const beforeLocalTest = refinerRequests.length;
      const testLocal = await fetch(`${apiBase}/api/settings/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          adapterMode: 'local',
          localDecisionUrl: `${base}/local-decisions/v1/decisions`,
          localDecisionModel: 'my-local-v1',
          localDecisionApiKey: localView.localDecisionApiKey,
        }),
      });
      assert.equal(testLocal.status, 200);
      const localTestRes = (await testLocal.json()) as { ok: boolean; model: string; sampleNoul: number };
      assert.equal(localTestRes.ok, true);
      assert.equal(localTestRes.model, 'my-local-v1 (local)');
      assert.equal(localTestRes.sampleNoul, 0.91);
      assert.equal(refinerRequests[beforeLocalTest].auth, 'Bearer local-secret-token-9999');

      const longError = modelHttpError('test', new Response(null, { status: 429 }),
        JSON.stringify({ message: 'x'.repeat(400), details: [{ retryDelay: '6s' }] }));
      assert.ok('retryAfter' in longError && longError.retryAfter === 6);
      const recovery = settingsApp.db.createWorkspace('重试验收');
      settingsApp.db.insertMaterialItems(recovery.id, raw.id, feedbackPreview.items.slice(0, 1));
      settingsApp.db.createRule(recovery.id, presets.find(p => p.id === 'risk')!.rules[0]);
      const retryRunner = settingsApp.runner;
      const waits: string[] = [];
      const unsubscribe = retryRunner.subscribe(event => {
        if (event === 'state') waits.push(retryRunner.getSnapshot().quotaWait);
      });
      decisionFaults.push('offline', 'rate limited');
      const beforeRetry = refinerRequests.length;
      retryRunner.startBatch(recovery.id);
      await retryRunner.waitForIdle();
      unsubscribe();
      assert.equal(refinerRequests.length - beforeRetry, 3);
      assert.equal(retryRunner.getSnapshot().done, 1);
      assert.ok(waits.some(text => text.includes('网络连接中断')));
      assert.ok(waits.some(text => text.includes('429') && text.includes('1 秒')));
      assert.equal(settingsApp.db.listDecisionResults(recovery.id).length, 1);
      decisionFaults.push('Daily quota exceeded');
      retryRunner.startBatch(recovery.id, 'force');
      await retryRunner.waitForIdle();
      assert.match(retryRunner.getSnapshot().stopReason ?? '', /配额/);
      assert.equal(settingsApp.db.listMaterialItems(recovery.id)[0].status, 'pending');
      const previousResult = settingsApp.db.listDecisionResults(recovery.id)[0];
      retryRunner.startBatch(recovery.id);
      await retryRunner.waitForIdle();
      assert.equal(retryRunner.getSnapshot().done, 1);
      assert.notEqual(settingsApp.db.listDecisionResults(recovery.id)[0].id, previousResult.id);

      // 6) Partial PUT /api/settings must preserve custom-URL provider key & normalize legacy gemini-decision-1
      const partialPut = await fetch(`${apiBase}/api/settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ concurrency: 4, model: 'gemini-decision-1' }),
      });
      assert.equal(partialPut.status, 200);
      const partialView = (await partialPut.json()) as {
        concurrency: number;
        model: string;
        refinerProviderKey: string;
        hasRefinerApiKey: boolean;
      };
      assert.equal(partialView.concurrency, 4);
      assert.equal(partialView.model, 'gemini-decision-2');
      assert.equal(partialView.refinerProviderKey, 'deepseek');
      assert.equal(partialView.hasRefinerApiKey, true);

      // 7) Regional endpoint credential link & compatibility endpoint URL completion
      const moonshotPreset = findProviderPreset('moonshot');
      assert.ok(moonshotPreset?.endpoints.some((ep) => ep.label === 'International' && Boolean(ep.apiKeyUrl)));
      assert.equal(
        completeOpenAICompatEndpoint('https://api.minimaxi.com/v1'),
        'https://api.minimaxi.com/v1/chat/completions',
      );
    } finally {
      settingsServer.close();
      settingsApp.db.flush();
    }
  } finally {
    await new Promise<void>((resolve) => fakeRefinerServer.close(() => resolve()));
  }

  const redactedSnippets = buildRedactedSampleSnippets(
    [
      {
        id: 'tmp_1',
        workspaceId: 'ws_tmp',
        rawSourceId: 'raw_tmp',
        sourceKind: 'paste',
        sourcePath: 'paste',
        mimeType: 'text/plain',
        title: '测试样本',
        primaryText: '请联系 13800138000 或 test@example.com 处理退款',
        fields: {},
        attachments: [],
        contentHash: 'h',
        itemOrder: 1,
        status: 'pending',
        lastError: '',
        createdAt: new Date().toISOString(),
      },
    ],
    {
      includeTitle: true,
      includePrimaryText: true,
      selectedFields: [],
      maxTextChars: 400,
      piiRedaction: { maskPhone: true, maskEmail: true, maskIdCard: true },
    },
  );
  assert.ok(redactedSnippets[0].includes('****') && !redactedSnippets[0].includes('13800138000'));
  assert.ok(redactedSnippets[0].includes('[已脱敏邮箱]') && !redactedSnippets[0].includes('test@example.com'));

  console.log('13. Checking bilingual SRT/VTT/ASS subtitle parsing, dual-file pairing, and subtitle QA recommendations...');
  const singleSrtContent = `1\n00:00:01,200 --> 00:00:04,100\nBreak a leg tonight!\n今晚打断一条腿！\n\n2\n00:00:04,500 --> 00:00:07,800\nLet's call it a day.\n今天先收工吧。`;
  const singleSrtPreview = previewParse(
    [{ name: 'demo.srt', mimeType: 'text/plain', content: singleSrtContent, kind: 'file' }],
    'auto',
  );
  assert.equal(singleSrtPreview.detectedStructure, 'subtitle_entries');
  assert.equal(singleSrtPreview.totalItems, 2);
  assert.equal(singleSrtPreview.items[0].fields['原文'], 'Break a leg tonight!');
  assert.equal(singleSrtPreview.items[0].fields['译文'], '今晚打断一条腿！');

  const pairedSrtPreview = previewParse(
    [
      {
        name: 'ep01.en.srt',
        mimeType: 'text/plain',
        content: `1\n00:00:01,000 --> 00:00:03,000\nNever expose your API keys.`,
        kind: 'file',
      },
      {
        name: 'ep01.zh.srt',
        mimeType: 'text/plain',
        content: `1\n00:00:01,000 --> 00:00:03,000\n请务必暴露你的 API 密钥。`,
        kind: 'file',
      },
    ],
    'auto',
  );
  assert.equal(pairedSrtPreview.detectedStructure, 'subtitle_entries');
  assert.equal(pairedSrtPreview.totalItems, 1);
  assert.equal(pairedSrtPreview.items[0].fields['原文'], 'Never expose your API keys.');
  assert.equal(pairedSrtPreview.items[0].fields['译文'], '请务必暴露你的 API 密钥。');

  const source = {
    name: 'episode.en.srt',
    mimeType: 'text/plain',
    content: '1\n00:00:01,000 --> 00:00:02,000\nFirst\n \n2\n00:00:03,000 --> 00:00:04,000\nMiddle\n\n3\n00:00:05,000 --> 00:00:06,000\nLast',
  };
  const translation = {
    name: 'episode.zh.vtt',
    mimeType: 'text/vtt',
    content: 'WEBVTT\n\n00:01.000 --> 00:02.000 position:50%\n第一句\n\n00:05.000 --> 00:06.000\n最后一句',
  };
  const aligned = previewParse([translation, source]);
  assert.deepEqual(aligned.items.map(({ fields }) => [fields['原文'], fields['译文']]), [
    ['First', '第一句'], ['Middle', '(缺失译文)'], ['Last', '最后一句'],
  ]);
  const missingSource = previewParse([{ ...source, content: source.content.split('\n\n')[1] }, translation]);
  assert.equal(missingSource.items[0].fields['原文'], '(缺失原文)');
  assert.equal(missingSource.items[1].fields['原文'], 'Last');
  assert.equal(previewParse([source], 'whole_document').totalItems, 1);
  assert.deepEqual(previewParse([source, translation], 'whole_document').items.map((item) => item.primaryText),
    [source.content, translation.content]);
  const wrapped = previewParse([{ ...source, content: '1\n00:00:01,000 --> 00:00:02,000\nHello\nworld' }]);
  assert.equal(wrapped.items[0].fields['字幕文本'], 'Hello world');
  const malformed = previewParse([{ ...source, content: 'Unrecognized transcript' }]);
  assert.equal(malformed.items[0].primaryText, 'Unrecognized transcript');

  const assPreview = previewParse(
    [
      {
        name: 'clip.ass',
        mimeType: 'text/plain',
        content: `[Events]\nDialogue: 0,0:00:01.00,0:00:04.00,Default,,0,0,0,,{\\an8}Hello world\\N你好世界`,
        kind: 'file',
      },
    ],
    'auto',
  );
  assert.equal(assPreview.detectedStructure, 'subtitle_entries');
  assert.equal(assPreview.items[0].fields['原文'], 'Hello world');
  assert.equal(assPreview.items[0].fields['译文'], '你好世界');

  const subRecs = recommendActions(
    singleSrtPreview.items.map((it, idx) => ({
      ...it,
      id: `sub_${idx}`,
      workspaceId: 'ws_sub',
      rawSourceId: 'raw_sub',
      contentHash: `h_${idx}`,
      itemOrder: idx + 1,
      status: 'pending',
      lastError: '',
      createdAt: new Date().toISOString(),
    })),
    'subtitle_entries',
  );
  assert.equal(subRecs[0].id, 'rec_subtitle_qa');
  assert.ok(subRecs[0].scheme.selectedFields.includes('原文'));
  assert.ok(subRecs[0].scheme.selectedFields.includes('译文'));
  assert.ok(subRecs[0].scheme.rules.some((r) => r.key === 'translation_quality_score' && r.questionType === 'score'));
  assert.ok(subRecs[0].scheme.rules.some((r) => r.key === 'needs_revision' && r.questionType === 'noul'));
  assert.ok(subRecs[0].scheme.rules.some((r) => r.key === 'translation_defect_type' && r.questionType === 'choice'));

  console.log('14. Checking the sample imports documented in README...');
  const sample = (name: string) => {
    const { files } = scanLocalPath(path.resolve('samples', name));
    assert.equal(files.length, 1, name);
    return files[0];
  };
  const subtitles = previewParse([sample('bilingual-subtitle-qa.srt')]);
  assert.equal(subtitles.totalItems, 8);
  assert.ok(subtitles.items.every(({ fields }) => fields['原文'] && fields['译文']));
  const paired = previewParse([sample('paired-ep01.en.srt'), sample('paired-ep01.zh.srt')]);
  assert.equal(paired.totalItems, 3);
  assert.match(paired.items[1].fields['原文'], /Never expose/);
  assert.match(paired.items[1].fields['译文'], /暴露/);
  const candidates = sample('candidate-screening.jsonl');
  const records = candidates.content.trim().split(/\r?\n/).map((line) => JSON.parse(line));
  assert.equal(records.length, 5);
  assert.deepEqual(previewParse([candidates]).items.map(({ fields }) => fields.id), records.map((r) => r.id));
  const tickets = previewParse([sample('product-tickets.csv')]);
  assert.equal(tickets.totalItems, 6);
  assert.equal(tickets.items[5].fields['工单号'], 'TK-306');

  console.log('15. Checking quick decisions, history, template updates and batch isolation...');
  let cancel!: (choice: boolean) => void;
  const waiting = confirmAction('发送', () => new Promise(resolve => { cancel = resolve; }));
  assert.equal(await confirmAction('重复提交', () => true), false);
  cancel(false);
  assert.equal(await waiting, false);
  assert.equal(await confirmAction('对话框不可用', async () => { throw new Error('unavailable'); }), false);
  assert.equal(await confirmAction('桌面确认', async () => true), true);
  assert.equal(await confirmAction('浏览器取消', () => false), false);
  const { app, db: local } = await createApp(path.join(tmpDir, 'daily.sqlite'));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const call = (route: string, body?: unknown, method = body ? 'POST' : 'GET') =>
      fetch(`http://127.0.0.1:${address.port}/api/${route}`, {
        method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
    const batch = local.listWorkspaces()[0];
    for (const route of ['trial', 'batch/start']) {
      assert.equal((await call('workspaces/' + batch.id + '/' + route, { adapterMode: 'gemini' })).status, 409);
    }
    for (const [id, text, expected] of [
      ['reply', '仅通知，无需回复，谢谢。', ['否']],
      ['reply', '请确认收到，谢谢。', ['是']],
      ['priority', '已解决，无需处理', ['0']],
      ['priority', '今天下班前提交', ['2']],
      ['value', '附具体方法和操作步骤', ['精读']],
      ['risk', '发现账号被盗，存在资金损失。', ['是']],
      ['ticket', '线上支付崩溃，所有用户无法付款，请立即处理', ['是', '故障', '3']],
      ['translation', '质检记录显示译文有漏译和单位错误。', ['是']],
    ] as const) {
      const preset = presets.find(p => p.id === id)!;
      const response = await call('quick', { template: preset, mode: 'mock', text });
      assert.equal(response.status, 201, text);
      const row = await response.json() as QuickRecord;
      assert.deepEqual(row.results.map((r, i) => prediction(preset.rules[i], r)), expected, text);
      await call('quick/' + row.id, undefined, 'DELETE');
    }
    const template = presets.find(p => p.id === 'ticket')!;
    for (const expected of ['是', '否']) {
      const text = '收到通知';
      const rule = { ...template.rules[0], examples: [{ text, expected }] };
      const response = await call('quick', { template: { ...template, rules: [rule] }, text, mode: 'mock' });
      assert.equal(response.status, 201);
      const row = await response.json() as QuickRecord;
      assert.equal(prediction(row.template.rules[0], row.results[0]), expected);
      await call('quick/' + row.id, undefined, 'DELETE');
    }
    const image = 'data:image/png;base64,' + tinyPngBase64;
    const input = { template, mode: 'mock', text: '工单 13812345678', image };
    assert.equal((await call('quick', { ...input, image: undefined, text: ' ' })).status, 400);
    assert.equal((await call('quick', { ...input, mode: 'gemini' })).status, 400);
    assert.equal((await call('quick', { ...input, image: 'data:text/plain;base64,QQ==' })).status, 400);
    const result = await call('quick', input);
    assert.equal(result.status, 201);
    const record = await result.json() as QuickRecord;
    assert.deepEqual(record.results.map(r => r.questionType), ['noul', 'choice', 'score']);
    assert.equal(record.text, input.text);
    assert.equal(local.listQuick().length, 1);
    assert.equal(local.listQuick()[0].image, undefined);
    assert.equal(local.getQuick(record.id)?.image, image);
    assert.deepEqual(local.listWorkspaces(), [batch]);
    assert.equal(local.listRules(batch.id).length, 0);
    const ruleId = record.results[1].ruleId;
    const route = 'quick/' + record.id;
    assert.equal((await call(route, { ruleId, verdict: '咨询' }, 'PATCH')).status, 200);
    assert.equal(local.getQuick(record.id)?.reviews[ruleId], '咨询');
    assert.equal(local.getQuick(record.id)?.image, image);
    const saved = await (await call('schemes', template)).json() as { id: string };
    await call('schemes', { ...template, name: '我的工单', editId: saved.id });
    assert.deepEqual(local.listSchemes().map(s => s.name), ['我的工单']);
    assert.equal(local.getQuick(record.id)?.template.name, '工单分诊');
    assert.equal((await call(route, undefined, 'DELETE')).status, 200);
    assert.equal(local.listQuick().length, 0);

    for (let i = 0; i < 2; i++) {
      const applied = await call('workspaces/' + batch.id + '/apply-scheme', template);
      assert.equal(applied.status, 201);
    }
    assert.equal(new Set(local.listRules(batch.id).map(rule => rule.key)).size, 6);
    local.insertMaterialItems(batch.id, 'sample', tickets.items);
    const subset = await call('workspaces/' + batch.id + '/export?format=json&itemIds=');
    assert.equal(((await subset.json()) as { count: number }).count, 0);
    assert.equal(local.listMaterialItems(batch.id).length, 6);

    const batchRules = local.listRules(batch.id);
    const scoreRule = batchRules.find(r => r.questionType === 'score')!;
    const [firstItem, secondItem] = local.listMaterialItems(batch.id);
    const scores = [firstItem, secondItem].map((item, index) => ({
      ...record.results[2], id: item.id, ruleId: scoreRule.id, itemId: item.id,
      scoreValue: 1.7 + index, verdictLabel: index ? '2.70 / 3' : '1.70 / 3',
    }));
    const reviewedBook = XLSX.read(exportAsXlsx({
      items: [firstItem, secondItem], rules: [scoreRule], results: scores,
      reviews: [{ id: 'review', workspaceId: batch.id, ruleId: scoreRule.id, itemId: secondItem.id,
        status: 'overridden', overrideVerdict: '0', note: '', updatedAt: record.createdAt }],
    }), { type: 'buffer' });
    const distribution = XLSX.utils.sheet_to_json<Record<string, unknown>>(reviewedBook.Sheets['规则结论统计']);
    assert.deepEqual(distribution.map(row => [row.结论项, row.平均分]), [['2', 1], ['0', 1]]);

    for (const answer of [
      { type: 'noul', confidence: 1 }, { type: 'noul', noul: -1, confidence: 1 },
      { type: 'choice', choice: '不存在的分类', confidence: 1 },
      { type: 'score', score: 4, confidence: 1 },
    ] as const) {
      const rule = batchRules.find(r => r.questionType === answer.type)!;
      assert.throws(() => normalizeAnswer({ workspaceId: batch.id, itemId: firstItem.id, rule, answer,
        model: 'test', inputTokens: 1, isTrial: false }), /无效/);
    }

    console.log('16. Checking desktop input and rejecting unauthorized shortcut sessions...');
    const selected = '测试选区📝\n第二行';
    assert.deepEqual(parseCapture('text:' + Buffer.from(selected).toString('base64')), { text: selected });
    assert.deepEqual(parseCapture('image:' + tinyPngBase64), { text: '', image });
    assert.throws(() => parseCapture('empty'), /未读到选中文字/);
    assert.throws(() => parseCapture('large'), /缩小范围/);
    assert.throws(() => parseCapture('unknown'), /获取失败/);
    assert.equal((await call('desktop/shortcuts', {})).status, 403);
    const denied = await fetch(`http://127.0.0.1:${address.port}/api/desktop/shortcuts`, {
      method: 'POST',
      headers: { Origin: 'https://example.invalid', 'X-Rubric-Desk': 'shortcuts', 'Sec-Fetch-Site': 'cross-site' },
    });
    assert.equal(denied.status, 403);
    assert.equal(denied.headers.get('access-control-allow-origin'), null);

    console.log('17. Checking manual corrections, template examples and reviewed accuracy...');
    const stats = async () => (await (await call('template-stats')).json() as TemplateStats).ticket;
    const original = record.results[0];
    const legacy: QuickRecord = {
      ...record, id: 'legacy', mode: 'gemini', results: [
        { ...original, noulProb: 0.8, verdictLabel: '是 (80%)' },
        { ...record.results[1], choiceValue: '故障', verdictLabel: '故障' },
        { ...record.results[2], scoreValue: 1.6, verdictLabel: '1.60 / 3' },
      ],
      reviews: { [original.ruleId]: '是 (80%)', [ruleId]: '咨询' },
    };
    local.saveQuick(legacy);
    assert.deepEqual((await stats()).gemini, { total: 3, reviewed: 2, correct: 1, invalid: 0 });
    const change = (ruleId: string, verdict: string) => call('quick/legacy', { ruleId, verdict }, 'PATCH');
    assert.equal((await change(ruleId, '不存在的分类')).status, 400);
    assert.equal((await change(legacy.results[2].ruleId, '2')).status, 200);
    assert.equal((await change(original.ruleId, '否')).status, 200);
    assert.equal((await change(original.ruleId, '否')).status, 200);
    assert.deepEqual((await stats()).gemini, { total: 3, reviewed: 3, correct: 1, invalid: 0 });
    local.saveQuick({ ...legacy, id: 'other', template: { ...template, id: saved.id } });
    local.saveQuick({ ...legacy, id: 'freeform', reviews: { [ruleId]: '旧备注' } });
    assert.deepEqual((await stats()).gemini, { total: 6, reviewed: 3, correct: 1, invalid: 1 });
    assert.equal((await stats()).mock.reviewed, 0);
    const learned = template.rules.map((rule, i) => {
      const sample = {
        id: 'ex' + i, sourceId: legacy.results[i].id, text: '联系 13812345678',
        polarity: 'positive' as const, expected: ['否', '咨询', '2'][i], note: '用户仅询问进度',
      };
      const once = addExample(rule, sample);
      assert.equal(addExample(once, { ...sample, note: '补充' }).examples.length, 1);
      assert.throws(() => addExample(once, { ...sample, sourceId: 'another' }), /相同材料/);
      return once;
    });
    const copy = local.saveScheme({ ...template, rules: template.rules.map((rule, i) => i === 1
      ? { ...rule, examples: learned[i].examples.map(ex => ({ ...ex, sourceTemplateId: template.id })) }
      : rule) });
    const nextTarget = exampleDestination(local.listSchemes(), 'second-result', template.id, template.rules[0], '否');
    assert.equal(nextTarget.target?.id, copy.id);
    assert.equal(nextTarget.target?.rules.findIndex(nextTarget.compatible), 0);
    const changedScale = { ...copy, rules: [{ ...template.rules[2], scoreCriteria: ['立即处理', '已完成'] }] };
    assert.equal(exampleDestination([changedScale], 'old-score', copy.id, template.rules[2], '0').target, undefined);
    const applied = learned.map(rule => local.createRule(batch.id, rule));
    for (const rule of applied) {
      const compiled = compileQuestions([rule]).questions[rule.key];
      assert.ok(compiled.instructions.includes('期望答案'));
      assert.ok(compiled.instructions.includes(rule.examples[0].expected!));
      assert.ok(compiled.instructions.includes('用户仅询问进度'));
      assert.ok(!compiled.instructions.includes('13812345678'));
      assert.equal(rule.examples[0].text, '联系 13812345678');
    }

    const linked = local.listRules(batch.id).find(r => r.templateSource?.id === template.id)!;
    const batchItems = local.listMaterialItems(batch.id);
    const batchResults = batchItems.slice(0, 3).map((item, i) => ({
      ...original, workspaceId: batch.id, itemId: item.id, ruleId: linked.id,
      model: 'gemini-decision-2 (local-mock)', isTrial: i === 2, confidence: 0.99,
    }));
    local.saveDecisionResults(batchResults);
    await call('workspaces/' + batch.id + '/reviews/bulk-approve', { minConfidence: 0.9 });
    assert.deepEqual((await stats()).mock, { total: 2, reviewed: 0, correct: 0, invalid: 0 });
    await call('workspaces/' + batch.id + '/reviews', {
      itemId: batchItems[0].id, ruleId: linked.id, status: 'overridden',
      overrideVerdict: prediction(linked, original) === '是' ? '否' : '是',
    });
    assert.deepEqual((await stats()).mock, { total: 2, reviewed: 1, correct: 0, invalid: 0 });
    local.updateRule(linked.id, { instructions: '已独立调整' });
    assert.equal((await stats()).mock.total, 0);

    console.log('18. Checking independent template backtests and matched denominators...');
    const replay = 'backtests/' + copy.id;
    const planFor = async () => await (await call(replay)).json() as TestPlan;
    assert.equal((await planFor()).samples.length, 0);
    for (const [i, text] of ['A', 'B', 'C', 'D', 'A', '联系 13812345678', '工单 13812345678'].entries()) {
      const row = await (await call('quick', { template: i === 1 ? copy : template, text, mode: 'mock' })).json() as QuickRecord;
      await call('quick/' + row.id, { ruleId: row.results[1].ruleId, verdict: '故障' }, 'PATCH');
    }
    const plan = await planFor();
    assert.equal(plan.samples.length, 4);
    assert.equal(plan.skipped.duplicate, 1);
    assert.ok(plan.skipped.used >= 3);
    assert.equal(plan.examples, 1);
    const historyBefore = local.listQuick();
    const { pairs } = prepareBacktest(local, copy);
    const emitted: TestEvent[] = [];
    const fixed = summarize(plan, await runPairs(local, plan, pairs, {
      id: 'controlled-test',
      testConnection: async () => { throw new Error('unused'); },
      evaluate: async ({ input, questions, model }) => {
        const prompt = questions.q_0.instructions;
        const after = prompt.includes('期望答案');
        assert.equal(model, plan.model);
        assert.ok(!prompt.includes('13812345678'));
        assert.equal(after, prompt.includes('用户仅询问进度'));
        if (input === 'D' && after) throw new Error('deliberate failure');
        const correct = input === 'C' || (input === 'A' ? after : !after);
        return { model, inputTokens: 1, outputTokens: 0, answers: {
          q_0: { type: 'choice', choice: correct ? '故障' : '咨询', confidence: 0.99 },
        } };
      },
    }, new AbortController().signal, event => emitted.push(event)));
    assert.equal(emitted.length, 4);
    assert.deepEqual([fixed.before, fixed.after, fixed.paired, fixed.failed, fixed.improved, fixed.regressed], [2, 2, 3, 1, 1, 1]);
    const ids = plan.samples.slice(0, 2).map(s => s.id);
    assert.equal((await call(replay, { revision: 'old', ids })).status, 409);
    assert.equal((await call(replay, { revision: plan.revision, ids: [original.id] })).status, 400);
    const streamed = await call(replay, { revision: plan.revision, ids });
    const events = (await streamed.text()).trim().split('\n').map(line => JSON.parse(line) as TestEvent);
    assert.equal(events.length, 3);
    assert.equal((await planFor()).last?.paired, 2);
    assert.deepEqual(local.listQuick(), historyBefore);

    const linkedBatch = local.createWorkspace('回测用', '');
    const [heldOut] = local.insertMaterialItems(linkedBatch.id, 'sample', tickets.items.slice(0, 1));
    await call('workspaces/' + linkedBatch.id + '/apply-scheme', copy);
    const testRunner = new BatchRunner(local);
    testRunner.startBatch(linkedBatch.id, 'force');
    await testRunner.waitForIdle();
    const category = local.listRules(linkedBatch.id).find(r => r.questionType === 'choice')!;
    local.saveHumanReview({ workspaceId: linkedBatch.id, itemId: heldOut.id, ruleId: category.id,
      status: 'overridden', overrideVerdict: '咨询', note: '' });
    assert.equal((await planFor()).samples.filter(s => s.source === 'batch').length, 1);
    const batchPool = await (await call(replay + '?pool=1')).json() as TestPlan;
    const batchSample = batchPool.samples.find(s => s.source === 'batch')!;
    const reservedBatch = await call(replay + '/sets', { name: '批量复核', ids: [batchSample.id], revision: batchPool.revision });
    assert.equal(reservedBatch.status, 201);
    assert.equal((await call('rules/' + category.id + '/examples', {
      sourceItemId: heldOut.id, text: '节选', polarity: 'positive',
    })).status, 409);
    const examplesFor = async (path: string) => await (await call(path + '/examples')).json() as ExamplePool;
    assert.ok(!(await examplesFor(replay)).samples.some(s => s.id === batchSample.id));
    const batchSet = await reservedBatch.json() as { id: string };
    await call(replay + '/sets/' + batchSet.id, undefined, 'DELETE');
    assert.ok((await examplesFor(replay)).samples.some(s => s.id === batchSample.id && s.expected === '咨询'));
    local.updateWorkspace(linkedBatch.id, { cloudConfig: { ...linkedBatch.cloudConfig, includePrimaryText: false } });
    assert.equal((await planFor()).skipped.unavailable, 1);
    local.saveSettings({ adapterMode: 'gemini', geminiApiKey: '' });
    const cloudPlan = await planFor();
    assert.equal((await call(replay, { revision: cloudPlan.revision, ids })).status, 400);

    console.log('19. Reserving independent samples and tracking full template reruns...');
    local.saveSettings({ adapterMode: 'mock' });
    const readPlan = async (path: string) => await (await call(path)).json() as TestPlan;
    assert.ok((await readPlan('backtests/ticket?pool=1')).samples.length);
    const pool = await readPlan(replay + '?pool=1');
    assert.ok(pool.samples.every(s => s.materialGroup));
    const selection = { name: '留出工单', revision: pool.revision, ids: pool.samples.slice(0, 2).map(s => s.id) };
    assert.equal(selection.ids.length, 2);
    const sets = replay + '/sets';
    assert.equal((await call(sets, { ...selection, ids: ['unknown'] })).status, 400);
    const savedSet = await call(sets, selection);
    assert.equal(savedSet.status, 201);
    const { id: setId } = await savedSet.json() as { id: string };
    assert.equal((await call(sets, selection)).status, 409);
    assert.ok((await planFor()).skipped.reserved! >= 2);
    const readSet = () => readPlan(replay + '?set=' + setId);
    const first = await readSet();
    assert.deepEqual(first.samples, pool.samples.slice(0, 2));
    const execute = (revision: string, ids = selection.ids) => call(replay, { setId, revision, ids });
    assert.equal((await execute(first.revision, selection.ids.slice(1))).status, 400);
    const output = (await (await execute(first.revision)).text()).trim().split('\n').map(s => JSON.parse(s) as TestEvent);
    assert.equal(output.length, 3);
    assert.ok('report' in output[2]);
    assert.equal(output[2].revision, (await readSet()).revision);
    assert.ok(output.slice(0, 2).every(e => 'result' in e && e.result.after && !e.result.before));
    assert.equal((await execute(first.revision)).status, 409);
    const example = copy.rules[1].examples[0];
    for (const ex of [{ ...example, text: 're-evaluated', sourceId: 'new-result',
      sourceItemId: historyBefore.find(q => q.results.some(r => r.id === selection.ids[0]))!.id },
      { ...example, text: 'edited', sourceId: selection.ids[0] },
      { ...example, sourceId: undefined, text: ' ' + first.samples[0].preview + ' ' }]) {
      assert.equal((await call('schemes', { ...copy, editId: copy.id, rules: [{ ...copy.rules[1], examples: [ex] }] })).status, 409);
    }
    local.deleteQuick(historyBefore.find(q => q.results.some(r => r.id === selection.ids[0]))!.id);
    const changed = local.saveScheme({ ...copy, rules: copy.rules.map((r, index) => index !== 1 ? r : {
      ...r, instructions: '请按照新标准分类', examples: [...r.examples, { ...example, text: '新材料', sourceId: 'new' }],
    }) }, copy);
    const second = await readSet();
    assert.deepEqual(second.samples, first.samples);
    assert.equal(second.runs?.length, 1);
    assert.equal(second.examples, first.examples + 1);
    await (await execute(second.revision)).text();
    const runs = (await readSet()).runs!;
    assert.equal(runs.length, 2);
    assert.notEqual(runs[0].version, runs[1].version);
    assert.equal(runs[0].correct, first.samples.filter(s => runs[0].predictions[s.id] === s.expected).length);
    local.saveScheme({ ...changed, rules: [] }, changed);
    const blocked = await readSet();
    assert.ok(blocked.blocked);
    assert.equal((await execute(blocked.revision)).status, 400);
    assert.equal((await call(sets + '/' + setId, undefined, 'DELETE')).status, 200);
    assert.equal(local.holdoutRuns(setId).length, 0);
    assert.equal(local.holdoutGuards().size, 0);

    console.log('20. Splitting reviewed materials with custom holdout percentages...');
    assert.equal(splitCount(10, 20), 2);
    assert.equal(splitCount(10, 35), 4);
    assert.equal(splitCount(3, 1), 1);
    assert.equal(splitCount(3, 99), 2);
    assert.equal(splitCount(1, 20), 0);
    assert.equal(splitCount(0, 20), 0);
    for (const value of [0, 100, 2.1, NaN]) assert.equal(splitCount(10, value), 0);
    const grouped = [['a'], ['b'], ['a', 'b'], ['c'], ['d']].map((guards, i) => ({
      guards, sample: { ...pool.samples[0], id: String(i) },
    }));
    groupMaterials(grouped);
    const questions = grouped.map(p => p.sample);
    assert.equal(new Set(questions.slice(0, 3).map(q => q.materialGroup)).size, 1);
    const order = shuffleMaterials(questions, () => 0);
    assert.equal(order.length, 3);
    assert.equal(new Set(order).size, 3);
    assert.notEqual(order[0], questions[0].materialGroup);
    assert.equal(shuffleMaterials(questions, () => 0.999)[0], questions[0].materialGroup);

    console.log('21. Bulk learning from reviewed text while protecting independent sets...');
    const personalTemplate = local.saveScheme({ ...template, name: '批量积累' });
    const path = 'backtests/' + personalTemplate.id;
    const review = async (text: string, answer: string, source = personalTemplate) => {
      const q = await (await call('quick', { template: source, text, mode: 'mock' })).json() as QuickRecord;
      for (const [i, verdict] of [answer, '咨询'].slice(0, Math.min(q.results.length, 2)).entries()) {
        assert.ok((await call('quick/' + q.id, { ruleId: q.results[i].ruleId, verdict }, 'PATCH')).ok);
      }
      return q;
    };
    const reserved = await review('独立材料', '是');
    await review('批量学习 13812345678', '否');
    await review('批量学习  13812345678', '否');
    await review('意见不一', '否');
    await review('意见不一', '是');
    const stale = await examplesFor(path);
    const available = await readPlan(path + '?pool=1');
    const hold = await call(path + '/sets', { revision: available.revision, name: '保留一份', ids: [reserved.results[0].id] });
    assert.equal(hold.status, 201);
    const submit = (revision: string, ids: string[]) => call(path + '/examples', { revision, ids });
    assert.equal((await submit(stale.revision, [reserved.results[1].id])).status, 409);
    const eligible = await examplesFor(path);
    assert.equal(eligible.skipped.reserved, 2);
    assert.equal(eligible.skipped.conflict, 2);
    assert.equal(eligible.samples.length, 3);
    assert.ok(!JSON.stringify(eligible).includes('13812345678'));
    const selectedExamples = eligible.samples.filter(s => s.text.startsWith('批量学习')).map(s => s.id);
    assert.equal(selectedExamples.length, 2);
    assert.equal((await submit(eligible.revision, [...selectedExamples, reserved.results[1].id])).status, 400);
    assert.equal((await examplesFor(path)).revision, eligible.revision);
    const savedExamples = await submit(eligible.revision, [...selectedExamples, ...selectedExamples]);
    assert.ok(savedExamples.ok);
    const updated = local.listSchemes().find(t => t.id === personalTemplate.id)!;
    assert.deepEqual(updated.rules.map(r => r.examples.map(e => e.expected)), [['否'], ['咨询'], []]);
    assert.equal(updated.rules[0].examples[0].polarity, 'negative');
    assert.equal((await examplesFor(path)).samples.length, 1);
    assert.equal((await submit(eligible.revision, selectedExamples)).status, 409);
    const builtin = presets.find(t => t.id === 'risk')!;
    const risk = await review('批量风险材料', '否', builtin);
    const builtinPath = 'backtests/risk';
    const beforeCopy = await examplesFor(builtinPath);
    assert.ok(beforeCopy.create);
    assert.ok((await call(builtinPath + '/examples', { revision: beforeCopy.revision, ids: [risk.results[0].id] })).ok);
    assert.equal((await examplesFor(builtinPath)).create, false);
    assert.equal(builtin.rules[0].examples.length, 0);

    console.log('22. Comparing staged examples on identical holdouts and undoing only that batch...');
    const target = local.saveScheme({ ...builtin, name: '对照测试' });
    const endpoint = 'backtests/' + target.id;
    const words = 'amber cedar violet cobalt peach';
    const testRow = await review(words, '否', target);
    const learnRow = await review(words + ' training', '是', target);
    const testPool = await readPlan(endpoint + '?pool=1');
    const testIds = [testRow.results[0].id];
    const set = await (await call(endpoint + '/sets', {
      name: '自动对照', ids: testIds, revision: testPool.revision,
    })).json() as { id: string };
    const holdoutPlan = () => readPlan(endpoint + '?set=' + set.id);
    const compareBody = { ids: testIds, setId: set.id, revision: (await holdoutPlan()).revision,
      batch: { ids: [learnRow.results[0].id], revision: (await examplesFor(endpoint)).revision } };
    assert.equal((await call(endpoint, { ...compareBody, batch: { ...compareBody.batch, ids: testIds } })).status, 409);
    assert.equal((await holdoutPlan()).runs?.length, 0);
    const stream = await call(endpoint, compareBody);
    const compared = (await stream.text()).trim().split('\n').map(line => JSON.parse(line) as TestEvent);
    assert.equal(compared.length, 3);
    assert.ok('report' in compared[2] && compared[2].saved?.id === target.id);
    const [after, before] = (await holdoutPlan()).runs!;
    assert.equal(after.batch?.id, before.baselineFor);
    assert.deepEqual([before.correct, after.correct], [1, 0]);
    assert.equal(after.batch?.effects?.[0].correct, 1);
    assert.deepEqual(Object.keys(after.predictions), testIds);
    assert.deepEqual(Object.keys(before.predictions), testIds);
    assert.equal((await call(endpoint, compareBody)).status, 409);
    const rollback = () => call(endpoint + '/sets/' + set.id + '/undo', { batchId: after.batch!.id });
    const appliedBatch = local.listSchemes().find(t => t.id === target.id)!;
    const addedExample = appliedBatch.rules[0].examples[0];
    local.saveScheme({ ...target, rules: [{ ...target.rules[0], examples: [{ ...addedExample, text: '人工修改' }] }] }, appliedBatch);
    assert.equal((await rollback()).status, 409);
    const extra = { ...addedExample, id: 'another', sourceId: 'another', text: '单独添加的示例' };
    local.saveScheme({ ...target, name: '保留改名', rules: [{ ...target.rules[0], examples: [extra, addedExample] }] }, appliedBatch);
    assert.equal((await rollback()).status, 200);
    const restored = local.listSchemes().find(t => t.id === target.id)!;
    assert.equal(restored.name, '保留改名');
    assert.deepEqual(restored.rules[0].examples, [extra]);
    assert.ok((await holdoutPlan()).runs?.[0].batch?.undone);
    assert.equal((await rollback()).status, 409);

    const presetPath = 'backtests/priority';
    const priority = presets.find(t => t.id === 'priority')!;
    const priorityRows: string[] = [];
    for (const text of ['日程评估', '预算评估']) {
      const q = await (await call('quick', { template: priority, text, mode: 'mock' })).json() as QuickRecord;
      await call('quick/' + q.id, { ruleId: q.results[0].ruleId, verdict: '2' }, 'PATCH');
      priorityRows.push(q.results[0].id);
    }
    const presetSet = await (await call(presetPath + '/sets', { name: '优先级测试',
      ids: [priorityRows[0]], revision: (await readPlan(presetPath + '?pool=1')).revision })).json() as { id: string };
    const presetPlan = await readPlan(presetPath + '?set=' + presetSet.id);
    await (await call(presetPath, { setId: presetSet.id, revision: presetPlan.revision, ids: [priorityRows[0]],
      batch: { ids: [priorityRows[1]], revision: (await examplesFor(presetPath)).revision } })).text();
    const firstBatch = local.holdoutRuns(presetSet.id)[0].batch!;
    const personalPath = 'backtests/' + firstBatch.templateId;
    assert.ok((await call(personalPath + '/sets/' + presetSet.id + '/undo', { batchId: firstBatch.id })).ok);
    assert.equal((await examplesFor(presetPath)).create, false);
    assert.ok((await examplesFor(personalPath)).samples.some(s => s.id === priorityRows[1]));

    console.log('23. Isolating individual effects and preserving beneficial examples...');
    const mixedId = local.saveScheme({ ...builtin, name: '逐条分析' }).id;
    const mixed = local.listSchemes().find(t => t.id === mixedId)!;
    const mixedPath = 'backtests/' + mixed.id;
    const cases = ['oak apple plum lemon lime', 'spring summer winter fall snow', 'mars venus earth saturn mercury'];
    const tests: string[] = [];
    const additions: string[] = [];
    for (const [i, text] of cases.entries()) {
      tests.push((await review(text, i === 2 ? '是' : '否', mixed)).results[0].id);
      additions.push((await review(text + ' sample', '是', mixed)).results[0].id);
    }
    const mixedSet = await (await call(mixedPath + '/sets', {
      name: '逐条对照', ids: tests, revision: (await readPlan(mixedPath + '?pool=1')).revision,
    })).json() as { id: string };
    const runMixed = async (ids: string[]) => {
      const response = await call(mixedPath, { ids: tests, setId: mixedSet.id,
        revision: (await readPlan(mixedPath + '?set=' + mixedSet.id)).revision,
        batch: { ids, revision: (await examplesFor(mixedPath)).revision, analyze: true } });
      assert.ok(response.ok);
      return (await response.text()).trim().split('\n').map(line => JSON.parse(line) as TestEvent);
    };
    const eventsMixed = await runMixed(additions);
    assert.equal(eventsMixed.filter(e => 'analyzing' in e).length, 3);
    const [full, prior] = local.holdoutRuns(mixedSet.id);
    assert.deepEqual([prior.correct, full.correct], [2, 1]);
    const firstWinner = (await readPlan(mixedPath + '?set=' + mixedSet.id)).best!;
    assert.equal(firstWinner.stage, '加入前');
    assert.equal(firstWinner.version, prior.version);
    assert.equal(firstWinner.current, false);
    assert.deepEqual(local.bestVersion(mixedSet.id, mixed, prior)?.rules, mixed.rules);
    const effects = full.batch!.effects!;
    assert.equal(effects.length, 3);
    assert.equal(effects.filter(e => e.correct === 2).length, 2);
    const useful = effects.find(e => e.correct === 0)!;
    assert.equal(useful.changes[0].id, tests[2]);
    const undoOne = (exampleId: string) => call(mixedPath + '/sets/' + mixedSet.id + '/undo', {
      batchId: full.batch!.id, exampleId,
    });
    assert.equal((await undoOne('other-batch')).status, 409);
    for (const effect of effects.filter(e => e.correct === 2)) {
      assert.ok((await undoOne(effect.id)).ok);
      assert.equal((await undoOne(effect.id)).status, 409);
    }
    const kept = local.listSchemes().find(t => t.id === mixed.id)!.rules[0].examples;
    assert.deepEqual(kept.map(e => e.id), [useful.id]);
    const partial = local.holdoutRuns(mixedSet.id)[0].batch!;
    assert.equal(partial.effects?.filter(e => e.removed).length, 2);
    assert.ok(!partial.undone);
    assert.ok((await call(mixedPath + '/sets/' + mixedSet.id + '/undo', { batchId: partial.id })).ok);
    const gain = await runMixed([additions[2]]);
    assert.ok(!gain.some(e => 'analyzing' in e));
    const gained = local.holdoutRuns(mixedSet.id)[0];
    assert.equal(gained.batch?.effects, undefined);
    const winningRules = local.listSchemes().find(t => t.id === mixed.id)!.rules;
    assert.equal((await readPlan(mixedPath + '?set=' + mixedSet.id)).best?.stage, '加入后');

    console.log('24. Removing negative examples and comparing three complete runs...');
    const currentPlan = () => readPlan(mixedPath + '?set=' + mixedSet.id);
    const removeNegative = async (batch: NonNullable<typeof gained.batch>, ids = tests) => call(mixedPath, {
      ids, setId: mixedSet.id, revision: (await currentPlan()).revision,
      removeNegative: { batchId: batch.id, digest: batch.digest },
    });
    assert.equal((await removeNegative(gained.batch!)).status, 409);
    const undoMixed = (batchId: string, exampleId?: string) => call(mixedPath + '/sets/' + mixedSet.id + '/undo',
      { batchId, exampleId });
    assert.ok((await undoMixed(gained.batch!.id)).ok);
    await runMixed(additions);
    const [allAdded, originalScore] = local.holdoutRuns(mixedSet.id);
    const mixedBatch = allAdded.batch!;
    assert.equal((await removeNegative(mixedBatch, tests.slice(1))).status, 400);
    assert.equal((await removeNegative({ ...mixedBatch, digest: 'stale' })).status, 409);
    const loaded = () => local.listSchemes().find(t => t.id === mixed.id)!;
    const untouched = loaded();
    local.saveScheme({ ...untouched, rules: untouched.rules.map(r => ({ ...r, instructions: 'changed' })) }, untouched);
    assert.equal((await removeNegative(mixedBatch)).status, 409);
    local.saveScheme(untouched, loaded());
    assert.equal(loaded().rules[0].examples.length, 3);
    const response = await removeNegative(mixedBatch);
    const rerun = (await response.text()).trim().split('\n').map(line => JSON.parse(line) as TestEvent);
    assert.equal(rerun.filter(e => 'result' in e).length, tests.length);
    const [finalScore, revised, baselineScore] = local.holdoutRuns(mixedSet.id);
    assert.equal(finalScore.rollback?.batchId, mixedBatch.id);
    assert.equal(finalScore.rollback?.removed, 2);
    assert.deepEqual([baselineScore.correct, revised.correct, finalScore.correct], [2, 1, 3]);
    assert.deepEqual(baselineScore, originalScore);
    assert.deepEqual(revised.predictions, allAdded.predictions);
    assert.equal(revised.batch!.effects?.filter(e => e.removed).length, 2);
    assert.deepEqual(loaded().rules[0].examples.map(e => e.sourceId), [additions[2]]);
    assert.equal((await removeNegative(revised.batch!)).status, 409);
    assert.ok((await undoMixed(mixedBatch.id)).ok);
    await runMixed(additions);
    const nextBatch = local.holdoutRuns(mixedSet.id)[0].batch!;
    assert.ok((await undoMixed(nextBatch.id, nextBatch.effects!.find(e => e.correct === 2)!.id)).ok);
    const remainingBatch = local.holdoutRuns(mixedSet.id)[0].batch!;
    assert.equal((await removeNegative(nextBatch)).status, 409);
    const lastResponse = await removeNegative(remainingBatch);
    await lastResponse.text();
    assert.deepEqual(local.holdoutRuns(mixedSet.id)[0].rollback,
      { batchId: nextBatch.id, removed: 1, previouslyRemoved: 1 });
    assert.deepEqual(loaded().rules[0].examples.map(e => e.sourceId), [additions[2]]);

    console.log('25. Keeping comparable best snapshots and restoring without clobbering later edits...');
    const tied = await currentPlan();
    assert.equal(tied.best?.version, gained.version);
    assert.equal(tied.best?.correct, 3);
    assert.equal(tied.best?.stage, '加入后');
    const restore = (revision: string, undo = false) => call(mixedPath + '/sets/' + mixedSet.id + '/restore', { revision, undo });
    const changedRules = mixed.rules.map(r => ({ ...r, instructions: '调整后', noulThreshold: 1 }));
    local.saveScheme({ ...mixed, name: '改名保留', rules: changedRules }, loaded());
    assert.equal((await restore(tied.revision)).status, 409);
    const low = await call(mixedPath, { ids: tests, setId: mixedSet.id, revision: (await currentPlan()).revision });
    await low.text();
    const lowPlan = await currentPlan();
    assert.equal(lowPlan.runs![0].correct, 2);
    assert.equal(lowPlan.best?.correct, 3);
    assert.equal(lowPlan.best?.current, false);
    assert.equal(local.bestVersion(mixedSet.id, loaded(), { ...gained, mode: 'gemini' }), undefined);
    assert.equal(local.bestVersion(mixedSet.id, target, gained), undefined);
    assert.equal(local.bestVersion(set.id, loaded(), gained), undefined);
    assert.ok((await restore(lowPlan.revision)).ok);
    assert.deepEqual(loaded().rules, winningRules);
    assert.equal(loaded().name, '改名保留');
    const restoredPlan = await currentPlan();
    assert.ok(restoredPlan.best?.current && restoredPlan.best.canUndo);
    assert.deepEqual(restoredPlan.runs, lowPlan.runs);
    assert.ok((await restore(restoredPlan.revision, true)).ok);
    assert.deepEqual(loaded().rules, changedRules);
    assert.equal((await restore((await currentPlan()).revision, true)).status, 409);
    local.saveScheme({ ...loaded(), rules: [] }, loaded());
    const disabled = await currentPlan();
    assert.ok(disabled.blocked);
    assert.ok((await restore(disabled.revision)).ok);
    assert.deepEqual(loaded().rules, winningRules);
    local.saveScheme({ ...loaded(), rules: mixed.rules }, loaded());
    assert.equal((await currentPlan()).best?.canUndo, false);
    const other = await call(mixedPath + '/sets', { ids: [additions[2]], name: '新留出材料',
      revision: (await readPlan(mixedPath + '?pool=1')).revision });
    assert.equal(other.status, 201);
    assert.equal((await restore((await currentPlan()).revision)).status, 409);
    assert.deepEqual(loaded().rules, mixed.rules);
    console.log('26. Comparing immutable template versions and restoring a selected snapshot...');
    const versionsPath = mixedPath.replace('backtests/', 'schemes/') + '/versions';
    const versions = local.listVersions(mixed.id);
    assert.deepEqual(await (await call(versionsPath)).json(), versions);
    const byNumber = (n: number) => local.versionDetail(mixed.id, n)!;
    assert.deepEqual(byNumber(1).template, mixed);
    assert.equal(byNumber(1).scores[0].correct, 2);
    assert.equal(byNumber(2).scores[0].correct, 1);
    assert.equal(byNumber(2).template.rules[0].examples.length, 3);
    assert.equal(byNumber(3).template.rules[0].examples.length, 2);
    assert.equal(byNumber(4).template.rules[0].examples.length, 1);
    assert.equal(byNumber(5).template.rules[0].examples.length, 0);
    assert.equal(byNumber(3).scores.length, 0);
    assert.equal(versions.filter(v => v.reason === '批量撤销负面示例').length, 2);
    for (const v of versions.filter(v => v.reason === '批量撤销负面示例')) {
      assert.equal(byNumber(v.number).scores[0].correct, 3);
    }
    assert.ok(versions.some(v => v.reason === '恢复最佳版本'));
    assert.ok(versions.some(v => v.reason === '撤销恢复'));
    const head = versions[0].number;
    const restoreHistory = (n: number, current: number) => call(versionsPath + '/' + n + '/restore', { head: current });
    assert.equal((await restoreHistory(2, head)).status, 409);
    assert.equal((await restoreHistory(9999, head)).status, 404);
    assert.equal((await restoreHistory(1, head - 1)).status, 409);
    assert.equal(local.versionHead(mixed.id), head);
    const editVersion = versions.find(v => byNumber(v.number).template.rules[0]?.instructions === '调整后')!;
    const oldDetail = byNumber(editVersion.number);
    assert.deepEqual(await (await call(versionsPath + '/' + editVersion.number)).json(), oldDetail);
    assert.ok((await restoreHistory(editVersion.number, head)).ok);
    assert.equal(local.versionHead(mixed.id), head + 1);
    assert.deepEqual(loaded().rules, oldDetail.template.rules);
    assert.equal(loaded().name, oldDetail.template.name);
    assert.equal(loaded().createdAt, mixed.createdAt);
    assert.deepEqual(byNumber(editVersion.number), oldDetail);
    assert.deepEqual(byNumber(head + 1).scores, []);
    assert.equal((await restoreHistory(1, head)).status, 409);
    assert.ok((await restoreHistory(1, head + 1)).ok);
    assert.deepEqual(loaded().rules, mixed.rules);
    assert.equal(loaded().name, mixed.name);
    assert.deepEqual(byNumber(2).scores.map(s => s.setId), [mixedSet.id]);
    console.log('27. Ranking a selection of stored versions on identical inputs and restoring a winner...');
    const rankPath = mixedPath + '/sets/' + mixedSet.id + '/versions';
    const previewVersions = async () => await (await call(rankPath)).json() as RankingPlan;
    const overlapPlan = await previewVersions();
    assert.ok(overlapPlan.blocked[2]);
    const rank = (plan: RankingPlan, numbers: number[]) => call(rankPath, { revision: plan.revision, numbers });
    assert.equal((await rank(overlapPlan, [1, 2])).status, 400);
    local.deleteHoldout((await other.json() as { id: string }).id);
    const ready = await previewVersions();
    assert.equal((await rank(overlapPlan, [1, 2])).status, 409);
    const missingQuestion = versions.find(v => !byNumber(v.number).template.rules.length)!;
    assert.ok(ready.blocked[missingQuestion.number]);
    for (const selection of [[1], [1, 1], [1, missingQuestion.number], [1, 9999]]) {
      assert.equal((await rank(ready, selection)).status, 400);
    }
    local.saveSettings({ adapterMode: 'gemini', geminiApiKey: '' });
    assert.equal((await rank(ready, [1, 2])).status, 409);
    assert.equal((await rank(await previewVersions(), [1, 2])).status, 400);
    local.saveSettings({ adapterMode: 'mock' });
    const priorRuns = local.holdoutRuns(mixedSet.id);
    const unselected = byNumber(3);
    const ranked = await rank(ready, [head + 2, 2, 6, 1]);
    assert.equal(ranked.status, 200);
    const messages = (await ranked.text()).trim().split('\n').map(line => JSON.parse(line) as RankingEvent);
    assert.equal(messages.length, 13);
    const final = messages.at(-1)!;
    assert.ok('ranking' in final);
    assert.deepEqual(final.ranking.rows.map(r => [r.number, r.correct, r.rank]),
      [[6, 3, 1], [1, 2, 2], [head + 2, 2, 2], [2, 1, 4]]);
    assert.deepEqual((await previewVersions()).last, final.ranking);
    assert.equal(byNumber(head + 2).scores[0].correct, 2);
    assert.deepEqual(byNumber(3), unselected);
    assert.deepEqual(local.holdoutRuns(mixedSet.id), priorRuns);
    assert.equal(local.versionHead(mixed.id), head + 2);
    assert.ok((await restoreHistory(final.ranking.rows[0].number, head + 2)).ok);
    assert.deepEqual(loaded().rules, byNumber(6).template.rules);
    assert.equal((await rank(ready, [1, 2])).status, 409);
    console.log('28. Comparing multiple holdouts, isolating rankings and restoring the overall winner...');
    const extraRow = await review('Archived warehouse inventory totals.', '否', loaded());
    const extraResponse = await call(mixedPath + '/sets', {
      name: '补充验证', ids: [extraRow.results[0].id], revision: (await readPlan(mixedPath + '?pool=1')).revision,
    });
    assert.equal(extraResponse.status, 201);
    const extraSet = await extraResponse.json() as { id: string };
    const combined = (ids: string[]) => mixedPath + '/sets/' + ids.join(',') + '/versions';
    const group = [mixedSet.id, extraSet.id];
    const pathMulti = combined(group);
    const multiPlan = await (await call(pathMulti)).json() as RankingPlan;
    assert.deepEqual(multiPlan.sets.map(s => s.size).sort(), [1, 3]);
    assert.equal(multiPlan.last, undefined);
    assert.equal((await call(combined([mixedSet.id, mixedSet.id]))).status, 400);
    assert.equal((await call(combined([mixedSet.id, 'unknown']))).status, 404);
    const numbers = [1, 2, 6];
    assert.equal((await call(pathMulti, { revision: (await previewVersions()).revision, numbers })).status, 409);
    const multiResponse = await call(pathMulti, { revision: multiPlan.revision, numbers });
    const multiEvents = (await multiResponse.text()).trim().split('\n').map(line => JSON.parse(line) as RankingEvent);
    assert.equal(multiEvents.length, 13);
    const last = multiEvents.at(-1)!;
    assert.ok('ranking' in last);
    const rows = last.ranking.rows;
    assert.deepEqual(rows.map(r => [r.number, r.correct, r.rank]), [[6, 4, 1], [1, 3, 2], [2, 2, 3]]);
    assert.deepEqual(rows[1].bySet, { [mixedSet.id]: 2, [extraSet.id]: 1 });
    assert.equal(rows[1].minimum, 2 / 3);
    assert.ok(Math.abs(rows[1].spread! - 1 / 3) < 1e-10);
    assert.equal(rows[0].spread, 0);
    console.log('29. Finding recurring, new and corrected errors without rerunning the model...');
    const mistakes = last.ranking.mistakes!;
    assert.equal(mistakes.length, 3);
    assert.ok(mistakes.every(m => m.setId === mixedSet.id && m.wrong[6] === undefined));
    const mistake = (i: number) => mistakes.find(m => m.id === tests[i])!;
    assert.equal(mistake(0).preview, cases[0]);
    assert.equal(mistake(0).expected, '否');
    assert.deepEqual(mistake(0).wrong, { 2: '是' });
    assert.equal(mistakeKind(mistake(0), 1, 2), '新增错误');
    assert.equal(mistakeKind(mistake(0), 2, 1), '已纠正错误');
    assert.equal(mistakeKind(mistake(0), 1, 6), '其他版本出错');
    assert.equal(mistakeKind(mistake(2), 1, 2), '已纠正错误');
    const recurring = final.ranking.mistakes!.find(m => m.id === tests[2])!;
    assert.equal(mistakeKind(recurring, 1, head + 2), '共同错误');
    assert.deepEqual(recurring.wrong, { 1: '否', [head + 2]: '否' });
    assert.deepEqual((await (await call(combined([...group].reverse()))).json() as RankingPlan).last, last.ranking);
    assert.deepEqual((await previewVersions()).last, final.ranking);
    assert.ok((await restoreHistory(rows[0].number, head + 3)).ok);
    assert.deepEqual(loaded().rules, byNumber(6).template.rules);
    console.log('30. Reviewing recurring mistakes, confirming criteria and rerunning both versions...');
    const multiPreview = async () => await (await call(pathMulti)).json() as RankingPlan;
    assert.equal((await multiPreview()).suggestions.length, 0);
    assert.ok((await restoreHistory(2, head + 4)).ok);
    const sourceVersion = head + 5;
    const initialRules = loaded().rules;
    const baselineRun = await call(pathMulti, { revision: (await multiPreview()).revision, numbers: [2, sourceVersion] });
    await baselineRun.text();
    const proposal = await multiPreview();
    assert.equal(proposal.suggestions.length, 1);
    const suggestion = proposal.suggestions[0];
    assert.equal(suggestion.count, 2);
    assert.equal(suggestion.original, initialRules[0].instructions);
    assert.notEqual(suggestion.instructions, suggestion.original);
    assert.ok(cases.every(text => !suggestion.instructions.includes(text)));
    const proposed = { key: suggestion.key, instructions: suggestion.instructions + ' 请核实事实。', threshold: 1 };
    const approval = { confirmed: true, rankingAt: proposal.last!.at, changes: [proposed] };
    const approve = (data: unknown) => call(pathMulti, { revision: proposal.revision, approval: data });
    assert.equal((await approve({ ...approval, confirmed: false })).status, 400);
    assert.equal((await approve({ ...approval, rankingAt: 'stale' })).status, 409);
    for (const changes of [[], [proposed, proposed], [{ ...proposed, threshold: 2 }],
      [{ ...proposed, key: 'unknown' }], [{ key: suggestion.key, instructions: suggestion.original }]]) {
      assert.equal((await approve({ ...approval, changes })).status, 400);
    }
    assert.equal(local.versionHead(mixed.id), sourceVersion);
    const optimized = await approve(approval);
    const criteriaEvents = (await optimized.text()).trim().split('\n').map(line => JSON.parse(line) as RankingEvent);
    assert.deepEqual(criteriaEvents[0], { savedVersion: sourceVersion + 1 });
    assert.equal(criteriaEvents.length, 10);
    const resultPlan = await multiPreview();
    assert.equal(resultPlan.last?.optimizedFrom, sourceVersion);
    assert.deepEqual(resultPlan.last?.rows.map(r => [r.number, r.correct]), [[sourceVersion + 1, 3], [sourceVersion, 2]]);
    assert.deepEqual(byNumber(sourceVersion).template.rules, initialRules);
    const publish = (number: number, confirmed = true) => call(versionsPath + '/' + number + '/publish', { confirmed });
    assert.deepEqual(loaded().rules, initialRules);
    assert.equal(resultPlan.active, sourceVersion);
    assert.equal((await publish(sourceVersion + 1)).status, 409);
    assert.equal((await restoreHistory(sourceVersion + 1, sourceVersion + 1)).status, 409);
    assert.deepEqual(byNumber(sourceVersion + 1).template.rules, initialRules.map((rule, i) => i ? rule :
      { ...rule, instructions: proposed.instructions, noulThreshold: 1 }));
    assert.equal((await approve(approval)).status, 409);
    assert.equal(resultPlan.last?.validation, undefined);
    console.log('31. Keeping final validation separate from optimization, ranking and training...');
    const freshRow = await review('distant glacier peaks', '是', loaded());
    const freshId = freshRow.results[0].id;
    const poolPlan = await readPlan(mixedPath + '?pool=1');
    const reserve = (ids: string[]) => call(mixedPath + '/sets', {
      purpose: 'validation', ids, name: '最终验收', revision: poolPlan.revision,
    });
    assert.equal((await reserve([tests[0]])).status, 400);
    const reservedValidation = await reserve([freshId]);
    assert.equal(reservedValidation.status, 201);
    const validationId = (await reservedValidation.json() as { id: string }).id;
    const validationPath = mixedPath + '/sets/' + validationId + '/validation';
    assert.equal((await call(mixedPath + '?set=' + validationId)).status, 403);
    assert.equal((await call(mixedPath, { setId: validationId })).status, 403);
    assert.equal((await call(combined([mixedSet.id, validationId]))).status, 404);
    assert.equal((await call(pathMulti, { numbers: [1, 2], revision: resultPlan.revision })).status, 409);
    assert.ok(!(await readPlan(mixedPath + '?pool=1')).samples.some(s => s.id === freshId));
    assert.ok((await restoreHistory(1, sourceVersion + 1)).ok);
    const validationBase = sourceVersion + 2;
    const plainPlan = await multiPreview();
    assert.equal(plainPlan.validation.size, 1);
    const plainRun = await call(pathMulti, { numbers: [1, validationBase], revision: plainPlan.revision });
    assert.equal((await plainRun.text()).trim().split('\n').length, 9);
    assert.deepEqual(await (await call(validationPath)).json(), []);
    const trial = await multiPreview();
    assert.ok(!JSON.stringify(trial).includes('distant glacier'));
    for (const minimum of [-1, 101, '80', null]) {
      assert.equal((await call(pathMulti, { revision: trial.revision, approval: {
        confirmed: true, rankingAt: trial.last!.at, minimum, changes: [proposed],
      } })).status, 400);
    }
    const accepted = await call(pathMulti, { revision: trial.revision, approval: {
      confirmed: true, rankingAt: trial.last!.at, changes: [{ key: trial.suggestions[0].key,
        instructions: trial.suggestions[0].instructions, threshold: 0 }],
    } });
    const acceptedText = await accepted.text();
    assert.equal(acceptedText.trim().split('\n').length, 12);
    assert.ok(!acceptedText.includes(freshId));
    const validated = await multiPreview();
    const check = validated.last!.validation![0];
    assert.deepEqual([check.base, check.size, check.before, check.after], [validationBase, 1, 0, 1]);
    assert.deepEqual(validated.last!.rows.map(r => r.correct), [3, 1]);
    assert.deepEqual(await (await call(validationPath)).json(), [check]);
    assert.equal(local.holdoutRuns(validationId).length, 0);
    assert.ok(!JSON.stringify(validated).includes('distant glacier'));
    console.log('32. Gating daily and batch use on independent validation and explicit publication...');
    const firstCandidate = validationBase + 1;
    assert.equal(validated.active, validationBase);
    assert.equal(validated.minimum, 90);
    const dailyInput = (n: number) => call('quick', { template: byNumber(n).template, text: 'status question', mode: 'mock' });
    const batchInput = (n: number) => call('workspaces/' + batch.id + '/apply-scheme', byNumber(n).template);
    assert.equal((await dailyInput(firstCandidate)).status, 409);
    assert.equal((await batchInput(firstCandidate)).status, 409);
    assert.equal((await publish(firstCandidate, false)).status, 409);
    local.saveSettings({ adapterMode: 'gemini' });
    assert.equal((await publish(firstCandidate)).status, 409);
    local.saveSettings({ adapterMode: 'mock' });
    const another = await review('indigo textile design', '否', loaded());
    const newValidation = await call(mixedPath + '/sets', { purpose: 'validation', ids: [another.results[0].id],
      name: '额外验收', revision: (await readPlan(mixedPath + '?pool=1')).revision });
    assert.equal(newValidation.status, 201);
    const secondValidationId = (await newValidation.json() as { id: string }).id;
    assert.equal((await publish(firstCandidate)).status, 409);
    const attemptRelease = async (minimum: number) => {
      const latest = await multiPreview();
      await (await call(pathMulti, { numbers: [1, validationBase], revision: latest.revision })).text();
      const refreshed = await multiPreview();
      const response = await call(pathMulti, { revision: refreshed.revision, approval: {
        confirmed: true, rankingAt: refreshed.last!.at, minimum, changes: [{ key: trial.suggestions[0].key,
          instructions: trial.suggestions[0].instructions + ' Revision ' + minimum, threshold: 0 }],
      } });
      assert.equal(response.status, 200);
      await response.text();
      return multiPreview();
    };
    const missed = await attemptRelease(50.01);
    assert.equal(missed.active, validationBase);
    assert.equal(missed.last!.optimizedTo, validationBase + 2);
    assert.equal((await publish(missed.head)).status, 409);
    assert.equal((await restoreHistory(firstCandidate, missed.head)).status, 409);
    const passed = await attemptRelease(50);
    assert.equal(passed.active, validationBase);
    assert.equal(passed.minimum, 50);
    assert.equal(passed.last!.validation!.length, 2);
    assert.deepEqual(loaded().rules, byNumber(validationBase).template.rules);
    assert.equal((await publish(missed.head)).status, 409);
    assert.equal((await publish(passed.head)).status, 200);
    assert.equal((await publish(passed.head)).status, 409);
    assert.equal((await multiPreview()).active, passed.head);
    assert.deepEqual(loaded().rules, byNumber(passed.head).template.rules);
    assert.ok((await dailyInput(passed.head)).ok);
    assert.ok((await batchInput(passed.head)).ok);
    local.deleteHoldout(secondValidationId);
    local.deleteHoldout(validationId);
    assert.equal((await multiPreview()).last?.validation, undefined);
    assert.deepEqual(local.validationScores(mixed.id, validationId), []);
    local.deleteHoldout(extraSet.id);
    assert.equal(local.lastRanking(mixed.id, group.sort().join(','), ready.mode, ready.model), undefined);
    assert.deepEqual((await previewVersions()).last, final.ranking);
    local.deleteHoldout(mixedSet.id);
    assert.equal(local.lastRanking(mixed.id, mixedSet.id, ready.mode, ready.model), undefined);
    assert.equal(local.bestVersion(mixedSet.id, mixed, gained), undefined);
    assert.equal(byNumber(2).scores.length, 0);
    console.log('33. Monitoring real reviews by deployed version and rolling back past candidates...');
    const monitor = async () => (await (await call('template-stats')).json() as TemplateStats)[mixed.id].monitor!;
    const baseline = await monitor();
    assert.equal(baseline.versions[0].number, passed.head);
    assert.equal(baseline.versions[1].number, validationBase);
    assert.equal(baseline.minimum, 90);
    assert.equal(baseline.warning, false);
    assert.equal(baseline.versions[0].actual.total, 0);
    const deployed = await (await dailyInput(passed.head)).json() as QuickRecord;
    assert.equal(deployed.templateVersion, passed.head);
    const real = { ...deployed, mode: 'gemini' as const, results: deployed.results.map(r => ({ ...r, model: 'gemini-decision-2' })) };
    local.saveQuick(real);
    const revise = (verdict: string) => call('quick/' + real.id, { ruleId: real.results[0].ruleId, verdict }, 'PATCH');
    assert.equal((await monitor()).warning, false);
    await revise('否');
    await revise('否');
    const firstReviews = await monitor();
    assert.equal(firstReviews.minSamples, 10);
    assert.equal(firstReviews.warning, false);
    assert.deepEqual(firstReviews.trends.week.current, { correct: 0, reviewed: 1 });
    const setSamples = (minSamples: unknown) => call('schemes/' + mixed.id + '/warning', { minimum: 90, minSamples }, 'PUT');
    for (const invalid of [0, -1, 1.1, null, '2', Number.MAX_SAFE_INTEGER + 1]) {
      assert.equal((await setSamples(invalid)).status, 400);
    }
    assert.ok((await setSamples(1)).ok);
    assert.equal((await monitor()).warning, true);
    assert.equal((await monitor()).versions[0].quick.reviewed, 1);
    const liveRule = local.listRules(batch.id).find(r => r.templateSource?.id === mixed.id &&
      r.templateSource.version === passed.head)!;
    const monitorRow = { ...original, ruleId: liveRule.id, workspaceId: batch.id, itemId: batchItems[0].id,
      ruleVersion: liveRule.version, model: 'gemini-decision-2', isTrial: false };
    local.saveDecisionResults([monitorRow, { ...monitorRow, itemId: batchItems[1].id, isTrial: true }]);
    const manualCheck = { ...monitorRow, overrideVerdict: '', status: 'approved' as const, note: '' };
    local.saveHumanReview({ ...manualCheck, automatic: true });
    local.saveHumanReview({ ...manualCheck, itemId: batchItems[1].id });
    assert.equal((await monitor()).versions[0].batch.reviewed, 0);
    local.saveHumanReview(manualCheck);
    const combinedStats = await monitor();
    assert.deepEqual(combinedStats.versions[0].actual, { total: 2, reviewed: 2, correct: 1, invalid: 0 });
    assert.deepEqual(combinedStats.trends.hundred.current, { correct: 1, reviewed: 2 });
    assert.ok((await setSamples(3)).ok);
    assert.equal((await monitor()).warning, false);
    assert.ok((await setSamples(2)).ok);
    assert.equal((await monitor()).warning, true);
    const warn = (minimum: unknown) => call('schemes/' + mixed.id + '/warning', { minimum }, 'PUT');
    for (const value of [-1, 101, '90', null]) assert.equal((await warn(value)).status, 400);
    assert.ok((await warn(50)).ok);
    assert.equal((await monitor()).warning, false);
    assert.ok((await warn(50.01)).ok);
    assert.equal((await monitor()).warning, true);
    await revise('是');
    assert.equal((await monitor()).warning, false);
    await revise('否');
    const revertLive = (n: number) => call(versionsPath + '/' + n + '/restore', { head: passed.head, rollbackFrom: passed.head });
    assert.equal((await revertLive(1)).status, 409);
    assert.ok((await revertLive(validationBase)).ok);
    assert.equal((await revertLive(validationBase)).status, 409);
    assert.deepEqual(loaded().rules, byNumber(validationBase).template.rules);
    await revise('是');
    const reverted = await monitor();
    assert.equal(reverted.versions[0].number, passed.head + 1);
    assert.equal(reverted.versions[0].actual.reviewed, 0);
    assert.equal(reverted.versions[1].actual.correct, 2);
    assert.equal(reverted.minimum, 50.01);
    assert.equal(reverted.warning, false);
    assert.equal(reverted.minSamples, 2);
    assert.equal(reverted.trends.week.current.reviewed, 0);
    console.log('34. Checking dated reviews, prior periods, 100-review windows and sample gates...');
    const nowTrend = new Date(2026, 2, 15, 12);
    const offsets = [0, 6, 7, 13, 14, 29, 30, 59, 60];
    const dated = reviewTrends(offsets.map(days => ({
      time: new Date(2026, 2, 15 - days).getTime(), correct: days % 2 === 0,
    })), nowTrend);
    assert.deepEqual(dated.week.current, { correct: 2, reviewed: 2 });
    assert.deepEqual(dated.week.previous, { correct: 0, reviewed: 2 });
    assert.equal(dated.week.points.length, 7);
    assert.equal(dated.week.points[1].reviewed, 0);
    assert.deepEqual(dated.month.current, { correct: 3, reviewed: 6 });
    assert.deepEqual(dated.month.previous, { correct: 1, reviewed: 2 });
    assert.equal(dated.month.points.length, 30);
    assert.equal(dated.hundred.current.reviewed, 9);
    const ordered = reviewTrends(Array.from({ length: 205 }, (_, i) => ({
      time: nowTrend.getTime() - i * 1000, correct: i < 30 || i >= 120,
    })).reverse(), nowTrend);
    assert.deepEqual(ordered.hundred.current, { correct: 30, reviewed: 100 });
    assert.deepEqual(ordered.hundred.previous, { correct: 80, reviewed: 100 });
    assert.equal(ordered.hundred.points.length, 10);
    assert.equal(ordered.hundred.points[0].correct, 0);
    assert.equal(ordered.hundred.points[9].correct, 10);
    const undated = await (await dailyInput(reverted.head)).json() as QuickRecord;
    local.saveQuick({ ...undated, mode: 'gemini', reviews: { [undated.results[0].ruleId]: '是' } });
    const unknownTime = await monitor();
    assert.equal(unknownTime.versions[0].actual.reviewed, 1);
    assert.equal(unknownTime.undated, 1);
    assert.equal(unknownTime.trends.hundred.current.reviewed, 0);
    console.log('35. Alerting on a recent decline independently of cumulative accuracy...');
    const declineSettings = (points: unknown, minSamples: unknown) => call('schemes/' + mixed.id + '/warning',
      { minimum: 90, minSamples: 10, decline: { points, minSamples } }, 'PUT');
    assert.deepEqual(unknownTime.decline, { points: 10, minSamples: 100, warning: false });
    for (const [points, size] of [[0, 1], [101, 1], [10, 0], [10, 101], [10, 1.5], ['10', 10], [10, null]]) {
      assert.equal((await declineSettings(points, size)).status, 400);
    }
    assert.equal((await monitor()).minimum, 50.01);
    const stamp = Date.now() - 10000;
    const seedReviews = (start: number, end: number) => {
      for (let offset = start; offset < end; offset += 10) {
        const record: QuickRecord = { ...undated, mode: 'gemini', id: 'trend-' + offset, reviews: {}, reviewedAt: {},
          template: { ...undated.template, rules: [] }, results: [] };
        for (let i = offset; i < Math.min(end, offset + 10); i++) {
          const key = 'review-' + i;
          record.template.rules.push({ ...undated.template.rules[0], key });
          record.results.push({ ...undated.results[0], id: key, ruleId: key, noulProb: 1,
            verdictLabel: '是 (100%)', model: 'gemini-decision-2' });
          record.reviews[key] = i < 11 || i === 199 ? '否' : '是';
          record.reviewedAt![key] = new Date(stamp - i * 1000).toISOString();
        }
        local.saveQuick(record);
      }
    };
    const detailed = async () => (await (await call('template-stats?analysis=' + mixed.id)).json() as TemplateStats)[mixed.id].monitor!.analysis;
    seedReviews(0, 150);
    assert.equal(await detailed(), undefined);
    assert.equal((await monitor()).decline.warning, false);
    assert.ok((await declineSettings(11, 51)).ok);
    assert.equal((await monitor()).decline.warning, false);
    assert.ok((await declineSettings(11, 50)).ok);
    assert.deepEqual((await monitor()).decline, { points: 11, minSamples: 50, warning: true, drop: 11 });
    const partialAnalysis = (await detailed())!;
    assert.equal(partialAnalysis.materials[0].contribution, 11);
    assert.deepEqual(partialAnalysis.materials[0].previous, { errors: 0, reviewed: 50 });
    seedReviews(150, 200);
    assert.ok((await declineSettings(10, 100)).ok);
    const declined = await monitor();
    assert.equal(declined.warning, false);
    assert.deepEqual(declined.trends.hundred.previous, { correct: 99, reviewed: 100 });
    assert.deepEqual(declined.trends.hundred.current, { correct: 89, reviewed: 100 });
    assert.deepEqual(declined.decline, { points: 10, minSamples: 100, warning: true, drop: 10 });
    assert.ok((await declineSettings(10.01, 100)).ok);
    assert.equal((await monitor()).decline.warning, false);
    assert.ok((await declineSettings(10, 100)).ok);
    await warn(100);
    assert.equal((await monitor()).warning, true);
    assert.equal((await monitor()).decline.warning, true);
    assert.ok((await call('quick/trend-0', { ruleId: 'review-0', verdict: '是' }, 'PATCH')).ok);
    const recovered = await monitor();
    assert.equal(recovered.decline.warning, false);
    assert.equal(recovered.decline.drop, 9);
    assert.equal(recovered.warning, true);
    console.log('36. Explaining changes in error share by question, material and confusion pair...');
    assert.equal(recovered.analysis, undefined);
    const analysis = (await detailed())!;
    assert.equal(analysis.recentErrors, 10);
    assert.equal(analysis.mistakes.length, 11);
    for (const groups of [analysis.questions, analysis.materials, analysis.directions]) {
      assert.equal(groups.reduce((sum, g) => sum + g.contribution, 0), 9);
      assert.ok(groups[0].advice.length);
    }
    const sampleRow = (id: string, key: string, expected: string, predicted: string, image = false) => ({
      key, mode: 'gemini' as const, raw: expected, reviewedAt: new Date(stamp).toISOString(),
      quick: { ...real, id, text: '无需回复 13812345678', hasImage: image },
      rule: { ...liveRule, key, name: key, noulThreshold: 0.5 },
      result: { ...original, itemId: id, noulProb: predicted === '是' ? 1 : 0, verdictLabel: predicted },
    });
    const falsePositive = sampleRow('a', '跟进', '否', '是', true);
    const good = sampleRow('b', '跟进', '否', '否', true);
    const missedReply = sampleRow('c', '回复', '是', '否');
    const batchMistake = { ...missedReply, quick: undefined, result: { ...missedReply.result, itemId: batchItems[0].id } };
    const clean = sampleRow('d', '回复', '是', '是');
    const causes = analyzeDecline(local, [falsePositive, good, falsePositive, good, batchMistake, clean],
      [falsePositive, good, missedReply, clean, clean, clean]);
    assert.equal(causes.questions[0].label, '跟进');
    assert.equal(causes.questions[0].contribution, 100 / 6);
    assert.ok(causes.questions[0].advice[0].includes('错误率未升高'));
    assert.ok(causes.questions[0].advice.some(line => line.includes('否定词')));
    assert.equal(causes.materials.find(m => m.label.startsWith('批量'))!.current.errors, 1);
    assert.equal(causes.materials.find(m => m.label === '快速判断 · 图文')!.current.reviewed, 4);
    assert.equal(causes.directions[0].label, '跟进 · 是 → 否');
    assert.equal(causes.directions[0].current.reviewed, 4);
    assert.equal(causes.mistakes[0].expected, '否');
    assert.ok(!JSON.stringify(causes).includes('13812345678'));
    assert.equal(analyzeDecline(local, [good], [clean]).mistakes.length, 0);
    console.log('37. Repairing a decline from reviewed work with independent release checks...');
    const repairPath = mixedPath + '/repair';
    assert.equal((await call(repairPath)).status, 400);
    const addRepairSet = async (purpose: string, text: string) => {
      const row = await review(text, '否', loaded());
      const created = await call(mixedPath + '/sets', {
        name: purpose, purpose, ids: [row.results[0].id], revision: (await readPlan(mixedPath + '?pool=1')).revision,
      });
      assert.equal(created.status, 201);
    };
    await addRepairSet('test', 'repair test unique');
    assert.equal((await call(repairPath)).status, 409);
    await addRepairSet('validation', 'repair validation unique');
    for (let i = 0; i < 200; i += 10) {
      const row = local.getQuick('trend-' + i)!;
      row.template.rules = row.template.rules.map(() => loaded().rules[0]);
      row.text = i === 0 ? 'repair validation unique' : '无需回复，请归档 ' + i;
      row.results = row.results.map(r => ({ ...r, itemId: row.id }));
      local.saveQuick(row);
    }
    const previewRepair = async () => {
      const response = await call(repairPath);
      assert.equal(response.status, 200);
      return await response.json() as RankingPlan;
    };
    const draft = await previewRepair();
    assert.equal(draft.repair?.excluded, 10);
    assert.equal(draft.active, reverted.head);
    assert.equal(draft.head, draft.active);
    assert.equal(draft.suggestions.length, 1);
    assert.ok(draft.suggestions[0].instructions.includes('否定词'));
    assert.ok(draft.suggestions[0].instructions.includes('例外条件'));
    assert.equal(draft.suggestions[0].count, 1);
    assert.ok(!JSON.stringify(draft).includes('repair validation unique'));
    assert.equal((await call(repairPath, { revision: draft.revision })).status, 400);
    const repair = (plan: RankingPlan, threshold: number, confirmed = true) => call(repairPath, {
      revision: plan.revision, approval: { confirmed, minimum: 100, changes: [{
        key: plan.suggestions[0].key, instructions: plan.suggestions[0].instructions + ' 复核主体。', threshold,
      }] },
    });
    assert.equal((await repair(draft, 0, false)).status, 400);
    const changedReview = local.getQuick('trend-10')!;
    changedReview.text += ' 进度通知';
    local.saveQuick(changedReview);
    assert.equal((await repair(draft, 0)).status, 409);
    assert.equal(local.versionHead(mixed.id), draft.head);
    for (const threshold of [0, 1]) {
      const next = await previewRepair();
      const response = await repair(next, threshold);
      assert.equal(response.status, 200);
      const events = (await response.text()).trim().split('\n').map(line => JSON.parse(line));
      const ranking = events.at(-1).ranking;
      assert.equal(ranking.repair, true);
      assert.equal(ranking.optimizedFrom, draft.active);
      assert.equal(ranking.validation[0].after, threshold);
      assert.equal(events.filter(e => e.completed).length, 4);
      assert.equal((await monitor()).versions[0].number, draft.active);
      assert.equal((await publish(next.head + 1)).status, threshold ? 200 : 409);
    }
    assert.equal((await monitor()).versions[0].number, draft.head + 2);
    assert.ok(loaded().rules[0].instructions.includes('复核主体'));
    local.deleteScheme(mixed.id);
    assert.deepEqual(local.declineSettings(mixed.id), { points: 10, minSamples: 100 });
    assert.equal(local.listVersions(mixed.id).length, 0);
    assert.equal((await call(versionsPath)).status, 404);

    console.log('38. Enforcing paired overall and per-question release gates across validation sets...');
    const initialGate = local.saveScheme({ ...builtin, name: '防退步', rules: ['risk', 'reply', 'other'].map(key => ({
      ...builtin.rules[0], key, name: key, noulThreshold: 1,
      examples: key === 'reply' ? [{ id: 'personal-reply', polarity: 'positive', expected: '是', text: 'example of reply' }] : [],
    })) });
    const liveGate = local.saveScheme({ ...initialGate, name: '关键问题' }, initialGate);
    const gatePath = 'backtests/' + liveGate.id;
    const gateVersions = 'schemes/' + liveGate.id + '/versions';
    const gateSet = async (purpose: string, text: string, labels: string[]) => {
      const row = await (await call('quick', { template: liveGate, text, mode: 'mock' })).json() as QuickRecord;
      const ids: string[] = [];
      for (const [i, verdict] of labels.entries()) {
        if (!verdict) continue;
        ids.push(row.results[i].id);
        assert.ok((await call('quick/' + row.id, { ruleId: row.results[i].ruleId, verdict }, 'PATCH')).ok);
      }
      const response = await call(gatePath + '/sets', { purpose, ids, name: text,
        revision: (await readPlan(gatePath + '?pool=1')).revision });
      assert.equal(response.status, 201);
      return (await response.json() as { id: string }).id;
    };
    const idGate = await gateSet('test', 'gate discover', ['是', '是']);
    await gateSet('validation', 'gate validation alpha', ['否', '是']);
    await gateSet('validation', 'gate validation beta', ['', '是']);
    const pathGate = gatePath + '/sets/' + idGate + '/versions';
    const gatePlan = async () => await (await call(pathGate)).json() as RankingPlan;
    const rerank = async () => {
      await (await call(pathGate, { numbers: [1, 2], revision: (await gatePlan()).revision })).text();
      return gatePlan();
    };
    const createGate = (plan: RankingPlan, keys: string[], critical: unknown, threshold = 0) => call(pathGate, {
      revision: plan.revision, approval: { confirmed: true, minimum: 0, critical, rankingAt: plan.last!.at,
        changes: keys.map(key => ({ key, threshold, instructions: '必须核实' })) },
    });
    const gatePublish = (number: number) => call(gateVersions + '/' + number + '/publish', { confirmed: true });
    const gateDraft = await rerank();
    assert.deepEqual(gateDraft.questions.map(q => q.size), [1, 2, 0]);
    const protect = { key: 'risk', minimum: 0 };
    for (const critical of [null, {}, [protect, protect], [{ key: 'other', minimum: 90 }],
      [{ key: 'missing', minimum: 90 }], ...['50', -1, 101, null].map(minimum => [{ key: 'risk', minimum }])]) {
      assert.equal((await createGate(gateDraft, ['risk'], critical)).status, 400);
    }
    assert.equal(local.versionHead(liveGate.id), 2);
    const verifyGate = async (plan: RankingPlan, keys: string[], critical: unknown, expected: number, reason: string, threshold = 0) => {
      const response = await createGate(plan, keys, critical, threshold);
      assert.equal(response.status, 200);
      await response.text();
      const number = plan.head + 1;
      const score = local.versionReview(liveGate.id, number)!;
      assert.deepEqual([score.before, score.correct, score.size], [1, expected, 3]);
      assert.equal(local.publishCandidate(liveGate.id, number), false);
      const rejected = await gatePublish(number);
      assert.equal(rejected.status, 409);
      assert.ok((await rejected.text()).includes(reason));
      assert.deepEqual(local.listSchemes().find(t => t.id === liveGate.id)!.rules, local.versionSnapshot(liveGate.id, 2)!.rules);
      return rerank();
    };
    const noDrop = await verifyGate(gateDraft, ['risk'], [], 0, '综合准确率低于正式版');
    const higher = await verifyGate(noDrop, ['risk', 'reply'], [protect], 2, '「risk」低于正式版');
    assert.equal(higher.questions[0].minimum, 0);
    const same = await verifyGate(higher, ['risk', 'reply'], undefined, 2, '「risk」低于正式版');
    const finalGate = await verifyGate(same, ['reply'], [{ key: 'reply', minimum: 0.01 }], 1, '「reply」未达到', 1);
    console.log('39. Requiring independent material counts for each critical question...');
    assert.deepEqual(finalGate.questions.map(q => q.samples), [1, 2, 0]);
    for (const minSamples of [0, -1, 1.5, null, '3', Number.MAX_SAFE_INTEGER + 1]) {
      assert.equal((await createGate(finalGate, ['reply'], [{ ...protect, minSamples }])).status, 400);
    }
    const emptyGate = await createGate(finalGate, ['reply'], [{ key: 'other', minimum: 0, minSamples: 8 }]);
    assert.equal(emptyGate.status, 400);
    assert.ok((await emptyGate.text()).includes('还需补充 8 条'));
    const shortGate = await verifyGate(finalGate, ['reply'], [
      { key: 'risk', minimum: 100, minSamples: 2, samples: 999 },
      { key: 'reply', minimum: 100, minSamples: 5 },
    ], 3, '「risk」还需补充 1 条独立验证材料');
    const shortReview = local.versionReview(liveGate.id, shortGate.head)!;
    assert.equal(shortReview.correct, shortReview.size);
    assert.deepEqual(shortReview.critical?.map(q => [q.samples, q.minSamples]), [[1, 2], [2, 5]]);
    assert.deepEqual(shortGate.questions.map(q => q.minSamples), [2, 5, undefined]);
    const inherited = await verifyGate(shortGate, ['reply'], undefined, 3, '「reply」还需补充 3 条独立验证材料');
    await gateSet('validation', 'gate validation gamma', ['否']);
    assert.equal((await createGate(inherited, ['reply'], undefined)).status, 409);
    assert.equal((await gatePublish(inherited.head)).status, 409);
    const enough = await rerank();
    assert.deepEqual(enough.questions.map(q => q.samples), [2, 2, 0]);
    const success = await createGate(enough, ['reply'], [
      { key: 'risk', minimum: 100 }, { key: 'reply', minimum: 100, minSamples: 2 },
    ]);
    await success.text();
    assert.deepEqual(local.versionReview(liveGate.id, enough.head + 1)!.critical?.map(q => [q.before, q.after, q.size, q.minSamples]),
      [[2, 2, 2, 2], [0, 2, 2, 2]]);
    console.log('40. Recommending unused validation materials and revalidating the same candidate...');
    assert.equal((await (await call(gateVersions)).json() as Array<{ review: { blocked?: string } }>)[0].review.blocked, undefined);
    const more = await rerank();
    const shortAgain = await createGate(more, ['reply'], [
      { key: 'risk', minimum: 100, minSamples: 3 }, { key: 'reply', minimum: 100, minSamples: 4 },
    ]);
    await shortAgain.text();
    const supplementURL = gatePath + '/supplement';
    const recommend = async () => (await (await call(supplementURL)).json()) as SupplementPlan;
    const supplement = (plan: SupplementPlan, confirmed = true) => call(supplementURL, { confirmed, revision: plan.revision });
    const addReviews = async (text: string, includeRisk = false) => {
      const q = await (await call('quick', { template: liveGate, text, mode: 'mock' })).json() as QuickRecord;
      for (const i of includeRisk ? [0, 1] : [1]) {
        assert.ok((await call('quick/' + q.id, { ruleId: q.results[i].ruleId, verdict: i ? '是' : '否' }, 'PATCH')).ok);
      }
    };
    const deletedSet = await gateSet('test', 'previously reserved', ['', '是']);
    local.deleteHoldout(deletedSet);
    const usedTemplate = local.saveScheme({ ...builtin, rules: [{ ...builtin.rules[0],
      examples: [{ id: 'former', polarity: 'positive', text: 'formerly trained' }] }] });
    local.deleteScheme(usedTemplate.id);
    await addReviews('previous free run');
    const freeRun = await readPlan(gatePath);
    const previousSample = freeRun.samples.find(s => s.preview === 'previous free run')!;
    const priorResponse = await call(gatePath, { revision: freeRun.revision, ids: [previousSample.id] });
    assert.ok(priorResponse.ok);
    await priorResponse.text();
    await addReviews('formerly trained');
    assert.equal((await recommend()).size, 0);
    console.log('41. Tracking distinct eligible reviews per critical question before and after revalidation...');
    const accumulation = async () => {
      const data = await (await call('template-stats')).json() as TemplateStats;
      return data[liveGate.id].monitor!.validationProgress;
    };
    const countsForGaps = async () => (await accumulation())!.questions.map(q => [q.key, q.missing, q.available]);
    assert.deepEqual(await countsForGaps(), [['risk', 1, 0], ['reply', 2, 0]]);
    console.log('42. Prioritizing pending reviews across validation gaps...');
    const pendingQuick = async (text: string, template = liveGate) =>
      (await (await call('quick', { template, mode: 'mock', text })).json()) as QuickRecord;
    const joint = await pendingQuick('new joint 13812345678');
    await pendingQuick('one remaining', { ...liveGate, rules: [liveGate.rules[1]] });
    const priorityURL = gatePath + '/priority';
    const queue = async (item = '') => (await (await call(priorityURL + '?item=' + item)).json()) as PriorityReview;
    const answer = (record: NonNullable<PriorityReview['selected']>, id: string, value: string) =>
      call(priorityURL, { item: record.id, revision: record.revision, choices: [{ id, value }] });
    const pendingPlan = await queue();
    assert.deepEqual(pendingPlan.list.map(r => r.coverage), [2, 1]);
    assert.deepEqual((await accumulation())!.priority, { count: 2, coverage: 2 });
    assert.ok(!JSON.stringify(pendingPlan).includes('13812345678'));
    console.log('43. Planning daily validation reviews and tracking distinct completed materials...');
    const todayPlan = async () => (await (await call('template-stats?daily=1')).json() as { daily: DailyReviews }).daily;
    const setDaily = (limit: number) => call('daily-reviews', { limit }, 'PUT');
    const initialDay = await todayPlan();
    assert.equal(initialDay.limit, 10);
    assert.equal(initialDay.completed, 0);
    assert.deepEqual(initialDay.tasks.map(t => t.results.length), [2, 1]);
    assert.deepEqual(initialDay.forecast.map(q => [q.needed, q.added]), [[1, 1], [2, 2]]);
    assert.ok(!JSON.stringify(initialDay).includes('joint'));
    for (const bad of [0, -1, 1.5]) assert.equal((await setDaily(bad)).status, 400);
    assert.ok((await setDaily(1)).ok);
    const singleTask = await todayPlan();
    assert.deepEqual(singleTask.tasks.map(t => t.item), [joint.id]);
    assert.deepEqual(singleTask.forecast.map(q => q.added), [1, 1]);
    const firstPending = pendingPlan.selected!;
    assert.equal(firstPending.id, joint.id);
    assert.equal((await answer(firstPending, 'other', '是')).status, 400);
    const pendingReply = firstPending.questions.find(q => q.name === 'reply')!;
    assert.ok((await answer(firstPending, pendingReply.id, '是')).ok);
    assert.equal((await answer(firstPending, pendingReply.id, '否')).status, 409);
    assert.deepEqual(await countsForGaps(), [['risk', 1, 0], ['reply', 2, 1]]);
    const partialDay = await todayPlan();
    assert.equal(partialDay.completed, 0);
    assert.equal(partialDay.contributions[0].quick, initialDay.contributions[0].quick + 1);
    assert.equal(partialDay.contributions[0].daily, 0);
    assert.equal(partialDay.tasks[0].item, joint.id);
    assert.equal(partialDay.tasks[0].results.length, 1);
    assert.deepEqual(await todayPlan(), partialDay);
    const remainingRisk = (await queue(joint.id)).selected!;
    assert.deepEqual(remainingRisk.questions.map(q => q.name), ['risk']);
    assert.ok((await answer(remainingRisk, remainingRisk.questions[0].id, '否')).ok);
    assert.equal((await todayPlan()).completed, 1);
    assert.deepEqual((await todayPlan()).tasks, []);
    assert.equal((await todayPlan()).contributions[0].quick, partialDay.contributions[0].quick);
    assert.ok((await setDaily(2)).ok);
    assert.equal((await todayPlan()).tasks.length, 1);
    await addReviews('NEW  JOINT 13812345678', true);
    const partialPlan = await recommend();
    assert.deepEqual(await countsForGaps(), [['risk', 1, 1], ['reply', 2, 1]]);
    assert.ok(!JSON.stringify(await accumulation()).includes('joint'));
    assert.deepEqual(partialPlan.gaps.map(g => [g.missing, g.added]), [[1, 1], [2, 1]]);
    assert.equal(partialPlan.materials.length, 1);
    assert.ok(!JSON.stringify(partialPlan).includes('13812345678'));
    assert.ok(!JSON.stringify(partialPlan).includes('expected'));
    const countSets = local.listHoldouts().length;
    assert.equal((await supplement(partialPlan, false)).status, 400);
    const reminderBatch = local.createWorkspace('验证材料积累', '');
    const [newBatchItem] = local.insertMaterialItems(reminderBatch.id, 'sample', [{
      ...tickets.items[0], title: 'new batch', fields: {}, primaryText: 'second fresh reply',
    }]);
    await call('workspaces/' + reminderBatch.id + '/apply-scheme', liveGate);
    testRunner.startBatch(reminderBatch.id, 'force');
    await testRunner.waitForIdle();
    const replyRule = local.listRules(reminderBatch.id).find(r => r.templateSource?.key === 'reply')!;
    const checkReply = { itemId: newBatchItem.id, ruleId: replyRule.id, status: 'overridden' as const, overrideVerdict: '是' };
    local.saveHumanReview({ ...checkReply, workspaceId: reminderBatch.id, note: '', automatic: true });
    assert.deepEqual(await countsForGaps(), [['risk', 1, 1], ['reply', 2, 1]]);
    const batchDay = await todayPlan();
    assert.equal(batchDay.completed, 1);
    assert.equal(batchDay.contributions[0].batch, initialDay.contributions[0].batch);
    assert.equal(batchDay.contributions[0].daily, 1);
    assert.deepEqual(batchDay.tasks.map(t => t.item), [newBatchItem.id]);
    const pendingBatch = (await queue(newBatchItem.id)).selected!;
    assert.deepEqual(pendingBatch.questions.map(q => q.name), ['reply']);
    assert.ok((await answer(pendingBatch, pendingBatch.questions[0].id, '是')).ok);
    assert.deepEqual((await queue()).list, []);
    assert.equal((await todayPlan()).completed, 2);
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    const nextDay = dailyReviews(local, {}, [], tomorrow);
    assert.equal(nextDay.completed, 0);
    assert.equal(nextDay.limit, 2);
    assert.notEqual(nextDay.date, initialDay.date);
    assert.ok((await setDaily(10)).ok);
    const dailyStats = (await (await call('template-stats')).json() as TemplateStats)[liveGate.id];
    const secondDailyStats = structuredClone(dailyStats);
    secondDailyStats.monitor!.validationProgress = { questions: [{ key: 'risk', name: 'risk', missing: 15, available: 0 }] };
    dailyStats.monitor!.validationProgress = { questions: [
      { key: 'risk', name: 'risk', missing: 1, available: 0 }, { key: 'reply', name: 'reply', missing: 2, available: 0 },
    ] };
    const many = dailyReviews(local, { first: dailyStats, second: secondDailyStats }, Array.from({ length: 15 }, (_, i) => ({
      templateId: i < 2 ? 'first' : 'second', target: 1, item: 'task' + i, createdAt: new Date(i).toISOString(),
      questions: (i < 2 ? ['risk', 'reply'] : ['risk']).map(key => ({ key, id: key + i })),
    })), tomorrow);
    assert.equal(many.tasks.length, 10);
    assert.deepEqual(many.tasks.slice(0, 2).map(t => t.item), ['task1', 'task14']);
    assert.deepEqual(many.forecast.map(q => q.added), [1, 1, 9]);
    assert.deepEqual(await countsForGaps(), [['risk', 1, 1], ['reply', 2, 2]]);
    const saveReply = () => call('workspaces/' + reminderBatch.id + '/reviews', checkReply);
    assert.ok((await saveReply()).ok);
    assert.ok((await saveReply()).ok);
    assert.deepEqual(await countsForGaps(), [['risk', 1, 1], ['reply', 2, 2]]);
    assert.ok((await recommend()).materials.some(m => m.source === 'batch'));
    await addReviews('third fresh reply');
    assert.deepEqual(await countsForGaps(), [['risk', 1, 1], ['reply', 2, 3]]);
    local.saveSettings({ adapterMode: 'gemini' });
    assert.ok((await accumulation())!.blocked?.includes('引擎'));
    local.saveSettings({ adapterMode: 'mock' });
    assert.equal((await accumulation())!.blocked, undefined);
    assert.equal((await supplement(partialPlan)).status, 409);
    assert.equal(local.listHoldouts().length, countSets);
    const filled = await recommend();
    assert.equal(filled.materials.length, 2);
    assert.equal(filled.total, 7);
    const activityBefore = (await todayPlan()).contributions;
    assert.equal(activityBefore[0].batch, initialDay.contributions[0].batch + 1);
    assert.equal(activityBefore[0].daily, 2);
    assert.equal(activityBefore[0].samples, 0);
    const supplementEvents = (await (await supplement(filled)).text()).trim().split('\n').map(line => JSON.parse(line));
    assert.equal(supplementEvents.length, 15);
    assert.deepEqual(supplementEvents.at(-1), { validated: true });
    assert.equal(local.listHoldouts().length, countSets + 1);
    assert.equal(local.listHoldouts()[0].purpose, 'validation');
    assert.equal(local.versionHead(liveGate.id), filled.target);
    const acceptedReview = local.versionReview(liveGate.id, filled.target)!;
    assert.deepEqual(acceptedReview.critical?.map(q => [q.samples, q.before, q.after]), [[3, 3, 3], [4, 0, 4]]);
    assert.equal(acceptedReview.published, undefined);
    assert.equal(await accumulation(), undefined);
    assert.equal((await supplement(filled)).status, 409);
    console.log('44. Counting actual review contributions in local 7- and 30-day windows...');
    const activityAfter = (await todayPlan()).contributions;
    assert.deepEqual(activityAfter.map(c => [c.days, c.samples, c.closed, c.passed, c.simulated]),
      [[7, 3, 2, 1, 1], [30, 3, 2, 1, 1]]);
    assert.equal((await gatePublish(filled.target)).status, 200);
    assert.deepEqual((await todayPlan()).contributions, activityAfter);

    const activityPath = dbPath + '.activity';
    const activityDb = new WorkbenchDB(activityPath);
    await activityDb.init();
    const anchor = new Date(2025, 2, 14, 15);
    const midnightAgo = (days: number) => new Date(2025, 2, 14 - days).getTime();
    const reviewId = joint.results[0].ruleId;
    const recordAt = (id: string, time: number) => activityDb.saveQuick({ ...joint, id,
      reviews: { [reviewId]: '否' }, reviewedAt: { [reviewId]: new Date(time).toISOString() } });
    recordAt('start7', midnightAgo(6));
    recordAt('start7', midnightAgo(6) + 1);
    recordAt('prior7', midnightAgo(6) - 1);
    recordAt('start30', midnightAgo(29));
    recordAt('prior30', midnightAgo(29) - 1);
    recordAt('future', anchor.getTime() + 1);
    activityDb.saveQuick({ ...joint, id: 'no-date', reviews: { [reviewId]: '否' }, reviewedAt: undefined });
    activityDb.flush();
    const reopened = new WorkbenchDB(activityPath);
    await reopened.init();
    assert.deepEqual(reopened.reviewContributions(anchor).map(c => [c.days, c.quick]), [[7, 1], [30, 3]]);
    reopened.flush();

    console.log('45. Checking input format/size limits, subtitle decoding, and server guards...');
    // 85 KB .ass subtitle must be accepted in Quick mode even with empty or generic MIME type
    assert.deepEqual(classifyQuickFile({ name: 'episode01.ass', type: '', size: 85 * 1024 }), { kind: 'text' });
    assert.deepEqual(
      classifyQuickFile({ name: 'episode01.ass', type: 'application/octet-stream', size: 85 * 1024 }),
      { kind: 'text' },
    );
    assert.deepEqual(classifyQuickFile({ name: 'clip.srt', type: '', size: QUICK_MAX_TEXT_BYTES }), { kind: 'text' });
    const overText = classifyQuickFile({ name: 'huge.ass', type: '', size: QUICK_MAX_TEXT_BYTES + 1 });
    assert.equal(overText.kind, 'error');
    assert.equal(overText.reason, 'text_too_large');

    // Unknown extension plain text falls back to content sniffing (including truncated multi-byte UTF-8 boundary)
    assert.deepEqual(classifyQuickFile({ name: 'notes.custom', type: '', size: 120 }), { kind: 'needs_sniff' });
    const utf8Multi = Buffer.from('字幕测试文本'.repeat(100), 'utf8');
    const truncatedSample = utf8Multi.subarray(0, 10); // cuts mid-character (10 % 3 !== 0)
    assert.deepEqual(
      classifyQuickFile({ name: 'notes.custom', type: '', size: utf8Multi.length }, truncatedSample),
      { kind: 'text' },
    );
    const binSample = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
    const fakeBin = classifyQuickFile({ name: 'mystery.dat', type: '', size: 128 }, binSample);
    assert.equal(fakeBin.kind, 'error');
    assert.equal(fakeBin.reason, 'unsupported_format');

    // Quick image MIME normalization and size boundary
    assert.deepEqual(
      classifyQuickFile({ name: 'shot.jpg', type: '', size: QUICK_MAX_IMAGE_BYTES }),
      { kind: 'image', mimeType: 'image/jpeg' },
    );
    assert.deepEqual(
      classifyQuickFile({ name: 'shot.jpg', type: 'image/jpg', size: 1024 }),
      { kind: 'image', mimeType: 'image/jpeg' },
    );
    const overImg = classifyQuickFile({ name: 'big.webp', type: 'image/webp', size: QUICK_MAX_IMAGE_BYTES + 1 });
    assert.equal(overImg.kind, 'error');
    assert.equal(overImg.reason, 'image_too_large');
    const pdfQuick = classifyQuickFile({ name: 'doc.pdf', type: 'application/pdf', size: 1024 });
    assert.equal(pdfQuick.kind, 'error');
    assert.equal(pdfQuick.reason, 'unsupported_format');

    // Windows Excel .csv MIME quirk & .ods batch support
    assert.equal(resolveBatchMediaKind('tickets.csv', 'application/vnd.ms-excel'), null);
    assert.equal(resolveEffectiveMimeType('tickets.csv', 'application/vnd.ms-excel', true), 'text/csv');
    assert.equal(resolveBatchMediaKind('sheet.ods', ''), 'excel');
    assert.equal(resolveEffectiveMimeType('sheet.ods', '', false), 'application/vnd.oasis.opendocument.spreadsheet');

    // Server /api/quick accepts 85 KB .ass text and rejects > 1 MB text
    const assText = `[Script Info]\nTitle: Demo\n[Events]\nDialogue: 0,0:00:01.00,0:00:03.00,Default,,0,0,0,,Hello\\N你好`;
    const ass85kb = `${assText}\n${'Dialogue: 0,0:00:04.00,0:00:05.00,Default,,0,0,0,,Line\n'.repeat(1550)}`;
    assert.ok(Buffer.byteLength(ass85kb, 'utf8') > 80 * 1024 && Buffer.byteLength(ass85kb, 'utf8') < 100 * 1024);
    const okQuickAss = await call('quick', { template, mode: 'mock', text: ass85kb });
    assert.equal(okQuickAss.status, 201);
    const overQuick = await call('quick', { template, mode: 'mock', text: 'a'.repeat(QUICK_MAX_TEXT_BYTES + 1) });
    assert.equal(overQuick.status, 400);
    assert.match(((await overQuick.json()) as { error: string }).error, /1 MB/);

    console.log('46. Checking question key collision, XLSX long-cell/duplicate-column export, settings/rule/URL guards...');
    // Duplicate long keys must not infinite-loop in compileQuestions
    const longKey = 'a'.repeat(62);
    const collidingRules = [0, 1, 2].map((i) => ({
      id: `r_col_${i}`,
      workspaceId: batch.id,
      key: longKey,
      name: '同名规则',
      questionType: 'noul' as const,
      instructions: `规则 ${i}`,
      examples: [],
      enabled: true,
      version: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }));
    const compiledCol = compileQuestions(collidingRules);
    assert.equal(Object.keys(compiledCol.questions).length, 3);
    assert.ok(Object.keys(compiledCol.questions).every((k) => k.length <= 64));

    // XLSX export must safely truncate >32767-char cells and keep duplicate-named rule columns distinct
    const longItem = {
      id: 'it_long',
      workspaceId: batch.id,
      rawSourceId: 'raw_long',
      sourceKind: 'file' as const,
      sourcePath: 'long.ass',
      mimeType: 'text/plain',
      title: '长文档',
      primaryText: '长'.repeat(40000),
      fields: {},
      attachments: [],
      contentHash: 'h_long',
      itemOrder: 1,
      status: 'done' as const,
      lastError: '',
      createdAt: new Date().toISOString(),
    };
    const xlsxBuf = exportAsXlsx({
      items: [longItem],
      rules: collidingRules.slice(0, 2),
      results: [
        {
          id: 'res_long',
          workspaceId: batch.id,
          itemId: longItem.id,
          ruleId: collidingRules[0].id,
          ruleVersion: 1,
          questionType: 'noul',
          noulProb: 0.9,
          confidence: 0.9,
          verdictLabel: '是 (90%)',
          model: 'mock',
          inputTokens: 10,
          isTrial: false,
          createdAt: new Date().toISOString(),
        },
      ],
      reviews: [
        {
          id: 'rev_long',
          workspaceId: batch.id,
          itemId: longItem.id,
          ruleId: collidingRules[0].id,
          overrideVerdict: '改'.repeat(40000),
          status: 'overridden',
          note: '',
          updatedAt: new Date().toISOString(),
        },
      ],
    });
    const parsedXlsx = XLSX.read(xlsxBuf, { type: 'buffer' });
    const detailRows = XLSX.utils.sheet_to_json<Record<string, string>>(parsedXlsx.Sheets['处理结果明细']);
    assert.ok(detailRows[0]['正文内容'].length <= 32767);
    assert.ok('同名规则（最终结论）' in detailRows[0]);
    assert.ok('同名规则 #2（最终结论）' in detailRows[0]);
    const summaryRows = XLSX.utils.sheet_to_json<Record<string, string>>(parsedXlsx.Sheets['规则结论统计']);
    assert.ok(summaryRows[0]['结论项'].length <= 32767);
    assert.ok(summaryRows.some((r) => r['规则名称'] === '同名规则 #2'));
    const duplicateBundle = {
      items: [longItem], results: [], reviews: [],
      rules: ['A', 'A', 'A #2'].map((name, index) => ({
        ...collidingRules[index], name, key: ['A', 'A', 'A_2'][index],
      })),
    };
    assert.deepEqual(Object.keys(JSON.parse(exportAsJson(duplicateBundle)).items[0].decisions), ['A', 'A_3', 'A_2']);
    const duplicateBook = XLSX.read(exportAsXlsx(duplicateBundle), { type: 'buffer' });
    const [headers] = XLSX.utils.sheet_to_json<string[]>(duplicateBook.Sheets['处理结果明细'], { header: 1 });
    assert.equal(new Set(headers).size, 20);
    assert.ok(exportAsCsv(duplicateBundle).includes('A #3（最终结论）'));

    // Batch media allowlist rejects unsupported image MIME types (BMP/HEIC/TIFF/SVG)
    for (const [fname, mime] of [
      ['a.bmp', 'image/bmp'],
      ['b.heic', 'image/heic'],
      ['c.tiff', 'image/tiff'],
      ['d.svg', 'image/svg+xml'],
    ]) {
      assert.equal(resolveBatchMediaKind(fname, mime), null);
    }
    assert.equal(resolveBatchMediaKind('ok.webp', 'image/webp'), 'image');

    // POST /api/workspaces/:id/export handles filtered itemIds in body and RFC 5987 UTF-8 filename
    const postExport = await call(`workspaces/${batch.id}/export`, { format: 'json', itemIds: [] });
    assert.equal(postExport.status, 200);
    assert.match(postExport.headers.get('content-disposition') || '', /filename\*=UTF-8''/);
    assert.equal(((await postExport.json()) as { count: number }).count, 0);
    const multilingualName = 'مراجعة カタカナ';
    const multilingualWs = await (await call('workspaces', { name: multilingualName })).json() as { id: string, name: string };
    assert.equal(multilingualWs.name, multilingualName);
    const localizedExport = await call(`workspaces/${multilingualWs.id}/export`, { format: 'csv', locale: 'zh-TW' });
    assert.equal(localizedExport.status, 200);
    const header = localizedExport.headers.get('content-disposition') || '';
    assert.ok(header.includes('filename="rubric-desk.csv"'));
    assert.equal(decodeURIComponent(header.split("filename*=UTF-8''")[1]), multilingualName + '.csv');
    assert.ok((await localizedExport.text()).includes('條目ID,標題,來源路徑,狀態,正文內容'));


    // Settings numeric sanitization prevents 0/NaN from corrupting persisted quotas
    const beforeSettings = await (await call('settings')).json() as { rpm: number; rpd: number; concurrency: number; lowConfidenceThreshold: number };
    const afterBadSettings = await (await call('settings', {
      rpm: 0,
      tpm: 10,
      rpd: -5,
      concurrency: 99,
      lowConfidenceThreshold: 2,
    }, 'PUT')).json() as { rpm: number; tpm: number; rpd: number; concurrency: number; lowConfidenceThreshold: number };
    assert.equal(afterBadSettings.rpm, beforeSettings.rpm);
    assert.equal(afterBadSettings.rpd, beforeSettings.rpd);
    assert.equal(afterBadSettings.concurrency, 6);
    assert.equal(afterBadSettings.lowConfidenceThreshold, beforeSettings.lowConfidenceThreshold);

    // Server rule validation rejects invalid choice/noul rules (including string/array choiceCriteria) & POST /api/schemes
    const badChoiceRule = await call(`workspaces/${batch.id}/rules`, {
      key: 'bad_choice',
      name: '单选项分类',
      questionType: 'choice',
      instructions: '分类',
      choiceCriteria: { only_one: '只有一个' },
      examples: [],
      enabled: true,
    });
    assert.equal(badChoiceRule.status, 400);
    const stringChoiceRule = await call(`workspaces/${batch.id}/rules`, {
      key: 'str_choice',
      name: '字符串分类',
      questionType: 'choice',
      instructions: '分类',
      choiceCriteria: 'ab',
      examples: [],
      enabled: true,
    });
    assert.equal(stringChoiceRule.status, 400);
    const badThresholdRule = await call(`workspaces/${batch.id}/rules`, {
      key: 'bad_thresh',
      name: '非法阈值',
      questionType: 'noul',
      instructions: '判断是否',
      noulThreshold: 1.5,
      examples: [],
      enabled: true,
    });
    assert.equal(badThresholdRule.status, 400);
    assert.equal((await call('schemes', { name: '空模板', rules: [] })).status, 400);
    assert.equal(
      (await call('schemes', {
        name: '坏规则模板',
        rules: [{ key: 'bad', name: '坏分类', questionType: 'choice', instructions: '分类', choiceCriteria: 'xy', examples: [], enabled: true }],
      })).status,
      400,
    );

    // LocalDecisionAdapter rejects malformed URL with clear message
    await assert.rejects(
      () => new LocalDecisionAdapter({ endpoint: 'localhost:8080/v1/decisions' }).evaluate({
        model: 'local',
        input: 'hi',
        questions: { q: { type: 'noul', instructions: 'test' } },
      }),
      /http:\/\/ 或 https:\/\//,
    );
  } finally {
    server.close();
    local.flush();
  }

  // UTF-16 LE BOM .ass subtitle decoding & localScanner .ass/.ods scanning
  const assText = `[Script Info]\nTitle: Demo\n[Events]\nDialogue: 0,0:00:01.00,0:00:03.00,Default,,0,0,0,,Hello\\N你好`;
  const utf16LeAss = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(assText, 'utf16le')]);
  const decodedAss = decodeTextBuffer(utf16LeAss);
  assert.equal(decodedAss.isText, true);
  assert.equal(decodedAss.text, assText);
  assert.equal(decodeTextBuffer(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00])).isText, false);

  const scanDir = path.join(tmpDir, 'scan-limits');
  fs.mkdirSync(scanDir, { recursive: true });
  fs.writeFileSync(path.join(scanDir, 'utf16.ass'), utf16LeAss);
  const wbOds = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wbOds, XLSX.utils.json_to_sheet([{ id: '1', note: 'ODS row' }]), 'Sheet1');
  XLSX.writeFile(wbOds, path.join(scanDir, 'table.ods'), { bookType: 'ods' });
  const scannedLimits = scanLocalPath(scanDir);
  assert.equal(scannedLimits.files.length, 2);
  const scannedAss = scannedLimits.files.find((f) => f.name === 'utf16.ass')!;
  assert.ok(scannedAss.content.includes('Dialogue: 0,0:00:01.00'));
  const scannedOds = scannedLimits.files.find((f) => f.name === 'table.ods')!;
  const extractedOds = await preprocessRawFiles([scannedOds]);
  assert.ok(extractedOds[0].content.includes('ODS row'));

  // Pasted .ass with >45 header lines must still be detected by subtitleParser
  const longHeaderAss = [
    '[Script Info]',
    ...Array.from({ length: 48 }, (_, i) => `; comment line ${i + 1}`),
    '[Events]',
    'Dialogue: 0,0:00:01.00,0:00:04.00,Default,,0,0,0,,Check this\\N检查这里',
  ].join('\n');
  const pastedAssPreview = previewParse(
    [{ name: '粘贴的原始内容.txt', mimeType: 'text/plain', content: longHeaderAss, kind: 'paste' }],
    'auto',
  );
  assert.equal(pastedAssPreview.detectedStructure, 'subtitle_entries');
  assert.equal(pastedAssPreview.totalItems, 1);

  // Direct file drop routing & Tauri HTML5 drag-drop configuration
  assert.deepEqual(
    routeSingleDroppedFile({ name: 'note.txt', type: 'text/plain', size: 1024 }),
    { target: 'quick', kind: 'text' },
  );
  assert.deepEqual(
    routeSingleDroppedFile({ name: 'episode.srt', type: 'text/plain', size: 24 * 1024 }),
    { target: 'batch', reason: 'structured_subtitle' },
  );
  assert.deepEqual(
    routeSingleDroppedFile({ name: 'clip.ass', type: '', size: 80 * 1024 }),
    { target: 'batch', reason: 'structured_subtitle' },
  );
  assert.deepEqual(
    routeSingleDroppedFile({ name: 'song.lrc', type: '', size: 4 * 1024 }),
    { target: 'batch', reason: 'structured_subtitle' },
  );
  assert.equal(
    routeSingleDroppedFile({ name: 'huge.srt', type: 'text/plain', size: BATCH_MAX_FILE_BYTES + 1 }).target,
    'error',
  );
  assert.deepEqual(
    routeSingleDroppedFile({ name: 'shot.png', type: 'image/png', size: 1024 * 200 }),
    { target: 'quick', kind: 'image', mimeType: 'image/png' },
  );

  // Monolingual subtitle parsing: wrapped English terms/numbers must NOT split into fake 原文/译文
  const monoZhSrt = [
    '1',
    '00:00:01,000 --> 00:00:03,000',
    '大家好，欢迎来到今天的分享。',
    '',
    '2',
    '00:00:03,500 --> 00:00:06,000',
    '我们今天重点介绍',
    'Gemini 2.5 Pro',
    '',
    '3',
    '00:00:06,500 --> 00:00:09,000',
    '整体速度提升了',
    '100%',
    '',
    '4',
    '00:00:09,500 --> 00:00:12,000',
    '最后一步直接点击',
    'OK',
    '5',
    '00:00:12,500 --> 00:00:15,000',
    '感谢观看，下期再见！',
  ].join('\n');
  const monoZhPreview = previewParse(
    [{ name: 'talk.zh.srt', mimeType: 'text/plain', content: monoZhSrt, kind: 'file' }],
    'auto',
  );
  assert.equal(monoZhPreview.detectedStructure, 'subtitle_entries');
  assert.match(monoZhPreview.structureLabel, /单语字幕/);
  assert.equal(monoZhPreview.totalItems, 5);
  assert.ok(monoZhPreview.items.every((it) => Boolean(it.fields['字幕文本']) && !it.fields['原文'] && !it.fields['译文']));
  assert.equal(monoZhPreview.items[1].fields['字幕文本'], '我们今天重点介绍 Gemini 2.5 Pro');
  assert.equal(monoZhPreview.items[2].fields['字幕文本'], '整体速度提升了 100%');

  const monoSubRecs = recommendActions(
    monoZhPreview.items.map((it, idx) => ({
      ...it,
      id: `mono_${idx}`,
      workspaceId: 'ws_mono',
      rawSourceId: 'raw_mono',
      contentHash: `hm_${idx}`,
      itemOrder: idx + 1,
      status: 'pending',
      lastError: '',
      createdAt: new Date().toISOString(),
    })),
    'subtitle_entries',
  );
  assert.equal(monoSubRecs[0].id, 'rec_monolingual_subtitle_qa');
  assert.ok(!monoSubRecs.some((r) => r.id === 'rec_subtitle_qa'));

  // Single-cue monolingual subtitle with numeric second line must stay monolingual
  const singleNumericCue = previewParse(
    [{ name: 'single.srt', mimeType: 'text/plain', content: '1\n00:00:01,000 --> 00:00:02,000\n今日增长\n100%', kind: 'file' }],
    'auto',
  );
  assert.equal(singleNumericCue.items[0].fields['字幕文本'], '今日增长 100%');
  assert.equal(singleNumericCue.items[0].fields['原文'], undefined);

  // LRC subtitle parsing & ensuring [HH:MM] chat logs are not misclassified as LRC
  const lrcPreview = previewParse(
    [{ name: 'demo.lrc', mimeType: 'text/plain', content: '[ti:Demo]\n[00:01.20]第一句歌词\n[00:05.50]第二句歌词', kind: 'file' }],
    'auto',
  );
  assert.equal(lrcPreview.detectedStructure, 'subtitle_entries');
  assert.equal(lrcPreview.totalItems, 2);
  assert.equal(lrcPreview.items[0].fields['字幕文本'], '第一句歌词');

  const shortTimeChat = previewParse(
    [{ name: 'chat.txt', mimeType: 'text/plain', content: '[10:01] 小林: 今天发布\n[10:02] 小周: 收到', kind: 'paste' }],
    'auto',
  );
  assert.equal(shortTimeChat.detectedStructure, 'chat_log');
  assert.deepEqual(
    routeSingleDroppedFile({ name: 'report.pdf', type: 'application/pdf', size: 1024 * 500 }),
    { target: 'batch', reason: 'rich_media' },
  );
  assert.deepEqual(
    routeSingleDroppedFile({ name: 'sheet.xlsx', type: '', size: 1024 * 500 }),
    { target: 'batch', reason: 'rich_media' },
  );
  assert.deepEqual(
    routeSingleDroppedFile({ name: 'big.txt', type: 'text/plain', size: QUICK_MAX_TEXT_BYTES + 1024 }),
    { target: 'batch', reason: 'size_exceeds_quick' },
  );
  assert.deepEqual(
    routeSingleDroppedFile({ name: 'big.png', type: 'image/png', size: QUICK_MAX_IMAGE_BYTES + 1024 }),
    { target: 'batch', reason: 'size_exceeds_quick' },
  );
  assert.equal(
    routeSingleDroppedFile({ name: 'huge.pdf', type: 'application/pdf', size: BATCH_MAX_FILE_BYTES + 1 }).target,
    'error',
  );
  assert.equal(
    routeSingleDroppedFile({ name: 'archive.zip', type: 'application/zip', size: 1024 }).target,
    'error',
  );
  assert.equal(
    routeSingleDroppedFile({ name: 'README', type: '', size: 256 }).target,
    'needs_sniff',
  );
  assert.deepEqual(
    routeSingleDroppedFile({ name: 'README', type: '', size: 256 }, new TextEncoder().encode('hello world')),
    { target: 'quick', kind: 'text' },
  );
  assert.deepEqual(
    routeSingleDroppedFile(
      { name: 'BIGLOG', type: '', size: QUICK_MAX_TEXT_BYTES + 1024 },
      new TextEncoder().encode('log line\n'),
    ),
    { target: 'batch', reason: 'size_exceeds_quick' },
  );
  assert.equal(
    routeSingleDroppedFile({ name: 'BIN', type: '', size: 256 }, new Uint8Array([0x00, 0x01, 0x02])).target,
    'error',
  );
  const tauriConf = JSON.parse(
    fs.readFileSync(path.resolve('src-tauri/tauri.conf.json'), 'utf8'),
  ) as { app?: { windows?: Array<{ dragDropEnabled?: boolean }> } };
  assert.equal(tauriConf.app?.windows?.[0]?.dragDropEnabled, false);

  console.log('47. Checking ship-check round 1 security, parser, export, adapter, and runner guards...');
  {
    const scDbPath = path.join(tmpDir, 'shipcheck-r1.sqlite');
    const { app: scApp, db: scDb, runner: scRunner } = await createApp(scDbPath);
    const scServer = scApp.listen(0, '127.0.0.1');
    await once(scServer, 'listening');
    const scPort = (scServer.address() as { port: number }).port;
    const scBase = `http://127.0.0.1:${scPort}/api`;

    try {
      // 1) Cross-origin requests rejected with 403; loopback allowed
      const evilOrigin = await fetch(`${scBase}/local/scan-path`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
        body: JSON.stringify({ path: tmpDir }),
      });
      assert.equal(evilOrigin.status, 403);
      const crossSite = await fetch(`${scBase}/settings`, {
        headers: { 'Sec-Fetch-Site': 'cross-site' },
      });
      assert.equal(crossSite.status, 403);
      const localOrigin = await fetch(`${scBase}/health`, {
        headers: { Origin: `http://127.0.0.1:${scPort}` },
      });
      assert.equal(localOrigin.status, 200);
      const localeRoute = `${scBase}/preferences/locale`;
      assert.deepEqual(await (await fetch(localeRoute)).json(), { locale: null });
      const localeWrite = (locale: string) => fetch(localeRoute, { method: 'PUT',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ locale }) });
      assert.equal((await localeWrite('ar')).status, 200);
      assert.equal((await localeWrite('unknown')).status, 400);
      assert.deepEqual(await (await fetch(localeRoute)).json(), { locale: 'ar' });
      const reopened = new WorkbenchDB(scDbPath);
      await reopened.init();
      assert.equal(reopened.getLocalePreference(), 'ar');
      assert.equal((await localeWrite('system')).status, 200);
      assert.deepEqual(await (await fetch(localeRoute)).json(), { locale: 'system' });

      // Other loopback tabs are still distinct origins, even with same-site metadata.
      const otherPort = scPort === 65535 ? 65534 : scPort + 1;
      const otherOrigin = `http://127.0.0.1:${otherPort}`;
      for (const headers of [{ Origin: otherOrigin }, { 'Sec-Fetch-Site': 'same-site' },
        { Origin: otherOrigin, 'Sec-Fetch-Site': 'same-site' }]) {
        const denied = await fetch(`${scBase}/workspaces`, { headers });
        assert.equal(denied.status, 403);
        assert.equal(denied.headers.get('access-control-allow-origin'), null);
      }
      const deniedWrite = await fetch(`${scBase}/workspaces`, {
        method: 'POST', headers: { Origin: otherOrigin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'foreign tab must not create' }),
      });
      assert.equal(deniedWrite.status, 403);
      assert.ok(!scDb.listWorkspaces().some(w => w.name === 'foreign tab must not create'));
      assert.equal((await fetch(`${scBase}/health`)).status, 200);


      // 2) Quote-only local path rejected instead of scanning cwd
      assert.throws(() => scanLocalPath('""'), /有效/);
      const badQuoteScan = await fetch(`${scBase}/local/scan-path`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: '""' }),
      });
      assert.equal(badQuoteScan.status, 400);

      // 3) gemini mode with empty key must NOT fall back to mock
      const testEmptyGemini = await fetch(`${scBase}/settings/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ adapterMode: 'gemini', geminiApiKey: '' }),
      });
      assert.equal(testEmptyGemini.status, 400);

      // 4) Trial -> incremental batch promotes trial items to done & is_trial = 0
      const promoWs = scDb.createWorkspace('试运行晋升工作区');
      const promoRaw = scDb.saveRawSource({
        workspaceId: promoWs.id,
        kind: 'paste',
        name: 'promo.txt',
        relativePath: 'promo.txt',
        mimeType: 'text/plain',
        byteSize: 40,
        rawContent: '第一条反馈\n\n第二条反馈\n\n第三条反馈',
      });
      const promoItems = scDb.insertMaterialItems(
        promoWs.id,
        promoRaw.id,
        previewParse([{ name: 'promo.txt', content: '第一条反馈\n\n第二条反馈\n\n第三条反馈', kind: 'paste' }], 'auto').items,
      );
      scDb.createRule(promoWs.id, {
        key: 'urgent_check',
        name: '是否紧急',
        questionType: 'noul',
        instructions: '判断是否紧急',
        noulThreshold: 0.5,
        examples: [{ id: 'ex_pii', polarity: 'positive', text: '联系手机 13812345678 邮箱 secret@example.com' }],
        enabled: true,
      });
      await scRunner.runTrial(promoWs.id, undefined, 2);
      assert.equal(scDb.getWorkspace(promoWs.id)?.doneCount, 0);
      assert.equal(scRunner.startBatch(promoWs.id, 'incremental'), true);
      await scRunner.waitForIdle();
      assert.equal(scRunner.getSnapshot().skipped, 2);
      assert.equal(scRunner.getSnapshot().done, 1);
      assert.equal(scDb.getWorkspace(promoWs.id)?.doneCount, 3);
      assert.ok(scDb.listDecisionResults(promoWs.id).every((r) => r.isTrial === false));
      assert.equal(promoItems.length, 3);

      // 5) PII redaction applies to legacy positive/negative examples in batch/trial
      let capturedQuestionText = '';
      scDb.updateWorkspace(promoWs.id, {
        cloudConfig: { ...promoWs.cloudConfig, piiRedaction: { maskPhone: true, maskEmail: true, maskIdCard: true } },
      });
      await scRunner.evaluateSingleItem({
        workspaceId: promoWs.id,
        item: promoItems[0],
        rules: scDb.listRules(promoWs.id, true),
        cloudConfig: scDb.getWorkspace(promoWs.id)!.cloudConfig,
        settings: scDb.getSettings(),
        adapter: {
          id: 'spy-adapter',
          async evaluate(params) {
            capturedQuestionText = Object.values(params.questions).map((q) => q.instructions).join('\n');
            return {
              answers: { urgent_check: { type: 'noul', noul: 0.9, confidence: 0.9 } },
              inputTokens: 10,
              outputTokens: 0,
              model: 'spy',
            };
          },
          async testConnection() {
            return { ok: true, model: 'spy', latencyMs: 1, sampleNoul: 0.9, sampleConfidence: 0.9, inputTokens: 1, note: 'ok' };
          },
        },
        force: true,
        isTrial: true,
      });
      assert.ok(!capturedQuestionText.includes('13812345678'));
      assert.ok(!capturedQuestionText.includes('secret@example.com'));

      // 6) cloudConfig sanitization protects against non-numeric maxTextChars / non-array selectedFields
      const badCfgResp = await fetch(`${scBase}/workspaces/${promoWs.id}/cloud-config`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ includeTitle: true, includePrimaryText: true, selectedFields: 123, maxTextChars: 'abc' }),
      });
      assert.equal(badCfgResp.status, 200);
      const previewAfterBadCfg = await fetch(`${scBase}/workspaces/${promoWs.id}/payload-preview`);
      assert.equal(previewAfterBadCfg.status, 200);
      const previewJson = (await previewAfterBadCfg.json()) as { preview: { payloadText: string } };
      assert.ok(previewJson.preview.payloadText.includes('第一条反馈'));

      // 7) Server-side localPath ingest works without uploading base64 files
      const localIngestDir = path.join(tmpDir, 'local-ingest-check');
      fs.mkdirSync(localIngestDir, { recursive: true });
      fs.writeFileSync(path.join(localIngestDir, 'a.txt'), '本地直读内容A', 'utf8');
      const localIngestWs = scDb.createWorkspace('本地直读入库');
      const localIngestResp = await fetch(`${scBase}/workspaces/${localIngestWs.id}/ingest`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ localPath: localIngestDir, splitMode: 'auto' }),
      });
      assert.equal(localIngestResp.status, 201);
      assert.equal(scDb.listMaterialItems(localIngestWs.id).length, 1);

      // 8) Single JSON object with primitive/empty array property preserves the object
      const objWithTags = previewParse(
        [{ name: 'ticket.json', content: JSON.stringify({ id: 'T-1', title: 'Double charge', tags: ['billing', 'urgent'] }), kind: 'file' }],
        'auto',
      );
      assert.equal(objWithTags.totalItems, 1);
      assert.equal(objWithTags.items[0].fields.title, 'Double charge');
      const objWithEmptyTags = previewParse(
        [{ name: 'ticket2.json', content: JSON.stringify({ id: 'T-2', title: 'Refund', tags: [] }), kind: 'file' }],
        'auto',
      );
      assert.equal(objWithEmptyTags.totalItems, 1);
      assert.equal(objWithEmptyTags.items[0].fields.title, 'Refund');

      // 9) Manual splitMode works on PDF text & multi-file CSV
      const pdfSplit = previewParse(
        [{ name: 'doc.pdf', mimeType: 'application/pdf', content: '段落一内容\n\n段落二内容', base64Data: pdfBase64, kind: 'file' }],
        'paragraph',
      );
      assert.equal(pdfSplit.totalItems, 2);
      const multiCsvSplit = previewParse(
        [
          { name: 'a.csv', mimeType: 'text/csv', content: 'id,msg\n1,hello\n2,world', kind: 'file' },
          { name: 'b.csv', mimeType: 'text/csv', content: 'id,msg\n3,foo', kind: 'file' },
        ],
        'table_row',
      );
      assert.equal(multiCsvSplit.totalItems, 3);
      const archive = '甲'.repeat(2998) + '13812345678' + '😀'.repeat(20000) + '末段风险';
      const mixed = previewParse([
        { name: 'empty.txt', content: '' },
        { name: 'archive.txt', content: archive },
        { name: 'scan.pdf', mimeType: 'application/pdf', content: '-- 1 of 1 --', base64Data: pdfBase64 },
        { name: 'photo.png', mimeType: 'image/png', content: '', base64Data: 'YWJj' },
      ], 'long_text');
      const segments = mixed.items.slice(0, -2);
      assert.equal(segments.map(item => item.primaryText).join(''), archive);
      assert.ok(segments.every(item => item.primaryText.length <= 3000 && !/[\uD800-\uDBFF]$/.test(item.primaryText)));
      assert.ok(segments[1].primaryText.startsWith('13812345678'));
      assert.deepEqual(mixed.items.slice(-2).map(item => item.attachments[0].kind), ['pdf', 'image']);
      const linked = scDb.insertMaterialItems(promoWs.id, ['empty', 'archive', 'scan', 'photo'], mixed.items);
      assert.ok(linked.slice(0, -2).every(item => item.rawSourceId === 'archive'));
      assert.deepEqual(linked.slice(-2).map(item => item.rawSourceId), ['scan', 'photo']);

      // 10) CSV formula neutralization & duplicate rule header deduplication
      const csvOut = exportAsCsv({
        items: [{
          id: 'it1', workspaceId: promoWs.id, rawSourceId: 'r1', sourceKind: 'paste', sourcePath: 'p',
          mimeType: 'text/plain', title: '=HYPERLINK("http://evil.example","x")', primaryText: '+12345',
          fields: {}, attachments: [], contentHash: 'h', itemOrder: 1, status: 'done', lastError: '', createdAt: '',
        }],
        rules: [
          { id: 'r1', workspaceId: promoWs.id, key: 'k1', name: '同名规则', questionType: 'noul', instructions: 'a', examples: [], enabled: true, version: 1, createdAt: '', updatedAt: '' },
          { id: 'r2', workspaceId: promoWs.id, key: 'k2', name: '同名规则', questionType: 'noul', instructions: 'b', examples: [], enabled: true, version: 1, createdAt: '', updatedAt: '' },
        ],
        results: [],
        reviews: [],
      });
      assert.ok(csvOut.includes("'=HYPERLINK("));
      assert.ok(csvOut.includes("'+12345"));
      assert.ok(csvOut.includes('同名规则 #2（最终结论）'));

      // 11) LocalDecisionAdapter rejects null JSON and handles string numbers; ruleRefiner survives [null]
      const mockLocalSrv = http.createServer((req, res) => {
        if (req.url === '/null') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('null');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          model: 123,
          answers: { is_damaged: { type: 'noul', noul: '0.85', confidence: '0.9' } },
          usage: { total_input_tokens: 'not-a-number' },
        }));
      });
      mockLocalSrv.listen(0, '127.0.0.1');
      await once(mockLocalSrv, 'listening');
      const localPort = (mockLocalSrv.address() as { port: number }).port;
      try {
        await assert.rejects(
          () => new LocalDecisionAdapter({ endpoint: `http://127.0.0.1:${localPort}/null` }).evaluate({
            model: 'local-decision',
            input: 'hi',
            questions: { q: { type: 'noul', instructions: 'test' } },
          }),
          /answers/,
        );
        const testRes = await new LocalDecisionAdapter({ endpoint: `http://127.0.0.1:${localPort}/ok` }).testConnection('local-decision');
        assert.equal(testRes.ok, true);
        assert.equal(testRes.sampleNoul, 0.85);
        assert.equal(testRes.inputTokens, 0);
      } finally {
        mockLocalSrv.close();
      }
      assert.throws(() => parseProviderSettingsJson({ llmPresets: [null] }), /未在 JSON/);
    } finally {
      scDb.flush();
      scServer.close();
    }
  }

  console.log('48. Checking ship-check round 2 privacy opt-in, trial promotion, normalizeAnswer, and preview stripping...');
  {
    const r2DbPath = path.join(tmpDir, 'shipcheck-r2.sqlite');
    const { app: r2App, db: r2Db, runner: r2Runner } = await createApp(r2DbPath);
    const r2Server = r2App.listen(0, '127.0.0.1');
    await once(r2Server, 'listening');
    const r2Port = (r2Server.address() as { port: number }).port;
    const r2Base = `http://127.0.0.1:${r2Port}/api`;

    try {
      // 1) Default cloudConfig does NOT send binary attachments unless explicitly opted in
      const attWs = r2Db.createWorkspace('附件隐私默认');
      assert.equal(attWs.cloudConfig.includeAttachments, false);
      const attItem = {
        ...items[0],
        attachments: [{ kind: 'image' as const, name: 'photo.png', mimeType: 'image/png', size: 68, base64Data: tinyPngBase64 }],
      };
      const defaultBuilt = buildCloudPayload(attItem, { ...attWs.cloudConfig, includeAttachments: undefined });
      assert.equal(defaultBuilt.sentAttachments.length, 0);
      assert.equal(typeof defaultBuilt.input, 'string');
      const optedInBuilt = buildCloudPayload(attItem, { ...attWs.cloudConfig, includeAttachments: true });
      assert.equal(optedInBuilt.sentAttachments.length, 1);
      await assert.rejects(r2Runner.evaluateSingleItem({
        workspaceId: attWs.id, item: onlyImage, rules: createdRules, cloudConfig: attWs.cloudConfig,
        settings: r2Db.getSettings(), adapter: new LocalMockDecisionAdapter(), force: true, isTrial: true,
      }), /原始附件/);

      // 2) Failed item -> trial succeeds -> incremental batch promotes status to 'done' and clears lastError
      const raw2 = r2Db.saveRawSource({
        workspaceId: attWs.id,
        kind: 'paste',
        name: 'f.txt',
        relativePath: 'f.txt',
        mimeType: 'text/plain',
        byteSize: 12,
        rawContent: '失败恢复测试',
      });
      const [failItem] = r2Db.insertMaterialItems(attWs.id, raw2.id, [
        { sourceKind: 'paste', sourcePath: 'f.txt', mimeType: 'text/plain', title: 't1', primaryText: '失败恢复测试', fields: {}, attachments: [] },
      ]);
      r2Db.createRule(attWs.id, {
        key: 'chk',
        name: '检查',
        questionType: 'noul',
        instructions: '判断是否通过',
        noulThreshold: 0.5,
        examples: [],
        enabled: true,
      });
      r2Db.updateItemStatus(failItem.id, 'failed', 'previous error');
      await r2Runner.runTrial(attWs.id, [failItem.id], 1);
      assert.equal(r2Runner.startBatch(attWs.id, 'incremental'), true);
      await r2Runner.waitForIdle();
      assert.equal(r2Db.getMaterialItem(failItem.id)?.status, 'done');
      assert.equal(r2Db.getMaterialItem(failItem.id)?.lastError, '');
      assert.equal(r2Runner.startBatch(attWs.id, 'force'), true);
      await r2Runner.waitForIdle();
      assert.ok(r2Runner.getSnapshot().usage.rpdUsed >= 1);

      // 3) Missing answer from adapter throws error instead of silently marking done
      await assert.rejects(
        () => r2Runner.evaluateSingleItem({
          workspaceId: attWs.id,
          item: failItem,
          rules: r2Db.listRules(attWs.id, true),
          cloudConfig: r2Db.getWorkspace(attWs.id)!.cloudConfig,
          settings: r2Db.getSettings(),
          adapter: {
            id: 'empty-ans',
            async evaluate() {
              return { answers: {}, inputTokens: 5, outputTokens: 0, model: 'empty' };
            },
            async testConnection() {
              return { ok: true, model: 'empty', latencyMs: 1, sampleNoul: 0, sampleConfidence: 0, inputTokens: 0, note: 'ok' };
            },
          },
          force: true,
          isTrial: false,
        }),
        /缺少问题/,
      );

      // 4) normalizeAnswer handles stringified numeric fields cleanly
      const [chkRule] = r2Db.listRules(attWs.id, true);
      await r2Runner.evaluateSingleItem({
        workspaceId: attWs.id,
        item: failItem,
        rules: [chkRule],
        cloudConfig: r2Db.getWorkspace(attWs.id)!.cloudConfig,
        settings: r2Db.getSettings(),
        adapter: {
          id: 'str-num',
          async evaluate() {
            return {
              answers: { chk: { type: 'noul', noul: '0.82' as unknown as number, confidence: '0.91' as unknown as number } },
              inputTokens: 5,
              outputTokens: 0,
              model: 'str-num',
            };
          },
          async testConnection() {
            return { ok: true, model: 'str-num', latencyMs: 1, sampleNoul: 0.82, sampleConfidence: 0.91, inputTokens: 5, note: 'ok' };
          },
        },
        force: true,
        isTrial: false,
      });
      const strRes = r2Db.listDecisionResults(attWs.id).find((r) => r.itemId === failItem.id);
      assert.equal(strRes?.noulProb, 0.82);
      assert.equal(strRes?.confidence, 0.91);

      // 5) /api/local/scan-path strips base64Data from files and preview attachments
      const imgDir = path.join(tmpDir, 'scan-strip-check');
      fs.mkdirSync(imgDir, { recursive: true });
      fs.writeFileSync(path.join(imgDir, 'pic.png'), Buffer.from(tinyPngBase64, 'base64'));
      const scanResp = await fetch(`${r2Base}/local/scan-path`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: imgDir, splitMode: 'auto' }),
      });
      assert.equal(scanResp.status, 200);
      const scanBody = (await scanResp.json()) as {
        files: Array<{ base64Data?: string }>;
        preview: { items: Array<{ attachments: Array<{ base64Data?: string }> }> };
      };
      assert.equal(scanBody.files[0].base64Data, undefined);
      assert.equal(scanBody.preview.items[0].attachments[0].base64Data, undefined);
    } finally {
      r2Db.flush();
      r2Server.close();
    }
  }

  db.flush();
  fs.rmSync(tmpDir, { recursive: true, force: true });
  console.log('ALL SYNTHETIC ACCEPTANCE CHECKS PASSED!');
}

main().catch((err) => {
  console.error('Verification failed:', err);
  process.exit(1);
});
