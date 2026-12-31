import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowLeft, BookOpen, Database, Link2, MessageSquare, Plus, RefreshCw, Search, TrendingUp } from 'lucide-react';
import { ApiError, brandBrainApi, type BrandScope, type BrandSourceInput } from '../api/client';
import { useLocale } from '../locale-context';
import { confirmDialog } from './confirm';
import { PipelineIntelligencePanel } from './PipelineIntelligencePanel';
import { TransferClaimsPanel } from './TransferClaimsPanel';
import { CatalogSyncPanel } from './CatalogSyncPanel';
import { DeliveryZonesPanel } from './DeliveryZonesPanel';
import { AttributionPanel } from './AttributionPanel';
import { Tabs, TabsContent, TabsList, TabsTrigger } from './ui/tabs';

type Snapshot = Awaited<ReturnType<typeof brandBrainApi.load>>;
type Source = Snapshot['sources'][number];
type Retrieval = Awaited<ReturnType<typeof brandBrainApi.retrieve>>;
type Resolution = Awaited<ReturnType<typeof brandBrainApi.simulate>>;
type View = 'sources' | 'integrations' | 'test' | 'pipeline' | 'catalog';
const MAX_SOURCE_BYTES = 1024 * 1024;
const emptySource: BrandSourceInput = { type: 'faq', authority: 'official', locator: '', content: '' };

function errorMessage(error: unknown, tr: (ar: string, en: string) => string) {
  if (error instanceof ApiError && error.status === 401) return tr('رمز وصول المالك غير صالح.', 'Invalid owner access token.');
  if (error instanceof ApiError && error.status === 503) return tr('الخدمة غير متاحة أو لم تُهيأ على الخادم.', 'Service unavailable or not configured on the server.');
  return error instanceof Error ? error.message : tr('تعذر إكمال الطلب.', 'Unable to complete request.');
}

function SourceEditor({ input, onChange, onSubmit, onCancel, busy, stale, replacing }: {
  input: BrandSourceInput; onChange: (input: BrandSourceInput) => void; onSubmit: (event: FormEvent) => void;
  onCancel: () => void; busy: boolean; stale: boolean; replacing: boolean;
}) {
  const { tr } = useLocale();
  const bytes = new TextEncoder().encode(input.content).byteLength;
  const tooLarge = bytes > MAX_SOURCE_BYTES;
  return <form className="bb-editor" onSubmit={onSubmit} aria-labelledby="bb-editor-title">
    <div className="bb-section-head"><div><h3 id="bb-editor-title">{replacing ? tr('استبدال محتوى المصدر', 'Replace source content') : tr('إضافة مصدر', 'Add knowledge source')}</h3>
      <p>{replacing ? tr('أدخل المحتوى الكامل الجديد. يُحتفظ بالإصدارات السابقة.', 'Enter the full replacement content. Previous versions are retained.') : tr('يُحدّث المصدر الحالي إذا تطابق الاسم والنوع.', 'The same name and type update an existing source.')}</p></div></div>
    <fieldset disabled={busy}>
      <div className="bb-form-row">
        <label>{tr('نوع المصدر', 'Source type')}<select aria-label={tr('نوع المصدر', 'Source type')} disabled={replacing} value={input.type} onChange={e => { const type = e.target.value; if (type === 'faq' || type === 'text' || type === 'csv') onChange({...input,type}); }}><option value="faq">FAQ</option><option value="text">{tr('نص', 'Text')}</option><option value="csv">CSV</option></select></label>
        <label>{tr('درجة الاعتماد', 'Authority')}<select aria-label={tr('درجة الاعتماد', 'Authority')} value={input.authority} onChange={e => { const authority = e.target.value; if (authority === 'official' || authority === 'working' || authority === 'external') onChange({...input,authority}); }}><option value="official">{tr('رسمي', 'Official')}</option><option value="working">{tr('مسودة', 'Working')}</option><option value="external">{tr('مرجع خارجي', 'External')}</option></select></label>
      </div>
      <label>{tr('اسم أو عنوان المصدر', 'Source name or reference')}<input required maxLength={256} readOnly={replacing} value={input.locator} onChange={e => onChange({...input,locator:e.target.value})} placeholder={tr('سياسة الشحن', 'Shipping policy')}/></label>
      <label>{tr('محتوى المعرفة', 'Knowledge content')}<textarea aria-describedby="bb-source-limit" aria-invalid={tooLarge || undefined} required rows={7} dir="auto" value={input.content} onChange={e => onChange({...input,content:e.target.value})} placeholder={tr('أضف السياسة أو الأسئلة والإجابات هنا', 'Paste policy text or questions and answers')}/></label>
      <p id="bb-source-limit" className={tooLarge ? "bb-error" : "bb-muted"}>{tr('الحد الأقصى 1 ميجابايت. لا تضف كلمات مرور أو بيانات عملاء حساسة.', 'Maximum 1 MB. Do not include passwords or sensitive customer data.')} <bdi>{Math.ceil(bytes / 1024)} / 1024 KB</bdi>{tooLarge && <span role="alert"> {tr('المحتوى يتجاوز الحد المسموح.', 'Content exceeds the limit.')}</span>}</p>
      <div className="bb-actions"><button className="bb-button bb-primary" type="submit" disabled={stale || tooLarge || !input.locator.trim() || !input.content.trim()}>{busy ? tr('جارٍ الحفظ…', 'Saving…') : tr('حفظ المصدر', 'Save source')}</button><button className="bb-button" type="button" onClick={onCancel}>{tr('إلغاء', 'Cancel')}</button></div>
    </fieldset>
  </form>;
}

export function BrandWorkspace({ scope, initial }: { scope: BrandScope; initial: Snapshot }) {
  const { tr, language, direction } = useLocale();
  const [snapshot, setSnapshot] = useState(initial);
  const [view, setView] = useState<View>('sources');
  const [editor, setEditor] = useState<BrandSourceInput | null>(null);
  const [replacing, setReplacing] = useState(false);
  const [filter, setFilter] = useState('');
  const [confirm, setConfirm] = useState<string | null>(null);
  const [sheetId, setSheetId] = useState('');
  const [gid, setGid] = useState('');
  const [question, setQuestion] = useState('');
  const [goal, setGoal] = useState('');
  const [retrieval, setRetrieval] = useState<Retrieval | null>(null);
  const [resolution, setResolution] = useState<Resolution | null>(null);
  const [busy, setBusy] = useState(false);
  const [stale, setStale] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [operation, setOperation] = useState<'search' | 'simulate' | null>(null);
  const goalRef = useRef<HTMLTextAreaElement>(null);
  const addRef = useRef<HTMLButtonElement>(null);
  const lock = useRef(false);
  const run = async (action: () => Promise<void>, kind: 'search' | 'simulate' | null = null) => {
    if (lock.current) return;
    lock.current = true; setBusy(true); setOperation(kind); setError(''); setNotice('');
    try { await action(); }
    catch (err) { setError(errorMessage(err, tr)); }
    finally { lock.current = false; setBusy(false); setOperation(null); }
  };
  const refresh = async () => {
    try { setSnapshot(await brandBrainApi.load(scope)); setStale(false); setRetrieval(null); setResolution(null); }
    catch (err) { setStale(true); setRetrieval(null); setResolution(null); throw err; }
  };
  const invalidateTests = () => { setRetrieval(null); setResolution(null); };
  const refreshAfterWrite = async () => {
    invalidateTests();
    try { await refresh(); }
    catch { setError(tr('تم حفظ التغيير لكن تعذر تحديث العرض. أعد التحديث.', 'Change saved, but refresh failed. Refresh before continuing.')); }
  };
  const changeView = (value: string) => {
    if (lock.current || (value !== 'sources' && value !== 'integrations' && value !== 'test' && value !== 'pipeline' && value !== 'catalog')) return;
    setView(value); setConfirm(null); setError(''); setNotice('');
  };
  const cancelEditor = () => { setEditor(null); setReplacing(false); requestAnimationFrame(() => addRef.current?.focus()); };
  const openTest = () => { changeView('test'); requestAnimationFrame(() => goalRef.current?.focus()); };

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!editor || stale || !editor.locator.trim() || !editor.content.trim()) return;
    const input = {...editor,locator: replacing ? editor.locator : editor.locator.trim()};
    if (!replacing && snapshot.sources.some(source => source.type === input.type && source.locator === input.locator) && !(await confirmDialog({ title: tr('استبدال المصدر الموجود؟', 'Replace the existing source?'), description: tr('يوجد مصدر بهذا الاسم والنوع، وسيتم استبدال محتواه.', 'A source with this name and type exists; its content will be replaced.'), confirmLabel: tr('استبدال', 'Replace'), tone: 'danger' }))) return;
    void run(async () => {
      if (new TextEncoder().encode(input.content).byteLength > MAX_SOURCE_BYTES) throw new Error(tr('المحتوى يتجاوز 1 ميجابايت.', 'Content exceeds 1 MB.'));
      const result = await brandBrainApi.save(scope,input);
      setEditor(null); setReplacing(false);
      setNotice(result.changed ? tr('تم حفظ إصدار جديد.', 'New source version saved.') : tr('المصدر مطابق للإصدار الحالي.', 'Source unchanged.'));
      await refreshAfterWrite();
    });
  };
  const retire = (source: Source) => void run(async () => {
    if (stale) return;
    const result = await brandBrainApi.retire(scope,source.sourceId);
    if (!result.retired || result.sourceId !== source.sourceId) throw new Error(tr('لم تتم إزالة المصدر.', 'Source was not retired.'));
    setConfirm(null); setNotice(tr('تم استبعاد المصدر من البحث.', 'Source retired from retrieval.'));
    await refreshAfterWrite();
  });
  const connect = (e: FormEvent) => {
    e.preventDefault();
    if (stale || !/^[A-Za-z0-9_-]{8,160}$/.test(sheetId.trim()) || (gid.trim() && !/^\d{1,15}$/.test(gid.trim()))) return;
    void run(async () => {
      const result = await brandBrainApi.connect(scope,sheetId.trim(),gid.trim() || undefined);
      if (!result.connected || result.brandId !== scope.brandId || result.tool !== 'inventory.lookup') throw new Error(tr('لم يتم تسجيل الموصل.', 'Connector was not registered.'));
      setSheetId(''); setGid('');
      setNotice(tr('تم تسجيل الإعداد. اختبر SKU للتحقق من الوصول إلى الجدول.', 'Configuration saved. Test a SKU to verify sheet access.'));
      await refreshAfterWrite();
    });
  };
  const search = (e: FormEvent) => {
    e.preventDefault(); if (stale || !question.trim()) return; setRetrieval(null);
    void run(async () => { setRetrieval(await brandBrainApi.retrieve(scope,question.trim())); }, 'search');
  };
  const simulate = (e: FormEvent) => {
    e.preventDefault(); if (stale || !goal.trim()) return; setResolution(null);
    void run(async () => { setResolution(await brandBrainApi.simulate(scope,goal.trim())); }, 'simulate');
  };
  const sourceName = (id: string) => snapshot.sources.find(source => source.sourceId === id)?.locator ?? id;
  const authorityName = (authority: Source['authority']) => authority === 'official' ? tr('رسمي','Official') : authority === 'working' ? tr('مسودة','Working') : tr('خارجي','External');
  const formatDate = (timestamp: number) => new Intl.DateTimeFormat(language === 'ar' ? 'ar' : 'en', {dateStyle:'medium',timeStyle:'short'}).format(timestamp);
  const visible = snapshot.sources.filter(source => source.locator.toLocaleLowerCase().includes(filter.trim().toLocaleLowerCase()));
  const inventory = snapshot.tools.some(tool => tool.name === 'inventory.lookup' && tool.kind === 'read');
  const views: Array<{id: View; label: string; icon: typeof BookOpen}> = [
    {id:'sources',label:tr('مصادر المعرفة','Knowledge sources'),icon:BookOpen},
    {id:'integrations',label:tr('التكاملات','Integrations'),icon:Link2},
    {id:'test',label:tr('البحث والمحاكاة','Search & simulation'),icon:MessageSquare},
    {id:'pipeline',label:tr('ذكاء خط المبيعات','Pipeline intelligence'),icon:TrendingUp},
    {id:'catalog',label:tr('مزامنة الكتالوج والمتجر','Catalog & store sync'),icon:Database},
  ];
  return <>
    <div className="bb-scope"><span>{tr('مساحة العمل','Workspace')}: <bdi>{scope.brandId}</bdi></span>
      <button className="bb-button" type="button" disabled={busy} onClick={() => void run(refresh)}><RefreshCw size={16}/>{busy ? tr('جارٍ العمل…','Working…') : tr('تحديث','Refresh')}</button></div>
    <Tabs value={view} dir={direction} onValueChange={changeView} className="bb-tabs-root">
      <TabsList className="bb-nav" aria-label={tr('أقسام التخصيص','Customization sections')}>{views.map(({id,label,icon:Icon}) => <TabsTrigger key={id} value={id} disabled={busy} className="bb-tab"><Icon size={17} aria-hidden="true"/>{label}</TabsTrigger>)}</TabsList>
    {error && <p className="bb-error" role="alert" dir="auto">{error}</p>}
    {notice && <output className="bb-success">{notice}</output>}
    {stale && <p className="bb-error" role="alert">{tr('البيانات المعروضة من آخر تحديث ناجح. حدّث قبل إجراء تغييرات أخرى.', 'Showing the last successful snapshot. Refresh before making more changes.')}</p>}
    <TabsContent value="sources" className="bb-panel" aria-labelledby="bb-sources-title" aria-busy={busy}>
      <div className="bb-section-head"><div><h2 id="bb-sources-title">{tr('مصادر المعرفة','Knowledge sources')} <span className="bb-count">{snapshot.sources.length}</span></h2><p>{tr('راجع المعرفة الحالية وأضف أو استبدل المصادر التي يعتمد عليها الوكيل.', 'Review the knowledge library and add or replace sources available to the agent.')}</p></div><button className="bb-button bb-primary" type="button" ref={addRef} disabled={busy || stale || editor !== null} onClick={() => {setConfirm(null);setReplacing(false);setEditor({...emptySource});}}><Plus size={17}/>{tr('إضافة مصدر','Add source')}</button></div>
      {snapshot.conflicts.length > 0 && <section className="bb-conflicts" aria-labelledby="bb-conflicts-title"><h3 id="bb-conflicts-title">{tr('تعارض في سياسة الإرجاع','Return policy conflict')}</h3>{snapshot.conflicts.map(conflict => <div key={conflict.field}><p>{tr('مدد مختلفة للإرجاع بالأيام:', 'Conflicting return periods in days:')} <bdi>{conflict.values.join(' / ')}</bdi></p><ul>{conflict.sourceIds.map(id => <li key={id} dir="auto">{sourceName(id)}</li>)}</ul></div>)}<p>{tr('استبدل المحتوى أو استبعد المصدر القديم قبل الاعتماد على هذه السياسة.', 'Replace the content or retire an outdated source before relying on this policy.')}</p></section>}
      {editor && <SourceEditor input={editor} replacing={replacing} busy={busy} stale={stale} onChange={setEditor} onSubmit={save} onCancel={cancelEditor}/>}
      {snapshot.sources.length > 0 && <label className="bb-filter">{tr('البحث باسم المصدر','Find a source')}<span><Search size={17}/><input value={filter} onChange={e=>setFilter(e.target.value)} placeholder={tr('ابحث في المصادر','Search sources')}/></span></label>}
      {visible.length === 0 ? <div className="bb-empty"><strong>{snapshot.sources.length ? tr('لا توجد نتائج مطابقة','No matching sources') : tr('لم تضف مصادر بعد','No sources yet')}</strong><p>{snapshot.sources.length ? tr('جرّب اسمًا آخر.','Try another source name.') : tr('أضف سياسة أو أسئلة شائعة لتصبح متاحة في البحث.','Add a policy or FAQ to make it available for retrieval.')}</p>{snapshot.sources.length > 0 && <button className="bb-button" type="button" onClick={() => setFilter('')}>{tr('مسح البحث','Clear search')}</button>}</div> :
        <div className="bb-library">{visible.map(source => <article className="bb-source" key={source.sourceId}>
          <div className="bb-source-main"><strong dir="auto">{source.locator}</strong><span className="bb-muted"><bdi>{source.type.toUpperCase()}</bdi> · {authorityName(source.authority)}</span></div>
          <div className="bb-source-meta"><span>{tr('آخر إصدار','Last version')} <bdi>{formatDate(source.lastChecked)}</bdi></span><span>{tr('الإصدار','Version')} <code dir="ltr" title={source.versionId}>{source.versionId.slice(0,8)}</code></span></div>
          <div className="bb-actions"><button type="button" className="bb-button" disabled={busy || stale || editor !== null} onClick={() => {setConfirm(null);setReplacing(true);setEditor({type:source.type,authority:source.authority,locator:source.locator,content:''});}}>{tr('استبدال','Replace')}</button><button type="button" className="bb-button bb-quiet-danger" disabled={busy || stale || editor !== null} onClick={() => setConfirm(source.sourceId)}>{tr('استبعاد','Retire')}</button></div>
          {confirm === source.sourceId && <div className="bb-confirm"><span>{tr('سيُستبعد المصدر من النتائج مع الاحتفاظ بسجل الإصدارات. هل تؤكد؟','Remove this source from retrieval while retaining its version history?')}</span><div className="bb-actions"><button className="bb-button bb-quiet-danger" disabled={busy || stale} type="button" onClick={() => retire(source)}>{tr('تأكيد الاستبعاد','Confirm retirement')}</button><button className="bb-button" type="button" disabled={busy} onClick={() => setConfirm(null)}>{tr('إلغاء','Cancel')}</button></div></div>}
        </article>)}</div>}
    </TabsContent>
    <TabsContent value="integrations" className="bb-panel" aria-labelledby="bb-integrations-title" aria-busy={busy}>
      <div className="bb-section-head"><div><h2 id="bb-integrations-title">{tr('ربط المخزون','Inventory connector')}</h2><p>{tr('مصدر مباشر لقراءة كمية المنتج وسعره عند البحث برقم SKU.','Read product quantity and price by exact SKU.')}</p></div><span className="bb-status" data-state={inventory ? "configured" : "inactive"}>{inventory ? tr('الإعداد مسجل','Configured') : tr('غير مهيأ','Not configured')}</span></div>
      <div className="bb-two-col"><form className="bb-form" onSubmit={connect}><h3>Google Sheets</h3><p>{tr('يجب أن يكون تصدير CSV متاحًا للقراءة. الأعمدة المطلوبة: sku، stock، price. ويمكن إضافة currency وname.','CSV export must be readable. Required columns: sku, stock, price. Optional: currency and name.')}</p><p className="bb-muted">{tr('لا تنشر بيانات عملاء خاصة. تسجيل الإعداد لا يثبت الوصول للجدول.','Never publish private customer data. Saving the configuration does not verify access.')}</p><fieldset disabled={busy || stale}><label>Google Sheets ID<input required minLength={8} maxLength={160} pattern="[A-Za-z0-9_\-]+" dir="ltr" value={sheetId} onChange={e=>setSheetId(e.target.value)} placeholder="1AbCdEf..."/></label><label>{tr('معرف ورقة العمل (اختياري)','Worksheet GID (optional)')}<input pattern="[0-9]{1,15}" inputMode="numeric" maxLength={15} dir="ltr" value={gid} onChange={e=>setGid(e.target.value)} placeholder="0"/></label><button className="bb-button bb-primary" type="submit" disabled={!/^[A-Za-z0-9_-]{8,160}$/.test(sheetId.trim()) || (!!gid.trim() && !/^\d{1,15}$/.test(gid.trim()))}>{inventory ? tr('تحديث الإعداد','Update configuration') : tr('ربط الجدول','Connect sheet')}</button></fieldset></form>
        <div className="bb-tools"><h3>{tr('الأدوات المسجلة','Registered tools')} <span className="bb-count">{snapshot.tools.length}</span></h3>{snapshot.tools.length ? snapshot.tools.map(tool => <div className="bb-tool" key={tool.name}><code dir="ltr">{tool.name}</code><span>{tool.kind==='read' ? tr('قراءة','Read') : tr('كتابة','Write')}</span><small dir="ltr">{tool.scope}</small></div>) : <p>{tr('لا توجد أدوات مسجلة لهذه العلامة.','No tools registered for this brand.')}</p>}<button className="bb-button" type="button" disabled={busy} onClick={openTest}>{tr('انتقل إلى اختبار الوكيل','Open agent test')}</button></div></div>
    </TabsContent>
    <TabsContent value="test" className="bb-panel" aria-labelledby="bb-test-title" aria-busy={busy}>
      <div className="bb-section-head"><div><h2 id="bb-test-title">{tr('البحث والمحاكاة','Search & simulation')}</h2><p>{tr('افحص الأدلة أولًا، ثم جرّب رد الوكيل دون إرسال رسالة واتساب.','Inspect retrieved evidence, then test a Brand Brain resolution without sending WhatsApp.')}</p></div></div>
      <div className="bb-two-col"><div className="bb-form"><h3>{tr('بحث الأدلة','Evidence search')}</h3><form className="bb-form" onSubmit={search}><label>{tr('سؤال البحث','Search question')}<textarea required rows={3} maxLength={2000} dir="auto" value={question} onChange={e=>{setQuestion(e.target.value);setRetrieval(null);}} disabled={busy || stale}/></label><button className="bb-button bb-primary" disabled={busy || stale || !question.trim()} type="submit">{operation === 'search' ? tr('جارٍ البحث…','Searching…') : tr('بحث','Search')}</button></form>
      {retrieval ? <output className="bb-result"><strong className="bb-status" data-state={retrieval.answerability}>{retrieval.answerability==='supported' ? tr('أدلة متاحة','Evidence found') : tr('أدلة غير كافية','Insufficient evidence')}</strong><p className="bb-muted">{tr('نتائج البحث وليست درجة ثقة في صحة الرد.','Retrieval results, not a confidence score for reply correctness.')}</p>{retrieval.evidence.map(item=><article key={JSON.stringify([item.sourceId,item.versionId,item.location])}><strong dir="auto">{sourceName(item.sourceId)}</strong><p dir="auto">{item.text}</p><span className="bb-muted">{authorityName(item.authority)} · <bdi>{item.location}</bdi> · <code dir="ltr">{item.versionId.slice(0,8)}</code></span></article>)}</output> : <output className="bb-empty-small">{operation === 'search' ? tr('جارٍ البحث عن الأدلة…','Retrieving evidence…') : tr('ستظهر المصادر والنصوص المطابقة هنا.','Matching sources and excerpts appear here.')}</output>}</div>
      <div className="bb-form"><h3>{tr('محاكاة الوكيل','Agent dry-run')}</h3><form className="bb-form" onSubmit={simulate}><label>{tr('طلب العميل التجريبي','Sample customer request')}<textarea ref={goalRef} required rows={3} maxLength={2000} dir="auto" value={goal} onChange={e=>{setGoal(e.target.value);setResolution(null);}} placeholder={tr('هل SKU-42 موجود؟','Is SKU-42 available?')} disabled={busy || stale}/></label><button className="bb-button bb-primary" disabled={busy || stale || !goal.trim()} type="submit">{operation === 'simulate' ? tr('جارٍ الاختبار…','Testing…') : tr('جرّب بدون إرسال','Test without sending')}</button></form><p className="bb-muted">{tr('تستخدم المحاكاة أدوات القراءة وقد تتصل بمصادر خارجية وتسجل التنفيذ. لا تحاكي مسار المحادثات الحية بالكامل ولا ترسل واتساب.','The dry-run may query configured read tools or external sources and records a workflow. It does not reproduce the full live conversation pipeline or send WhatsApp.')}</p>
      {resolution ? <div className="bb-result"><output className="bb-status" data-state={resolution.status}>{resolution.status==='answered' ? tr('تمت الإجابة','Answered') : resolution.status==='clarification' ? tr('يحتاج توضيحًا','Needs clarification') : tr('بانتظار المزود','Waiting for provider')}</output><p className="bb-reply" dir="auto">{resolution.reply}</p><h4>{tr('الأدلة المستخدمة','Evidence used')}</h4>{resolution.evidence.length ? resolution.evidence.map((item,index)=><article key={JSON.stringify([item.kind,item.source,item.versionId,index])}><strong>{item.kind==='brand' ? tr('معرفة العلامة','Brand knowledge') : item.kind==='provider' ? tr('مزود البيانات','Data provider') : tr('مصدر ويب','Web source')}</strong><p dir="auto">{item.kind==='brand' ? sourceName(item.source) : item.source}</p>{item.versionId && <code dir="ltr">{item.versionId}</code>}</article>) : <p>{tr('لا توجد أدلة مؤكدة.','No confirmed evidence.')}</p>}<details><summary>{tr('معرف التنفيذ','Workflow ID')}</summary><code dir="ltr">{resolution.workflowId}</code></details></div> : <output className="bb-empty-small">{operation === 'simulate' ? tr('جارٍ اختبار الرد…','Testing the reply…') : tr('سيظهر الرد وحالته والأدلة هنا.','Reply, status and evidence appear here.')}</output>}</div></div>
    </TabsContent>
    <TabsContent value="pipeline" className="bb-panel" aria-labelledby="bb-pipeline-title" aria-busy={busy}>
      <div className="bb-section-head"><div><h2 id="bb-pipeline-title">{tr('ذكاء خط المبيعات','Pipeline intelligence')}</h2><p>{tr('ما الذي سيُغلق هذا الشهر، وأين نخسر ولماذا، وأي الصفقات تتعفن؟ التوقع مرجح لكل عملة على حدة ولا يجمع العملات أبدًا.','What closes this month, where do we lose and why, and which deals are rotting? The forecast is weighted per currency and never sums currencies.')}</p></div></div>
      <PipelineIntelligencePanel scope={scope} />
      <div className="bb-section-head"><div><h2 id="bb-attribution-title">{tr('الإسناد الإعلاني', 'Ad attribution')}</h2><p>{tr('أي إعلان أنتج الإيرادات، وماذا أُرسل إلى منصات الإعلانات، وقواعد الإرسال. لا تظهر معرفات الضغط أبدًا.', 'Which ad produced revenue, what was sent to the ad platforms, and the sending rules. Click ids never appear.')}</p></div></div>
      <AttributionPanel scope={scope} />
    </TabsContent>
    <TabsContent value="catalog" className="bb-panel" aria-labelledby="bb-catalog-title" aria-busy={busy}>
      <div className="bb-section-head"><div><h2 id="bb-catalog-title">{tr('مزامنة الكتالوج والمتجر','Catalog & store sync')}</h2><p>{tr('الكتالوج الخارجي مصدر الحقيقة: عاين الفرق قبل أن يتغير أي سعر، واربط المتجر لتصل طلباته إلى المحادثة، وراقب صحة المزامنة من مكان واحد.','The external catalog is the source of truth: preview the diff before any price changes, connect the store so its orders reach the conversation, and watch sync health in one place.')}</p></div></div>
      <CatalogSyncPanel scope={scope} />
      <TransferClaimsPanel scope={scope} />
      <DeliveryZonesPanel scope={scope} />
    </TabsContent>
    </Tabs>
  </>;
}

const DEFAULT_SCOPE: BrandScope = { brandId: 'default' };

export function BrandBrainPage({onClose}:{onClose:()=>void}) {
  const {tr,direction}=useLocale();
  const [snapshot,setSnapshot]=useState<Snapshot|null>(null);
  const [loading,setLoading]=useState(true);
  const [error,setError]=useState('');
  const lock=useRef(false);
  const loadWorkspace=async()=>{
    if(lock.current)return;
    lock.current=true;setLoading(true);setError('');
    try{setSnapshot(await brandBrainApi.load(DEFAULT_SCOPE));}
    catch(err){setError(errorMessage(err,tr));}
    finally{lock.current=false;setLoading(false);}
  };
  useEffect(() => {
    let active = true;
    void brandBrainApi.load(DEFAULT_SCOPE).then(
      (data) => {
        if (active) {
          setSnapshot(data);
          setLoading(false);
        }
        return null;
      },
      (err) => {
        if (active) {
          setError(errorMessage(err, tr));
          setLoading(false);
        }
        return null;
      },
    );
    return () => {
      active = false;
    };
  }, [tr]);
  return <main className="bb-page" dir={direction}>
    <div className="bb-inner">
      <header className="bb-heading"><button className="bb-back" onClick={onClose} type="button"><ArrowLeft size={18}/>{tr('العودة للمحادثات','Back to chats')}</button><h1>{tr('التخصيص','Customization')}</h1><p>{tr('إدارة مصادر المعرفة والتكاملات واختبار ردود الوكيل.','Manage knowledge sources, integrations and test agent replies.')}</p></header>
      {snapshot ? <BrandWorkspace key={DEFAULT_SCOPE.brandId} scope={DEFAULT_SCOPE} initial={snapshot}/> :
        <section className="bb-panel" aria-labelledby="bb-loading-title" aria-busy={loading}>
          <div className="bb-section-head"><div><h2 id="bb-loading-title">{loading ? tr('جارٍ تحميل التخصيص…','Loading customization…') : tr('تعذر تحميل التخصيص','Unable to load customization')}</h2></div></div>
          {error && <p className="bb-error" role="alert">{error}</p>}
          {!loading && <button className="bb-button bb-primary" type="button" onClick={()=>void loadWorkspace()}><RefreshCw size={16}/>{tr('إعادة المحاولة','Retry')}</button>}
        </section>}
    </div>
  </main>;
}
