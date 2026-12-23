import type { AdapterMode, DecisionResult, ProcessingScheme } from './types.js';

export type Template = Omit<ProcessingScheme, 'id' | 'createdAt' | 'updatedAt'>;
export type Rule = Template['rules'][number];

export interface QuickInput {
  text: string;
  image?: string;
  template: Template & { id?: string; updatedAt?: string };
  mode: AdapterMode;
}

export interface QuickRecord extends QuickInput {
  templateVersion?: number;
  id: string;
  createdAt: string;
  hasImage: boolean;
  results: DecisionResult[];
  reviews: Record<string, string>;
  reviewedAt?: Record<string, string>;
}

export function question(name: string, instructions = name, options?: string[]): Rule {
  return {
    name, instructions, key: 'question', enabled: true, examples: [],
    questionType: options ? 'choice' : 'noul',
    choiceCriteria: options && Object.fromEntries(options.map(value => [value, value])),
  };
}

function preset(id: string, name: string, description: string, category: string, ...rules: Rule[]): ProcessingScheme {
  return {
    id, name, description, category, selectedFields: [], createdAt: '', updatedAt: '',
    rules: rules.map((rule, index) => ({ ...rule, key: id + '_' + index })),
  };
}

const urgency = {
  ...question('紧急程度', '按影响范围、阻塞程度和截止时间评估处理优先级。'),
  questionType: 'score' as const,
  scoreCriteria: ['0 可忽略', '1 有空处理', '2 今天处理', '3 立即处理'],
};

export const presets = [
  preset('reply', '消息回复', '这条消息需要我回复吗？', '沟通',
    question('是否需要回复', '对方是否明确提问、请求我确认或需要我提供信息？仅通知、致谢和群发公告无需回复。')),
  preset('priority', '任务优先级', '评估任务的紧急程度', '任务', urgency),
  preset('value', '信息筛选', '精读、收藏还是跳过？', '阅读',
    question('阅读建议', '有具体方法、可直接执行的内容值得精读，长期有参考价值的可收藏，重复或空泛内容跳过。', ['精读', '收藏', '跳过'])),
  preset('risk', '风险识别', '识别需要跟进的风险', '审核',
    question('是否存在风险', '是否存在具体的数据泄露、资金损失、权限异常或交付延期风险？')),
  preset('ticket', '工单分诊', '判断是否升级、问题类型与优先级', '任务',
    question('是否升级', '是否影响核心功能、资金或账户安全，需要升级给负责人？'),
    question('问题类型', '选择最符合的工单类别。', ['故障', '功能建议', '咨询', '其他']), urgency),
  preset('translation', '翻译质检', '检查漏译、语义偏差和数字错误', '审核',
    question('是否需要返工', '对照原文与译文，判断是否存在漏译、否定词丢失、语义偏差或数字单位错误。')),
];
