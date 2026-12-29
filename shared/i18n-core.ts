import english from './messages.en.json' with { type: 'json' };
import traditionalChinese from './messages.zh-TW.json' with { type: 'json' };
import japanese from './messages.ja.json' with { type: 'json' };
import korean from './messages.ko.json' with { type: 'json' };
import spanish from './messages.es.json' with { type: 'json' };
import portuguese from './messages.pt-BR.json' with { type: 'json' };
import french from './messages.fr.json' with { type: 'json' };
import german from './messages.de.json' with { type: 'json' };
import italian from './messages.it.json' with { type: 'json' };
import russian from './messages.ru.json' with { type: 'json' };
import arabic from './messages.ar.json' with { type: 'json' };
import hindi from './messages.hi.json' with { type: 'json' };
import indonesian from './messages.id.json' with { type: 'json' };
import thai from './messages.th.json' with { type: 'json' };
import turkish from './messages.tr.json' with { type: 'json' };
import vietnamese from './messages.vi.json' with { type: 'json' };
import bengali from './messages.bn.json' with { type: 'json' };

export type MessageKey = keyof typeof english;
const catalogs = {
  "en": english,
  "zh-TW": traditionalChinese, "ja": japanese, "ko": korean, "es": spanish,
  "pt-BR": portuguese, "fr": french, "de": german, "it": italian,
  "ru": russian, "ar": arabic, "hi": hindi,
  "id": indonesian, "th": thai, "tr": turkish, "vi": vietnamese, "bn": bengali,
} as const satisfies Record<string, Record<MessageKey, string>>;
export type Locale = 'zh-CN' | keyof typeof catalogs;
export type LocalePreference = Locale | 'system';
const nativeNames: Record<Locale, string> = {
  "zh-CN": "简体中文", "en": "English", "zh-TW": "繁體中文",
  "ja": "日本語", "ko": "한국어", "es": "Español", "pt-BR": "Português (Brasil)",
  "fr": "Français", "de": "Deutsch", "it": "Italiano", "ru": "Русский",
  "ar": "العربية", "hi": "हिन्दी", "id": "Bahasa Indonesia", "th": "ไทย", "tr": "Türkçe", "vi": "Tiếng Việt", "bn": "বাংলা",
};
export const localeCodes = Object.keys(nativeNames) as Locale[];
export const languages: ReadonlyArray<{ value: LocalePreference; label: string }> = [
  { value: 'system', label: '' },
  ...localeCodes.map(value => ({ value, label: nativeNames[value] })),
];

/** Match persisted and OS/browser language tags without changing legacy IDs. */
export function matchLocale(value: unknown): Locale | undefined {
  if (typeof value !== 'string') return undefined;
  const tag = value.replace(/_/g, '-').toLowerCase();
  const direct = localeCodes.find(locale => locale.toLowerCase() === tag);
  if (direct) return direct;
  if (/^zh(?:-|$)/.test(tag)) {
    if (/(?:^|-)hans(?:-|$)/.test(tag)) return 'zh-CN';
    return /(?:^|-)hant(?:-|$)|(?:^|-)(tw|hk|mo)(?:-|$)/.test(tag) ? 'zh-TW' : 'zh-CN';
  }
  const language = tag.split('-')[0];
  return localeCodes.find(locale => locale.toLowerCase().split('-')[0] === language);
}

export function resolveLocale(preference: LocalePreference, systemLanguage: string | readonly string[]): Locale {
  if (preference !== 'system') return preference;
  for (const language of typeof systemLanguage === 'string' ? [systemLanguage] : systemLanguage) {
    const matched = matchLocale(language);
    if (matched) return matched;
  }
  return 'en';
}

export function parsePreference(value: unknown): LocalePreference {
  return matchLocale(value) ?? 'system';
}

export function localeDirection(locale: string): 'ltr' | 'rtl' {
  return /^(ar|fa|he|ur)(?:-|$)/i.test(locale) ? 'rtl' : 'ltr';
}

export function formatMessage(locale: Locale, key: MessageKey, ...args: unknown[]): string {
  const message = locale === 'zh-CN' ? key : catalogs[locale][key];
  return message.replace(/\{(\d+)\}/g, (part, index) =>
    Number(index) < args.length ? String(args[Number(index)]) : part);
}

export function isMessageKey(message: string): message is MessageKey {
  return Object.hasOwn(english, message);
}

// Only for known app-owned status/error texts received from the local backend.
// Never use this on user data, rule instructions, category IDs or arbitrary model answers.
const patterns = (Object.keys(english) as MessageKey[])
  .filter(key => /\{\d+\}/.test(key) && /[\u3400-\u9fff]/.test(key))
  .map(key => {
    const ids: number[] = [];
    const pieces = key.split(/(\{\d+\})/g);
    const source = pieces.map(piece => {
      const placeholder = /^\{(\d+)\}$/.exec(piece);
      if (placeholder) {
        ids.push(Number(placeholder[1]));
        return '([\\s\\S]*?)';
      }
      return piece.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }).join('');
    return { key, ids, regex: new RegExp('^' + source + '$'), literalLength: key.replace(/\{\d+\}/g, '').length };
  })
  .sort((a, b) => b.literalLength - a.literalLength);

export function localizeKnown(locale: Locale, message: string): string {
  if (locale === 'zh-CN') return message;
  if (isMessageKey(message)) return formatMessage(locale, message);
  for (const { key, ids, regex } of patterns) {
    const match = regex.exec(message);
    if (!match) continue;
    const args: string[] = [];
    for (let i = 0; i < ids.length; i++) args[ids[i]] = match[i + 1];
    return formatMessage(locale, key, ...args);
  }
  return message;
}

export function messageCatalog(locale: Locale = 'en'): Record<MessageKey, string> {
  if (locale === 'zh-CN') return Object.fromEntries(Object.keys(english).map(key => [key, key])) as Record<MessageKey, string>;
  return { ...catalogs[locale] };
}

// App-owned transient feedback stores message identity and values, never a
// rendered string. Raw user/model text is not reverse-translated or searched.
const messageIdentity = Symbol('rubricdesk-ui-message');
type MessageData =
  | { kind: 'key'; key: MessageKey; args: readonly unknown[] }
  | { kind: 'parts'; parts: readonly unknown[] }
  | { kind: 'known'; source: string };
export type MessageRef = MessageData & { readonly [messageIdentity]: true };
export type UiMessage = string | MessageRef;

function isMessageRef(value: unknown): value is MessageRef {
  return typeof value === 'object' && value !== null && messageIdentity in value;
}

export function message(key: MessageKey, ...args: unknown[]): MessageRef {
  return { [messageIdentity]: true, kind: 'key', key, args };
}
export function parts(...values: unknown[]): MessageRef {
  return { [messageIdentity]: true, kind: 'parts', parts: values };
}
// Use only for genuine app-owned status/error text coming from the backend.
// Interpolated filenames, template names and model/user content remain literal.
export function knownMessage(source: string): MessageRef {
  return { [messageIdentity]: true, kind: 'known', source };
}

export function renderMessage(locale: Locale, value: UiMessage): string {
  if (typeof value === 'string') return localizeKnown(locale, value);
  const renderPart = (part: unknown) => isMessageRef(part) ? renderMessage(locale, part) : String(part ?? '');
  if (value.kind === 'known') return localizeKnown(locale, value.source);
  if (value.kind === 'parts') return value.parts.map(renderPart).join('');
  return formatMessage(locale, value.key, ...value.args.map(renderPart));
}

export class UiMessageError extends Error {
  constructor(readonly uiMessage: UiMessage) {
    super(renderMessage('zh-CN', uiMessage));
  }
}
export function errorMessage(error: unknown): UiMessage {
  return error instanceof UiMessageError ? error.uiMessage : knownMessage(error instanceof Error ? error.message : String(error));
}


// The local rule generator returns this metadata alongside its human-readable
// summary. External/model-written explanations are kept verbatim.
export interface LocalRuleSummary {
  d2Unavailable: boolean;
  externalFailure?: string;
}
export function localRuleSummaryMessage(types: readonly ('noul' | 'choice' | 'score')[], summary: LocalRuleSummary): MessageRef {
  const labels = types.flatMap((type, index) => [
    ...(index ? [' + '] : []),
    message(type === 'noul' ? '是非判断' : type === 'choice' ? '单选分类' : '量表评分'),
  ]);
  return parts(
    message('已根据你的描述自动拆解为 {0} 条规则（{1}），你可以直接试运行或继续微调。', types.length, parts(...labels)),
    summary.d2Unavailable ? message('（D2 元路由暂不可用，已回退本地拆解）') : '',
    summary.externalFailure !== undefined ? message('（外部细化失败：{0}，已自动回退）', knownMessage(summary.externalFailure)) : '',
    ' ', message('本地自动拆解仅能通过中英文关键词识别自由文本，内置示例支持所有界面语言；请核对和调整生成的规则。'),
  );
}

export function d2RuleSummaryMessage(types: readonly ('noul' | 'choice' | 'score')[], domainScene: string, externalFailure?: string): MessageRef {
  const labels = types.flatMap((type, index) => [
    ...(index ? [' + '] : []),
    message(type === 'noul' ? '是非判断' : type === 'choice' ? '单选分类' : '量表评分'),
  ]);
  return parts(
    message('已通过 Gemini Decision 2 元意图路由拆解为 {0} 条规则（{1}，识别场景：{2}）。', types.length, parts(...labels), domainScene),
    externalFailure !== undefined ? message('（外部细化失败：{0}，已自动回退）', externalFailure) : '',
  );
}
