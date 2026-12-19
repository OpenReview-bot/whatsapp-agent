import { useEffect, useState } from 'react';
import { MapPin, RefreshCw, Trash2 } from 'lucide-react';
import type { BusinessLocationSource, ChatSummary, ShareableCardField, ShareableContactCardSource, ShareAuditEntry } from '../api/types';
import { api } from '../api/client';
import { useLocale } from '../locale-context';
import { buildCardSource, buildLocationSource, SHAREABLE_UI_LIMITS, shareSourceId } from '../lib/shareable-sources';

interface ShareableSourcesSettingsProps {
  locations: BusinessLocationSource[];
  cards: ShareableContactCardSource[];
  onLocationsChange: (locations: BusinessLocationSource[]) => void;
  onCardsChange: (cards: ShareableContactCardSource[]) => void;
}

const CARD_FIELDS: Array<{ field: ShareableCardField; ar: string; en: string }> = [
  { field: 'name', ar: 'الاسم', en: 'Name' },
  { field: 'phone', ar: 'رقم التليفون', en: 'Phone number' },
  { field: 'organization', ar: 'الجهة', en: 'Organization' },
  { field: 'title', ar: 'المسمى الوظيفي', en: 'Title' },
  { field: 'email', ar: 'البريد الإلكتروني', en: 'Email' },
  { field: 'url', ar: 'رابط', en: 'URL' },
];

/**
 * #622: the owner-configured locations and contact cards the moderator may
 * send. The assistant selects these by id only; coordinates and card fields
 * are read from here at delivery, never invented by a model.
 */
export function ShareableSourcesSettings({ locations, cards, onLocationsChange, onCardsChange }: ShareableSourcesSettingsProps) {
  const { tr, language } = useLocale();
  const [locationForm, setLocationForm] = useState({ label: '', latitude: '', longitude: '', name: '', address: '' });
  const [locationError, setLocationError] = useState('');
  const [cardForm, setCardForm] = useState({ label: '', displayName: '', phone: '', organization: '', email: '' });
  const [cardError, setCardError] = useState('');
  const [chats, setChats] = useState<ChatSummary[]>([]);
  const [contactId, setContactId] = useState('');
  const [contactFields, setContactFields] = useState<ShareableCardField[]>(['name', 'phone']);
  const [contactExtras, setContactExtras] = useState({ organization: '', email: '' });
  const [contactError, setContactError] = useState('');
  const [building, setBuilding] = useState(false);
  const [audit, setAudit] = useState<ShareAuditEntry[]>([]);

  const existingIds = [...locations.map((source) => source.id), ...cards.map((source) => source.id)];

  const refreshAudit = async () => {
    try {
      const result = await api.getShareAudit();
      setAudit(result.sends);
    } catch {
      setAudit([]);
    }
  };

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const result = await api.getShareAudit();
        if (!cancelled) setAudit(result.sends);
      } catch {
        if (!cancelled) setAudit([]);
      }
    })();
    void (async () => {
      try {
        const result = await api.listChats();
        if (!cancelled) setChats(result.chats.filter((chat) => !chat.isGroup));
      } catch {
        if (!cancelled) setChats([]);
      }
    })();
    return () => { cancelled = true; };
  }, []);

  const addLocation = () => {
    const built = buildLocationSource(locationForm, existingIds);
    if (!built.ok) {
      setLocationError(built.error === 'label'
        ? tr('اكتب اسم للمكان', 'Give the place a label')
        : built.error === 'latitude'
          ? tr('خط العرض لازم يكون رقم بين -90 و 90', 'Latitude must be a number between -90 and 90')
          : tr('خط الطول لازم يكون رقم بين -180 و 180', 'Longitude must be a number between -180 and 180'));
      return;
    }
    setLocationError('');
    onLocationsChange([...locations, built.source]);
    setLocationForm({ label: '', latitude: '', longitude: '', name: '', address: '' });
  };

  const addCard = () => {
    const built = buildCardSource(cardForm, existingIds);
    if (!built.ok) {
      setCardError(built.error === 'label'
        ? tr('اكتب اسم للبطاقة', 'Give the card a label')
        : built.error === 'displayName'
          ? tr('اكتب الاسم اللي هيظهر على البطاقة', 'Enter the name shown on the card')
          : tr('رقم التليفون مش صحيح', 'That phone number does not look valid'));
      return;
    }
    setCardError('');
    onCardsChange([...cards, built.source]);
    setCardForm({ label: '', displayName: '', phone: '', organization: '', email: '' });
  };

  const buildFromContact = async () => {
    if (!contactId || building) return;
    setBuilding(true);
    setContactError('');
    try {
      const result = await api.materializeShareCard(contactId, contactFields, {
        organization: contactExtras.organization || undefined,
        email: contactExtras.email || undefined,
      });
      const chat = chats.find((entry) => entry.id === contactId);
      const label = chat?.name || result.card.displayName;
      onCardsChange([...cards, {
        id: shareSourceId(label, existingIds),
        label,
        enabled: true,
        card: result.card,
        sourceContactId: result.sourceContactId,
        sharedFields: result.sharedFields,
      }]);
    } catch {
      setContactError(tr('معرفناش نبني البطاقة من جهة الاتصال دي؛ راجع الحقول المختارة', 'Could not build a card from this contact; check the selected fields'));
    } finally {
      setBuilding(false);
    }
  };

  const sourceLabel = (entry: ShareAuditEntry): string => {
    const source = entry.kind === 'location'
      ? locations.find((item) => item.id === entry.sourceId)
      : cards.find((item) => item.id === entry.sourceId);
    return source?.label ?? entry.sourceId;
  };

  return (
    <section className="wa-ps-card" aria-labelledby="wa-ps-shareable-label">
      <div className="wa-ps-card-head">
        <div>
          <h2 id="wa-ps-shareable-label">{tr('المواقع وبطاقات التواصل القابلة للمشاركة', 'Shareable locations & contact cards')}</h2>
          <p>{tr('المساعد بيبعت بس من القايمة دي لما العميل يطلب الموقع أو بطاقة التواصل، وبيختار بالاسم بس؛ الإحداثيات والأرقام بتتقرأ من هنا وقت الإرسال ومش بتتخترع أبداً.', 'The assistant sends only from this list when a customer asks for your location or contact card, choosing by name only; coordinates and numbers are read from here at send time and are never invented.')}</p>
        </div>
      </div>
      <div className="wa-ps-section-body">
        <h3>{tr('مواقع النشاط', 'Business locations')}</h3>
        {locations.length === 0 && <p>{tr('لسه مفيش مواقع مظبطة؛ المساعد هيرد بصراحة إنه مش جاهز يبعت موقع.', 'No locations configured yet; the assistant will honestly say it cannot send one.')}</p>}
        {locations.map((source) => (
          <div key={source.id} className="wa-ps-rule-row">
            <span>
              <strong dir="auto"><MapPin size={14} aria-hidden="true" /> {source.label}</strong>
              <small dir="ltr">{source.location.latitude}, {source.location.longitude}</small>
              {source.location.address && <small dir="auto">{source.location.address}</small>}
            </span>
            <label className="wa-ps-switch-row">
              <span>{tr('مفعّل', 'Enabled')}</span>
              <input
                type="checkbox" role="switch" aria-checked={source.enabled} checked={source.enabled}
                aria-label={tr('تفعيل', 'Enable') + ' ' + source.label}
                onChange={(event) => onLocationsChange(locations.map((item) => item.id === source.id ? { ...item, enabled: event.target.checked } : item))}
              />
            </label>
            <button type="button" className="wa-ps-button wa-ps-button-quiet" aria-label={tr('حذف', 'Remove') + ' ' + source.label} onClick={() => onLocationsChange(locations.filter((item) => item.id !== source.id))}><Trash2 size={16} /></button>
          </div>
        ))}
        <div className="wa-ps-share-form">
          <label className="wa-ps-field"><span>{tr('اسم المكان', 'Place label')}</span><input dir="auto" maxLength={SHAREABLE_UI_LIMITS.labelMax} value={locationForm.label} onChange={(event) => setLocationForm({ ...locationForm, label: event.target.value })} placeholder={tr('فرع القاهرة', 'Cairo branch')} /></label>
          <label className="wa-ps-field"><span>{tr('خط العرض', 'Latitude')}</span><input dir="ltr" inputMode="decimal" value={locationForm.latitude} onChange={(event) => setLocationForm({ ...locationForm, latitude: event.target.value })} placeholder="30.0444" /></label>
          <label className="wa-ps-field"><span>{tr('خط الطول', 'Longitude')}</span><input dir="ltr" inputMode="decimal" value={locationForm.longitude} onChange={(event) => setLocationForm({ ...locationForm, longitude: event.target.value })} placeholder="31.2357" /></label>
          <label className="wa-ps-field"><span>{tr('اسم يظهر على الخريطة (اختياري)', 'Map name (optional)')}</span><input dir="auto" maxLength={100} value={locationForm.name} onChange={(event) => setLocationForm({ ...locationForm, name: event.target.value })} /></label>
          <label className="wa-ps-field"><span>{tr('العنوان (اختياري)', 'Address (optional)')}</span><input dir="auto" maxLength={300} value={locationForm.address} onChange={(event) => setLocationForm({ ...locationForm, address: event.target.value })} /></label>
          {locationError && <p role="alert">{locationError}</p>}
          <button type="button" className="wa-ps-button wa-ps-button-outline" disabled={locations.length >= SHAREABLE_UI_LIMITS.maxLocations} onClick={addLocation}>{tr('إضافة موقع', 'Add location')}</button>
        </div>

        <h3>{tr('بطاقات التواصل', 'Contact cards')}</h3>
        {cards.length === 0 && <p>{tr('لسه مفيش بطاقات مظبطة.', 'No cards configured yet.')}</p>}
        {cards.map((source) => (
          <div key={source.id} className="wa-ps-rule-row">
            <span>
              <strong dir="auto">{source.label}</strong>
              <small dir="auto">{source.card.displayName}</small>
              {source.card.phones[0] && <small dir="ltr">{source.card.phones[0].phone}</small>}
              {source.sourceContactId && <small>{tr('من جهة اتصال', 'From a CRM contact')}</small>}
            </span>
            <label className="wa-ps-switch-row">
              <span>{tr('مفعّلة', 'Enabled')}</span>
              <input
                type="checkbox" role="switch" aria-checked={source.enabled} checked={source.enabled}
                aria-label={tr('تفعيل', 'Enable') + ' ' + source.label}
                onChange={(event) => onCardsChange(cards.map((item) => item.id === source.id ? { ...item, enabled: event.target.checked } : item))}
              />
            </label>
            <button type="button" className="wa-ps-button wa-ps-button-quiet" aria-label={tr('حذف', 'Remove') + ' ' + source.label} onClick={() => onCardsChange(cards.filter((item) => item.id !== source.id))}><Trash2 size={16} /></button>
          </div>
        ))}
        <div className="wa-ps-share-form">
          <label className="wa-ps-field"><span>{tr('اسم البطاقة', 'Card label')}</span><input dir="auto" maxLength={SHAREABLE_UI_LIMITS.labelMax} value={cardForm.label} onChange={(event) => setCardForm({ ...cardForm, label: event.target.value })} placeholder={tr('الدعم الفني', 'Support')} /></label>
          <label className="wa-ps-field"><span>{tr('الاسم على البطاقة', 'Name on the card')}</span><input dir="auto" maxLength={100} value={cardForm.displayName} onChange={(event) => setCardForm({ ...cardForm, displayName: event.target.value })} /></label>
          <label className="wa-ps-field"><span>{tr('رقم التليفون', 'Phone number')}</span><input dir="ltr" inputMode="tel" value={cardForm.phone} onChange={(event) => setCardForm({ ...cardForm, phone: event.target.value })} placeholder="+201001234567" /></label>
          <label className="wa-ps-field"><span>{tr('الجهة (اختياري)', 'Organization (optional)')}</span><input dir="auto" maxLength={100} value={cardForm.organization} onChange={(event) => setCardForm({ ...cardForm, organization: event.target.value })} /></label>
          <label className="wa-ps-field"><span>{tr('البريد الإلكتروني (اختياري)', 'Email (optional)')}</span><input dir="ltr" inputMode="email" value={cardForm.email} onChange={(event) => setCardForm({ ...cardForm, email: event.target.value })} /></label>
          {cardError && <p role="alert">{cardError}</p>}
          <button type="button" className="wa-ps-button wa-ps-button-outline" disabled={cards.length >= SHAREABLE_UI_LIMITS.maxCards} onClick={addCard}>{tr('إضافة بطاقة', 'Add card')}</button>
        </div>

        <div className="wa-ps-share-form">
          <h4>{tr('بطاقة من جهة اتصال', 'Card from a CRM contact')}</h4>
          <p>{tr('اختار جهة اتصال والحقول اللي مسموح مشاركتها بس؛ أي حاجة تانية عند جهة الاتصال بتفضل خاصة.', 'Pick a contact and only the fields that may be shared; everything else on the contact stays private.')}</p>
          <label className="wa-ps-field"><span>{tr('جهة الاتصال', 'Contact')}</span>
            <select value={contactId} onChange={(event) => setContactId(event.target.value)}>
              <option value="">{tr('اختار جهة اتصال', 'Choose a contact')}</option>
              {chats.map((chat) => <option key={chat.id} value={chat.id}>{chat.name}</option>)}
            </select>
          </label>
          {CARD_FIELDS.map(({ field, ar, en }) => (
            <label key={field} className="wa-ps-switch-row">
              <span>{language === 'ar' ? ar : en}</span>
              <input
                type="checkbox" checked={contactFields.includes(field)}
                onChange={(event) => setContactFields(event.target.checked ? [...contactFields, field] : contactFields.filter((item) => item !== field))}
              />
            </label>
          ))}
          {contactFields.includes('organization') && <label className="wa-ps-field"><span>{tr('الجهة', 'Organization')}</span><input dir="auto" maxLength={100} value={contactExtras.organization} onChange={(event) => setContactExtras({ ...contactExtras, organization: event.target.value })} /></label>}
          {contactFields.includes('email') && <label className="wa-ps-field"><span>{tr('البريد الإلكتروني', 'Email')}</span><input dir="ltr" inputMode="email" value={contactExtras.email} onChange={(event) => setContactExtras({ ...contactExtras, email: event.target.value })} /></label>}
          {contactError && <p role="alert">{contactError}</p>}
          <button type="button" className="wa-ps-button wa-ps-button-outline" disabled={!contactId || building || cards.length >= SHAREABLE_UI_LIMITS.maxCards} onClick={() => void buildFromContact()}>{tr('بناء البطاقة', 'Build card')}</button>
        </div>

        <div className="wa-ps-share-audit">
          <div className="wa-ps-detail-row">
            <span>{tr('آخر مرات الإرسال', 'Recent share sends')}</span>
            <button type="button" className="wa-ps-text-action" onClick={() => void refreshAudit()}><RefreshCw size={14} /> {tr('تحديث', 'Refresh')}</button>
          </div>
          {audit.length === 0 ? (
            <p>{tr('لسه مفيش إرسال مسجل.', 'No share sends recorded yet.')}</p>
          ) : (
            <ul>
              {audit.map((entry) => (
                <li key={entry.intentId}>
                  <span dir="auto">{entry.kind === 'location' ? tr('موقع', 'Location') : tr('بطاقة', 'Card')} · {sourceLabel(entry)} · {entry.state}</span>
                  <time dir="auto">{new Date(entry.createdAt).toLocaleString(language === 'ar' ? 'ar-EG' : 'en-US')}</time>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </section>
  );
}
