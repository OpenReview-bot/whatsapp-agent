import { useEffect, useState } from 'react';
import type { BrandScope } from '../api/http';
import { parseAmount, transferClaimsApi, type TransferClaimDto } from '../api/transfer-claims';
import { useLocale } from '../locale-context';

const money = (cents: number, currency: string) => `${(cents / 100).toFixed(2)} ${currency}`;

/**
 * #1131: transfer references customers sent for chat orders. The owner checks their own statement
 * and types the amount received and the reference there; only a match marks the order paid.
 * Hidden when transfer claims are off.
 */
export function TransferClaimsPanel({ scope, initialClaims }: { scope: BrandScope; initialClaims?: TransferClaimDto[] }) {
  const { tr } = useLocale();
  const [claims, setClaims] = useState<TransferClaimDto[] | null>(initialClaims ?? null);
  const [amounts, setAmounts] = useState<Record<string, string>>({});
  const [references, setReferences] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');

  const load = async (signal?: AbortSignal) => {
    try {
      const list = await transferClaimsApi.list(scope);
      if (!signal?.aborted) setClaims(list);
    } catch {
      if (!signal?.aborted) setClaims(null);
    }
  };

  useEffect(() => {
    if (initialClaims) return undefined;
    const controller = new AbortController();
    const fetchClaims = async () => {
      try {
        const list = await transferClaimsApi.list(scope);
        if (!controller.signal.aborted) setClaims(list);
      } catch {
        // Off, or not reachable: the panel stays hidden.
      }
    };
    void fetchClaims();
    return () => controller.abort();
  }, [initialClaims, scope]);

  if (!claims || claims.length === 0) return null;

  const act = (step: () => Promise<unknown>, done: string) => {
    setBusy(true);
    setMessage('');
    void (async () => {
      try {
        await step();
        setMessage(done);
        await load();
      } catch (error) {
        setMessage(error instanceof Error ? error.message : String(error));
      } finally {
        setBusy(false);
      }
    })();
  };

  return <section aria-labelledby="cs-transfer-title">
    <h3 id="cs-transfer-title">{tr('تحويلات مستنية تأكيدك', 'Transfers waiting for your check')} <span className="bb-count">{claims.length}</span></h3>
    <p className="bb-muted">{tr('قارن بكشف حسابك أو المحفظة. الطلب بيتسجل مدفوع بس لو المبلغ ورقم التحويل الاتنين مطابقين.',
      'Check your own bank or wallet statement. The order is marked paid only when both the amount and the reference match.')}</p>
    {message && <output className="bb-muted">{message}</output>}
    {claims.map((claim) => {
      const amount = parseAmount(amounts[claim.orderId] ?? '');
      const reference = (references[claim.orderId] ?? '').trim();
      return <div className="bb-card" key={claim.orderId}>
        <strong>{claim.order ? `${claim.order.number} · ${money(claim.order.totalCents, claim.order.currency)}` : claim.orderId}</strong>{' '}
        <span>{tr('رقم التحويل اللي العميل بعته', 'Reference the customer sent')}: <code>{claim.reference}</code></span>
        {claim.status === 'conflict' && <p className="bb-error">{tr('نفس رقم التحويل اتبعت لطلب تاني. اتأكد كويس قبل ما تأكد.', 'The same reference was sent for another order. Check carefully before you confirm.')}</p>}
        <label>{tr('المبلغ اللي وصلك', 'Amount you received')}
          <input inputMode="decimal" value={amounts[claim.orderId] ?? ''} disabled={busy} onChange={(event) => setAmounts((current) => ({ ...current, [claim.orderId]: event.target.value }))} />
        </label>
        <label>{tr('رقم التحويل في كشف حسابك', 'Reference on your statement')}
          <input value={references[claim.orderId] ?? ''} disabled={busy} onChange={(event) => setReferences((current) => ({ ...current, [claim.orderId]: event.target.value }))} />
        </label>
        <button className="bb-button" type="button" disabled={busy || amount === undefined || !reference}
          onClick={() => act(() => transferClaimsApi.verify(scope, claim.orderId, amount ?? 0, reference), tr('اتأكد الدفع والطلب بقى مدفوع.', 'Payment confirmed; the order is now paid.'))}>
          {tr('أكد الدفع', 'Confirm payment')}
        </button>{' '}
        <button className="bb-button bb-quiet-danger" type="button" disabled={busy}
          onClick={() => act(() => transferClaimsApi.reject(scope, claim.orderId), tr('اترفض التحويل والطلب لسه مستني الدفع.', 'Transfer turned down; the order is still waiting for payment.'))}>
          {tr('ارفض', 'Turn down')}
        </button>
      </div>;
    })}
  </section>;
}
