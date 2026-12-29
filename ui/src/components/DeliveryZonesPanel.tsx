import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Plus, RefreshCw, Trash2 } from 'lucide-react';
import { deliveryZonesApi, parseZoneLines, type DeliveryQuoteView, type DeliveryZoneView } from '../api/delivery-zones';
import type { BrandScope } from '../api/http';
import { useLocale } from '../locale-context';

const major = (minor: number, currency: string) => `${(minor / 100).toFixed(2)} ${currency}`;

/**
 * #969: the owner's delivery fee per area. Pasted lines are added as one batch, all or none; the
 * check box answers what the agent would quote for an area, from the same matcher.
 */
export function DeliveryZonesPanel({ scope, initialZones }: { scope: BrandScope; initialZones?: DeliveryZoneView[] }) {
  const { tr } = useLocale();
  const [zones, setZones] = useState<DeliveryZoneView[] | null>(initialZones ?? null);
  const [lines, setLines] = useState('');
  const [currency, setCurrency] = useState('EGP');
  const [area, setArea] = useState('');
  const [quote, setQuote] = useState<DeliveryQuoteView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      setZones((await deliveryZonesApi.list(scope)).zones);
    } catch {
      setError(tr('تعذّر تحميل مناطق التوصيل', 'Could not load delivery zones'));
    }
  }, [scope, tr]);

  useEffect(() => {
    if (initialZones) return undefined;
    let live = true;
    const fetchZones = async () => {
      try {
        const result = await deliveryZonesApi.list(scope);
        if (live) setZones(result.zones);
      } catch {
        if (live) setError(tr('تعذّر تحميل مناطق التوصيل', 'Could not load delivery zones'));
      }
    };
    void fetchZones();
    return () => { live = false; };
  }, [scope, initialZones, tr]);

  const add = async (event: FormEvent) => {
    event.preventDefault();
    const parsed = parseZoneLines(lines, currency.trim().toUpperCase());
    if ('badLine' in parsed) {
      setError(tr(`السطر ${parsed.badLine} مش مقروء. اكتبه كده: المنطقة، الرسوم`, `Line ${parsed.badLine} could not be read. Write it as: area, fee`));
      return;
    }
    if (parsed.zones.length === 0) return;
    setBusy(true);
    setError('');
    try {
      await deliveryZonesApi.add(scope, parsed.zones);
      setLines('');
      await load();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : tr('تعذّر حفظ المناطق', 'Could not save the zones'));
    } finally {
      setBusy(false);
    }
  };

  const archive = async (id: string) => {
    setBusy(true);
    setError('');
    try {
      await deliveryZonesApi.archive(scope, id);
      setZones((current) => current?.filter((zone) => zone.id !== id) ?? current);
    } catch {
      setError(tr('تعذّر إيقاف المنطقة', 'Could not archive the zone'));
    } finally {
      setBusy(false);
    }
  };

  const check = async (event: FormEvent) => {
    event.preventDefault();
    if (!area.trim()) return;
    try {
      setQuote((await deliveryZonesApi.preview(scope, area.trim())).quote);
    } catch {
      setError(tr('تعذّر فحص المنطقة', 'Could not check the area'));
    }
  };

  return (
    <section aria-labelledby="dz-title">
      <div className="bb-section-head">
        <div>
          <h3 id="dz-title">{tr('مناطق التوصيل', 'Delivery zones')}</h3>
          <p className="bb-muted">{tr('الـ agent بيقول رسوم التوصيل من الجدول ده بس، ولو المنطقة مش فيه بيسأل أو بيسيبها للفريق.', 'The agent quotes delivery fees from this table only; for an area that is not here it asks or leaves it to the team.')}</p>
        </div>
        <button className="bb-button" type="button" disabled={busy} onClick={() => void load()}><RefreshCw size={16} />{tr('تحديث', 'Refresh')}</button>
      </div>
      {error && <p className="bb-error" role="alert">{error}</p>}

      {zones === null ? <p className="bb-muted">{tr('جارٍ التحميل…', 'Loading…')}</p> : zones.length === 0
        ? <p className="bb-muted">{tr('مفيش مناطق لسه', 'No zones yet')}</p>
        : <ul className="bb-list">
          {zones.map((zone) => (
            <li key={zone.id} className="bb-form-row">
              <span dir="auto"><strong>{zone.name}</strong>{zone.aliases.length > 0 && <> ({zone.aliases.join('، ')})</>}</span>
              <bdi>{major(zone.feeMinor, zone.currency)}</bdi>
              {zone.freeAboveMinor !== undefined && <span>{tr('مجاني فوق', 'Free above')} <bdi>{major(zone.freeAboveMinor, zone.currency)}</bdi></span>}
              {zone.estimatedMinutes !== undefined && <span>{tr('حوالي', 'About')} <bdi>{zone.estimatedMinutes}</bdi> {tr('دقيقة', 'min')}</span>}
              <button className="bb-button bb-quiet-danger" type="button" disabled={busy} onClick={() => void archive(zone.id)} aria-label={tr(`إيقاف ${zone.name}`, `Archive ${zone.name}`)}><Trash2 size={14} /></button>
            </li>
          ))}
        </ul>}

      <form className="bb-tool" onSubmit={(event) => void add(event)}>
        <label htmlFor="dz-lines">{tr('أضف مناطق، كل منطقة في سطر: المنطقة، الرسوم، مجاني فوق (اختياري)، الدقايق (اختياري)', 'Add zones, one per line: area, fee, free above (optional), minutes (optional)')}</label>
        <textarea id="dz-lines" rows={4} value={lines} onChange={(event) => setLines(event.target.value)} placeholder={tr('مدينة نصر، 50، 1000، 120', 'Nasr City, 50, 1000, 120')} dir="auto" disabled={busy} />
        <div className="bb-actions">
          <label htmlFor="dz-currency">{tr('العملة', 'Currency')}</label>
          <input id="dz-currency" value={currency} maxLength={3} onChange={(event) => setCurrency(event.target.value)} disabled={busy} />
          <button className="bb-button bb-primary" type="submit" disabled={busy || !lines.trim()}><Plus size={16} />{tr('إضافة', 'Add')}</button>
        </div>
      </form>

      <form className="bb-tool" onSubmit={(event) => void check(event)}>
        <label htmlFor="dz-area">{tr('جرّب منطقة زي ما العميل هيكتبها', 'Try an area the way a customer would write it')}</label>
        <div className="bb-actions">
          <input id="dz-area" value={area} maxLength={200} onChange={(event) => setArea(event.target.value)} dir="auto" />
          <button className="bb-button" type="submit" disabled={!area.trim()}>{tr('فحص', 'Check')}</button>
        </div>
        {quote && <output className="bb-muted">{quote.outcome === 'quote'
          ? tr(`${quote.zoneName}: ${major(quote.feeMinor, quote.currency)}`, `${quote.zoneName}: ${major(quote.feeMinor, quote.currency)}`)
          : quote.outcome === 'ambiguous'
            ? tr(`تحتمل أكتر من منطقة: ${quote.candidates.join('، ')}. الـ agent هيسأل العميل.`, `Fits more than one zone: ${quote.candidates.join(', ')}. The agent will ask the customer.`)
            : tr('المنطقة دي مش في الجدول، فالـ agent مش هيقول رسوم.', 'This area is not in the table, so the agent will not state a fee.')}</output>}
      </form>
    </section>
  );
}
