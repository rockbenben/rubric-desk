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

function binary(name: string, instructions: string, yes: string, no: string): Rule {
  return { ...question(name, instructions), noulCriteria: { true_description: yes, false_description: no } };
}

function choice(name: string, instructions: string, choiceCriteria: Record<string, string>): Rule {
  return { ...question(name, instructions), questionType: 'choice', choiceCriteria };
}

const urgency = {
  ...question('紧急程度', '根据当前阻塞、影响范围和明确时限评分。已解决且无后续行动记 0 分，其余按最紧迫的实际影响判断。'),
  questionType: 'score' as const,
  scoreCriteria: [
    '0 可忽略：已解决、已完成、无需处理、无需跟进',
    '1 有空处理：有空、不急、不着急、建议、希望、优化、普通咨询',
    '2 今天处理：今天、今日、下班前、当天截止、局部故障、报错',
    '3 立即处理：紧急、立即、立刻、马上、阻塞、崩溃、宕机、无法支付、无法付款、越权、被盗、数据泄露',
  ],
};

export const presets = [
  preset('reply', '消息回复', '这条消息需要我回复吗？', '沟通',
    binary('是否需要回复', '判断对方是否等我答复。提问或请我确认时，即使附带致谢也要回复。明确免回复且没有其他请求时无需回复。',
      '请确认、请回复、请问、请提供、是否可以、能否、可以吗、方便吗、什么时候、如何、怎么',
      '无需回复、不用回复、不必回复、仅通知、仅供参考、群发公告、单纯致谢')),
  preset('priority', '任务优先级', '评估任务的紧急程度', '任务', urgency),
  preset('value', '信息筛选', '精读、收藏还是跳过？', '阅读',
    choice('阅读建议', '优先精读可立即实践的内容，其次收藏有长期参考价值的资料，其余跳过。', {
      精读: '具体方法、操作步骤、教程、实战案例、可执行的方案',
      收藏: '参考资料、工具清单、数据集、长期有效的规范',
      跳过: '重复、广告、空泛、缺少实质信息',
    })),
  preset('risk', '风险识别', '识别需要跟进的风险', '审核',
    binary('是否存在风险', '判断材料是否显示仍需跟进的具体风险，区分实际异常与一般性提醒。',
      '数据泄露、资金损失、异常扣款、权限异常、越权、账号被盗、交付延期、逾期',
      '风险已排除、已解决、无异常、例行提醒、假设场景')),
  preset('ticket', '工单分诊', '判断是否升级、问题类型与优先级', '任务',
    binary('是否升级', '核心功能受阻、资金异常或账户安全受到威胁时升级给负责人。仅提及相关业务不足以升级。',
      '核心功能不可用、无法登录、无法支付、无法付款、崩溃、宕机、重复扣款、异常扣款、金额错误、越权、账号被盗、数据泄露',
      '操作咨询、退款流程、功能建议、外观优化、已解决'),
    choice('问题类型', '按主要诉求分类。现有功能异常优先归故障，无法归类时选其他。', {
      故障: '卡死、崩溃、报错、失败、无法、宕机、异常扣款、重复扣款、越权、被盗',
      功能建议: '建议、希望、新增、增加、改进、优化、支持新功能',
      咨询: '请问、如何、怎么、操作流程、退款流程、使用说明',
      其他: '致谢、反馈补充、文档更新、无法归入以上类别的内容',
    }), urgency),
  preset('translation', '翻译质检', '检查漏译、语义偏差和数字错误', '审核',
    binary('是否需要返工', '对照原文与译文，检查信息、否定关系、数字和单位。仅措辞不同且意思一致时通过。',
      '漏译、误译、否定词丢失、语义偏差、数字错误、单位错误',
      '语义一致、信息完整、同义改写、仅风格差异')),
];
