import { useId, useRef, useState, type FormEvent } from 'react';
import { CONTACT_LIMITS, LOCATION_LIMITS } from '../../../src/domain/location-contact-message';
import { api } from '../api/client';
import {
  draftContactPayload,
  draftLocationPayload,
  locationContactReceiptStatus,
} from '../lib/location-contact-composer';
import { useLocale } from '../locale-context';

type Status = 'editing' | 'invalid' | 'sending' | 'sent' | 'rejected' | 'pending';

/**
 * #498: owner composer for native location pins and contact cards. Field
 * bounds come from the shared domain validators, so the UI can never offer a
 * payload the server would reject; only fields the owner types reach the card.
 */
export function LocationContactComposer({ chatId }: { chatId: string }) {
  const { tr } = useLocale();
  const name = useId();
  const [kind, setKind] = useState<'location' | 'contact'>('location');
  const [latitude, setLatitude] = useState('');
  const [longitude, setLongitude] = useState('');
  const [placeName, setPlaceName] = useState('');
  const [address, setAddress] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [organization, setOrganization] = useState('');
  const [phones, setPhones] = useState(['']);
  const [email, setEmail] = useState('');
  const [status, setStatus] = useState<Status>('editing');
  const locked = useRef(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (locked.current) return;
    if (kind === 'location') {
      const payload = draftLocationPayload(latitude, longitude, placeName, address);
      if (!payload.ok) {
        setStatus('invalid');
        return;
      }
      locked.current = true;
      setStatus('sending');
      try {
        const receipt = await api.sendLocation(chatId, payload.value, crypto.randomUUID());
        const next = locationContactReceiptStatus(receipt.state);
        setStatus(next);
        if (next === 'sent') {
          setLatitude('');
          setLongitude('');
          setPlaceName('');
          setAddress('');
        }
        if (next !== 'pending') locked.current = false;
      } catch {
        // A dropped or malformed response does not establish that nothing was sent.
        setStatus('pending');
      }
      return;
    }
    const payload = draftContactPayload(displayName, organization, phones, email);
    if (!payload.ok) {
      setStatus('invalid');
      return;
    }
    locked.current = true;
    setStatus('sending');
    try {
      const receipt = await api.sendContact(chatId, payload.value, crypto.randomUUID());
      const next = locationContactReceiptStatus(receipt.state);
      setStatus(next);
      if (next === 'sent') {
        setDisplayName('');
        setOrganization('');
        setPhones(['']);
        setEmail('');
      }
      if (next !== 'pending') locked.current = false;
    } catch {
      setStatus('pending');
    }
  }

  const statusText = {
    editing: '',
    invalid: tr('راجع الحقول: الإحداثيات لازم تكون أرقام صحيحة، ورقم التليفون لازم يكون صالح', 'Check the fields: coordinates must be valid numbers and the phone number must be valid'),
    sending: tr('جاري الإرسال', 'Sending'),
    sent: tr('واتساب قبل الرسالة', 'WhatsApp accepted the message'),
    rejected: tr('الإرسال ما تمّش. تقدر تراجع المسودة قبل محاولة جديدة', 'The message was not sent. Review your draft before starting a new attempt'),
    pending: tr('الإرسال مش مؤكد. راجع المحادثة قبل ما تبعت نفس الرسالة تاني', 'Delivery is unconfirmed. Check the conversation before sending the same message again'),
  }[status];

  return (
    <details className="wa-location-contact-composer">
      <summary>{tr('إرسال موقع أو بطاقة تواصل', 'Send a location or contact card')}</summary>
      <form onSubmit={(event) => void submit(event)}>
        <fieldset disabled={status === 'sending' || status === 'pending'}>
          <legend>{kind === 'location' ? tr('بيانات الموقع', 'Location details') : tr('بيانات بطاقة التواصل', 'Contact card details')}</legend>
          <label htmlFor={`${name}-kind`}>{tr('نوع الرسالة', 'Message type')}</label>
          <select id={`${name}-kind`} value={kind} onChange={(event) => { setKind(event.target.value === 'contact' ? 'contact' : 'location'); setStatus('editing'); }}>
            <option value="location">{tr('موقع', 'Location')}</option>
            <option value="contact">{tr('بطاقة تواصل', 'Contact card')}</option>
          </select>
          {kind === 'location' ? (
            <>
              <label htmlFor={`${name}-lat`}>{tr('خط العرض', 'Latitude')}</label>
              <input id={`${name}-lat`} required inputMode="decimal" dir="ltr" value={latitude} onChange={(event) => setLatitude(event.target.value)} />
              <label htmlFor={`${name}-lng`}>{tr('خط الطول', 'Longitude')}</label>
              <input id={`${name}-lng`} required inputMode="decimal" dir="ltr" value={longitude} onChange={(event) => setLongitude(event.target.value)} />
              <label htmlFor={`${name}-place`}>{tr('اسم المكان (اختياري)', 'Place name (optional)')}</label>
              <input id={`${name}-place`} dir="auto" maxLength={LOCATION_LIMITS.nameMax * 2} value={placeName} onChange={(event) => setPlaceName(event.target.value)} />
              <label htmlFor={`${name}-address`}>{tr('العنوان (اختياري)', 'Address (optional)')}</label>
              <input id={`${name}-address`} dir="auto" maxLength={LOCATION_LIMITS.addressMax * 2} value={address} onChange={(event) => setAddress(event.target.value)} />
            </>
          ) : (
            <>
              <label htmlFor={`${name}-display`}>{tr('الاسم على البطاقة', 'Name on the card')}</label>
              <input id={`${name}-display`} required dir="auto" maxLength={CONTACT_LIMITS.displayNameMax * 2} value={displayName} onChange={(event) => setDisplayName(event.target.value)} />
              <label htmlFor={`${name}-org`}>{tr('الشركة (اختياري)', 'Organization (optional)')}</label>
              <input id={`${name}-org`} dir="auto" maxLength={CONTACT_LIMITS.organizationMax * 2} value={organization} onChange={(event) => setOrganization(event.target.value)} />
              {phones.map((phone, index) => {
                const id = `${name}-phone-${index + 1}`;
                return (
                  <div key={id} className="wa-location-contact-phone">
                    <label htmlFor={id}>{tr(`رقم تليفون ${index + 1}`, `Phone ${index + 1}`)}</label>
                    <input id={id} dir="ltr" inputMode="tel" value={phone} onChange={(event) => setPhones(phones.map((item, position) => position === index ? event.target.value : item))} />
                  </div>
                );
              })}
              <label htmlFor={`${name}-email`}>{tr('الإيميل (اختياري)', 'Email (optional)')}</label>
              <input id={`${name}-email`} dir="ltr" inputMode="email" maxLength={CONTACT_LIMITS.emailMax * 2} value={email} onChange={(event) => setEmail(event.target.value)} />
            </>
          )}
          <div className="wa-location-contact-actions">
            {kind === 'contact' && phones.length < CONTACT_LIMITS.maxPhones && (
              <button type="button" onClick={() => setPhones([...phones, ''])}>{tr('إضافة رقم', 'Add phone')}</button>
            )}
            {kind === 'contact' && phones.length > 1 && (
              <button type="button" onClick={() => setPhones(phones.slice(0, -1))}>{tr('حذف الرقم الأخير', 'Remove last phone')}</button>
            )}
            <button type="submit">{kind === 'location' ? tr('إرسال الموقع', 'Send location') : tr('إرسال البطاقة', 'Send card')}</button>
          </div>
        </fieldset>
      </form>
      {statusText && <p role={status === 'invalid' || status === 'pending' ? 'alert' : 'status'}>{statusText}</p>}
    </details>
  );
}
