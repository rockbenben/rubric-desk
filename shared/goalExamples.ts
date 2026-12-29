import { formatMessage, localeCodes, type Locale, type MessageKey } from './i18n-core.js';
import type { QuestionType } from './types.js';

// These three UI examples are app-owned and have a fixed meaning in every locale.
// Match the exact displayed sample, not arbitrary user-written text or translations.
export const GOAL_EXAMPLES = [
  { key: '帮我挑出需要紧急退款或处理的投诉，按问题类型分类，再给紧急程度打分', types: ['noul', 'choice', 'score'] },
  { key: '识别这份聊天记录里哪些包含明确待办事项，并评估重要程度', types: ['noul', 'score'] },
  { key: '检查这批文档里哪些属于正式核心材料，再按用途分类', types: ['noul', 'choice'] },
] as const satisfies readonly { key: MessageKey; types: readonly QuestionType[] }[];

const examplesByText = new Map<string, { locale: Locale; types: readonly QuestionType[] }>();
for (const locale of localeCodes) {
  for (const example of GOAL_EXAMPLES) {
    const text = formatMessage(locale, example.key).normalize('NFC');
    if (!examplesByText.has(text)) examplesByText.set(text, { locale, types: example.types });
  }
}

export function matchGoalExample(goal: string) {
  return examplesByText.get(goal.normalize('NFC'));
}

/** Accept the comma characters users see on Chinese, Japanese, and Arabic keyboards. */
export function parseCategoryLabels(input: string): string[] {
  return [...new Set(input.split(/[、,，،/\n]/).map(label => label.trim()).filter(Boolean))];
}
