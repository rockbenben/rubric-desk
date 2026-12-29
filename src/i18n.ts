import { useSyncExternalStore } from 'react';
import { presets, type Rule, type Template } from '../shared/quick';
import { formatMessage, isMessageKey, parsePreference, resolveLocale, renderMessage, UiMessageError, localeDirection, localeCodes,
  type Locale, type LocalePreference, type MessageKey, type UiMessage } from '../shared/i18n-core';

export { languages, message, parts, knownMessage, errorMessage, type UiMessage, type LocalePreference } from '../shared/i18n-core';

const KEY = 'rubricdesk.locale';
const listeners = new Set<() => void>();

function readPreference(): LocalePreference {
  try { return parsePreference(typeof window === 'undefined' ? 'zh-CN' : window.localStorage.getItem(KEY)); }
  catch { return 'system'; }
}

let preference = readPreference();
const nativeDesktop = typeof window !== 'undefined' && Boolean(
  (window as unknown as { __TAURI_INTERNALS__?: { invoke?: unknown } }).__TAURI_INTERNALS__?.invoke,
);
let preferenceRevision = 0;
let writeQueue: Promise<void> = Promise.resolve();
function cachePreference() {
  try { window.localStorage.setItem(KEY, preference); } catch { /* current session still works */ }
}
function persistDesktopPreference(value: LocalePreference) {
  if (!nativeDesktop) return;
  writeQueue = writeQueue.then(async () => {
    try {
      const response = await fetch('/api/preferences/locale', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ locale: value }), keepalive: true,
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
    } catch { console.warn('Desktop locale persistence unavailable; local preference retained.'); }
  });
}

export async function initializeLocale() {
  if (!nativeDesktop) return;
  const revision = preferenceRevision;
  try {
    const response = await fetch('/api/preferences/locale', { signal: AbortSignal.timeout(1500) });
    if (!response.ok) return;
    const { locale } = await response.json() as { locale: unknown };
    if (revision !== preferenceRevision) return;
    if (locale !== null && locale !== undefined) {
      preference = parsePreference(locale);
      cachePreference();
      notify();
    } else {
      // Migrate a previously selected locale from the initial desktop origin.
      // If this origin has never stored a choice, the system default remains implicit.
      let cached: string | null = null;
      try { cached = window.localStorage.getItem(KEY); } catch { /* unavailable */ }
      if (cached !== null) persistDesktopPreference(preference);
    }
  } catch { /* remain on current localStorage/system preference */ }
}

export const getPreference = () => preference;
export const getLocale = (): Locale => resolveLocale(preference,
  typeof window === 'undefined' ? 'zh-CN' : (window.navigator.languages.length ? window.navigator.languages : window.navigator.language));
export const t = (key: MessageKey, ...args: unknown[]) => formatMessage(getLocale(), key, ...args);
export const known = (message: UiMessage) => renderMessage(getLocale(), message);
export const source = (key: MessageKey, ...args: unknown[]) => formatMessage('zh-CN', key, ...args);
export const error = (value: UiMessage) => new UiMessageError(value);

// JSX normally preserves inline spaces but strips indentation. Keep original Chinese
// spacing, adding word boundaries only where a word-spaced translation touches an expression.
export function inline(key: MessageKey, before: number, after: number): string {
  const value = t(key);
  const spaced = !/^(zh|ja|th)(?:-|$)/.test(getLocale());
  const left = before === 1 || (spaced && before === 2 && /^[\p{L}\p{N}(“\[]/u.test(value));
  const right = after === 1 || (spaced && after === 2 && /[\p{L}\p{N}.:;,)%”\]]$/u.test(value) && !/\bV$/.test(value));
  return (left && !/^\s/.test(value) ? ' ' : '') + value + (right && !/\s$/.test(value) ? ' ' : '');
}

function syncDocument() {
  if (typeof document === 'undefined') return;
  document.documentElement.lang = getLocale();
  document.documentElement.dir = localeDirection(getLocale());
  document.title = t('RubricDesk — 本地 AI 判断与批量评估工作台');
}
function notify() {
  syncDocument();
  for (const listener of listeners) listener();
}
export function setPreference(next: LocalePreference) {
  preferenceRevision++;
  preference = parsePreference(next);
  cachePreference();
  notify();
  persistDesktopPreference(preference);
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
const snapshot = () => preference + ':' + getLocale();
export function useLocale() {
  useSyncExternalStore(subscribe, snapshot, snapshot);
  return getLocale();
}
if (typeof window !== 'undefined') {
  syncDocument();
  window.addEventListener('languagechange', () => { if (preference === 'system') notify(); });
  window.addEventListener('storage', event => {
    if (event.key === KEY || event.key === null) { preference = readPreference(); notify(); }
  });
}

// Built-ins stay canonical for storage, comparison, cloud requests and local keyword
// matching. Only matching built-in metadata is localized for display.
function presetFor(id: string | undefined) {
  return presets.find(preset => preset.id === id);
}
function presetField(template: Template & { id?: string }, field: 'name' | 'description', sourceId = template.id, locale = getLocale()) {
  const original = template[field];
  return presetFor(sourceId)?.[field] === original && isMessageKey(original) ? formatMessage(locale, original) : original;
}
export function templateName(template: Template & { id?: string }, sourceId?: string) {
  if (template.id === 'snapshot' && template.name.endsWith('（历史版本）')) {
    const name = template.name.replace(/（历史版本）$/, '');
    return t('{0}（历史版本）', presetField({ ...template, name }, 'name', sourceId));
  }
  return presetField(template, 'name', sourceId);
}
export const templateDescription = (template: Template & { id?: string }) => presetField(template, 'description');
export function ruleField(rule: Rule, field: 'name' | 'instructions', templateId?: string, locale = getLocale()) {
  const source = templateId ?? rule.templateSource?.id;
  const original = rule[field];
  const canonical = presetFor(source)?.rules.find(candidate => candidate.key === rule.key);
  return canonical?.[field] === original && isMessageKey(original) ? formatMessage(locale, original) : original;
}
export function templateSearchText(template: Template & { id?: string }): string {
  // Canonical and all localized built-in names, descriptions and questions
  // remain searchable regardless of the selected interface language.
  return [template.name, template.description,
    ...localeCodes.flatMap(locale => [presetField(template, 'name', template.id, locale), presetField(template, 'description', template.id, locale)]),
    ...template.rules.flatMap(rule => [rule.name, rule.instructions,
      ...localeCodes.flatMap(locale => [ruleField(rule, 'name', template.id, locale), ruleField(rule, 'instructions', template.id, locale)])]),
  ].join(' ');
}
export function answerLabel(rule: Rule, answer: string, templateId?: string) {
  if (rule.questionType === 'noul' && (answer === '是' || answer === '否')) return t(answer);
  const canonical = presetFor(templateId ?? rule.templateSource?.id)?.rules.find(candidate => candidate.key === rule.key);
  if (rule.questionType === 'choice' && canonical?.choiceCriteria && Object.hasOwn(canonical.choiceCriteria, answer) && isMessageKey(answer)) {
    return answer === '收藏' ? t('收藏待阅') : t(answer);
  }
  return answer;
}

import type { RuleExample, MaterialItem } from '../shared/types';

export function verdictLabel(rule: Rule, value: string, templateId?: string) {
  if (rule.questionType === 'noul') {
    const match = /^([是否])( \(\d+%\))?$/.exec(value);
    return match ? answerLabel(rule, match[1], templateId) + (match[2] ?? '') : value;
  }
  return answerLabel(rule, value, templateId);
}
export function scoreLevel(rule: Rule, description: string, templateId?: string) {
  const canonical = presetFor(templateId ?? rule.templateSource?.id)?.rules.find(candidate => candidate.key === rule.key);
  return canonical?.scoreCriteria?.some(level => level.split('：')[0] === description) && isMessageKey(description) ? t(description) : description;
}
export function exampleLabel(example: RuleExample, rule?: Rule, templateId?: string) {
  return example.expected !== undefined
    ? t('期望答案 · {0}', rule ? answerLabel(rule, example.expected, templateId) : example.expected)
    : t(example.polarity === 'positive' ? '正例' : '反例');
}
export function materialStatus(status: MaterialItem['status']) {
  const keys = { pending: '待处理', done: '已处理', failed: '失败', blocked: '已拦截' } as const;
  return t(keys[status]);
}
