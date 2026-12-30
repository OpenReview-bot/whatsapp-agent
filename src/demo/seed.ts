import type { MemoryStore } from '../domain/memory-store';

/**
 * #1054 Part 2: deterministic demo seed world. Arabic + English chats,
 * pending drafts, and a small catalog, written through the real store APIs
 * into the isolated demo data dir. Every number uses the reserved fictional
 * 555-01xx range; nothing here is a real customer.
 */

export interface DemoSeedCounts {
  chats: number;
  messages: number;
  pendingDrafts: number;
  catalogItems: number;
}

export const DEMO_CATALOG = [
  { id: 'demo-sku-1', nameAr: 'عطر موج ١٠٠ مل', nameEn: 'Mawj Perfume 100ml', priceEgp: 850 },
  { id: 'demo-sku-2', nameAr: 'عطر أكوا سبورت', nameEn: 'Aqua Sport Perfume', priceEgp: 720 },
  { id: 'demo-sku-3', nameAr: 'عطر دارك بلاك', nameEn: 'Dark Black Perfume', priceEgp: 690 },
  { id: 'demo-sku-4', nameAr: 'مجموعة هدايا', nameEn: 'Gift Set', priceEgp: 1490 },
] as const;

interface SeedChat {
  chatId: string;
  senderName: string;
  messages: Array<{ fromMe: boolean; text: string }>;
  draftReply?: string;
}

const SEED_CHATS: SeedChat[] = [
  {
    chatId: '12025550101@s.whatsapp.net',
    senderName: 'نور الهدى',
    messages: [
      { fromMe: false, text: 'مساء الخير، عطر موج متوفر؟' },
      { fromMe: true, text: 'مساء النور، متوفر وبنشحن خلال يومين.' },
      { fromMe: false, text: 'تمام، عايزة واحد لو سمحت.' },
    ],
    draftReply: 'تمام يا فندم، هنأكد الطلب ونبعت لحضرتك التفاصيل هنا.',
  },
  {
    chatId: '12025550102@s.whatsapp.net',
    senderName: 'Omar Adel',
    messages: [
      { fromMe: false, text: 'Hi, is the Aqua Sport still in stock?' },
      { fromMe: false, text: 'And do you deliver to Nasr City?' },
    ],
    draftReply: 'Hi Omar, yes it is in stock and we deliver to Nasr City within 2 business days.',
  },
  {
    chatId: '12025550103@s.whatsapp.net',
    senderName: 'سارة محمود',
    messages: [
      { fromMe: false, text: 'الطلب وصل، شكرًا جدًا!' },
      { fromMe: true, text: 'العفو، نورتينا.' },
    ],
  },
  {
    chatId: '12025550104@s.whatsapp.net',
    senderName: 'Karim Nasser',
    messages: [
      { fromMe: false, text: 'My order arrived damaged, I need a replacement please.' },
    ],
    draftReply: 'Sorry about that, Karim. We will ship a replacement today and confirm the tracking here.',
  },
  {
    chatId: '12025550105@s.whatsapp.net',
    senderName: 'منى الشاذلي',
    messages: [
      { fromMe: false, text: 'فيه خصم على مجموعة الهدايا؟' },
    ],
  },
  {
    chatId: '12025550106@s.whatsapp.net',
    senderName: 'Layla Hassan',
    messages: [
      { fromMe: false, text: 'Can I change the delivery address for order 1042?' },
      { fromMe: true, text: 'Of course, please share the new address.' },
    ],
  },
  {
    chatId: '12025550199-1700000000@g.us',
    senderName: 'فريق المبيعات (demo)',
    messages: [
      { fromMe: false, text: 'صباح الخير يا فريق، عندنا ٣ طلبات محتاجة تأكيد النهاردة.' },
    ],
  },
];

type SeedStore = Pick<MemoryStore, 'addMessage' | 'saveDraft'>;

/**
 * Seed the demo world. Deterministic for a given `now`: ids and timestamps
 * derive from the dataset order, so screenshots and tests are stable.
 * Idempotent per fresh data dir; demo always starts from an empty dir.
 */
export function seedDemoWorld(store: SeedStore, now: number): DemoSeedCounts {
  let messages = 0;
  let pendingDrafts = 0;
  SEED_CHATS.forEach((chat, chatIndex) => {
    chat.messages.forEach((message, messageIndex) => {
      const id = `demo-seed-${chatIndex + 1}-${messageIndex + 1}`;
      store.addMessage({
        id,
        chatId: chat.chatId,
        sender: message.fromMe ? 'me' : chat.chatId,
        senderName: message.fromMe ? undefined : chat.senderName,
        text: message.text,
        timestamp: now - (SEED_CHATS.length - chatIndex) * 3_600_000 + messageIndex * 60_000,
        isFromMe: message.fromMe,
        type: 'text',
      });
      messages += 1;
      if (chat.draftReply !== undefined && messageIndex === chat.messages.length - 1 && !message.fromMe) {
        store.saveDraft({
          id: `demo-draft-${chatIndex + 1}`,
          chatId: chat.chatId,
          incomingMessageId: id,
          incomingText: message.text,
          proposedReply: chat.draftReply,
          reasoning: 'Demo seed draft awaiting operator approval.',
          confidence: 0.9,
          status: 'pending',
          createdAt: now,
        });
        pendingDrafts += 1;
      }
    });
  });
  return {
    chats: SEED_CHATS.length,
    messages,
    pendingDrafts,
    catalogItems: DEMO_CATALOG.length,
  };
}
