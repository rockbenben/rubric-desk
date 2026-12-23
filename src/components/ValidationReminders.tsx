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
      const heading = !notify ? '验证材料积累进度' : ready === gaps.length ? '验证材料已可补齐' :
        ready + ' 个关键问题已可补齐';
      return <section className={'validation-reminder' + (notify ? ' ready' : '')} key={template.id}>
        <div className="desk-line">
          <strong>{notify && <BellRing size={16}/>} {heading} · {template.name} V{monitor.head}</strong>
          <div className="desk-line">
          {!!priority?.count && <button className="btn" onClick={() => prioritize(template, monitor.head)}>
            优先复核 · {priority.count} 条</button>}
          {!blocked && gaps.some(q => q.available > 0) &&
            <button className="btn" onClick={() => open(template, monitor.head)}>一键补充验证材料</button>}
          </div>
        </div>
        {!!priority?.count && <small>首条推荐可覆盖 {priority.coverage} 个仍需积累材料的关键问题。</small>}
        {questions.map(q => <div className="validation-count" key={q.key}>
          <span>{q.name}</span>
          <span>新材料 {q.available} 条 · 验证缺口 {q.missing} 条</span>
          {!q.missing ? <span>已满足</span> : q.available >= q.missing ?
            <b><CheckCircle2 size={14}/>可补齐</b> : <span>还需积累 {q.missing - q.available} 条</span>}
        </div>)}
        {blocked && <small>{blocked}</small>}
      </section>;
    })}
  </div>;
}
