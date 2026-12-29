import { useCallback, useEffect, useRef, useState } from 'react';
import { Bell } from 'lucide-react';
import { useLocale } from '../locale-context';

/**
 * #925: cockpit bell for the deduped per-person operator notice center.
 * Shows the owner's unread count and inbox from /api/notices; marking a
 * notice read persists server-side per person. Notices carry metadata
 * only (the store refuses phone-like text), so the list is safe to render
 * as-is. Polls once a minute; a failed poll keeps the last known state.
 */

export interface NoticeBellItem {
  id: string;
  kind: string;
  severity: 'info' | 'warning' | 'critical';
  title: string;
  body: string;
  createdAt: number;
  readAt: number | null;
}

export interface NoticeBellData {
  unreadCount: number;
  notices: NoticeBellItem[];
}

const POLL_MS = 60_000;

function isNoticeBellData(value: unknown): value is NoticeBellData {
  return typeof value === 'object' && value !== null
    && 'unreadCount' in value && typeof value.unreadCount === 'number'
    && 'notices' in value && Array.isArray(value.notices);
}

export function NoticeBell({ initial, defaultOpen = false }: {
  /** Test seam: SSR renders with seeded data instead of fetching. */
  initial?: NoticeBellData;
  defaultOpen?: boolean;
}) {
  const { tr, language } = useLocale();
  const [data, setData] = useState<NoticeBellData>(initial ?? { unreadCount: 0, notices: [] });
  const [open, setOpen] = useState(defaultOpen);
  const rootRef = useRef<HTMLDivElement>(null);

  const refresh = useCallback(async () => {
    try {
      const response = await fetch('/api/notices?personId=owner', {
        credentials: 'include', cache: 'no-store',
      });
      if (!response.ok) return;
      const payload: unknown = await response.json();
      if (isNoticeBellData(payload)) setData(payload);
    } catch {
      // Keep last known state; the next poll retries.
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    if (initial) return () => { cancelled = true; };
    const load = async () => {
      try {
        const response = await fetch('/api/notices?personId=owner', {
          credentials: 'include', cache: 'no-store',
        });
        if (!response.ok || cancelled) return;
        const payload: unknown = await response.json();
        if (!cancelled && isNoticeBellData(payload)) setData(payload);
      } catch {
        // Keep last known state; the next poll retries.
      }
    };
    void load();
    const timer = setInterval(() => { void load(); }, POLL_MS);
    return () => { cancelled = true; clearInterval(timer); };
  }, [initial]);

  useEffect(() => {
    if (!open) return () => {};
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    const onPointer = (event: PointerEvent) => {
      if (rootRef.current && event.target instanceof Node && !rootRef.current.contains(event.target)) setOpen(false);
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onPointer);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onPointer);
    };
  }, [open]);

  const markRead = useCallback(async (id: string) => {
    setData((current) => ({
      unreadCount: Math.max(0, current.unreadCount - (current.notices.some((n) => n.id === id && n.readAt === null) ? 1 : 0)),
      notices: current.notices.map((n) => (n.id === id && n.readAt === null ? { ...n, readAt: Date.now() } : n)),
    }));
    try {
      await fetch(`/api/notices/${encodeURIComponent(id)}/read`, {
        method: 'POST', credentials: 'include', cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ personId: 'owner' }),
      });
    } finally {
      void refresh();
    }
  }, [refresh]);

  const markAllRead = useCallback(async () => {
    setData((current) => ({
      unreadCount: 0,
      notices: current.notices.map((n) => (n.readAt === null ? { ...n, readAt: Date.now() } : n)),
    }));
    try {
      await fetch('/api/notices/read-all', {
        method: 'POST', credentials: 'include', cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ personId: 'owner' }),
      });
    } finally {
      void refresh();
    }
  }, [refresh]);

  const label = tr('إشعارات المشغّل', 'Operator notices')
    + (data.unreadCount > 0 ? ` (${data.unreadCount} ${tr('غير مقروءة', 'unread')})` : '');

  return (
    <div className="wa-notice-bell" ref={rootRef}>
      <button
        type="button"
        className="wa-icon-button wa-notice-bell-button"
        aria-label={label}
        aria-haspopup="true"
        aria-expanded={open}
        onClick={() => { setOpen((value) => !value); void refresh(); }}
      >
        <Bell size={17} aria-hidden="true" />
        {data.unreadCount > 0 && <span className="wa-count wa-notice-bell-badge">{data.unreadCount}</span>}
      </button>
      {open && (
        <section className="wa-notice-panel" aria-label={tr('إشعارات المشغّل', 'Operator notices')}>
          <div className="wa-notice-panel-head">
            <strong>{tr('الإشعارات', 'Notices')}</strong>
            {data.unreadCount > 0 && (
              <button type="button" className="wa-notice-mark-all" onClick={() => { void markAllRead(); }}>
                {tr('تعليم الكل كمقروء', 'Mark all read')}
              </button>
            )}
          </div>
          {data.notices.length === 0 ? (
            <p className="wa-notice-empty">{tr('لا إشعارات نشطة', 'No active notices')}</p>
          ) : (
            <ul className="wa-notice-list">
              {data.notices.map((notice) => (
                <li key={notice.id}>
                  <button
                    type="button"
                    className={'wa-notice-item' + (notice.readAt === null ? ' is-unread' : '')}
                    onClick={() => { void markRead(notice.id); }}
                    aria-label={notice.title + (notice.readAt === null ? ` (${tr('غير مقروءة', 'unread')})` : '')}
                  >
                    <span className={`wa-notice-severity is-${notice.severity}`} aria-hidden="true" />
                    <span className="wa-notice-text">
                      <span className="wa-notice-title">{notice.title}</span>
                      {notice.body && <span className="wa-notice-body">{notice.body}</span>}
                      <span className="wa-notice-meta">
                        {notice.kind} · {new Date(notice.createdAt).toLocaleString(language === 'ar' ? 'ar-EG' : 'en-GB')}
                      </span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </div>
  );
}
