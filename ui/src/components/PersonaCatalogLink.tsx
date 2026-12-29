import type { ModeratorPersona } from '../api/types';
import { useLocale } from '../locale-context';

// #970: the same rule the server enforces; the server stays the authority.
const CATALOG_LINK = /^https:\/\/wa\.me\/c\/[0-9]{7,15}$/;

interface PersonaCatalogLinkProps {
  persona: ModeratorPersona;
  setField: <K extends keyof ModeratorPersona>(key: K, value: ModeratorPersona[K]) => void;
}

/** The owner's WhatsApp catalog link, offered to customers who ask for the menu or catalog. */
export function PersonaCatalogLink({ persona, setField }: PersonaCatalogLinkProps) {
  const { tr } = useLocale();
  const value = persona.catalogLink ?? '';
  const invalid = value !== '' && !CATALOG_LINK.test(value);
  return (
    <label className="wa-ps-field">
      <span>{tr('لينك كتالوج واتساب', 'WhatsApp catalog link')}</span>
      <input dir="ltr" type="url" maxLength={40} value={value} aria-invalid={invalid} placeholder="https://wa.me/c/201000000000" onChange={(event) => setField('catalogLink', event.target.value.trim())} />
      <small>{invalid
        ? tr('لازم يكون بالشكل https://wa.me/c/ وبعده من 7 لـ 15 رقم، من غير أي حاجة تانية.', 'It must be https://wa.me/c/ followed by 7 to 15 digits, and nothing else.')
        : tr('المساعد بيبعته زي ما هو لما العميل يطلب المنيو أو الكتالوج. فاضي = مفيش لينك.', 'The assistant sends it exactly as written when a customer asks for the menu or catalog. Empty means no link.')}</small>
    </label>
  );
}
