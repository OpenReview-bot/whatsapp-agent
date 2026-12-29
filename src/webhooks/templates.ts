import type {
  NormalizedCommerceEvent,
  WebhookEventRule,
  WebhookEventRulesMap,
  WebhookSourcePreset,
} from './inbound-webhook-types';

export const DEFAULT_EVENT_RULES: WebhookEventRulesMap = {
  'order.created': {
    enabled: true,
    delaySeconds: 0,
    mode: 'template',
    codConfirmEnabled: true,
    templateAr:
      'أهلاً {{customerName}}، تم استلام طلبك رقم {{referenceNumber}} بنجاح ✅\nالإجمالي: {{totalAmount}} {{currency}}\nالمنتجات: {{itemsSummary}}\nإذا كان لديك أي تعديل على الطلب أو العنوان، رد علينا هنا مباشرة.',
    templateEn:
      'Hi {{customerName}}, we received your order {{referenceNumber}} ✅\nTotal: {{totalAmount}} {{currency}}\nItems: {{itemsSummary}}\nReply here anytime if you need any updates.',
    codTemplateAr:
      'أهلاً {{customerName}}، تم استلام طلبك رقم {{referenceNumber}} بطريقة الدفع عند الاستلام.\nالإجمالي: {{totalAmount}} {{currency}}\nالمنتجات: {{itemsSummary}}\nمن فضلك رد بكلمة *تأكيد* لتجهيز الطلب وشحنه، أو أخبرنا إذا كنت ترغب في تعديل العنوان أو إلغاء الطلب.',
    codTemplateEn:
      'Hi {{customerName}}, we received your Cash on Delivery order {{referenceNumber}}.\nTotal: {{totalAmount}} {{currency}}\nItems: {{itemsSummary}}\nPlease reply *CONFIRM* to start shipping, or let us know if you want to update your address or cancel.',
  },
  'cart.abandoned': {
    enabled: true,
    delaySeconds: 3600,
    mode: 'template',
    templateAr:
      'أهلاً {{customerName}}، لاحظنا أنك تركت منتجات في سلتك ({{itemsSummary}}) بقيمة {{totalAmount}} {{currency}}.\nيمكنك إكمال الطلب بسهولة من هنا:\n{{checkoutOrTrackingUrl}}\nولو احتجت أي مساعدة في المقاس أو التوصيل رد علينا.',
    templateEn:
      'Hi {{customerName}}, you left items in your cart ({{itemsSummary}}) totaling {{totalAmount}} {{currency}}.\nComplete your checkout here:\n{{checkoutOrTrackingUrl}}\nReply here if you have any questions.',
  },
  'order.shipped': {
    enabled: true,
    delaySeconds: 0,
    mode: 'template',
    templateAr:
      'أهلاً {{customerName}}، تم شحن طلبك رقم {{referenceNumber}} وهو في طريقه إليك 🚚\nرابط التتبع: {{checkoutOrTrackingUrl}}',
    templateEn:
      'Hi {{customerName}}, your order {{referenceNumber}} has shipped and is on its way 🚚\nTracking link: {{checkoutOrTrackingUrl}}',
  },
};

export function cloneDefaultEventRules(): WebhookEventRulesMap {
  return structuredClone(DEFAULT_EVENT_RULES);
}

export function renderWebhookTemplate(template: string, event: NormalizedCommerceEvent): string {
  const values: Record<string, string> = {
    customerName: event.customerName?.trim() || 'Customer',
    referenceNumber: event.referenceNumber?.trim() || `#${event.externalId}`,
    externalId: event.externalId,
    totalAmount: event.totalAmount === undefined ? '' : String(event.totalAmount),
    currency: event.currency?.trim() || '',
    paymentMethod: event.paymentMethod?.trim() || '',
    itemsSummary: event.itemsSummary?.trim() || '',
    checkoutOrTrackingUrl: event.checkoutOrTrackingUrl?.trim() || '',
    shippingAddress: event.shippingAddress?.trim() || '',
  };
  return template
    .replace(/\{\{(\w+)\}\}/g, (_match, key: string) => values[key] ?? '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function selectTemplateForEvent(
  rule: WebhookEventRule,
  event: NormalizedCommerceEvent,
  language: 'ar' | 'en' = 'ar',
): string {
  const useCod = Boolean(event.isCashOnDelivery && rule.codConfirmEnabled !== false);
  if (language === 'en') {
    if (useCod && rule.codTemplateEn?.trim()) return rule.codTemplateEn;
    return rule.templateEn || rule.templateAr;
  }
  if (useCod && rule.codTemplateAr?.trim()) return rule.codTemplateAr;
  return rule.templateAr || rule.templateEn;
}

export function buildActiveOrderContextNote(
  event: NormalizedCommerceEvent,
  renderedMessage: string,
): string {
  const ref = event.referenceNumber?.trim() || `#${event.externalId}`;
  const details: string[] = [];
  if (event.totalAmount !== undefined) {
    details.push(`Total: ${String(event.totalAmount)}${event.currency ? ` ${event.currency}` : ''}`);
  }
  if (event.isCashOnDelivery) {
    details.push('Payment: COD (Cash on Delivery)');
  } else if (event.paymentMethod) {
    details.push(`Payment: ${event.paymentMethod}`);
  }
  if (event.itemsSummary) details.push(`Items: ${event.itemsSummary}`);
  if (event.shippingAddress) details.push(`Address: ${event.shippingAddress}`);
  if (event.checkoutOrTrackingUrl) details.push(`Link: ${event.checkoutOrTrackingUrl}`);
  const detailLine = details.length > 0 ? ` (${details.join(', ')})` : '';
  const excerpt = renderedMessage.slice(0, 280).replace(/\s+/g, ' ').trim();
  return `[SYSTEM EVENT CONTEXT]: Sent ${event.eventType} notification for Order ${ref}${detailLine}. Outbound text: "${excerpt}". If the customer replies to confirm, cancel, change size, or add delivery instructions, assist them immediately using this order context (and invoke connected store MCP tools / Copilot approval when modifying the order).`;
}

export const WEBHOOK_SOURCE_PRESETS: readonly WebhookSourcePreset[] = [
  {
    id: 'salla',
    nameAr: 'سلة (Salla)',
    nameEn: 'Salla',
    descriptionAr: 'تأكيد الطلبات، التحقق من الدفع عند الاستلام، السلات المتروكة وتحديثات الشحن من متجر سلة.',
    descriptionEn: 'Order confirmations, COD verification, abandoned carts, and shipping updates from Salla.',
    signatureHeader: 'x-salla-signature',
    samplePayload: {
      event: 'order.created',
      data: {
        id: '908172',
        reference_id: '1042',
        payment_method: 'cod',
        customer: { first_name: 'أحمد', last_name: 'العتيبي', mobile: '0551234567' },
        amounts: { total: { amount: 450, currency: 'SAR' } },
        items: [{ name: 'Cotton Hoodie (L)', quantity: 2 }],
        shipping: { address: { city: 'Riyadh', street: 'Olaya St' } },
      },
    },
  },
  {
    id: 'zid',
    nameAr: 'زد (Zid)',
    nameEn: 'Zid',
    descriptionAr: 'ربط مباشر لأحداث الطلبات والدفع عند الاستلام والسلات المتروكة من متجر زد.',
    descriptionEn: 'Direct order, COD verification, and abandoned cart events from Zid.',
    signatureHeader: 'x-zid-signature',
    samplePayload: {
      event: 'order.created',
      order: {
        id: 'zid-7741',
        code: 'Z-2091',
        payment: { method: { name: 'الدفع عند الاستلام', code: 'cod' } },
        customer: { name: 'سارة محمد', mobile: '0509876543' },
        order_total: 299,
        currency_code: 'SAR',
        products: [{ name: 'Abaya Classic', quantity: 1 }],
      },
    },
  },
  {
    id: 'shopify',
    nameAr: 'شوبيفاي (Shopify)',
    nameEn: 'Shopify',
    descriptionAr: 'يدعم orders/create و orders/fulfilled و checkouts/create مع التحقق من X-Shopify-Hmac-Sha256.',
    descriptionEn: 'Supports orders/create, orders/fulfilled, and checkouts/create with X-Shopify-Hmac-Sha256 verification.',
    signatureHeader: 'x-shopify-hmac-sha256',
    samplePayload: {
      id: 5510293847,
      name: '#1042',
      currency: 'SAR',
      total_price: '320.00',
      payment_gateway_names: ['Cash on Delivery (COD)'],
      customer: { first_name: 'Omar', last_name: 'Hassan', phone: '+966551112233' },
      line_items: [{ title: 'Linen Shirt', quantity: 1, variant_title: 'M' }],
      order_status_url: 'https://example-store.myshopify.com/orders/1042',
    },
  },
  {
    id: 'woocommerce',
    nameAr: 'ووكومرس (WooCommerce)',
    nameEn: 'WooCommerce',
    descriptionAr: 'يدعم أحداث order.created و order.updated مع التحقق من X-WC-Webhook-Signature.',
    descriptionEn: 'Supports order.created and order.updated with X-WC-Webhook-Signature verification.',
    signatureHeader: 'x-wc-webhook-signature',
    samplePayload: {
      id: 8821,
      number: '8821',
      status: 'processing',
      currency: 'EGP',
      total: '1250.00',
      payment_method: 'cod',
      payment_method_title: 'Cash on delivery',
      billing: { first_name: 'Karim', last_name: 'Adel', phone: '01012345678', city: 'Cairo' },
      line_items: [{ name: 'Running Shoes', quantity: 1 }],
    },
  },
  {
    id: 'generic',
    nameAr: 'Zapier / n8n / Make',
    nameEn: 'Zapier / n8n / Make',
    descriptionAr: 'صيغة JSON مرنة ومباشرة للربط مع أي أتمتة عبر Zapier أو n8n أو Make.',
    descriptionEn: 'Clean flat JSON schema for connecting Zapier, n8n, Make, or custom stores.',
    signatureHeader: 'x-webhook-signature',
    samplePayload: {
      eventType: 'order.created',
      externalId: 'ORD-1042',
      referenceNumber: '#1042',
      customerName: 'Noura Ali',
      customerPhone: '0551234567',
      totalAmount: 450,
      currency: 'SAR',
      paymentMethod: 'cod',
      itemsSummary: '2x Cotton Hoodie (L)',
      shippingAddress: 'Riyadh, King Fahd Rd',
    },
  },
];
