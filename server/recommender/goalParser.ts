import type { DecisionRule } from '../../shared/types.js';
import { formatMessage, type Locale, type MessageKey } from '../../shared/i18n-core.js';
import { matchGoalExample } from '../../shared/goalExamples.js';

export type DraftRule = Omit<DecisionRule, 'id' | 'workspaceId' | 'version' | 'createdAt' | 'updatedAt'>;

export function synthesizeRulesFromGoal(goalText: string): {
  summary: string;
  rules: DraftRule[];
} {
  const goal = goalText.trim();
  if (!goal) {
    return { summary: '请输入你的处理目标', rules: [] };
  }

  // Exact app-provided examples have fixed intents and localized draft rules.
  // Free text retains the existing Chinese/English keyword heuristic; never
  // reverse-translate or guess the user's intent from arbitrary foreign text.
  const example = matchGoalExample(goal);
  const english = !/[\u3400-\u9fff]/.test(goal) && /[a-z]/i.test(goal);
  const locale: Locale = example?.locale ?? (english ? 'en' : 'zh-CN');
  const t = (key: MessageKey, ...args: unknown[]) => formatMessage(locale, key, ...args);
  const rules: DraftRule[] = [];
  const slug = Date.now().toString(36).slice(-4);

  const wantsFilter = example ? example.types.includes('noul') : (/(挑出|筛出|筛选|判断|是否|找出|识别|过滤|有没有|包含|风险|退款|投诉|违规|垃圾|重要|高优)/i.test(goal) || (english && /\b(?:find|filter|select|pick|identify|whether|contains?|risk|refund|complaints?|decide|flag)\b/i.test(goal)));
  const wantsClassify = example ? example.types.includes('choice') : (/(分类|归类|分一下|分成|属于哪|路由|分组|打标签|类别|类型|部门|主题)/i.test(goal) || (english && /\b(?:classif\w*|categor\w*|group|label|tag|topic|types?|route)\b/i.test(goal)));
  const wantsScore = example ? example.types.includes('score') : (/(打分|评分|排序|优先级|紧急度|严重程度|质量|完整度|程度|星级|分数)/i.test(goal) || (english && /\b(?:scor\w*|rank\w*|priorit\w*|urgency|urgent|importance|severity|quality|rating|rate)\b/i.test(goal)));

  if (wantsFilter || (!wantsClassify && !wantsScore)) {
    rules.push({
      key: `goal_check_${slug}`,
      name: t('是否符合目标条件'),
      questionType: 'noul',
      instructions: t('根据用户要求判断这条材料是否符合目标：「{0}」', goal),
      noulCriteria: {
        true_description: t('明确满足用户的筛选或识别要求（{0}）。', goal.slice(0, 60)),
        false_description: t('与目标无关，或仅边缘提及、不满足核心条件。'),
      },
      noulThreshold: 0.55,
      examples: [],
      enabled: true,
    });
  }

  if (wantsClassify) {
    const extracted: Record<string, string> = {};
    const vsMatch = goal.match(/(?:是|分为|分成)([\u4e00-\u9fa5A-Za-z0-9]{2,12})(?:还是|或|、|\/)([\u4e00-\u9fa5A-Za-z0-9]{2,12})(?:(?:还是|或|、|\/)([\u4e00-\u9fa5A-Za-z0-9]{2,12}))?/);
    if (vsMatch && !english && !example) {
      [vsMatch[1], vsMatch[2], vsMatch[3]].filter(Boolean).forEach((label, idx) => {
        extracted[`cat_${idx + 1}`] = `${label}相关内容`;
      });
      extracted.other = t('不属于以上类别的其他内容');
    } else {
      extracted.primary_target = t('直接命中核心关注主题的内容');
      extracted.secondary_info = t('有一定参考价值但非核心的辅助信息');
      extracted.action_needed = t('需要后续跟进、回复或处理的内容');
      extracted.other = t('其他常规或无关内容');
    }

    rules.push({
      key: `goal_category_${slug}`,
      name: t('自动归类'),
      questionType: 'choice',
      instructions: t('结合用户需求「{0}」，为这条材料选择最合适的分类。', goal),
      choiceCriteria: extracted,
      examples: [],
      enabled: true,
    });
  }

  if (wantsScore) {
    rules.push({
      key: `goal_score_${slug}`,
      name: t('综合程度评分'),
      questionType: 'score',
      instructions: t('按照用户要求「{0}」，评估这条材料的重要度/紧急度/质量等级（0 到 3 分）。', goal),
      scoreCriteria: [
        t('0 - 最低：基本无关或无需处理'),
        t('1 - 较低：轻度相关，可延后查看'),
        t('2 - 较高：明确符合关注点，建议优先处理'),
        t('3 - 最高：高度符合或非常紧急，应立即处理'),
      ],
      examples: [],
      enabled: true,
    });
  }

  const typesDesc = rules
    .map((r) => (r.questionType === 'noul' ? t('是非判断') : r.questionType === 'choice' ? t('单选分类') : t('量表评分')))
    .join(' + ');

  return {
    summary: t('已根据你的描述自动拆解为 {0} 条规则（{1}），你可以直接试运行或继续微调。', rules.length, typesDesc),
    rules,
  };
}
