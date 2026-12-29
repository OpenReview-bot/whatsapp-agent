import { useEffect, useState, type FormEvent } from 'react';
import { DownloadCloud, Undo2, UploadCloud } from 'lucide-react';
import { PORTABLE_EXPORT_URL, portableExportApi, snapshotTime } from '../api/portable-export';
import { useLocale } from '../locale-context';

const total = (rows: Record<string, number>): number => Object.values(rows).reduce((sum, count) => sum + count, 0);

/**
 * #929: download a secret-free copy of the business data, or merge one back. A restore saves what
 * it changes first, so the newest restores can be undone; both need the dashboard token again.
 */
export function PortableExportPanel({ initialSnapshots }: { initialSnapshots?: string[] }) {
  const { tr } = useLocale();
  const [file, setFile] = useState<File | null>(null);
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [snapshots, setSnapshots] = useState<string[]>(initialSnapshots ?? []);

  useEffect(() => {
    if (initialSnapshots) return undefined;
    const controller = new AbortController();
    const fetchSnapshots = async () => {
      try {
        const ids = await portableExportApi.snapshots(controller.signal);
        if (!controller.signal.aborted) setSnapshots(ids);
      } catch {
        // The list is a convenience; the restore itself still works without it.
      }
    };
    void fetchSnapshots();
    return () => controller.abort();
  }, [initialSnapshots]);

  const run = async (step: () => Promise<string>) => {
    setBusy(true);
    setMessage('');
    try { setMessage(await step()); } catch (error) { setMessage(error instanceof Error ? error.message : String(error)); } finally { setBusy(false); setToken(''); }
  };

  const restore = (event: FormEvent) => {
    event.preventDefault();
    if (!file || !token) return;
    void run(async () => {
      const result = await portableExportApi.restore(file, token);
      setSnapshots((current) => [result.snapshotId, ...current].slice(0, 3));
      return tr(`اترجع ${total(result.rows)} صف. تقدر ترجع في الخطوة دي من تحت.`, `Restored ${total(result.rows)} rows. You can undo it below.`);
    });
  };

  const undo = (id: string) => {
    if (!token) { setMessage(tr('اكتب توكن لوحة التحكم الأول', 'Type the dashboard token first')); return; }
    void run(async () => {
      const rows = await portableExportApi.undo(id, token);
      setSnapshots((current) => current.filter((item) => item !== id));
      return tr(`رجعت ${total(rows)} صف زي ما كانوا.`, `Put ${total(rows)} rows back as they were.`);
    });
  };

  return (
    <section className="wa-ps-card" aria-label={tr('نسخة محمولة من بياناتك', 'Portable copy of your data')}>
      <div className="wa-ps-card-head">
        <div>
          <h2 className="flex items-center gap-2"><DownloadCloud size={18} />{tr('نسخة محمولة من بياناتك', 'Portable copy of your data')}</h2>
          <p>{tr('المحادثات والعملاء والملاحظات والكتالوج، من غير جلسة واتساب ولا أي مفاتيح أو توكنات. الملف فيه بيانات عملائك، فاحفظه في مكان آمن.',
            'Chats, contacts, notes and the catalog, without the WhatsApp session or any keys or tokens. The file holds your customers\' data, so keep it somewhere safe.')}</p>
        </div>
        <a className="wa-ps-button" href={PORTABLE_EXPORT_URL} download>{tr('نزّل النسخة', 'Download copy')}</a>
      </div>
      <form className="wa-ps-form" onSubmit={restore}>
        <label>{tr('ملف نسخة من نفس التثبيت', 'A copy from this same install')}
          <input type="file" accept=".gz,application/gzip" onChange={(event) => setFile(event.target.files?.[0] ?? null)} disabled={busy} />
        </label>
        <label>{tr('توكن لوحة التحكم (للتأكيد)', 'Dashboard token (to confirm)')}
          <input type="password" autoComplete="current-password" value={token} onChange={(event) => setToken(event.target.value)} disabled={busy} />
        </label>
        <p>{tr('الاسترجاع بيكتب الصفوف اللي في الملف فوق نفس الصفوف هنا، وما بيمسحش حاجة. الإعدادات والمفاتيح بتفضل زي ما هي.',
          'A restore writes the rows in the file over the same rows here and deletes nothing. Settings and keys stay as they are.')}</p>
        <button type="submit" className="wa-ps-button" disabled={busy || !file || !token}><UploadCloud size={16} />{tr('استرجع', 'Restore')}</button>
      </form>
      {message && <output className="wa-ps-status">{message}</output>}
      {snapshots.length > 0 && <div>
        <h3>{tr('آخر عمليات استرجاع', 'Recent restores')}</h3>
        <ul>{snapshots.map((id) => {
          const at = snapshotTime(id);
          return <li key={id}>
            <span>{at ? new Date(at).toLocaleString() : id}</span>{' '}
            <button type="button" className="wa-ps-button" disabled={busy} onClick={() => undo(id)}><Undo2 size={14} />{tr('ارجع فيها', 'Undo')}</button>
          </li>;
        })}</ul>
      </div>}
    </section>
  );
}
