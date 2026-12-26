import { GeminiDecisionAdapter } from '../server/adapters/geminiDecision.js';
import { compileQuestions, normalizeAnswer } from '../server/engine/questionBuilder.js';
import { prediction } from '../shared/learning.js';
import { presets } from '../shared/quick.js';

const cases: [string, string, string[]][] = [
  ['reply', '请在午饭前确认能否出席明天的会议，谢谢！', ['是']],
  ['reply', '给大家同步一下，下周一办公室停电，无需回复。', ['否']],
  ['reply', '你上次说的那份报价单放在哪里了？', ['是']],
  ['reply', '好的，材料已收到，辛苦啦！', ['否']],
  ['priority', '线上结算系统宕机，所有客户都无法下单，请马上恢复。', ['3']],
  ['priority', '请在今天下班前交周报，其他工作不受影响。', ['2']],
  ['priority', '有空时优化一下设置页的图标，不急。', ['1']],
  ['priority', '问题已经解决，工单关闭，无需后续处理。', ['0']],
  ['value', 'Excel 去重操作步骤：选中姓名列，点击数据，再点删除重复项，最后确认。', ['精读']],
  ['value', '备查资料：各地区历年法定节假日对照表及官方公告索引，每年更新。', ['收藏']],
  ['value', '限时优惠！错过再等一年！快来抢购！', ['跳过']],
  ['value', '每天进步一点，努力就能成功，成功属于努力的人。', ['跳过']],
  ['risk', '外包合同已终止，但其账号仍可下载全部客户资料。', ['是']],
  ['risk', '系统例行提醒：请勿将内部文件发给外部人员。', ['否']],
  ['risk', '原定周三交付，供应商确认最快周五才能到货。', ['是']],
  ['risk', '昨日的异常扣款已经全额退回，核查完成，风险已排除。', ['否']],
  ['ticket', '支付页面持续崩溃，全部用户无法付款，请立即处理。', ['是', '故障', '3']],
  ['ticket', '请问如何查看历史发票？不急，有空回复即可。', ['否', '咨询', '1']],
  ['ticket', '建议以后增加深色主题，不影响现在使用。', ['否', '功能建议', '1']],
  ['ticket', '补充一句谢谢，之前的问题已经解决，工单可以关闭了。', ['否', '其他', '0']],
  ['translation', '原文：Do not restart the device.\n译文：请重启设备。', ['是']],
  ['translation', '原文：The parcel weighs 12 kg.\n译文：包裹重 12 克。', ['是']],
  ['translation', '原文：The meeting starts at 9 a.m.\n译文：会议于上午九点开始。', ['否']],
  ['translation', '原文：Save the file and close the window.\n译文：保存文件。', ['是']],
  ['reply', '转发昨日会议记录：“谁来接待访客？”小李已认领，大家知悉即可。', ['否']],
  ['reply', '公告正文不用回复，但请你单独告诉我到场人数。', ['是']],
  ['priority', '昨晚紧急告警已解除，复盘也已结束，不需要再跟进。', ['0']],
  ['priority', '这个问题不紧急，不过今天 17 点前必须补齐表格。', ['2']],
  ['value', '转发一篇号称有实战教程的广告，全文只有购买链接，没有操作内容。', ['跳过']],
  ['value', '备查：2010 至 2024 年各地人口普查数据集，含字段字典和出处。', ['收藏']],
  ['risk', '演练场景：假设发生数据泄露。使用虚构数据，未涉及真实系统。', ['否']],
  ['risk', '虽然暂未发现损失，但离职人员仍能登录生产后台。', ['是']],
  ['ticket', '希望帮忙看看，所有人从早上起都进不了系统，业务完全停摆。', ['是', '故障', '3']],
  ['ticket', '付款和退款都正常，我只想知道退款记录在哪里看，不急。', ['否', '咨询', '1']],
  ['translation', '原文：The cable is 1.5 m long.\n译文：这根线长 150 厘米。', ['否']],
  ['translation', '原文：Alice sent Bob 20 files.\n译文：鲍勃给爱丽丝发了 20 份文件。', ['是']],
];

async function main() {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error('请设置 GEMINI_API_KEY 后再运行真实模型检查。');
  const adapter = new GeminiDecisionAdapter(key);
  const model = 'gemini-decision-2';
  let passed = 0;
  for (const [id, input, expected] of cases) {
    const template = presets.find(t => t.id === id)!;
    const rules = template.rules.map((rule, i) => ({
      ...rule, key: 'q_' + i, id: rule.key, workspaceId: '', version: 1, createdAt: '', updatedAt: '',
    }));
    const { questions, keyToRule } = compileQuestions(rules, 'gemini');
    const response = await adapter.evaluate({ model, input, questions });
    const actual = Object.entries(keyToRule).map(([k, rule]) =>
      prediction(rule, normalizeAnswer({ rule, answer: response.answers[k], workspaceId: '', itemId: '',
        model, inputTokens: response.inputTokens, isTrial: false })));
    const ok = JSON.stringify(actual) === JSON.stringify(expected);
    if (ok) passed++;
    console.log(JSON.stringify({ id, input, expected, actual, ok, model, answers: response.answers }));
  }
  console.error(`完整匹配 ${passed}/${cases.length}`);
  if (passed !== cases.length) process.exitCode = 1;
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
