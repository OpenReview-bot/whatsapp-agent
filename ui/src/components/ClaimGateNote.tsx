import { ReceiptText } from 'lucide-react';
import type { ClaimEvidenceRecord, ClaimGateTrace } from '../api/types';

type Translate = (arabic: string, english: string) => string;

function sourceLabel(record: ClaimEvidenceRecord, tr: Translate): string {
  const source = record.source ?? '';
  if (source.startsWith('catalog:')) return tr(`الكتالوج: ${source.slice('catalog:'.length)}`, `catalog: ${source.slice('catalog:'.length)}`);
  if (source.startsWith('bundle:')) return tr(`حزمة محسوبة: ${source.slice('bundle:'.length)}`, `composed bundle: ${source.slice('bundle:'.length)}`);
  if (source.startsWith('brandbrain:')) return tr(`حقيقة رسمية: ${source.slice('brandbrain:'.length)}`, `official fact: ${source.slice('brandbrain:'.length)}`);
  if (source.startsWith('owner-rule:')) return tr(`قاعدة صاحب الحساب: ${source.slice('owner-rule:'.length)}`, `owner rule: ${source.slice('owner-rule:'.length)}`);
  if (source === 'owner-approved') return tr('قيمة معتمدة من صاحب الحساب', 'owner-approved value');
  if (source === 'catalog') return tr('الكتالوج', 'catalog');
  return source;
}

/**
 * #320: what the commercial-claim check read out of a reply, claim by claim: each price,
 * percentage and promise with its verdict and what backed it (a catalog row, a composed
 * bundle, an official BrandBrain fact with its version, or an owner rule), so the owner can
 * see why a claim passed or held the reply.
 */
export function ClaimGateNote({ trace, tr }: { trace: ClaimGateTrace; tr: Translate }) {
  const records = trace.records ?? [];
  const verified = records.filter((record) => record.verdict === 'verified').length;
  const blocked = records.length - verified;
  if (records.length === 0) {
    if (trace.unverified.length === 0) return null;
    return (
      <div className="wa-tool-approval-note">
        <strong>{tr('ادعاء تجاري غير مؤكد', 'Unverified commercial claim')}</strong>
        <span dir="auto">{trace.unverified.join(' · ')}</span>
      </div>
    );
  }
  return (
    <div className="wa-rule-trace" role="note" aria-label={tr('فحص الادعاءات التجارية في الرد ده', 'Commercial claims checked in this reply')}>
      <strong className="wa-rule-trace-head">
        <ReceiptText size={14} aria-hidden="true" />
        {tr('ادعاءات تجارية اتفحصت في الرد ده', 'Commercial claims checked in this reply')}
        <span className="wa-rule-trace-via">
          {tr(`${verified} مؤكد · ${blocked} محجوب`, `${verified} verified · ${blocked} blocked`)}
        </span>
      </strong>
      {records.map((record) => (
        <div key={`${record.kind}:${record.claim}:${record.value ?? ''}:${record.currency ?? ''}:${record.source ?? ''}`} className={`wa-rule-trace-row${record.verdict === 'unverified' ? ' is-miss' : ''}`}>
          <span className="wa-rule-trace-id" dir="auto">{record.claim}</span>
          {record.verdict === 'verified'
            ? <span className="wa-rule-trace-badge">{tr('مؤكد', 'verified')}</span>
            : <span className="wa-rule-trace-badge is-late">{tr('غير مؤكد — اتحجز للمراجعة', 'unverified — held for review')}</span>}
          {record.source && <span className="wa-rule-trace-via" dir="auto">{sourceLabel(record, tr)}</span>}
          {record.excerpt && (
            <span className="wa-rule-trace-cite">
              <span className="wa-rule-trace-cite-text" dir="auto">{record.excerpt}</span>
              {record.location && <span className="wa-rule-trace-cite-loc" dir="ltr">{record.location}</span>}
            </span>
          )}
        </div>
      ))}
    </div>
  );
}
