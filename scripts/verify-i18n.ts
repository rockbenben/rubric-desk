import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as XLSX from 'xlsx';
import { formatMessage, isMessageKey, localizeKnown, messageCatalog, parsePreference, resolveLocale, localeCodes, localeDirection, languages, matchLocale, message, parts, knownMessage, renderMessage, UiMessageError, errorMessage, localRuleSummaryMessage, d2RuleSummaryMessage } from '../shared/i18n-core.js';
import { previewParse } from '../server/parsers/index.js';
import { synthesizeRulesFromGoal } from '../server/recommender/goalParser.js';
import { GOAL_EXAMPLES, parseCategoryLabels } from '../shared/goalExamples.js';
import { exportAsCsv, exportAsJson, exportAsMarkdown, exportAsXlsx, type ExportBundle } from '../server/exporters/index.js';
import { presets } from '../shared/quick.js';
import { answers } from '../shared/learning.js';

const catalog = messageCatalog();
const expectedLocales = ['en', 'zh-CN', 'zh-TW', 'ja', 'ko', 'es', 'pt-BR', 'fr', 'de', 'it', 'ru', 'ar', 'hi', 'id', 'th', 'tr', 'vi', 'bn'];
assert.deepEqual([...localeCodes].sort(), [...expectedLocales].sort(), 'All 18 configured interface locales must be enabled');
assert.deepEqual(languages.slice(1).map(language => language.value), localeCodes);
assert.equal(languages.find(language => language.value === 'bn')?.label, 'বাংলা');
for (const locale of localeCodes) assert.ok(Intl.DateTimeFormat.supportedLocalesOf([locale]).length === 1, `Missing date locale: ${locale}`);

const lineBreaks = (value: string) => (value.match(/\n/g) ?? []).length;
const placeholders = (value: string) => Array.from(value.matchAll(/\{(\d+)\}/g), match => match[1]).sort();
for (const locale of localeCodes) {
  const localized = messageCatalog(locale);
  assert.deepEqual(Object.keys(localized).sort(), Object.keys(catalog).sort(), `Locale keys differ: ${locale}`);
  let changed = 0;
  for (const [key, translation] of Object.entries(localized)) {
    assert.ok(translation.trim(), `Empty message ${locale}: ` + key);
    assert.deepEqual(placeholders(translation), placeholders(key), `Interpolation mismatch ${locale}: ` + key);
    assert.equal(lineBreaks(translation), lineBreaks(catalog[key as keyof typeof catalog]), `Newline mismatch ${locale}: ` + key);
    if (!['zh-CN', 'zh-TW', 'ja'].includes(locale)) {
      assert.ok(!/[\u3400-\u9fff]/.test(translation), `Untranslated CJK ${locale}: ` + key);
    }
    if (translation !== catalog[key as keyof typeof catalog]) changed++;
  }
  if (locale !== 'en') assert.ok(changed > Object.keys(catalog).length * 0.8, `Locale ${locale} looks like an English fallback`);
}
const sourceFiles = fs.readdirSync('src', { recursive: true })
  .map(String).filter(file => /\.(tsx|ts)$/.test(file));
const inlineKeys = new Set<string>();
for (const relative of sourceFiles) {
  const text = fs.readFileSync(path.join('src', relative), 'utf8');
  // Each generated static translation call is type-checked as a MessageKey.
  // This catches accidental raw Chinese text directly in JSX or common UI attributes.
  if (relative.endsWith('.tsx')) {
    assert.ok(!/>\s*[\u3400-\u9fff]/u.test(text), 'Unlocalized JSX text: ' + relative);
    assert.ok(!/(?:title|aria-label|placeholder|alt)="[^"\r\n]*[\u3400-\u9fff]/u.test(text),
      'Unlocalized JSX attribute: ' + relative);
  }
  for (const match of text.matchAll(/i18n\.(?:t|inline|message|source)\(("(?:\\.|[^"\\])*")/g)) {
    const key = JSON.parse(match[1]) as string;
    assert.ok(isMessageKey(key), 'Missing key: ' + key + ' in ' + relative);
    inlineKeys.add(key);
  }
}
assert.ok(inlineKeys.size > 1000, 'Expected comprehensive catalog usage');
for (const relative of sourceFiles.filter(file => file.endsWith('.tsx'))) {
  const source = fs.readFileSync(path.join('src', relative), 'utf8');
  assert.ok(!/\bset(?:Error|Message|Notice|Msg|ErrMsg|Feedback|StartupError|TestMsg|TrialInfo|ScanNote|DropNote|SkipNote|FeedbackMsg)\(\s*i18n\.t\(/.test(source), 'State stores rendered message: ' + relative);
}

assert.deepEqual(parseCategoryLabels(' إجراء، انتظار、保留， giữ nguyên, متابعة/إجراء\n '), ['إجراء', 'انتظار', '保留', 'giữ nguyên', 'متابعة']);
assert.equal(resolveLocale('system', 'zh-Hant-TW'), 'zh-TW');
assert.equal(resolveLocale('system', 'zh-HK'), 'zh-TW');
assert.equal(resolveLocale('system', 'zh-Hans-SG'), 'zh-CN');
assert.equal(resolveLocale('system', 'zh-Hans-TW'), 'zh-CN');
assert.equal(resolveLocale('system', ['zz-ZZ', 'zh_TW']), 'zh-TW');
assert.equal(matchLocale('zh_CN'), 'zh-CN');
assert.equal(parsePreference('zh_TW'), 'zh-TW');
assert.equal(localeDirection('ar'), 'rtl');
assert.equal(localeDirection('zh-TW'), 'ltr');
assert.equal(resolveLocale('system', 'en-US'), 'en');
assert.equal(resolveLocale('system', 'de-DE'), 'de');
assert.equal(resolveLocale('system', 'fr-CA'), 'fr');
assert.equal(resolveLocale('system', 'it-IT'), 'it');
assert.equal(resolveLocale('system', 'pt-PT'), 'pt-BR');
assert.equal(parsePreference('pt_BR'), 'pt-BR');
assert.equal(resolveLocale('system', 'fi-FI'), 'en');
assert.equal(resolveLocale('system', 'ru-RU'), 'ru');
assert.equal(resolveLocale('system', 'hi-IN'), 'hi');
assert.equal(resolveLocale('system', 'id-ID'), 'id');
assert.equal(resolveLocale('system', 'th-TH'), 'th');
assert.equal(resolveLocale('system', 'tr-TR'), 'tr');
assert.equal(resolveLocale('system', 'vi-VN'), 'vi');
assert.equal(resolveLocale('system', 'bn-BD'), 'bn');

assert.equal(resolveLocale('system', 'ko-KR'), 'ko');
assert.equal(resolveLocale('system', 'es-MX'), 'es');
assert.equal(resolveLocale('system', 'ja-JP'), 'ja');
assert.equal(resolveLocale('system', 'ar-EG'), 'ar');
assert.equal(parsePreference('ar-SA'), 'ar');
assert.equal(resolveLocale('en', 'zh-CN'), 'en');
assert.equal(parsePreference('invalid'), 'system');
assert.equal(parsePreference('zh-CN'), 'zh-CN');
assert.equal(formatMessage('en', '已从 {0} 导入 {1} 条规则', '原始文件.json', 2), 'Imported 2 rules from 原始文件.json');
assert.equal(formatMessage('zh-CN', '已从 {0} 导入 {1} 条规则', '原始文件.json', 2), '已从 原始文件.json 导入 2 条规则');
assert.equal(formatMessage('en', '本地路径不存在：{0}', '{1}'), 'Local path does not exist: {1}');
assert.equal(localizeKnown('en', '工作区不存在'), 'Workspace not found');
assert.equal(localizeKnown('zh-TW', '工作区不存在'), '工作區不存在');
assert.equal(formatMessage('zh-TW', '批量处理'), '批次處理');
assert.equal(localizeKnown('en', '本地路径不存在：D:\\合成\\文件.txt'), 'Local path does not exist: D:\\合成\\文件.txt');
assert.equal(localizeKnown('en', '用户自定义答案'), '用户自定义答案');
// The same stored error/notice must render in both directions without touching
// user values, even when they happen to equal a catalog message.
const fileError = message('该文本文件为空，请重新选择。');
assert.equal(renderMessage('en', fileError), 'This text file is empty. Choose another file.');
assert.equal(renderMessage('zh-CN', fileError), '该文本文件为空，请重新选择。');
assert.equal(renderMessage('en', fileError), 'This text file is empty. Choose another file.');
assert.equal(renderMessage('zh-TW', fileError), '此文字檔案為空，請重新選擇。');
const composite = parts(message('已保存到「'), '工作区不存在', message('」'));
assert.equal(renderMessage('en', composite), 'Saved to “工作区不存在”');
assert.equal(renderMessage('zh-CN', composite), '已保存到「工作区不存在」');
const backendFailure = new UiMessageError(message('读取文件失败：{0}', knownMessage('工作区不存在')));
assert.equal(renderMessage('en', errorMessage(backendFailure)), 'Failed to read file: Workspace not found');
assert.equal(renderMessage('zh-CN', errorMessage(backendFailure)), '读取文件失败：工作区不存在');
assert.equal(renderMessage('zh-CN', parts('This text file is empty. Choose another file.')), 'This text file is empty. Choose another file.');
const summaryNotice = localRuleSummaryMessage(['noul', 'choice', 'score'], { d2Unavailable: true, externalFailure: 'model said No results' });
assert.ok(renderMessage('en', summaryNotice).includes('3 rules (Yes/no decision + Classification + Scoring)'));
assert.ok(renderMessage('zh-CN', summaryNotice).includes('3 条规则（是非判断 + 单选分类 + 量表评分）'));
assert.ok(renderMessage('zh-CN', summaryNotice).includes('model said No results'));
const d2Notice = d2RuleSummaryMessage(['noul', 'choice', 'score'], 'feedback_ticket', '工作区不存在');
for (const locale of localeCodes) {
  const result = renderMessage(locale, d2Notice);
  assert.ok(result.includes('feedback_ticket') && result.includes('工作区不存在'), locale + ': metadata or diagnostic mutated');
  assert.ok(result.includes(formatMessage(locale, '是非判断')), locale + ': decision label not localized');
}

const preview = previewParse([{ name: 'test.txt', content: 'First material.\n\nSecond material.' }], 'auto');
assert.notEqual(localizeKnown('en', preview.structureLabel), preview.structureLabel);
for (const opt of preview.availableSplitModes) assert.notEqual(localizeKnown('en', opt.label), opt.label);
const goal = synthesizeRulesFromGoal('Find complaints, classify by type, and score urgency');
assert.deepEqual(goal.rules.map(rule => rule.questionType), ['noul', 'choice', 'score']);
assert.ok(goal.rules.every(rule => !/[\u3400-\u9fff]/.test(rule.instructions)));
assert.deepEqual(Object.keys(goal.rules[1].choiceCriteria ?? {}), ['primary_target', 'secondary_info', 'action_needed', 'other']);
assert.ok(synthesizeRulesFromGoal('筛出投诉并分类，再评分').rules[0].instructions.includes('筛出投诉'));
// Every localized built-in example must preserve the intended decision kinds,
// generated locale, original goal, and stable model choice IDs and score scale.
for (const locale of localeCodes) {
  for (const example of GOAL_EXAMPLES) {
    const input = formatMessage(locale, example.key);
    const draft = synthesizeRulesFromGoal(input);
    assert.deepEqual(draft.rules.map(rule => rule.questionType), [...example.types], locale + ': ' + input);
    for (const rule of draft.rules) {
      assert.ok(rule.instructions.includes(input), locale + ': original input changed');
      if (rule.questionType === 'noul') assert.equal(rule.name, formatMessage(locale, '是否符合目标条件'));
      if (rule.questionType === 'choice') {
        assert.equal(rule.name, formatMessage(locale, '自动归类'));
        assert.deepEqual(Object.keys(rule.choiceCriteria ?? {}), ['primary_target', 'secondary_info', 'action_needed', 'other']);
      }
      if (rule.questionType === 'score') {
        assert.equal(rule.name, formatMessage(locale, '综合程度评分'));
        assert.deepEqual(rule.scoreCriteria?.map(line => line.split(' - ')[0]), ['0', '1', '2', '3']);
      }
    }
  }
  const choices = formatMessage(locale, 'urgent: 紧急投诉或故障\nnormal: 常规咨询\nsuggestion: 体验建议');
  assert.deepEqual(choices.split('\n').map(line => line.split(':')[0]), ['urgent', 'normal', 'suggestion']);
  const scores = formatMessage(locale, '0 - 无关\n1 - 轻度相关\n2 - 较相关\n3 - 高度相关');
  assert.deepEqual(scores.split('\n').map(line => line.split(' - ')[0]), ['0', '1', '2', '3']);
}
const before = JSON.stringify(presets);
assert.deepEqual(answers(presets[0].rules[0]), ['是', '否']);
assert.equal(JSON.stringify(presets), before);

const bundle: ExportBundle = {
  items: [{
    id: 'fixture', workspaceId: 'ws', rawSourceId: 'source', sourceKind: 'paste',
    sourcePath: '合成.txt', mimeType: 'text/plain', title: '保留标题', primaryText: '原文不变',
    fields: {}, attachments: [], contentHash: 'synthetic', itemOrder: 0,
    status: 'pending', lastError: '', createdAt: '2026-01-01T00:00:00Z',
  }],
  rules: [{
    id: 'rule', key: 'canonical', workspaceId: 'ws', name: '自定义规则', instructions: '不应翻译',
    questionType: 'noul', examples: [], enabled: true, version: 1, createdAt: '', updatedAt: '',
  }],
  results: [], reviews: [],
};
const canonical = JSON.stringify(bundle);
const csv = exportAsCsv(bundle, 'en');
assert.ok(csv.startsWith('\uFEFFItem ID,Title,Source path,Status,Main text'));
assert.ok(csv.includes('自定义规则 (Final verdict)'));
assert.ok(csv.includes('原文不变'));
assert.ok(exportAsCsv(bundle).startsWith('\uFEFF条目ID,标题,来源路径,状态,正文内容'));
const book = XLSX.read(exportAsXlsx(bundle, 'en'), { type: 'buffer' });
assert.deepEqual(book.SheetNames, ['Decision results', 'Rule summary']);
const rows = XLSX.utils.sheet_to_json<Record<string, string>>(book.Sheets['Decision results']);
assert.equal(rows[0]['Main text'], '原文不变');
assert.ok(exportAsMarkdown(bundle, '工作区', 'en').includes('# 工作区 — AI material processing report'));
assert.ok(exportAsMarkdown(bundle, '工作区').includes('# 工作区 — AI 材料处理导出报告'));
assert.equal(JSON.parse(exportAsJson(bundle)).items[0].decisions.canonical.ruleName, '自定义规则');
assert.equal(JSON.stringify(bundle), canonical);
for (const locale of localeCodes) {
  const csv = exportAsCsv(bundle, locale);
  assert.ok(csv.includes(bundle.items[0].primaryText));
  assert.ok(csv.startsWith('\uFEFF' + formatMessage(locale, '条目ID')));
  const localizedBook = XLSX.read(exportAsXlsx(bundle, locale), { type: 'buffer' });
  const sheets = [formatMessage(locale, '处理结果明细'), formatMessage(locale, '规则结论统计')];
  assert.deepEqual(localizedBook.SheetNames, sheets);
  assert.equal(XLSX.utils.sheet_to_json<Record<string, string>>(localizedBook.Sheets[sheets[0]])[0][formatMessage(locale, '正文内容')], bundle.items[0].primaryText);
  assert.ok(exportAsMarkdown(bundle, 'Synthetic', locale).includes('Synthetic'));
  assert.equal(JSON.stringify(bundle), canonical);
}

console.log(`i18n verified: ${localeCodes.length} locales, ${Object.keys(catalog).length} nonempty messages per locale, ${inlineKeys.size} static renderer keys, matching interpolation, locale selection and localized exports without mutating source content.`);
