import { useEffect, useState } from 'react';
import { ApiError } from '../api/client';
import { crmApi, type IdentityReviewPage } from '../api/crm';
import { useLocale } from '../locale-context';

interface RequestPage {
  after?: string;
}

type PageResult =
  | { request: RequestPage; page: IdentityReviewPage }
  | { request: RequestPage; unavailable: boolean };

export function IdentityReviewPanel({ id }: { id: string }) {
  const { tr } = useLocale();
  const [request, setRequest] = useState<RequestPage>({});
  const [result, setResult] = useState<PageResult>();
  const current = result?.request === request ? result : undefined;
  const page = current && 'page' in current ? current.page : undefined;
  const next = page?.nextCursor;

  useEffect(() => {
    const controller = new AbortController();
    const loadPage = async () => {
      try {
        const data = await crmApi.listIdentityReviews({ after: request.after, signal: controller.signal });
        if (!controller.signal.aborted) setResult({ request, page: data });
      } catch (error) {
        if (!controller.signal.aborted) setResult({
          request,
          unavailable: error instanceof ApiError && (error.status === 401 || error.status === 403 || error.status === 404),
        });
      }
    };
    void loadPage();
    return () => controller.abort();
  }, [request]);

  const reasons = {
    matching_display_name: tr('تشابه الاسم', 'Similar display name'),
    import_overlap: tr('تشابه في بيانات الاستيراد', 'Import overlap'),
    transport_candidate: tr('تشابه في بيانات واتساب', 'WhatsApp candidate'),
  };

  return (
    <section id={id} className="crm-list" aria-labelledby={`${id}-title`}>
      <div className="crm-section-heading">
        <div>
          <h3 id={`${id}-title`}>{tr('جهات اتصال محتمل تكرارها', 'Possible duplicate contacts')}</h3>
          <p>{tr('دي حالات للمراجعة، مش دليل إن الرقمين لنفس الشخص', 'These are candidates to review, not proof that they are the same person')}</p>
        </div>
      </div>
      {!current && <output className="crm-state">{tr('جاري تحميل الحالات المحتملة', 'Loading candidates')}</output>}
      {current && 'unavailable' in current && (
        <div className="crm-state">
          <output>
            {current.unavailable
              ? tr('المراجعة مش متاحة للحساب ده', 'Identity review is unavailable for this account')
              : tr('تعذّر تحميل الحالات المحتملة', 'Could not load candidates')}
          </output>
          {!current.unavailable && <button type="button" className="crm-button" onClick={() => setRequest({ ...request })}>{tr('حاول تاني', 'Try again')}</button>}
        </div>
      )}
      {page && page.reviews.length === 0 && <output className="crm-state">{tr('مفيش حالات في الصفحة دي', 'No candidates on this page')}</output>}
      {page && page.reviews.length > 0 && (
        <ul className="crm-list">
          {page.reviews.map((item) => (
            <li className="crm-record" key={item.id}>
              <div className="crm-record-text">
                <strong>{reasons[item.reason]}</strong>
                <p><bdi dir="ltr">{item.firstJid}</bdi></p>
                <p><bdi dir="ltr">{item.secondJid}</bdi></p>
              </div>
            </li>
          ))}
        </ul>
      )}
      {page && (request.after || next) && (
        <div className="crm-actions">
          {request.after && <button type="button" className="crm-button" onClick={() => setRequest({})}>{tr('الصفحة الأولى', 'First page')}</button>}
          {next && <button type="button" className="crm-button" onClick={() => setRequest({ after: next })}>{tr('الصفحة التالية', 'Next page')}</button>}
        </div>
      )}
    </section>
  );
}
