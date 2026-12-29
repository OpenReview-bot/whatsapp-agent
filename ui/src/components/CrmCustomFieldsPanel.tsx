import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Archive, ArchiveRestore, Plus } from 'lucide-react';
import {
  crmApi,
  type ContactCustomFieldValueDto,
  type CrmContactDto,
  type CustomFieldDto,
  type CustomFieldEventDto,
  type CustomFieldTypeDto,
  type CustomFieldValueDto,
} from '../api/crm';
import { useLocale } from '../locale-context';

const FIELD_TYPES: { value: CustomFieldTypeDto; ar: string; en: string }[] = [
  { value: 'text', ar: 'نص', en: 'Text' },
  { value: 'number', ar: 'رقم', en: 'Number' },
  { value: 'date', ar: 'تاريخ', en: 'Date' },
  { value: 'option', ar: 'قائمة اختيارات', en: 'Option list' },
  { value: 'boolean', ar: 'نعم/لا', en: 'Yes/No' },
];

/**
 * #924 cockpit editor: owner defines/archives typed contact fields and
 * edits per-contact values. Archived fields keep historical values
 * readable; there is no delete. Every change shows in the event list.
 */
export function CrmCustomFieldsPanel() {
  const { tr } = useLocale();
  const [fields, setFields] = useState<CustomFieldDto[]>([]);
  const [contacts, setContacts] = useState<CrmContactDto[]>([]);
  const [chatId, setChatId] = useState('');
  const [values, setValues] = useState<ContactCustomFieldValueDto[]>([]);
  const [events, setEvents] = useState<CustomFieldEventDto[]>([]);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [form, setForm] = useState({ key: '', label: '', type: 'text' as CustomFieldTypeDto, helpText: '', required: false, options: '' });

  const loadFields = useCallback(async () => {
    const [fieldData, contactData] = await Promise.all([crmApi.listCustomFields(), crmApi.listContacts()]);
    setFields(fieldData.fields);
    setContacts(contactData.contacts);
  }, []);

  const loadContact = useCallback(async (id: string) => {
    if (!id) { setValues([]); setEvents([]); setDrafts({}); return; }
    const [valueData, eventData] = await Promise.all([
      crmApi.getContactCustomFields(id),
      crmApi.listContactCustomFieldEvents(id),
    ]);
    setValues(valueData.values);
    setEvents(eventData.events);
    setDrafts(Object.fromEntries(valueData.values.map((entry) => [
      entry.field.key,
      entry.value === null ? '' : String(entry.value),
    ])));
  }, []);

  useEffect(() => {
    let ignore = false;
    void Promise.all([crmApi.listCustomFields(), crmApi.listContacts()]).then(
      ([fieldData, contactData]) => {
        if (ignore) return null;
        setFields(fieldData.fields);
        setContacts(contactData.contacts);
        return null;
      },
      () => {
        if (!ignore) setError(tr('تعذر تحميل الحقول.', 'Could not load fields.'));
        return null;
      },
    );
    return () => { ignore = true; };
  }, [tr]);

  const run = async (action: () => Promise<void>, success: string) => {
    setBusy(true); setError(''); setNotice('');
    try {
      await action();
      setNotice(success);
    } catch (err) {
      setError(err instanceof Error ? err.message : tr('تعذر تنفيذ العملية.', 'Action failed.'));
    } finally {
      setBusy(false);
    }
  };

  const createField = (event: FormEvent) => {
    event.preventDefault();
    void run(async () => {
      await crmApi.createCustomField({
        key: form.key.trim(),
        label: form.label.trim(),
        type: form.type,
        helpText: form.helpText.trim() || undefined,
        required: form.required,
        options: form.type === 'option'
          ? form.options.split('\n').map((option) => option.trim()).filter(Boolean)
          : undefined,
      });
      setForm({ key: '', label: '', type: 'text', helpText: '', required: false, options: '' });
      await loadFields();
      await loadContact(chatId);
    }, tr('تم إنشاء الحقل.', 'Field created.'));
  };

  const toggleArchive = (field: CustomFieldDto) => {
    void run(async () => {
      if (field.archivedAt) await crmApi.restoreCustomField(field.id);
      else await crmApi.archiveCustomField(field.id);
      await loadFields();
      await loadContact(chatId);
    }, field.archivedAt ? tr('تمت استعادة الحقل.', 'Field restored.') : tr('تمت أرشفة الحقل؛ تبقى القيم التاريخية مقروءة.', 'Field archived; historical values stay readable.'));
  };

  const saveValues = (event: FormEvent) => {
    event.preventDefault();
    void run(async () => {
      const payload: Record<string, CustomFieldValueDto> = {};
      for (const entry of values) {
        if (entry.field.archivedAt) continue;
        const draft = drafts[entry.field.key] ?? '';
        payload[entry.field.key] = entry.field.type === 'boolean'
          ? (draft === '' ? null : draft === 'true')
          : (draft.trim() === '' ? null : draft.trim());
      }
      await crmApi.setContactCustomFields(chatId, payload);
      await loadContact(chatId);
    }, tr('تم حفظ القيم.', 'Values saved.'));
  };

  return (
    <div>
      <div className="crm-section-heading">
        <div>
          <h2>{tr('حقول مخصصة لجهات الاتصال', 'Custom contact fields')}</h2>
          <p>{tr('عرّف حقولًا مكتوبة النوع (لوحة سيارة، باقة، تاريخ تجديد). الحقول تُؤرشف ولا تُحذف أبدًا، وكل تغيير قيمة يُسجَّل قبل/بعد.', 'Define typed fields (vehicle plate, plan tier, renewal date). Fields archive, never delete, and every value change records before/after.')}</p>
        </div>
        <span className="crm-count">{fields.filter((field) => !field.archivedAt).length}</span>
      </div>
      {error && <p className="crm-state crm-error" role="alert">{error}</p>}
      {notice && <output className="crm-state">{notice}</output>}

      <form className="crm-form" onSubmit={createField}>
        <h3>{tr('حقل جديد', 'New field')}</h3>
        <fieldset disabled={busy}>
          <label className="crm-field"><span>{tr('المفتاح (slug)', 'Key (slug)')}</span>
            <input dir="ltr" value={form.key} onChange={(e) => setForm({ ...form, key: e.target.value })} placeholder="vehicle_plate" required />
          </label>
          <label className="crm-field"><span>{tr('الاسم المعروض', 'Label')}</span>
            <input value={form.label} onChange={(e) => setForm({ ...form, label: e.target.value })} required />
          </label>
          <label className="crm-field"><span>{tr('النوع', 'Type')}</span>
            <select value={form.type} onChange={(e) => { const next = FIELD_TYPES.find((t) => t.value === e.target.value); if (next) setForm({ ...form, type: next.value }); }}>
              {FIELD_TYPES.map((type) => <option key={type.value} value={type.value}>{tr(type.ar, type.en)}</option>)}
            </select>
          </label>
          <label className="crm-field"><span>{tr('نص مساعد', 'Help text')}</span>
            <input value={form.helpText} onChange={(e) => setForm({ ...form, helpText: e.target.value })} />
          </label>
          {form.type === 'option' && (
            <label className="crm-field crm-field-wide"><span>{tr('الاختيارات (واحد في كل سطر، بحد أقصى ٤٠)', 'Options (one per line, max 40)')}</span>
              <textarea rows={4} value={form.options} onChange={(e) => setForm({ ...form, options: e.target.value })} required />
            </label>
          )}
          <label className="crm-field"><span>{tr('إلزامي عند التعديل', 'Required on edit')}</span>
            <input type="checkbox" checked={form.required} onChange={(e) => setForm({ ...form, required: e.target.checked })} />
          </label>
          <div className="crm-actions">
            <button type="submit" className="crm-button crm-primary" disabled={busy || !form.key.trim() || !form.label.trim()}>
              <Plus size={16} />{tr('إنشاء الحقل', 'Create field')}
            </button>
          </div>
        </fieldset>
      </form>

      <div className="crm-list">
        {fields.map((field) => (
          <div key={field.id} className="crm-row">
            <div>
              <strong>{field.label}</strong>{' '}
              <code dir="ltr">{field.key}</code>{' '}
              <span>{tr(FIELD_TYPES.find((t) => t.value === field.type)?.ar ?? field.type, field.type)}</span>
              {field.required && <span> · {tr('إلزامي', 'required')}</span>}
              {field.archivedAt && <span> · {tr('مؤرشف', 'archived')}</span>}
              {field.helpText && <small>{field.helpText}</small>}
              {field.options.length > 0 && <small dir="auto">{field.options.join(' · ')}</small>}
            </div>
            <button type="button" className="crm-button" disabled={busy} onClick={() => toggleArchive(field)}>
              {field.archivedAt ? <ArchiveRestore size={16} /> : <Archive size={16} />}
              {field.archivedAt ? tr('استعادة', 'Restore') : tr('أرشفة', 'Archive')}
            </button>
          </div>
        ))}
        {fields.length === 0 && <p className="crm-state">{tr('لا حقول بعد.', 'No fields yet.')}</p>}
      </div>

      <h3>{tr('قيم جهة اتصال', 'Contact values')}</h3>
      <label className="crm-field"><span>{tr('جهة الاتصال', 'Contact')}</span>
        <select value={chatId} onChange={(e) => { setChatId(e.target.value); void loadContact(e.target.value).catch(() => setError(tr('تعذر تحميل القيم.', 'Could not load values.'))); }}>
          <option value="">{tr('اختر جهة اتصال', 'Choose a contact')}</option>
          {contacts.map((contact) => (
            <option key={contact.chatId} value={contact.chatId}>{contact.name || contact.chatId}</option>
          ))}
        </select>
      </label>
      {chatId && (
        <form className="crm-form" onSubmit={saveValues}>
          <fieldset disabled={busy}>
            {values.map((entry) => (
              <label key={entry.field.id} className="crm-field">
                <span>{entry.field.label}{entry.field.required && !entry.field.archivedAt ? ' *' : ''}{entry.field.archivedAt ? ` (${tr('مؤرشف — للقراءة فقط', 'archived — read only')})` : ''}</span>
                {entry.field.type === 'option' ? (
                  <select
                    value={drafts[entry.field.key] ?? ''}
                    disabled={Boolean(entry.field.archivedAt)}
                    onChange={(e) => setDrafts({ ...drafts, [entry.field.key]: e.target.value })}
                  >
                    <option value="">{tr('فارغ', 'Empty')}</option>
                    {entry.field.options.map((option) => <option key={option} value={option}>{option}</option>)}
                  </select>
                ) : entry.field.type === 'boolean' ? (
                  <select
                    value={drafts[entry.field.key] ?? ''}
                    disabled={Boolean(entry.field.archivedAt)}
                    onChange={(e) => setDrafts({ ...drafts, [entry.field.key]: e.target.value })}
                  >
                    <option value="">{tr('فارغ', 'Empty')}</option>
                    <option value="true">{tr('نعم', 'Yes')}</option>
                    <option value="false">{tr('لا', 'No')}</option>
                  </select>
                ) : (
                  <input
                    type={entry.field.type === 'number' ? 'number' : entry.field.type === 'date' ? 'date' : 'text'}
                    value={drafts[entry.field.key] ?? ''}
                    disabled={Boolean(entry.field.archivedAt)}
                    onChange={(e) => setDrafts({ ...drafts, [entry.field.key]: e.target.value })}
                  />
                )}
                {entry.field.helpText && <small>{entry.field.helpText}</small>}
              </label>
            ))}
            <div className="crm-actions">
              <button type="submit" className="crm-button crm-primary" disabled={busy}>{tr('حفظ القيم', 'Save values')}</button>
            </div>
          </fieldset>
        </form>
      )}
      {chatId && events.length > 0 && (
        <div>
          <h3>{tr('سجل تغييرات القيم', 'Value change history')}</h3>
          <div className="crm-list">
            {events.toReversed().map((event) => (
              <div key={event.id} className="crm-row">
                <span><code dir="ltr">{event.fieldKey}</code>: {String(event.before ?? '∅')} ← {String(event.after ?? '∅')}</span>
                <small>{new Date(event.createdAt).toLocaleString()}</small>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
