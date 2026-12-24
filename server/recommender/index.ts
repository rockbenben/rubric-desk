import type { DetectedStructure, MaterialItem, RecommendedAction } from '../../shared/types.js';

export function recommendActions(
  items: MaterialItem[],
  detectedStructure: DetectedStructure | null,
): RecommendedAction[] {
  const sampleText = items
    .slice(0, 15)
    .map((i) => `${i.title} ${i.primaryText}`)
    .join('\n')
    .toLowerCase();

  const fieldKeys = Array.from(new Set(items.flatMap((i) => Object.keys(i.fields || {})))).slice(0, 6);
  const recommendations: RecommendedAction[] = [];

  const bilingualSubtitleCount = items.filter(
    (item) =>
      Boolean(item.fields['原文'] && item.fields['译文']) ||
      (/原文[:：]/.test(item.primaryText) && /译文[:：]/.test(item.primaryText)),
  ).length;
  const looksLikeBilingualSubtitle =
    items.length > 0 &&
    (items.length <= 2 ? bilingualSubtitleCount >= 1 : bilingualSubtitleCount / items.length >= 0.4);
  const looksLikeMonolingualSubtitle =
    !looksLikeBilingualSubtitle &&
    (detectedStructure === 'subtitle_entries' ||
      items.some((item) => Boolean(item.fields['时间轴'] && item.fields['字幕文本'])));
  const looksLikeFeedback =
    /(退款|投诉|客服|反馈|订单|报错|崩溃|破损|工单|bug|refund|ticket|support|issue|体验)/i.test(sampleText);
  const looksLikeChat = detectedStructure === 'chat_log' || /(发言人|群聊|回复|@|待办|同步|确认)/.test(sampleText);
  const looksLikeDocs =
    detectedStructure === 'folder_collection' ||
    detectedStructure === 'markdown_sections' ||
    items.some((i) => i.primaryText.length > 300);

  if (looksLikeBilingualSubtitle) {
    recommendations.push({
      id: 'rec_subtitle_qa',
      title: '字幕翻译质量评分与返工质检（评分 + 返工标记 + 问题归类）',
      reason: '检测到双语字幕或时间轴条目，非常适合用 Gemini Decision 2 逐条打分排序、标出需人工校对的错译/漏译/机翻腔，并按问题类型归类。',
      badge: '字幕质检推荐',
      scheme: {
        name: '字幕翻译质量评估方案',
        description: '对每条字幕的原文与译文进行 0-3 分质量打分、返工判定与翻译缺陷归类。',
        category: '字幕与翻译质检',
        selectedFields: fieldKeys.filter((k) => ['时间轴', '序号', '原文', '译文'].includes(k)),
        rules: [
          {
            key: 'translation_quality_score',
            name: '翻译质量综合评分',
            questionType: 'score',
            instructions: '对照字幕原文与译文，从语义忠实度、是否漏译/错译、口语自然度与字幕简洁性四个维度给出 0 到 3 分综合评分。',
            scoreCriteria: [
              '0 - 严重错误：核心意思错译、反转肯定/否定、严重漏译或完全无法理解',
              '1 - 需修改：存在明显机翻腔、习语生硬直译、术语误用或语序别扭',
              '2 - 准确可用：意思完整准确、基本通顺，仅在语气或精炼度上有小幅提升空间',
              '3 - 优秀自然：准确传达原意与隐含语气，符合影视/视频字幕口语习惯',
            ],
            examples: [
              {
                id: 'sub_score_pos',
                polarity: 'positive',
                text: '原文：Break a leg tonight! 译文：祝你今晚演出顺利！',
              },
              {
                id: 'sub_score_neg',
                polarity: 'negative',
                text: '原文：Break a leg tonight! 译文：今晚打断一条腿！',
              },
            ],
            enabled: true,
          },
          {
            key: 'needs_revision',
            name: '是否需要人工返工校对',
            questionType: 'noul',
            instructions: '判断这条字幕译文是否存在明显影响观众理解或观感的翻译错误，需要人工优先返工修改。',
            noulCriteria: {
              true_description: '存在错译、漏译关键信息、否定词丢失、习语直译闹笑话或严重机翻腔，必须人工修改。',
              false_description: '意思准确、表达自然流畅，可直接发布或仅需极轻微润色。',
            },
            noulThreshold: 0.55,
            examples: [
              {
                id: 'sub_rev_pos',
                polarity: 'positive',
                text: '原文：Whatever you do, do not touch the red valve. 译文：无论你做什么，碰一下红色阀门。',
              },
              {
                id: 'sub_rev_neg',
                polarity: 'negative',
                text: '原文：Let us call it a day and review the footage tomorrow. 译文：今天先收工吧，明天再复盘素材。',
              },
            ],
            enabled: true,
          },
          {
            key: 'translation_defect_type',
            name: '主要翻译问题归类',
            questionType: 'choice',
            instructions: '如果这条字幕存在翻译瑕疵，将其归入最主要的一类问题；若质量良好则选「准确自然」。',
            choiceCriteria: {
              accurate_natural: '准确自然：语义忠实且符合字幕口语表达，无明显问题',
              mistranslation: '语义错译：核心含义翻错、习语字面硬译或逻辑反转',
              omission_or_extra: '漏译或多余增译：遗漏关键信息/否定词，或凭空编造内容',
              stiff_literal: '生硬机翻腔：字面逐词拼接、语序西化、不像自然中文对白',
              tone_or_term_issue: '语气或术语不符：专有名词不一致、敬语/情绪语气与场景冲突',
            },
            examples: [],
            enabled: true,
          },
        ],
      },
    });
  } else if (looksLikeMonolingualSubtitle) {
    recommendations.push({
      id: 'rec_monolingual_subtitle_qa',
      title: '单语字幕校对与重点片段筛选（校对判定 + 问题归类 + 重点打分）',
      reason: '检测到单语字幕条目（含时间轴），适合逐条排查错别字、语音识别误听、断句语病与合规风险，并按内容重点度打分定位高光片段。',
      badge: '单语字幕推荐',
      scheme: {
        name: '单语字幕校对与筛选方案',
        description: '对每条单语字幕进行人工校对判定、问题归类与重点片段打分。',
        category: '字幕与视频处理',
        selectedFields: fieldKeys.filter((k) => ['时间轴', '序号', '字幕文本'].includes(k)),
        rules: [
          {
            key: 'needs_subtitle_fix',
            name: '是否需要人工校对修改',
            questionType: 'noul',
            instructions: '判断这条单语字幕是否存在明显错别字、语音识别同音错词、断句残缺、严重语病或不当表述，需要人工修改。',
            noulCriteria: {
              true_description: '存在错别字、语音识别误听（同音错词）、漏字断句、语义不通或明显敏感/事实错误，需要人工校对。',
              false_description: '表达清晰自然、无明显错词与语病，可直接作为成片字幕使用。',
            },
            noulThreshold: 0.55,
            examples: [
              {
                id: 'mono_sub_pos',
                polarity: 'positive',
                text: '我们今天重点讲一下接口线流和熔断机智怎么配制。',
              },
              {
                id: 'mono_sub_neg',
                polarity: 'negative',
                text: '我们今天重点讲一下接口限流和熔断机制怎么配置。',
              },
            ],
            enabled: true,
          },
          {
            key: 'subtitle_issue_type',
            name: '字幕问题归类',
            questionType: 'choice',
            instructions: '如果这条字幕存在问题，将其归入最主要的一类；若质量良好则选「准确通顺」。',
            choiceCriteria: {
              clean_ok: '准确通顺：文字准确、断句自然，无明显问题',
              typo_or_asr_error: '错别字或听写误识别：同音错字、专有名词拼写错误或语音转写错误',
              awkward_or_broken: '断句残缺或语病：句子截断、口语重复杂乱或语法不通顺',
              sensitive_or_risk: '敏感词或合规风险：存在违规表达、绝对化用语或明显事实争议',
            },
            examples: [],
            enabled: true,
          },
          {
            key: 'clip_highlight_score',
            name: '重点 / 高光片段评分',
            questionType: 'score',
            instructions: '评估这条字幕对应片段的信息价值与重点程度（0 到 3 分），便于快速筛选需要剪辑或复核的关键时间轴。',
            scoreCriteria: [
              '0 - 过场/寒暄：纯语气词、停顿过渡或无实质信息内容',
              '1 - 普通叙述：常规铺垫或一般性背景说明',
              '2 - 有效要点：包含具体方法、结论或有价值细节',
              '3 - 核心高光：关键结论、金句、重要转折或必看步骤',
            ],
            examples: [],
            enabled: true,
          },
        ],
      },
    });
  }

  if (looksLikeFeedback) {
    recommendations.push({
      id: 'rec_feedback_triage',
      title: '客户反馈分诊与风险预警（是非 + 分类 + 评分）',
      reason: '检测到材料中包含反馈、问题或售后线索，适合一步完成「是否需紧急介入」「问题归类」「紧急度评分」。',
      badge: '最匹配当前材料',
      scheme: {
        name: '客户反馈智能分诊方案',
        description: '识别高风险投诉、自动路由问题类型并评估紧急程度。',
        category: '反馈与工单',
        selectedFields: fieldKeys,
        rules: [
          {
            key: 'needs_urgent_followup',
            name: '是否需要人工紧急跟进',
            questionType: 'noul',
            instructions: '判断这条内容是否包含明确的投诉、退款诉求、账号/资金风险或功能阻断，需要人工优先介入。',
            noulCriteria: {
              true_description: '存在明确故障、破损、扣费异常、投诉或要求退款等高优先级问题。',
              false_description: '普通表扬、常规咨询或非紧急功能建议。',
            },
            noulThreshold: 0.6,
            examples: [
              { id: 'ex1', polarity: 'positive', text: '扣了两次款，客服一直没回，今天不解决就投诉。' },
              { id: 'ex2', polarity: 'negative', text: '整体挺好用的，希望下个版本增加深色模式。' },
            ],
            enabled: true,
          },
          {
            key: 'issue_category',
            name: '问题归类',
            questionType: 'choice',
            instructions: '将这条材料归入最贴切的业务分类。',
            choiceCriteria: {
              billing_refund: '费用、重复扣款、发票或退款相关问题',
              product_bug: '软件报错、崩溃、数据异常或硬件破损故障',
              feature_request: '新功能建议、体验优化或界面改进意见',
              general_inquiry: '常规使用咨询、好评或其他一般信息',
            },
            examples: [],
            enabled: true,
          },
          {
            key: 'urgency_score',
            name: '紧急程度评分',
            questionType: 'score',
            instructions: '评估这条内容的处理紧急程度（0 到 3 分）。',
            scoreCriteria: [
              '0 - 无需立即处理：常规反馈、表扬或一般记录',
              '1 - 轻度优先：有小问题或建议，但不影响核心使用',
              '2 - 较紧急：影响正常使用或用户明显不满，需尽快响应',
              '3 - 非常紧急：核心功能阻断、资金损失或明确升级投诉',
            ],
            examples: [],
            enabled: true,
          },
        ],
      },
    });
  }

  if (looksLikeChat) {
    recommendations.push({
      id: 'rec_chat_actionable',
      title: '聊天记录提取待办与决策项',
      reason: '识别到对话/聊天结构，适合快速筛出真正包含行动项、结论或风险提醒的消息。',
      badge: '适合对话材料',
      scheme: {
        name: '聊天记录行动项筛选',
        description: '从零散对话中过滤闲聊，识别待办任务、关键决策与优先级。',
        category: '会议与聊天',
        selectedFields: fieldKeys,
        rules: [
          {
            key: 'has_action_item',
            name: '是否包含明确待办或结论',
            questionType: 'noul',
            instructions: '判断这条消息是否包含需要有人执行的任务、截止时间或已经拍板的结论。',
            noulCriteria: {
              true_description: '明确提到要做什么、谁负责、什么时候完成，或确认了方案决策。',
              false_description: '寒暄、表情、单纯提问或无实质行动项的闲聊。',
            },
            noulThreshold: 0.55,
            examples: [],
            enabled: true,
          },
          {
            key: 'message_role',
            name: '消息性质分类',
            questionType: 'choice',
            instructions: '判断这条消息在讨论中属于哪一类信息。',
            choiceCriteria: {
              action_task: '具体待办任务或分工安排',
              decision_made: '已确认的结论或方案拍板',
              blocker_risk: '阻塞问题、延期风险或需要支援',
              chitchat_info: '普通同步信息或日常闲聊',
            },
            examples: [],
            enabled: true,
          },
        ],
      },
    });
  }

  if (looksLikeDocs) {
    recommendations.push({
      id: 'rec_doc_quality',
      title: '文档与笔记质量筛选及主题归档',
      reason: '检测到较长文本或多文件集合，适合批量判断保留价值并按信息密度打分。',
      badge: '适合文档/文件夹',
      scheme: {
        name: '文档价值筛选与归档方案',
        description: '快速区分核心资料与草稿碎片，并按完整度评分排序。',
        category: '文档整理',
        selectedFields: fieldKeys,
        rules: [
          {
            key: 'worth_keeping',
            name: '是否值得归档保留',
            questionType: 'noul',
            instructions: '判断这份材料是否包含可复用的知识、完整事实或明确结论，值得长期归档。',
            noulCriteria: {
              true_description: '信息完整、有明确观点、步骤、数据或参考价值。',
              false_description: '过时草稿、碎片记录、无实质内容的占位文本。',
            },
            noulThreshold: 0.55,
            examples: [],
            enabled: true,
          },
          {
            key: 'info_completeness',
            name: '内容完整度评分',
            questionType: 'score',
            instructions: '评估这份材料的信息密度与整理完整度。',
            scoreCriteria: [
              '0 - 碎片/不完整：只有零星关键词或未完成片段',
              '1 - 基础可用：有主要意思但缺少背景或细节',
              '2 - 较完整：结构清晰，信息充分，可直接参考',
              '3 - 高质量成品：条理严密、细节翔实、适合直接复用',
            ],
            examples: [],
            enabled: true,
          },
        ],
      },
    });
  }

  recommendations.push({
    id: 'rec_universal_triage',
    title: '通用材料快速初筛（重点标记 + 价值打分）',
    reason: '不确定怎么处理时，可以先用「是否重点」和「重要度评分」快速把这批材料排个序。',
    badge: '通用入门',
    scheme: {
      name: '通用材料快速初筛',
      description: '适用于任意文本或文件集合，快速挑出最值得优先查看的内容。',
      category: '通用',
      selectedFields: fieldKeys,
      rules: [
        {
          key: 'is_highlight',
          name: '是否属于重点内容',
          questionType: 'noul',
          instructions: '判断这条材料是否包含关键信息、明确需求或异常信号，值得优先阅读。',
          noulCriteria: {
            true_description: '包含重要结论、具体问题、明确诉求或高价值线索。',
            false_description: '常规流水账、重复信息或低价值内容。',
          },
          noulThreshold: 0.55,
          examples: [],
          enabled: true,
        },
        {
          key: 'priority_score',
          name: '综合价值评分',
          questionType: 'score',
          instructions: '对这条材料的整体重要性与处理优先级进行评分。',
          scoreCriteria: [
            '0 - 低优先级：可忽略或稍后归档',
            '1 - 普通：常规参考信息',
            '2 - 重要：建议近期查看或整理',
            '3 - 高优先级：建议立即查看并处理',
          ],
          examples: [],
          enabled: true,
        },
      ],
    },
  });

  return recommendations.slice(0, 4);
}
