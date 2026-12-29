import * as i18n from '../i18n';
import { BellRing, CheckCircle2 } from 'lucide-react';
import type { ProcessingScheme } from '../../shared/types';
import type { TemplateStats } from '../../shared/learning';

export function ValidationReminders({ stats, schemes, library, open, prioritize }: {
  stats?: TemplateStats; schemes: ProcessingScheme[]; library: boolean;
  prioritize: (template: ProcessingScheme, target: number) => void;
  open: (template: ProcessingScheme, target: number) => void;
}) {
  return <div className="validation-reminders" aria-live="polite">
    {schemes.map(template => {
      const monitor = stats?.[template.id]?.monitor;
      const progress = monitor?.validationProgress;
      if (!monitor || !progress) return null;
      const { questions, blocked, priority } = progress;
      const gaps = questions.filter(q => q.missing > 0);
      const ready = gaps.filter(q => q.available >= q.missing).length;
      const notify = ready > 0 && !blocked;
      if (!notify && !library && !priority?.count) return null;
      const heading = !notify ? i18n.t("验证材料积累进度") : ready === gaps.length ? i18n.t("验证材料已可补齐") :
        ready + i18n.t(" 个关键问题已可补齐");
      return <section className={'validation-reminder' + (notify ? ' ready' : '')} key={template.id}>
        <div className="desk-line">
          <strong>{notify && <BellRing size={16}/>} {heading} · {template.name} V{monitor.head}</strong>
          <div className="desk-line">
          {!!priority?.count && <button className="btn" onClick={() => prioritize(template, monitor.head)}>
            {i18n.inline("优先复核 ·", 0, 1)}{priority.count}{i18n.inline("条", 1, 0)}</button>}
          {!blocked && gaps.some(q => q.available > 0) &&
            <button className="btn" onClick={() => open(template, monitor.head)}>{i18n.t("一键补充验证材料")}</button>}
          </div>
        </div>
        {!!priority?.count && <small>{i18n.inline("首条推荐可覆盖", 0, 1)}{priority.coverage}{i18n.inline("个仍需积累材料的关键问题。", 1, 0)}</small>}
        {questions.map(q => <div className="validation-count" key={q.key}>
          <span>{q.name}</span>
          <span>{i18n.inline("新材料", 0, 1)}{q.available}{i18n.inline("条 · 验证缺口", 1, 1)}{q.missing}{i18n.inline("条", 1, 0)}</span>
          {!q.missing ? <span>{i18n.t("已满足")}</span> : q.available >= q.missing ?
            <b><CheckCircle2 size={14}/>{i18n.inline("可补齐", 2, 0)}</b> : <span>{i18n.inline("还需积累", 0, 1)}{q.missing - q.available}{i18n.inline("条", 1, 0)}</span>}
        </div>)}
        {blocked && <small>{blocked}</small>}
      </section>;
    })}
  </div>;
}
