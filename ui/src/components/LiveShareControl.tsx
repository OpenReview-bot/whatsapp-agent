import { useEffect, useRef, useState } from 'react';
import { MapPin } from 'lucide-react';
import { api } from '../api/client';
import {
  LIVE_SHARE_DURATION_OPTIONS,
  draftLiveShareStart,
  draftLiveShareUpdate,
  liveShareOutcomeLabel,
  liveShareStatus,
  shouldSendLiveTick,
  type LiveShareSessionView,
} from '../lib/live-share';
import { useLocale } from '../locale-context';

type Phase = 'idle' | 'starting' | 'watching' | 'stopping' | 'error';

/** Wall clock for event handlers (module scope keeps render pure). */
function wallNow(): number {
  return Date.now();
}

/**
 * #504: owner live-location share control. The browser's geolocation
 * watch streams GPS ticks; the server enforces sequence discipline and
 * the bounded wire rate, so this control only throttles its own ticks
 * and reports the server's outcome honestly (sent / coalesced /
 * stale / uncertain). Without geolocation (denied, desktop), manual
 * coordinates can start and update a share. Stop always sends the
 * final update server-side and clears the watch.
 */
export function LiveShareControl({ chatId }: { chatId: string }) {
  const { tr } = useLocale();
  const [session, setSession] = useState<LiveShareSessionView | undefined>(undefined);
  const [phase, setPhase] = useState<Phase>('idle');
  const [note, setNote] = useState('');
  const [durationSeconds, setDurationSeconds] = useState(3600);
  const [caption, setCaption] = useState('');
  const [manualLat, setManualLat] = useState('');
  const [manualLng, setManualLng] = useState('');
  const [manualMode, setManualMode] = useState(false);
  const watchId = useRef<number | undefined>(undefined);
  const clientSequence = useRef(0);
  const lastTickAt = useRef<number | undefined>(undefined);
  const busy = useRef(false);
  const [now, setNow] = useState(wallNow);

  const active = session !== undefined && session.state === 'active' && now < session.expiresAt;

  useEffect(() => {
    const timer = setInterval(() => setNow(wallNow()), 30_000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const result = await api.getLiveShare(chatId);
        if (cancelled) return;
        if (result.session) {
          setSession(result.session);
          clientSequence.current = result.session.lastClientSequence;
        }
      } catch { /* status is advisory; start/stop stay authoritative */ }
    })();
    return () => { cancelled = true; };
  }, [chatId]);

  useEffect(() => () => {
    if (watchId.current !== undefined) navigator.geolocation?.clearWatch(watchId.current);
  }, []);

  async function sendTick(latitude: number, longitude: number, accuracyInMeters?: number, speedInMps?: number) {
    const tickAt = wallNow();
    if (!shouldSendLiveTick(lastTickAt.current, tickAt)) return;
    lastTickAt.current = tickAt;
    clientSequence.current += 1;
    const draft = draftLiveShareUpdate(latitude, longitude, clientSequence.current, accuracyInMeters, speedInMps);
    if (!draft.ok) return;
    try {
      const result = await api.updateLiveShare(chatId, draft.value);
      if (result.session) setSession(result.session);
      setNote(liveShareOutcomeLabel(result.outcome, tr));
      if (result.outcome === 'expired') stopWatch();
    } catch {
      setNote(tr('تعذّر إرسال الموقع — ستتم إعادة المحاولة', 'Position send failed — will retry'));
    }
  }

  function stopWatch() {
    if (watchId.current !== undefined) {
      navigator.geolocation?.clearWatch(watchId.current);
      watchId.current = undefined;
    }
  }

  function beginWatch() {
    if (!('geolocation' in navigator)) {
      setManualMode(true);
      return;
    }
    stopWatch();
    watchId.current = navigator.geolocation.watchPosition(
      (position) => {
        void sendTick(
          position.coords.latitude,
          position.coords.longitude,
          Number.isFinite(position.coords.accuracy) ? position.coords.accuracy : undefined,
          position.coords.speed !== null && Number.isFinite(position.coords.speed) ? position.coords.speed : undefined,
        );
      },
      () => {
        setManualMode(true);
        setNote(tr('تعذّر الوصول إلى الموقع — أدخل الإحداثيات يدويًا', 'Location unavailable — enter coordinates manually'));
      },
      { enableHighAccuracy: true, maximumAge: 5_000 },
    );
  }

  async function start(latitude: number, longitude: number, accuracyInMeters?: number, speedInMps?: number) {
    if (busy.current) return;
    const draft = draftLiveShareStart(latitude, longitude, durationSeconds, caption, accuracyInMeters, speedInMps);
    if (!draft.ok) {
      setPhase('error');
      setNote(tr('إحداثيات أو مدة غير صالحة', 'Invalid coordinates or duration'));
      return;
    }
    busy.current = true;
    setPhase('starting');
    try {
      const result = await api.startLiveShare(chatId, draft.value, crypto.randomUUID());
      setSession(result.session);
      clientSequence.current = result.session.lastClientSequence;
      lastTickAt.current = wallNow();
      setPhase('watching');
      setNote(tr('بدأت مشاركة الموقع المباشر', 'Live-location share started'));
      if (!manualMode) beginWatch();
    } catch {
      setPhase('error');
      setNote(tr('تعذّر بدء مشاركة الموقع المباشر', 'Could not start the live-location share'));
    } finally {
      busy.current = false;
    }
  }

  function startFromGeolocation() {
    if (!('geolocation' in navigator)) {
      setManualMode(true);
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (position) => {
        void start(
          position.coords.latitude,
          position.coords.longitude,
          Number.isFinite(position.coords.accuracy) ? position.coords.accuracy : undefined,
          position.coords.speed !== null && Number.isFinite(position.coords.speed) ? position.coords.speed : undefined,
        );
      },
      () => {
        setManualMode(true);
        setNote(tr('تعذّر الوصول إلى الموقع — أدخل الإحداثيات يدويًا', 'Location unavailable — enter coordinates manually'));
      },
      { enableHighAccuracy: true, timeout: 15_000 },
    );
  }

  async function stop() {
    if (busy.current) return;
    busy.current = true;
    setPhase('stopping');
    stopWatch();
    try {
      const result = await api.stopLiveShare(chatId);
      if (result.session) setSession(result.session);
      setPhase('idle');
      setNote(liveShareOutcomeLabel(result.outcome, tr));
    } catch {
      setPhase('error');
      setNote(tr('تعذّر إيقاف المشاركة', 'Could not stop the share'));
    } finally {
      busy.current = false;
    }
  }

  return (
    <details className="wa-live-share-composer" open={active || undefined}>
      <summary>{active ? tr('موقع مباشر: شغّال', 'Live location: on') : tr('مشاركة الموقع المباشر', 'Share live location')}</summary>
      <section className="wa-live-share" aria-label={tr('مشاركة الموقع المباشر', 'Live-location share')}>
        <div className="wa-live-share-row">
          <MapPin size={16} aria-hidden="true" />
          <strong dir="auto">{tr('موقع مباشر', 'Live location')}</strong>
          <span dir="auto">{liveShareStatus(session, now, tr)}</span>
        </div>
        {!active && (
          <div className="wa-live-share-row">
            <label>
              <span dir="auto">{tr('المدة', 'Duration')}</span>
              <select
                value={durationSeconds}
                onChange={(event) => setDurationSeconds(Number(event.target.value))}
                aria-label={tr('مدة المشاركة', 'Share duration')}
              >
                {LIVE_SHARE_DURATION_OPTIONS.map((option) => (
                  <option key={option.seconds} value={option.seconds}>{tr(option.labelAr, option.labelEn)}</option>
                ))}
              </select>
            </label>
            <label>
              <span dir="auto">{tr('تعليق (اختياري)', 'Caption (optional)')}</span>
              <input value={caption} onChange={(event) => setCaption(event.target.value)} maxLength={300} />
            </label>
            {!manualMode && (
              <button type="button" onClick={startFromGeolocation} disabled={phase === 'starting'}>
                {tr('بدء المشاركة', 'Start sharing')}
              </button>
            )}
            <button type="button" onClick={() => setManualMode((value) => !value)}>
              {manualMode ? tr('استخدام موقع الجهاز', 'Use device location') : tr('إدخال يدوي', 'Manual entry')}
            </button>
          </div>
        )}
        {manualMode && (
          <div className="wa-live-share-row">
            <label>
              <span dir="auto">{tr('خط العرض', 'Latitude')}</span>
              <input inputMode="decimal" dir="ltr" value={manualLat} onChange={(event) => setManualLat(event.target.value)} />
            </label>
            <label>
              <span dir="auto">{tr('خط الطول', 'Longitude')}</span>
              <input inputMode="decimal" dir="ltr" value={manualLng} onChange={(event) => setManualLng(event.target.value)} />
            </label>
            {!active ? (
              <button type="button" onClick={() => void start(Number(manualLat), Number(manualLng))} disabled={phase === 'starting'}>
                {tr('بدء المشاركة', 'Start sharing')}
              </button>
            ) : (
              <button type="button" onClick={() => void sendTick(Number(manualLat), Number(manualLng))}>
                {tr('إرسال تحديث', 'Send update')}
              </button>
            )}
          </div>
        )}
        {active && (
          <div className="wa-live-share-row">
            <span dir="ltr">{session.latitude}, {session.longitude}</span>
            {phase !== 'watching' && !manualMode && (
              <button type="button" onClick={() => { setPhase('watching'); beginWatch(); }}>
                {tr('استئناف التحديثات', 'Resume updates')}
              </button>
            )}
            <button type="button" onClick={() => void stop()} disabled={phase === 'stopping'}>
              {tr('إيقاف المشاركة', 'Stop sharing')}
            </button>
          </div>
        )}
        {note && <output className="wa-live-share-note" dir="auto">{note}</output>}
      </section>
    </details>
  );
}
