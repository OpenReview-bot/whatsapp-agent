/**
 * The two Arabic templates the cockpit can submit to a merchant's WhatsApp Business account
 * (docs/salla/04 §4.2). Their names, language and body parameters match what the revenue loops
 * queue (src/salla/sync/order-sync.ts, src/salla/sync/cart-recovery.ts), so an approved template
 * fits the messages already waiting.
 *
 * Categories follow Meta's template guidelines (checked 2027-01-01): an order confirmation is
 * Utility, and a cart reminder is Marketing even when the customer asked for it. The request shape
 * follows Meta's template creation reference: `POST /<WABA_ID>/message_templates` with `name`,
 * `language`, `category` and `components`, positional `{{n}}` body parameters with examples, and a
 * body that neither starts nor ends on a parameter.
 */
import { COD_TEMPLATE } from '../sync/order-sync';
import { CART_TEMPLATE, TEMPLATE_LANGUAGE } from '../sync/cart-recovery';

export interface StandardTemplate {
  name: string;
  language: string;
  category: 'utility' | 'marketing';
  components: readonly Record<string, unknown>[];
}

export const STANDARD_TEMPLATES: readonly StandardTemplate[] = [
  {
    name: COD_TEMPLATE,
    language: TEMPLATE_LANGUAGE,
    category: 'utility',
    components: [
      {
        type: 'body',
        text: 'مرحباً، وصلنا طلبك من {{1}} برقم {{2}} وقيمته {{3}}.\nاختر تأكيد الطلب لنجهزه للشحن، أو إلغاء الطلب إذا غيرت رأيك.',
        example: { body_text: [['متجر العود', '100234', '250.00 SAR']] },
      },
      { type: 'buttons', buttons: [{ type: 'quick_reply', text: 'تأكيد الطلب' }, { type: 'quick_reply', text: 'إلغاء الطلب' }] },
    ],
  },
  {
    name: CART_TEMPLATE,
    language: TEMPLATE_LANGUAGE,
    category: 'marketing',
    components: [
      {
        type: 'body',
        text: 'مرحباً {{1}}، تركت في سلتك: {{2}}.\nتقدر تكمل طلبك من هنا: {{3}}\nنسعد بخدمتك.',
        example: { body_text: [['أحمد', 'عطر العود × 1', 'https://store.example/checkout']] },
      },
    ],
  },
];

export const STANDARD_TEMPLATE_NAMES: readonly string[] = STANDARD_TEMPLATES.map((template) => template.name);
