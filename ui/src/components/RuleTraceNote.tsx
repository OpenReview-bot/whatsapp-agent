import { ShieldCheck } from 'lucide-react';
import type { DecisionRuleTrace, RuleTraceMatch } from '../api/types';

type Translate = (arabic: string, english: string) => string;

function formatValue(value: NonNullable<RuleTraceMatch['allowedValues']>[number]): string {
  return value.kind === 'percent' ? `${value.value}%` : value.currency ? `${value.value} ${value.currency}` : `${value.value}`;
}

function viaLabel(match: RuleTraceMatch, tr: Translate): string {
  if (match.via === 'always') return tr('دايماً شغالة', 'always on');
  if (match.via === 'keyword') return tr(`كلمة: ${match.detail ?? ''}`, `keyword: ${match.detail ?? ''}`);
  if (match.via === 'continuous') {
    return tr(
      `مكملة من رد فات — فاضل ${match.turnsRemaining ?? ''} من ${match.continuousTurns ?? ''} ردود`,
      `carried from an earlier turn — ${match.turnsRemaining ?? ''} of ${match.continuousTurns ?? ''} turns left`
    );
  }
  const source = match.intentSource === 'previous_turn'
    ? tr('من الرد اللي فات', 'carried from the previous turn')
    : tr('اتصنفت في الرد ده', 'classified this turn');
  return tr(`نية: ${match.detail ?? ''} (${source})`, `intent: ${match.detail ?? ''} (${source})`);
}

function missLabel(reason: DecisionRuleTrace['misses'][number]['reason'], detail: string | undefined, tr: Translate): string {
  if (reason === 'intent_unknown') return tr('النية ماكانتش معروفة وقت كتابة الرد', 'intent unknown when the reply was written');
  if (reason === 'intent_mismatch') return tr(`نية مختلفة: ${detail ?? ''}`, `different intent: ${detail ?? ''}`);
  if (reason === 'cap_overflow') return tr('اتطابقت بس حد القواعد في الرد ده ماسمحش بدخولها', 'matched, but the per-reply rule cap kept it out');
  return tr('الكلمة ماظهرتش في الرسالة', 'keyword not in the message');
}

/**
 * #321: which owner rules a reply was written under, rendered beside the reply or the draft:
 * the rules that fired with the condition that fired each, the text that was injected, the
 * approved values they carried, and why the rest stayed out.
 */
export function RuleTraceNote({ trace, tr }: { trace: DecisionRuleTrace; tr: Translate }) {
  if (trace.matches.length === 0 && trace.misses.length === 0) return null;
  return (
    <div className="wa-rule-trace" role="note" aria-label={tr('القواعد اللي اشتغلت في الرد ده', 'Rules behind this reply')}>
      <strong className="wa-rule-trace-head">
        <ShieldCheck size={14} aria-hidden="true" />
        {tr('قواعد اشتغلت في الرد ده', 'Rules behind this reply')}
      </strong>
      {trace.matches.map((match) => (
        <div key={match.ruleId} className="wa-rule-trace-row">
          <span className="wa-rule-trace-id" dir="ltr">{match.ruleId}</span>
          <span className="wa-rule-trace-via">{viaLabel(match, tr)}</span>
          {match.carried && <span className="wa-rule-trace-badge">{tr('قاعدة مكملة', 'continuous rule')}</span>}
          {match.template && <span className="wa-rule-trace-badge">{tr('صياغة معتمدة', 'approved wording')}</span>}
          {match.late && <span className="wa-rule-trace-badge is-late">{tr('اتكشفت بعد كتابة الرد — اتحجز للمراجعة', 'found after writing — held for review')}</span>}
          <span className="wa-rule-trace-action" dir="auto">{match.action}</span>
          {match.allowedValues && match.allowedValues.length > 0 && (
            <span className="wa-rule-trace-values">
              {match.allowedValues.map((value) => (
                <span key={formatValue(value)} className="wa-rule-trace-value" dir="ltr">{formatValue(value)}</span>
              ))}
            </span>
          )}
          {match.commitments && match.commitments.length > 0 && (
            <span className="wa-rule-trace-values">
              {match.commitments.map((commitment) => (
                <span key={commitment} className="wa-rule-trace-value">{tr(`وعد مسموح: ${commitment}`, `promise allowed: ${commitment}`)}</span>
              ))}
            </span>
          )}
        </div>
      ))}
      {trace.continuousWindows && trace.continuousWindows.length > 0 && (
        <div className="wa-rule-trace-windows">
          <span className="wa-rule-trace-via">{tr('قواعد لسه مكملة في المحادثة دي', 'Rules still active in this chat')}</span>
          {trace.continuousWindows.map((window) => (
            <div key={window.ruleId} className="wa-rule-trace-row">
              <span className="wa-rule-trace-id" dir="ltr">{window.ruleId}</span>
              <span className="wa-rule-trace-via">
                {tr(`فاضل ${window.turnsRemaining} من ${window.continuousTurns} ردود`, `${window.turnsRemaining} of ${window.continuousTurns} turns left`)}
              </span>
            </div>
          ))}
        </div>
      )}
      {trace.misses.length > 0 && (
        <details className="wa-rule-trace-misses">
          <summary>{tr(`قواعد ماشتغلتش (${trace.misses.length})`, `Rules that stayed out (${trace.misses.length})`)}</summary>
          {trace.misses.map((miss) => (
            <div key={miss.ruleId} className="wa-rule-trace-row is-miss">
              <span className="wa-rule-trace-id" dir="ltr">{miss.ruleId}</span>
              <span className="wa-rule-trace-via">{missLabel(miss.reason, miss.detail, tr)}</span>
            </div>
          ))}
        </details>
      )}
    </div>
  );
}
