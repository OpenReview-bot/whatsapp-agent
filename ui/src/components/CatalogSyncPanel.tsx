import { useCallback, useEffect, useRef, useState } from 'react';
import { ImageOff, Plus, RefreshCw, Trash2 } from 'lucide-react';
import {
  salesAgentApi,
  type BrandScope,
  type CatalogFeedSourceDto,
  type CatalogSyncHealthDto,
  type FeedPlanDto,
  type OrderTimelineDto,
  type SalesCatalogItemDto,
  type SalesOrderDto,
  type StoreConnectionDto,
  type StoreEventCountsDto,
  type StoreEventSummaryDto,
} from '../api/client';
import { useLocale } from '../locale-context';
import {
  confirmedSwingIds,
  deriveSyncBadge,
  groupPlanChanges,
  lifecycleStep,
  mappingRows,
  MAX_CATALOG_PHOTOS,
  ORDER_LIFECYCLE,
  photoIssues,
  providerNeedsApiCredentials,
  safePhotoUrl,
  validatePhotoUrls,
} from './catalog-sync-helpers';

function money(cents: number, currency: string): string {
  return `${(cents / 100).toLocaleString('en-US', { maximumFractionDigits: 2 })} ${currency}`;
}

interface SectionErrors {
  feed?: string;
  store?: string;
  photos?: string;
  orders?: string;
}

interface SourceDraft {
  name: string;
  url: string;
  format: CatalogFeedSourceDto['format'];
  currency: string;
  syncIntervalMinutes: string;
  priceSwingThresholdPct: string;
  enabled: boolean;
  mapping: Record<string, string>;
}

function feedFormat(value: string): CatalogFeedSourceDto['format'] {
  return value === 'json' || value === 'csv' || value === 'xml' ? value : 'auto';
}

interface PhotoRow {
  id: string;
  url: string;
}

/**
 * #464 catalog dashboard: feed sources with dry-run diff preview and apply,
 * store connections with an honest credentials-needed state, product photo
 * management with a customer presentation preview, the store order timeline,
 * and one sync-health badge over all of it. Every number comes from the
 * catalog/store APIs; empty, loading and error states say so plainly.
 */
export function CatalogSyncPanel({ scope }: { scope: BrandScope }) {
  const { tr, language } = useLocale();
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [sectionErrors, setSectionErrors] = useState<SectionErrors>({});
  const [sources, setSources] = useState<CatalogFeedSourceDto[]>([]);
  const [health, setHealth] = useState<CatalogSyncHealthDto | null>(null);
  const [parkedOrders, setParkedOrders] = useState(0);
  const [connections, setConnections] = useState<StoreConnectionDto[]>([]);
  const [events, setEvents] = useState<StoreEventSummaryDto[]>([]);
  const [eventSummary, setEventSummary] = useState<StoreEventCountsDto | null>(null);
  const [items, setItems] = useState<SalesCatalogItemDto[]>([]);
  const [orders, setOrders] = useState<SalesOrderDto[]>([]);
  const [plans, setPlans] = useState<Record<string, FeedPlanDto>>({});
  const [tickedSwings, setTickedSwings] = useState<Record<string, string[]>>({});
  const [pasteContent, setPasteContent] = useState<Record<string, string>>({});
  const [drafts, setDrafts] = useState<Record<string, SourceDraft>>({});
  const [newSource, setNewSource] = useState<{ name: string; url: string; format: CatalogFeedSourceDto['format']; currency: string }>({ name: '', url: '', format: 'auto', currency: 'EGP' });
  const [newConnection, setNewConnection] = useState({ provider: 'generic', secret: '' });
  const [credentialDrafts, setCredentialDrafts] = useState<Record<string, { storeId: string; accessToken: string }>>({});
  const [webhookPaths, setWebhookPaths] = useState<Record<string, string>>({});
  const [confirmDelete, setConfirmDelete] = useState('');
  const [brokenCovers, setBrokenCovers] = useState<ReadonlySet<string>>(new Set());
  const [photoEditSku, setPhotoEditSku] = useState('');
  const [photoRows, setPhotoRows] = useState<PhotoRow[]>([]);
  const [presentationText, setPresentationText] = useState('');
  const [photoError, setPhotoError] = useState('');
  const [selectedOrderId, setSelectedOrderId] = useState('');
  const [timeline, setTimeline] = useState<OrderTimelineDto | null>(null);
  const [assignTarget, setAssignTarget] = useState<Record<string, string>>({});
  const lock = useRef(false);

  const formatTime = useCallback(
    (at?: number) => at === undefined
      ? tr('أبدًا', 'never')
      : new Intl.DateTimeFormat(language === 'ar' ? 'ar' : 'en', { dateStyle: 'medium', timeStyle: 'short' }).format(at),
    [language, tr],
  );

  const fetchAll = useCallback(async () => {
    const errors: SectionErrors = {};
    const [feedResult, storeResult, photoResult, orderResult] = await Promise.allSettled([
      Promise.all([salesAgentApi.listFeedSources(scope), salesAgentApi.syncHealth(scope)]),
      Promise.all([salesAgentApi.listStoreConnections(scope), salesAgentApi.listStoreEvents(scope)]),
      salesAgentApi.catalogItems(scope),
      salesAgentApi.listOrders(scope),
    ]);
    const snapshot: {
      sources?: CatalogFeedSourceDto[];
      health?: CatalogSyncHealthDto;
      connections?: StoreConnectionDto[];
      events?: StoreEventSummaryDto[];
      eventSummary?: StoreEventCountsDto;
      items?: SalesCatalogItemDto[];
      orders?: SalesOrderDto[];
      parkedOrders?: number;
      errors: SectionErrors;
    } = { errors };
    if (feedResult.status === 'fulfilled') {
      snapshot.sources = feedResult.value[0].sources;
      snapshot.health = feedResult.value[1].health;
      snapshot.parkedOrders = feedResult.value[1].parkedOrders;
    } else {
      errors.feed = tr('تعذر تحميل مصادر التغذية وصحة المزامنة.', 'Could not load feed sources and sync health.');
    }
    if (storeResult.status === 'fulfilled') {
      snapshot.connections = storeResult.value[0].connections;
      snapshot.events = storeResult.value[1].events;
      snapshot.eventSummary = storeResult.value[1].summary;
    } else {
      errors.store = tr('تعذر تحميل اتصالات المتجر — قد لا تكون طلبات المتجر مفعّلة في هذه البيئة.', 'Could not load store connections — store orders may not be enabled in this runtime.');
    }
    if (photoResult.status === 'fulfilled') snapshot.items = photoResult.value.items;
    else errors.photos = tr('تعذر تحميل منتجات الكتالوج.', 'Could not load catalog products.');
    if (orderResult.status === 'fulfilled') {
      snapshot.orders = orderResult.value.orders;
      snapshot.parkedOrders = orderResult.value.parkedCount;
    } else {
      errors.orders = tr('تعذر تحميل طلبات المتجر.', 'Could not load store orders.');
    }
    return snapshot;
  }, [scope, tr]);

  const applySnapshot = useCallback((snapshot: Awaited<ReturnType<typeof fetchAll>>) => {
    if (snapshot.sources) setSources(snapshot.sources);
    if (snapshot.health) setHealth(snapshot.health);
    if (snapshot.connections) setConnections(snapshot.connections);
    if (snapshot.events) setEvents(snapshot.events);
    if (snapshot.eventSummary) setEventSummary(snapshot.eventSummary);
    if (snapshot.items) setItems(snapshot.items);
    if (snapshot.orders) setOrders(snapshot.orders);
    if (snapshot.parkedOrders !== undefined) setParkedOrders(snapshot.parkedOrders);
    setSectionErrors(snapshot.errors);
    setLoading(false);
  }, []);

  const load = useCallback(async () => {
    if (lock.current) return;
    lock.current = true;
    setLoading(true);
    try {
      applySnapshot(await fetchAll());
    } finally {
      lock.current = false;
    }
  }, [fetchAll, applySnapshot]);

  useEffect(() => {
    let ignore = false;
    void fetchAll().then(
      (snapshot) => { if (!ignore) applySnapshot(snapshot); return null; },
      () => { if (!ignore) setLoading(false); return null; },
    );
    return () => { ignore = true; };
  }, [fetchAll, applySnapshot]);

  const act = async (action: () => Promise<void>, success?: string) => {
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await action();
      if (success) setNotice(success);
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : tr('تعذر إكمال الإجراء.', 'Could not complete the action.'));
    } finally {
      setBusy(false);
    }
  };

  const draftFor = (source: CatalogFeedSourceDto): SourceDraft => drafts[source.id] ?? {
    name: source.name,
    url: source.url ?? '',
    format: source.format,
    currency: source.currency,
    syncIntervalMinutes: String(source.syncIntervalMinutes),
    priceSwingThresholdPct: String(source.priceSwingThresholdPct),
    enabled: source.enabled,
    mapping: Object.fromEntries(mappingRows(source).map((row) => [row.field, row.feedName])),
  };

  const saveSource = (source: CatalogFeedSourceDto) => void act(async () => {
    const draft = draftFor(source);
    const interval = Number(draft.syncIntervalMinutes);
    const threshold = Number(draft.priceSwingThresholdPct);
    await salesAgentApi.updateFeedSource(scope, source.id, {
      name: draft.name.trim() || source.name,
      url: draft.url.trim() || undefined,
      format: draft.format,
      currency: draft.currency.trim().toUpperCase() || source.currency,
      ...(Number.isSafeInteger(interval) && interval >= 0 ? { syncIntervalMinutes: interval } : {}),
      ...(Number.isFinite(threshold) && threshold >= 0 ? { priceSwingThresholdPct: threshold } : {}),
      enabled: draft.enabled,
      mapping: Object.fromEntries(Object.entries(draft.mapping).filter(([, value]) => value.trim())),
    });
    setPlans((prev) => {
      const next = { ...prev };
      delete next[source.id];
      return next;
    });
    await load();
  }, tr('تم حفظ إعدادات المصدر. شغّل المعاينة من جديد قبل التطبيق.', 'Source settings saved. Run the preview again before applying.'));

  const runPlan = (source: CatalogFeedSourceDto) => void act(async () => {
    const content = pasteContent[source.id]?.trim() || undefined;
    const result = await salesAgentApi.planFeedSync(scope, source.id, content);
    setPlans((prev) => ({ ...prev, [source.id]: result.plan }));
    setTickedSwings((prev) => ({ ...prev, [source.id]: [] }));
    await load();
  }, tr('المعاينة جاهزة — لم يتغير أي سعر بعد.', 'Preview ready — no price has changed yet.'));

  const applyPlan = (source: CatalogFeedSourceDto) => void act(async () => {
    const plan = plans[source.id];
    if (!plan) return;
    const confirmSwings = confirmedSwingIds(plan, new Set(tickedSwings[source.id] ?? []));
    const content = pasteContent[source.id]?.trim() || undefined;
    const result = await salesAgentApi.applyFeedSync(scope, source.id, { content, confirmSwings });
    setPlans((prev) => ({ ...prev, [source.id]: result.plan }));
    await load();
  }, tr('تم تطبيق المزامنة على الكتالوج.', 'Sync applied to the catalog.'));

  const createSource = () => void act(async () => {
    await salesAgentApi.createFeedSource(scope, {
      name: newSource.name.trim(),
      url: newSource.url.trim() || undefined,
      format: newSource.format,
      currency: newSource.currency.trim().toUpperCase() || 'EGP',
    });
    setNewSource({ name: '', url: '', format: 'auto', currency: 'EGP' });
    await load();
  }, tr('أُضيف مصدر التغذية. شغّل المعاينة قبل أول تطبيق.', 'Feed source added. Run the preview before the first apply.'));

  const createConnection = () => void act(async () => {
    const result = await salesAgentApi.createStoreConnection(scope, newConnection.provider, newConnection.secret);
    setWebhookPaths((prev) => ({ ...prev, [result.connection.provider]: result.webhookPath }));
    setNewConnection({ provider: 'generic', secret: '' });
    await load();
  }, tr('تم حفظ اتصال المتجر. انسخ مسار الـ webhook إلى إعدادات المتجر.', 'Store connection saved. Copy the webhook path into the store settings.'));

  const openPhotoEditor = (item: SalesCatalogItemDto) => {
    setPhotoEditSku(item.sku);
    setPhotoRows([...(item.imageUrls ?? []), ''].map((url) => ({ id: crypto.randomUUID(), url })));
    setPresentationText(item.presentationText ?? '');
    setPhotoError('');
  };

  const savePhotos = (item: SalesCatalogItemDto) => void act(async () => {
    const validated = validatePhotoUrls(photoRows.map((row) => row.url));
    if (!validated.ok) {
      setPhotoError(validated.error === 'too_many'
        ? tr(`الحد الأقصى ${MAX_CATALOG_PHOTOS} صور لكل منتج.`, `At most ${MAX_CATALOG_PHOTOS} photos per product.`)
        : validated.error === 'duplicate'
          ? tr('رابط صورة مكرر.', 'Duplicate photo URL.')
          : tr('كل روابط الصور يجب أن تكون https صحيحة.', 'Every photo URL must be a valid https URL.'));
      return;
    }
    await salesAgentApi.upsertItem(scope, { ...item, imageUrls: validated.urls, presentationText: presentationText.trim() || undefined });
    setPhotoEditSku('');
    await load();
  }, tr('تم حفظ صور المنتج وعرضه التقديمي.', 'Product photos and presentation saved.'));

  const openTimeline = (orderId: string) => void act(async () => {
    setSelectedOrderId(orderId);
    setTimeline(await salesAgentApi.orderTimeline(scope, orderId));
  });

  if (loading && !health && sources.length === 0 && items.length === 0) {
    return <output className="bb-empty-small">{tr('جارٍ تحميل مزامنة الكتالوج…', 'Loading catalog sync…')}</output>;
  }

  const badge = health ? deriveSyncBadge(health, parkedOrders, eventSummary) : null;
  const badgeLabel = badge ? {
    no_sources: tr('لا مصادر تغذية بعد', 'No feed sources yet'),
    never_synced: tr('لم تتم مزامنة بعد', 'Never synced'),
    healthy: tr('المزامنة سليمة', 'Sync healthy'),
    degraded: tr('المزامنة تحتاج انتباهًا', 'Sync needs attention'),
    failed: tr('المزامنة فاشلة', 'Sync failing'),
  }[badge.state] : '';
  const issues = photoIssues(items, brokenCovers);
  const missingSkus = new Set(issues.map((issue) => issue.sku));
  const editingItem = items.find((item) => item.sku === photoEditSku);
  const statusLabel = (status: string) => tr(
    { pending: 'قيد الانتظار', paid: 'مدفوع', fulfilled: 'مجهّز', shipped: 'تم الشحن', delivered: 'تم التوصيل', cancelled: 'ملغي', refunded: 'مسترد' }[status] ?? status,
    { pending: 'Pending', paid: 'Paid', fulfilled: 'Fulfilled', shipped: 'Shipped', delivered: 'Delivered', cancelled: 'Cancelled', refunded: 'Refunded' }[status] ?? status,
  );
  const runStatusLabel = (status: string) => tr(
    { planned: 'معاينة', applied: 'مطبّقة', failed: 'فاشلة' }[status] ?? status,
    { planned: 'Preview', applied: 'Applied', failed: 'Failed' }[status] ?? status,
  );

  return <div aria-busy={busy}>
    {error && <p className="bb-error" role="alert">{error}</p>}
    {notice && <output className="bb-success">{notice}</output>}

    <section aria-labelledby="cs-health-title">
      <div className="bb-section-head">
        <div>
          <h3 id="cs-health-title">{tr('صحة مزامنة الكتالوج', 'Catalog sync health')}</h3>
          {badge && <span className="bb-status" data-state={badge.state === 'healthy' ? 'configured' : badge.state === 'failed' ? 'insufficient' : 'waiting_provider'}>{badgeLabel}</span>}
        </div>
        <button className="bb-button" type="button" disabled={busy} onClick={() => void load()}><RefreshCw size={16} />{tr('تحديث', 'Refresh')}</button>
      </div>
      {sectionErrors.feed && <p className="bb-error" role="alert">{sectionErrors.feed}</p>}
      {badge && <p className="bb-muted">
        {tr('آخر مزامنة', 'Last sync')}: <bdi>{formatTime(badge.lastSyncAt)}</bdi> · {tr('منتجات قديمة', 'Stale items')}: <bdi>{badge.staleItems}</bdi> ·
        {' '}{tr('صفوف مرفوضة', 'Rejected rows')}: <bdi>{badge.rejectedRows}</bdi> · {tr('تقلبات سعر محجوزة', 'Held price swings')}: <bdi>{badge.heldSwings}</bdi> ·
        {' '}{tr('طلبات بانتظار الفرز', 'Parked orders')}: <bdi>{badge.parkedOrders}</bdi> · {tr('أحداث متجر فاشلة', 'Failed store events')}: <bdi>{badge.failedEvents}</bdi>
      </p>}
      {health?.sources.map((entry) => (
        <div key={entry.source.id} className="bb-tool">
          <strong dir="auto">{entry.source.name}</strong>
          <span>{entry.lastRun
            ? <>{runStatusLabel(entry.lastRun.status)} · <bdi>{formatTime(entry.lastRun.finishedAt ?? entry.lastRun.startedAt)}</bdi></>
            : tr('لا تشغيلات بعد', 'No runs yet')}</span>
          <small>
            {tr('نشطة', 'Active')} <bdi>{entry.activeItems}</bdi> · {tr('متقاعدة', 'Retired')} <bdi>{entry.retiredItems}</bdi> · {tr('قديمة', 'Stale')} <bdi>{entry.staleItems}</bdi>
            {entry.lastRun && <> · {tr('مضاف', 'Added')} <bdi>{entry.lastRun.summary.added}</bdi> · {tr('متغير', 'Changed')} <bdi>{entry.lastRun.summary.changed}</bdi> · {tr('مرفوض', 'Rejected')} <bdi>{entry.lastRun.summary.rejected}</bdi></>}
          </small>
          {entry.lastRun?.error && <small className="bb-error" role="alert">{entry.lastRun.error}</small>}
          {(entry.lastRun?.rejections ?? []).slice(0, 5).map((rejection) => (
            <small key={`${rejection.rowIndex}-${rejection.externalId ?? ''}-${rejection.reason}`} dir="auto">
              {tr('صف مرفوض', 'Rejected row')} <bdi>{rejection.rowIndex}</bdi>{rejection.externalId ? <> (<bdi>{rejection.externalId}</bdi>)</> : null}: {rejection.reason}
            </small>
          ))}
          {(entry.lastRun?.rejections?.length ?? 0) > 5 && <small>{tr(`و${(entry.lastRun?.rejections?.length ?? 0) - 5} أسباب أخرى في المعاينة التالية.`, `and ${(entry.lastRun?.rejections?.length ?? 0) - 5} more reasons in the next preview.`)}</small>}
          <div className="bb-actions">
            <button className="bb-button" type="button" disabled={busy || !entry.source.enabled} onClick={() => runPlan(entry.source)}>{tr('إعادة المعاينة', 'Re-run preview')}</button>
          </div>
        </div>
      ))}
      {events.filter((event) => event.status === 'failed').map((event) => (
        <div key={event.id} className="bb-tool">
          <span dir="ltr">{event.provider} · {event.eventType}</span>
          <small className="bb-error" role="alert">{event.error ?? tr('فشل بدون سبب مسجل', 'Failed with no recorded reason')}</small>
          <div className="bb-actions">
            <button className="bb-button" type="button" disabled={busy} onClick={() => void act(async () => { await salesAgentApi.retryStoreEvent(scope, event.id); await load(); }, tr('أُعيد الحدث إلى قائمة المعالجة.', 'Event re-queued for processing.'))}>{tr('إعادة المحاولة', 'Retry')}</button>
          </div>
        </div>
      ))}
    </section>

    <section aria-labelledby="cs-feed-title">
      <h3 id="cs-feed-title">{tr('مصادر تغذية الكتالوج', 'Catalog feed sources')} <span className="bb-count">{sources.length}</span></h3>
      {sources.length === 0 && !sectionErrors.feed && <p className="bb-muted">{tr('لا مصادر بعد. أضف مصدرًا ليصبح الكتالوج الخارجي هو مصدر الحقيقة للأسعار والمخزون.', 'No sources yet. Add one so the external catalog becomes the source of truth for prices and stock.')}</p>}
      {sources.map((source) => {
        const draft = draftFor(source);
        const plan = plans[source.id];
        const groups = plan ? groupPlanChanges(plan) : null;
        const healthEntry = health?.sources.find((entry) => entry.source.id === source.id);
        return <div key={source.id} className="bb-tool">
          <strong dir="auto">{source.name}</strong>
          <span>{source.enabled ? tr('مفعّل', 'Enabled') : tr('متوقف', 'Disabled')} · {tr('آخر مزامنة', 'Last sync')}: <bdi>{formatTime(healthEntry?.lastRun?.finishedAt ?? source.lastSyncAt)}</bdi>{source.lastSyncStatus ? <> · {runStatusLabel(source.lastSyncStatus)}</> : null}</span>
          <small dir="ltr">{source.url ?? tr('مصدر لصق فقط — الصق المحتوى قبل المعاينة', 'Paste-only source — paste content before previewing')} · {source.format} · {source.currency} · {source.syncIntervalMinutes}m</small>
          <div className="bb-form-row">
            <label>{tr('الاسم', 'Name')}<input dir="auto" value={draft.name} onChange={(e) => setDrafts({ ...drafts, [source.id]: { ...draft, name: e.target.value } })} /></label>
            <label>{tr('رابط التغذية', 'Feed URL')}<input dir="ltr" value={draft.url} onChange={(e) => setDrafts({ ...drafts, [source.id]: { ...draft, url: e.target.value } })} placeholder="https://…" /></label>
            <label>{tr('الصيغة', 'Format')}
              <select value={draft.format} onChange={(e) => setDrafts({ ...drafts, [source.id]: { ...draft, format: feedFormat(e.target.value) } })}>
                <option value="auto">auto</option><option value="json">json</option><option value="csv">csv</option><option value="xml">xml</option>
              </select>
            </label>
            <label>{tr('العملة', 'Currency')}<input dir="ltr" maxLength={8} value={draft.currency} onChange={(e) => setDrafts({ ...drafts, [source.id]: { ...draft, currency: e.target.value } })} /></label>
            <label>{tr('فترة المزامنة (دقائق، 0 = يدوي)', 'Sync interval (minutes, 0 = manual)')}<input inputMode="numeric" dir="ltr" value={draft.syncIntervalMinutes} onChange={(e) => setDrafts({ ...drafts, [source.id]: { ...draft, syncIntervalMinutes: e.target.value } })} /></label>
            <label>{tr('حد تقلب السعر %', 'Price-swing gate %')}<input inputMode="numeric" dir="ltr" value={draft.priceSwingThresholdPct} onChange={(e) => setDrafts({ ...drafts, [source.id]: { ...draft, priceSwingThresholdPct: e.target.value } })} /></label>
            <label><input type="checkbox" checked={draft.enabled} onChange={(e) => setDrafts({ ...drafts, [source.id]: { ...draft, enabled: e.target.checked } })} /> {tr('مفعّل', 'Enabled')}</label>
          </div>
          <h4>{tr('ربط الحقول (حقل الكتالوج ← اسم الحقل في التغذية)', 'Field mapping (catalog field ← feed field name)')}</h4>
          <div className="bb-form-row">
            {mappingRows(source).map((row) => (
              <label key={row.field}><span dir="ltr">{row.field}</span>
                <input dir="ltr" value={draft.mapping[row.field] ?? ''} placeholder={row.field} onChange={(e) => setDrafts({ ...drafts, [source.id]: { ...draft, mapping: { ...draft.mapping, [row.field]: e.target.value } } })} />
              </label>
            ))}
          </div>
          <label>{tr('محتوى تغذية ملصوق (اختياري — يتجاوز الرابط لهذا التشغيل)', 'Pasted feed content (optional — overrides the URL for this run)')}
            <textarea dir="ltr" rows={3} value={pasteContent[source.id] ?? ''} onChange={(e) => setPasteContent({ ...pasteContent, [source.id]: e.target.value })} />
          </label>
          <div className="bb-actions">
            <button className="bb-button" type="button" disabled={busy} onClick={() => saveSource(source)}>{tr('حفظ الإعدادات', 'Save settings')}</button>
            <button className="bb-button" type="button" disabled={busy || !source.enabled} onClick={() => runPlan(source)}>{tr('معاينة الفرق (تجربة جافة)', 'Preview diff (dry run)')}</button>
            <button className="bb-button bb-primary" type="button" disabled={busy || !plan} onClick={() => applyPlan(source)}>{tr('تطبيق على الكتالوج', 'Apply to catalog')}</button>
            <button className="bb-button bb-quiet-danger" type="button" disabled={busy} onClick={() => setConfirmDelete(source.id)}><Trash2 size={15} />{tr('حذف المصدر', 'Delete source')}</button>
          </div>
          {confirmDelete === source.id && <div className="bb-confirm">
            <span>{tr('سيُحذف تعريف المصدر فقط؛ المنتجات المزامنة تبقى في الكتالوج. هل تؤكد؟', 'Only the source definition is deleted; synced products stay in the catalog. Confirm?')}</span>
            <div className="bb-actions">
              <button className="bb-button bb-quiet-danger" type="button" disabled={busy} onClick={() => void act(async () => { await salesAgentApi.deleteFeedSource(scope, source.id); setConfirmDelete(''); await load(); })}>{tr('تأكيد الحذف', 'Confirm delete')}</button>
              <button className="bb-button" type="button" disabled={busy} onClick={() => setConfirmDelete('')}>{tr('إلغاء', 'Cancel')}</button>
            </div>
          </div>}
          {plan && groups && <div>
            <h4>{tr('معاينة الفرق', 'Diff preview')} · <bdi>{formatTime(plan.generatedAt)}</bdi></h4>
            <p className="bb-muted">
              {tr('مضاف', 'Added')} <bdi>{plan.summary.added}</bdi> · {tr('متغير', 'Changed')} <bdi>{plan.summary.changed}</bdi> · {tr('متقاعد', 'Retired')} <bdi>{plan.summary.retired}</bdi> ·
              {' '}{tr('بدون تغيير', 'Unchanged')} <bdi>{plan.summary.unchanged}</bdi> · {tr('مرفوض', 'Rejected')} <bdi>{plan.summary.rejected}</bdi> · {tr('تقلبات محجوزة', 'Held swings')} <bdi>{plan.summary.swingsHeld}</bdi> · {tr('صفوف', 'Rows')} <bdi>{plan.totalRows}</bdi>
            </p>
            {groups.added.map((change) => (
              <small key={`add-${change.sku}`} dir="auto">+ <bdi>{change.sku}</bdi> {change.after?.name} · <bdi>{change.after ? money(change.after.priceCents, change.after.currency) : ''}</bdi> · {tr('مخزون', 'stock')} <bdi>{change.after?.stockCount}</bdi></small>
            ))}
            {groups.changed.map((change) => (
              <small key={`chg-${change.sku}`} dir="auto">~ <bdi>{change.sku}</bdi> {change.after?.name} · {tr('السعر', 'price')} <bdi>{change.before ? money(change.before.priceCents, source.currency) : '—'}</bdi> ← <bdi>{change.after ? money(change.after.priceCents, change.after.currency) : '—'}</bdi> · {tr('المخزون', 'stock')} <bdi>{change.before?.stockCount ?? '—'}</bdi> ← <bdi>{change.after?.stockCount ?? '—'}</bdi></small>
            ))}
            {groups.retired.map((change) => (
              <small key={`ret-${change.sku}`} dir="auto">− <bdi>{change.sku}</bdi> {change.before?.name} · {tr('سيتقاعد (لن يُحذف)', 'will retire (not deleted)')}</small>
            ))}
            {groups.held.map((change) => (
              <label key={`held-${change.sku}`} dir="auto">
                <input
                  type="checkbox"
                  checked={change.confirmationId ? (tickedSwings[source.id] ?? []).includes(change.confirmationId) : false}
                  onChange={(e) => {
                    if (!change.confirmationId) return;
                    const current = new Set(tickedSwings[source.id] ?? []);
                    if (e.target.checked) current.add(change.confirmationId); else current.delete(change.confirmationId);
                    setTickedSwings({ ...tickedSwings, [source.id]: [...current] });
                  }}
                />
                {' '}{tr('تأكيد تقلب سعر', 'Confirm price swing')} <bdi>{change.sku}</bdi>: <bdi>{change.before ? money(change.before.priceCents, source.currency) : '—'}</bdi> ← <bdi>{change.after ? money(change.after.priceCents, change.after.currency) : '—'}</bdi>
                {change.priceSwingPct !== null && change.priceSwingPct !== undefined ? <> (<bdi>{change.priceSwingPct}%</bdi>)</> : null}
              </label>
            ))}
            {plan.rejections.map((rejection) => (
              <small key={`rej-${rejection.rowIndex}-${rejection.externalId ?? ''}-${rejection.reason}`} className="bb-error" dir="auto">{tr('مرفوض', 'Rejected')} · {tr('صف', 'row')} <bdi>{rejection.rowIndex}</bdi>{rejection.externalId ? <> (<bdi>{rejection.externalId}</bdi>)</> : null}: {rejection.reason}</small>
            ))}
            {plan.warnings.map((warning) => (
              <small key={`warn-${warning.rowIndex}-${warning.externalId ?? ''}-${warning.reason}`} dir="auto">{tr('تحذير', 'Warning')} · {tr('صف', 'row')} <bdi>{warning.rowIndex}</bdi>: {warning.reason}</small>
            ))}
            <p className="bb-muted">{tr('التطبيق يعيد حساب الخطة من نفس المصدر؛ التقلبات غير المؤكدة تبقى محجوزة.', 'Apply recomputes the plan from the same source; unconfirmed swings stay held.')}</p>
          </div>}
        </div>;
      })}
      <div className="bb-form-row">
        <label>{tr('اسم مصدر جديد', 'New source name')}<input dir="auto" value={newSource.name} onChange={(e) => setNewSource({ ...newSource, name: e.target.value })} /></label>
        <label>{tr('الرابط', 'URL')}<input dir="ltr" value={newSource.url} onChange={(e) => setNewSource({ ...newSource, url: e.target.value })} placeholder="https://…" /></label>
        <label>{tr('الصيغة', 'Format')}
          <select value={newSource.format} onChange={(e) => setNewSource({ ...newSource, format: feedFormat(e.target.value) })}>
            <option value="auto">auto</option><option value="json">json</option><option value="csv">csv</option><option value="xml">xml</option>
          </select>
        </label>
        <label>{tr('العملة', 'Currency')}<input dir="ltr" maxLength={8} value={newSource.currency} onChange={(e) => setNewSource({ ...newSource, currency: e.target.value })} /></label>
        <button className="bb-button bb-primary" type="button" disabled={busy || !newSource.name.trim()} onClick={createSource}><Plus size={16} />{tr('إضافة مصدر', 'Add source')}</button>
      </div>
    </section>

    <section aria-labelledby="cs-store-title">
      <h3 id="cs-store-title">{tr('اتصالات المتجر', 'Store connections')} <span className="bb-count">{connections.length}</span></h3>
      {sectionErrors.store && <p className="bb-error" role="alert">{sectionErrors.store}</p>}
      {connections.length === 0 && !sectionErrors.store && <p className="bb-muted">{tr('لا اتصالات متجر بعد. اربط متجرًا لتصل طلباته إلى المحادثة.', 'No store connections yet. Connect a store so its orders reach the conversation.')}</p>}
      {connections.map((connection) => {
        const lastOwnEvent = events.find((event) => event.provider === connection.provider);
        const needsCredentials = providerNeedsApiCredentials(connection.provider);
        return <div key={connection.id} className="bb-tool">
          <strong dir="ltr">{connection.provider}</strong>
          <span>{connection.enabled ? tr('متصل', 'Connected') : tr('متوقف', 'Disabled')} · {tr('منذ', 'since')} <bdi>{formatTime(connection.createdAt)}</bdi></span>
          <small dir="ltr">{tr('مسار الـ webhook', 'Webhook path')}: /api/webhooks/store/{scope.brandId}/{connection.provider}</small>
          <small>{tr('آخر حدث', 'Last event')}: <bdi>{formatTime(lastOwnEvent?.receivedAt)}</bdi>{lastOwnEvent ? <> · <span dir="ltr">{lastOwnEvent.eventType}</span> · {lastOwnEvent.status}</> : null}</small>
          {needsCredentials && !connection.apiCredentialsConfigured && <p className="bb-error" role="alert">
            {tr('بيانات اعتماد مطلوبة: تسليمات هذا المتجر الافتراضية تحمل معرف الطلب فقط، وجلب الطلب يحتاج بيانات اعتماد API المتجر التي لا يملكها هذا الاتصال. الطلبات المضمّنة في التسليم تعمل؛ الطلبات ذات المعرف فقط تُسجّل كمتجاهلة حتى تُمنح البيانات.', 'Credentials needed: this store\'s default deliveries carry only the order id, and fetching the order needs store API credentials this connection does not hold. Embedded-order deliveries work; id-only deliveries are logged as ignored until credentials are granted.')}
            {eventSummary && eventSummary.idOnlyIgnored > 0 ? <> {tr(`تسليمات معرف-فقط متجاهلة حتى الآن: ${eventSummary.idOnlyIgnored}.`, `Id-only deliveries ignored so far: ${eventSummary.idOnlyIgnored}.`)}</> : null}
          </p>}
          {needsCredentials && connection.apiCredentialsConfigured && <small>
            {tr('بيانات API للمتجر محفوظة. الطلبات التي تصل بمعرف الطلب فقط تُجلب من المتجر تلقائيًا.', 'Store API credentials saved. Orders that arrive with only an id are fetched from the store automatically.')}
          </small>}
          {needsCredentials && !connection.apiCredentialsConfigured && <div className="bb-form-row">
            <label>{tr('معرّف المتجر (Store ID)', 'Store ID')}<input dir="ltr" inputMode="numeric" value={credentialDrafts[connection.provider]?.storeId ?? ''} onChange={(e) => setCredentialDrafts((prev) => ({ ...prev, [connection.provider]: { storeId: e.target.value, accessToken: prev[connection.provider]?.accessToken ?? '' } }))} /></label>
            <label>{tr('Access token', 'Access token')}<input type="password" dir="ltr" autoComplete="off" value={credentialDrafts[connection.provider]?.accessToken ?? ''} onChange={(e) => setCredentialDrafts((prev) => ({ ...prev, [connection.provider]: { storeId: prev[connection.provider]?.storeId ?? '', accessToken: e.target.value } }))} /></label>
            <button className="bb-button bb-primary" type="button" disabled={busy || !/^\d+$/.test(credentialDrafts[connection.provider]?.storeId?.trim() ?? '') || (credentialDrafts[connection.provider]?.accessToken?.trim().length ?? 0) < 16} onClick={() => void act(async () => {
              const draft = credentialDrafts[connection.provider];
              if (!draft) return;
              await salesAgentApi.saveStoreApiCredentials(scope, connection.provider, draft.storeId.trim(), draft.accessToken.trim());
              setCredentialDrafts((prev) => ({ ...prev, [connection.provider]: { storeId: '', accessToken: '' } }));
              await load();
            }, tr('تم حفظ بيانات API للمتجر.', 'Store API credentials saved.'))}>{tr('حفظ بيانات API', 'Save API credentials')}</button>
          </div>}
          <div className="bb-actions">
            {needsCredentials && connection.apiCredentialsConfigured && <button className="bb-button" type="button" disabled={busy} onClick={() => void act(async () => { await salesAgentApi.clearStoreApiCredentials(scope, connection.provider); await load(); }, tr('تمت إزالة بيانات API للمتجر.', 'Store API credentials removed.'))}>{tr('إزالة بيانات API', 'Remove API credentials')}</button>}
            <button className="bb-button bb-quiet-danger" type="button" disabled={busy} onClick={() => setConfirmDelete(`conn:${connection.provider}`)}><Trash2 size={15} />{tr('قطع الاتصال', 'Disconnect')}</button>
          </div>
          {confirmDelete === `conn:${connection.provider}` && <div className="bb-confirm">
            <span>{tr('سيتوقف استقبال طلبات هذا المتجر؛ الطلبات المسجلة تبقى. هل تؤكد؟', 'This store stops delivering orders; recorded orders stay. Confirm?')}</span>
            <div className="bb-actions">
              <button className="bb-button bb-quiet-danger" type="button" disabled={busy} onClick={() => void act(async () => { await salesAgentApi.deleteStoreConnection(scope, connection.provider); setConfirmDelete(''); await load(); })}>{tr('تأكيد القطع', 'Confirm disconnect')}</button>
              <button className="bb-button" type="button" disabled={busy} onClick={() => setConfirmDelete('')}>{tr('إلغاء', 'Cancel')}</button>
            </div>
          </div>}
        </div>;
      })}
      <div className="bb-form-row">
        <label>{tr('المزود', 'Provider')}
          <select value={newConnection.provider} onChange={(e) => setNewConnection({ ...newConnection, provider: e.target.value })}>
            <option value="generic">generic</option><option value="nuvemshop">nuvemshop</option><option value="tiendanube">tiendanube</option>
          </select>
        </label>
        <label>{tr('سر توقيع الـ webhook', 'Webhook signing secret')}<input type="password" dir="ltr" value={newConnection.secret} onChange={(e) => setNewConnection({ ...newConnection, secret: e.target.value })} autoComplete="off" /></label>
        <button className="bb-button bb-primary" type="button" disabled={busy || newConnection.secret.length < 8} onClick={createConnection}><Plus size={16} />{tr('ربط المتجر', 'Connect store')}</button>
      </div>
      {Object.entries(webhookPaths).map(([provider, path]) => (
        <small key={provider} dir="ltr">{provider}: {path}</small>
      ))}
      <h4>{tr('أحدث تسليمات المتجر', 'Recent store deliveries')}</h4>
      {events.length === 0 && !sectionErrors.store && <p className="bb-muted">{tr('لا تسليمات بعد.', 'No deliveries yet.')}</p>}
      {events.slice(0, 10).map((event) => (
        <div key={event.id} className="bb-tool">
          <span dir="ltr">{event.provider} · {event.eventType}</span>
          <small><bdi>{formatTime(event.receivedAt)}</bdi> · {event.status}{event.error ? <> · <span dir="auto">{event.error}</span></> : null}</small>
        </div>
      ))}
    </section>

    <section aria-labelledby="cs-photos-title">
      <h3 id="cs-photos-title">{tr('صور المنتجات والعرض التقديمي', 'Product photos & presentations')} <span className="bb-count">{items.length}</span></h3>
      {sectionErrors.photos && <p className="bb-error" role="alert">{sectionErrors.photos}</p>}
      {items.length === 0 && !sectionErrors.photos && <p className="bb-muted">{tr('لا منتجات في الكتالوج بعد.', 'No catalog products yet.')}</p>}
      {issues.length > 0 && <p className="bb-error" role="alert">{tr(`${issues.length} منتجًا يصل للعميل بدون صورة سليمة.`, `${issues.length} products reach customers without a working photo.`)}</p>}
      {items.map((item) => (
        <div key={item.sku} className="bb-tool">
          {item.imageUrls?.[0] && safePhotoUrl(item.imageUrls[0]) && !brokenCovers.has(item.sku)
            ? <img className="cs-thumb" src={safePhotoUrl(item.imageUrls[0])} alt={item.name} loading="lazy" onError={() => setBrokenCovers(new Set([...brokenCovers, item.sku]))} />
            : <span className="cs-thumb cs-thumb-empty" aria-hidden="true"><ImageOff size={18} /></span>}
          <strong dir="auto">{item.name}</strong>
          <span dir="ltr">{item.sku}</span>
          <small>
            <bdi>{money(item.priceCents, item.currency)}</bdi> · {tr('مخزون', 'stock')} <bdi>{item.stockCount}</bdi> · {item.source ?? 'manual'} ·
            {' '}{tr('صور', 'photos')} <bdi>{item.imageUrls?.length ?? 0}</bdi>
            {missingSkus.has(item.sku) ? <> · <strong>{tr('بدون صورة سليمة', 'No working photo')}</strong></> : null}
            {item.presentationText ? <> · {tr('عرض صوتي جاهز', 'Voice presentation ready')}</> : <> · {tr('لا عرض صوتي', 'No voice presentation')}</>}
          </small>
          <div className="bb-actions">
            <button className="bb-button" type="button" disabled={busy} onClick={() => openPhotoEditor(item)}>{tr('إدارة الصور والعرض', 'Manage photos & presentation')}</button>
          </div>
        </div>
      ))}
      {editingItem && <div>
        <h4>{tr('تحرير', 'Editing')} <span dir="auto">{editingItem.name}</span> (<span dir="ltr">{editingItem.sku}</span>)</h4>
        {editingItem.source === 'feed' && <p className="bb-muted">{tr('هذا المنتج تملكه تغذية؛ تعديلات الصور اليدوية ستُستبدل في المزامنة التالية إن حملت التغذية صورًا.', 'A feed owns this product; manual photo edits are replaced on the next sync if the feed carries photos.')}</p>}
        {photoError && <p className="bb-error" role="alert">{photoError}</p>}
        {photoRows.map((row, index) => (
          <div key={row.id} className="bb-form-row">
            <label>{index === 0 ? tr('الصورة الرئيسية (الغلاف)', 'Cover photo') : tr(`صورة ${index + 1}`, `Photo ${index + 1}`)}
              <input dir="ltr" value={row.url} placeholder="https://…" onChange={(e) => setPhotoRows(photoRows.map((entry) => entry.id === row.id ? { ...entry, url: e.target.value } : entry))} />
            </label>
            {index > 0 && <button className="bb-button" type="button" disabled={busy} onClick={() => setPhotoRows([row, ...photoRows.filter((entry) => entry.id !== row.id)])}>{tr('اجعلها الغلاف', 'Make cover')}</button>}
            <button className="bb-button bb-quiet-danger" type="button" disabled={busy} onClick={() => setPhotoRows(photoRows.filter((entry) => entry.id !== row.id))}>{tr('إزالة', 'Remove')}</button>
          </div>
        ))}
        <div className="bb-actions">
          <button className="bb-button" type="button" disabled={busy || photoRows.filter((row) => row.url.trim()).length >= MAX_CATALOG_PHOTOS} onClick={() => setPhotoRows([...photoRows, { id: crypto.randomUUID(), url: '' }])}><Plus size={15} />{tr('إضافة صورة', 'Add photo')}</button>
        </div>
        <label>{tr('نص العرض الصوتي المعتمد من المالك', 'Owner-approved voice presentation script')}
          <textarea dir="auto" rows={3} maxLength={1000} value={presentationText} onChange={(e) => setPresentationText(e.target.value)} />
        </label>
        <h4>{tr('كما يراه العميل', 'As the customer sees it')}</h4>
        <div className="cs-preview">
          {(() => {
            const previewUrl = photoRows.map((row) => safePhotoUrl(row.url)).find(Boolean);
            return previewUrl
              ? <img className="cs-preview-img" src={previewUrl} alt={editingItem.name} />
              : <span className="cs-thumb cs-thumb-empty" aria-hidden="true"><ImageOff size={18} /></span>;
          })()}
          <strong dir="auto">{editingItem.name}</strong>
          <span><bdi>{money(editingItem.priceCents, editingItem.currency)}</bdi>{editingItem.stockCount > 0 ? <> · {tr('متوفر', 'In stock')}</> : <> · {tr('غير متوفر', 'Out of stock')}</>}</span>
          {editingItem.benefits.length > 0 && <small dir="auto">{editingItem.benefits.join(' · ')}</small>}
          {presentationText.trim()
            ? <small dir="auto">{tr('رسالة صوتية', 'Voice note')}: {presentationText.trim()}</small>
            : <small>{tr('بدون عرض صوتي — سيصل العميل الصورة والنص فقط.', 'No voice presentation — the customer gets the photo and text only.')}</small>}
        </div>
        <div className="bb-actions">
          <button className="bb-button bb-primary" type="button" disabled={busy} onClick={() => savePhotos(editingItem)}>{tr('حفظ الصور والعرض', 'Save photos & presentation')}</button>
          <button className="bb-button" type="button" disabled={busy} onClick={() => setPhotoEditSku('')}>{tr('إلغاء', 'Cancel')}</button>
        </div>
      </div>}
    </section>

    <section aria-labelledby="cs-orders-title">
      <h3 id="cs-orders-title">{tr('طلبات المتجر وخطها الزمني', 'Store orders & timeline')} <span className="bb-count">{orders.length}</span></h3>
      {sectionErrors.orders && <p className="bb-error" role="alert">{sectionErrors.orders}</p>}
      {orders.length === 0 && !sectionErrors.orders && <p className="bb-muted">{tr('لا طلبات متجر بعد.', 'No store orders yet.')}</p>}
      {orders.map((order) => (
        <div key={order.id} className="bb-tool">
          <strong dir="ltr">#{order.externalId}</strong>
          <span>{statusLabel(order.status)} · <bdi>{money(order.totalCents, order.currency)}</bdi></span>
          <small>
            <span dir="ltr">{order.provider}</span> · <bdi>{formatTime(order.updatedAt)}</bdi>
            {order.customerName ? <> · <span dir="auto">{order.customerName}</span></> : null}
            {order.parked ? <> · <strong>{tr('بانتظار الفرز', 'Parked for triage')}{order.parkedReason ? `: ${order.parkedReason}` : ''}</strong></> : null}
          </small>
          <small dir="auto">{order.items.map((entry) => `${entry.name} ×${entry.qty}`).join(' · ')}</small>
          {order.parked && <div className="bb-actions">
            <input
              aria-label={tr('رقم هاتف العميل أو معرف المحادثة', 'Customer phone or chat ID')}
              dir="ltr"
              value={assignTarget[order.id] ?? ''}
              onChange={(e) => setAssignTarget({ ...assignTarget, [order.id]: e.target.value })}
              placeholder="+20… / chat-id"
            />
            <button className="bb-button" type="button" disabled={busy || !(assignTarget[order.id] ?? '').trim()} onClick={() => void act(async () => { await salesAgentApi.assignOrder(scope, order.id, { phone: assignTarget[order.id] }); await load(); }, tr('رُبط الطلب بالعميل.', 'Order linked to the customer.'))}>{tr('ربط بالعميل', 'Link to customer')}</button>
          </div>}
          <div className="bb-actions">
            <button className="bb-button" type="button" disabled={busy} onClick={() => openTimeline(order.id)}>{tr('عرض الخط الزمني', 'View timeline')}</button>
          </div>
          {selectedOrderId === order.id && timeline && <div>
            <ol className="cs-steps" aria-label={tr('مراحل الطلب', 'Order stages')}>
              {ORDER_LIFECYCLE.map((step, index) => (
                <li key={step} data-state={lifecycleStep(timeline.order.status) >= index ? 'done' : 'todo'}>{statusLabel(step)}</li>
              ))}
              {(timeline.order.status === 'cancelled' || timeline.order.status === 'refunded') && <li data-state="done">{statusLabel(timeline.order.status)}</li>}
            </ol>
            <ol className="cs-timeline">
              {timeline.entries.map((entry) => (
                <li key={`${entry.kind}-${entry.at}-${entry.eventType ?? ''}-${entry.status ?? ''}`}>
                  <bdi>{formatTime(entry.at)}</bdi> · {entry.kind === 'order_created'
                    ? tr('أُنشئ الطلب', 'Order created')
                    : entry.kind === 'payment_confirmed'
                      ? tr('تأكد الدفع', 'Payment confirmed')
                      : entry.kind === 'order_updated'
                        ? tr('حُدّث الطلب', 'Order updated')
                        : <><span dir="ltr">{entry.eventType}</span> · {entry.status}</>}
                  {entry.error ? <> · <span dir="auto">{entry.error}</span></> : null}
                </li>
              ))}
            </ol>
          </div>}
        </div>
      ))}
    </section>
  </div>;
}
