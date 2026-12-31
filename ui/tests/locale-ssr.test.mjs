import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

// Render the real components in both locales without a WhatsApp connection.
// The API payloads stay unchanged while the surrounding interface is localized.
const uiRoot = fileURLToPath(new URL('..', import.meta.url));
const vite = await createServer({
  root: uiRoot,
  configFile: false,
  server: { middlewareMode: true },
  appType: 'custom'
});
after(async () => { await vite.close(); });

const { LocaleProvider } = await vite.ssrLoadModule('/src/i18n.tsx');
const { ChatList } = await vite.ssrLoadModule('/src/components/ChatList.tsx');
const { ChatThread } = await vite.ssrLoadModule('/src/components/ChatThread.tsx');
const { ModeratorDrawer } = await vite.ssrLoadModule('/src/components/ModeratorDrawer.tsx');
const { App } = await vite.ssrLoadModule('/src/App.tsx');
const { PersonaSettingsPage } = await vite.ssrLoadModule('/src/components/PersonaSettingsPage.tsx');
const { OwnerAccessLogin, OwnerSignOutButton } = await vite.ssrLoadModule('/src/components/OwnerAccessGate.tsx');

const chat = {
  id: '201000000000@s.whatsapp.net',
  name: 'نور أحمد',
  lastMessage: 'صباح الخير',
  lastTimestamp: Date.now(),
  unreadCount: 1,
  isGroup: false,
  agentMode: 'copilot'
};
const draft = {
  id: 'draft-1',
  chatId: chat.id,
  incomingMessageId: 'message-1',
  incomingText: 'صباح الخير',
  proposedReply: 'أهلًا يا نور',
  confidence: .94,
  reasoning: 'رسالة ترحيب',
  status: 'pending',
  createdAt: Date.now()
};
const noop = async () => {};

function render(language, component) {
  return renderToStaticMarkup(React.createElement(LocaleProvider, { initial: language }, component));
}

await test('Full app switches layout direction and active language state', () => {
  const ar = render('ar', React.createElement(App));
  const en = render('en', React.createElement(App));

  assert.match(ar, /class="wa-app" dir="rtl"/);
  assert.match(en, /class="wa-app" dir="ltr"/);
  assert.match(ar, /aria-label="لغة الواجهة"/);
  assert.match(en, /aria-label="Interface language"/);
  assert.match(ar, /aria-pressed="true" class="is-active">عربي/);
  assert.match(en, /aria-pressed="true" class="is-active">EN/);
  assert.match(ar, /الدردشات/);
  assert.match(en, /Chats/);
});

await test('Arabic inbox stays RTL-ready and filters pending drafts by actual chat', () => {
  const html = render('ar', React.createElement(ChatList, {
    chats: [chat],
    selectedChatId: chat.id,
    pendingDraftChatIds: [chat.id],
    onSelectChat: () => {}
  }));
  assert.match(html, /الدردشات/);
  assert.match(html, /تحتاج مراجعة/);
  assert.match(html, /بانتظار موافقة/);
  assert.match(html, /نور أحمد/);
  assert.doesNotMatch(html, /Search chats/);
});

await test('English inbox translates controls and retains the contact name without message previews', () => {
  const html = render('en', React.createElement(ChatList, {
    chats: [chat],
    selectedChatId: chat.id,
    pendingDraftChatIds: [chat.id],
    onSelectChat: () => {}
  }));
  assert.match(html, /Chats/);
  assert.match(html, /Search chats/);
  assert.match(html, /Needs review/);
  assert.match(html, /Awaiting approval/);
  assert.match(html, /نور أحمد/);
  assert.doesNotMatch(html, /صباح الخير|ابحث عن محادثة/);
});

await test('Conversation controls render correctly in both interface languages', () => {
  const props = {
    chat,
    messages: [],
    onSendMessage: noop,
    onRetrySendIntent: noop,
    onSendReaction: noop,
    onChangeMode: noop,
    onBack: () => {},
    onOpenInspector: () => {}
  };
  const ar = render('ar', React.createElement(ChatThread, props));
  const en = render('en', React.createElement(ChatThread, props));
  assert.match(ar, /وضع المحادثة/);
  assert.match(ar, /اكتب رسالة/);
  assert.match(en, /Chat mode/);
  assert.match(en, /Type a message/);
  assert.match(en, /Co-Pilot/);
  assert.match(en, /Back to chats/);
});

await test('Video attachments retain inline playback and a truthful caption fallback in both locales', () => {
  const props = {
    chat,
    messages: [{
      id: 'video-preview', chatId: chat.id, sender: chat.id, text: '',
      timestamp: Date.now(), isFromMe: false, type: 'video', mediaUrl: '/media/example.mp4'
    }],
    onSendMessage: noop,
    onRetrySendIntent: noop,
    onSendReaction: noop,
    onChangeMode: noop,
    onBack: () => {},
    onOpenInspector: () => {}
  };
  for (const [language, label] of [['en', 'Captions unavailable'], ['ar', 'الترجمة النصية غير متوفرة']]) {
    const html = render(language, React.createElement(ChatThread, props));
    const video = html.match(/<video\b[^>]*>[\s\S]*?<\/video>/)?.[0];
    assert.ok(video, 'video must be playable within the message');
    assert.match(video, /src="\/media\/example\.mp4"/);
    assert.match(video, /controls=""/);
    assert.match(video, /preload="metadata"/);
    const track = video.match(/<track\b[^>]*>/)?.[0];
    assert.ok(track, 'video must contain a caption track');
    assert.match(track, /kind="captions"/);
    assert.match(track, new RegExp('label="' + label + '"'));
    assert.match(track, new RegExp('srcLang="' + language + '"', 'i'));
    assert.match(track, /src="data:text\/vtt;charset=utf-8,WEBVTT%0A%0A"/);
    assert.doesNotMatch(track, /\bdefault=/);
    assert.match(html, /<a[^>]*href="\/media\/example\.mp4"/);
  }
});

await test('uncertain delivery is visible and retry requires explicit confirmation in both locales', () => {
  const props = {
    chat,
    messages: [{
      id: 'intent:sample',
      sendIntentId: 'sample',
      chatId: chat.id,
      sender: 'me',
      text: 'Important reply',
      timestamp: Date.now(),
      isFromMe: true,
      type: 'text',
      status: 'pending',
      deliveryState: 'uncertain',
      lastAttemptAt: Date.now()
    }],
    onSendMessage: noop,
    onRetrySendIntent: noop,
    onSendReaction: noop,
    onChangeMode: noop,
    onBack: () => {},
    onOpenInspector: () => {}
  };
  const ar = render('ar', React.createElement(ChatThread, props));
  const en = render('en', React.createElement(ChatThread, props));
  assert.match(ar, /راجع واتساب قبل إعادة المحاولة/);
  assert.match(ar, /إعادة الإرسال بعد المراجعة/);
  assert.match(en, /Check WhatsApp before retrying/);
  assert.match(en, /Retry after checking/);
  assert.match(en, /role="alert"/);
});

await test('Assistant approval is available in English without translating user content', () => {
  const html = render('en', React.createElement(ModeratorDrawer, {
    view: 'assistant',
    drafts: [draft],
    selectedChatId: chat.id,
    selectedChatMode: 'copilot',
    onSelectChat: () => {},
    onApproveDraft: noop,
    onRejectDraft: noop,
  }));
  assert.match(html, /AI assistant/);
  assert.match(html, /role="tablist"/);
  assert.match(html, /role="tab"[^>]*aria-selected="true"[^>]*[\s\S]*?Review/);
  assert.match(html, /role="tabpanel"/);
  assert.match(html, /Suggested reply/);
  assert.match(html, /Incoming message/);
  assert.match(html, /Send as voice/);
  assert.match(html, /Reject/);
  assert.doesNotMatch(html, /Review required/);
  assert.match(html, /Approve &amp; send/);
  assert.match(html, /94%/);
  assert.match(html, /أهلًا يا نور/);
});

await test('Assistant settings provides a bilingual, accessible multi-section layout', () => {
  const persona = {
    name: 'Mamdouh assistant', language: 'ar-EG', tone: 'Natural', systemPrompt: 'Help with messages',
    rules: [], model: 'gemini-3.8-flash', temperature: 0.5, minConfidence: 0.75,
    simulateTypingDelay: true, minTypingDelayMs: 200, maxTypingDelayMs: 600
  };
  const props = { initialPersona: persona, onClose: () => {}, onSave: noop };
  const en = render('en', React.createElement(PersonaSettingsPage, props));
  const ar = render('ar', React.createElement(PersonaSettingsPage, props));
  assert.match(en, /class="wa-premium-settings"/);
  assert.match(en, /AI assistant/);
  assert.match(en, /Models &amp; providers/);
  assert.match(en, /Core instructions/);
  // Identity, disclosure (#251), reactions (#329), core instructions, rules,
  // evolution (#458), shareable sources (#622), and activity history (#903).
  assert.equal((en.match(/class="wa-ps-section-body"/g)||[]).length,8);
  assert.match(en, /Shareable locations &amp; contact cards/);
  assert.match(ar, /المواقع وبطاقات التواصل القابلة للمشاركة/);
  assert.match(en, /Assistant disclosure/);
  assert.match(en, /<footer class="wa-ps-edit-footer"/);
  assert.match(en, /Save changes/);
  assert.doesNotMatch(en, /Try your assistant|Test a real response/);
  assert.doesNotMatch(ar, /جرّب مساعدك|اختبار رد حقيقي/);
  assert.match(ar, /المساعد الذكي/);
  assert.match(ar, /النماذج ومزودو الخدمة/);
  assert.match(ar, /التعليمات الأساسية/);
  assert.match(ar, /حفظ التغييرات/);
  assert.match(ar, /dir="auto"/);
  assert.doesNotMatch(en, /<dialog\b|role="dialog"/);
});

await test('Models & providers is directly accessible with existing controls', () => {
  const persona = {
    name: 'Mamdouh', language: 'ar-EG', tone: 'Natural', systemPrompt: 'Help',
    rules: [], model: 'gemini-3.1-pro', temperature: 0.5, minConfidence: 0.85,
    simulateTypingDelay: false, minTypingDelayMs: 200, maxTypingDelayMs: 600,
    voiceName: 'kore'
  };
  const previousWindow = globalThis.window;
  globalThis.window = { location: { pathname: '/settings/models' } };
  try {
    const html = render('en', React.createElement(PersonaSettingsPage, {
      initialPersona: persona, onClose: () => {}, onSave: noop
    }));
    assert.match(html, /Primary AI model/);
    assert.match(html, /Voice notes/);
    assert.match(html, /Jev fast decisions/);
    assert.match(html, /Loading calibration/);
    // Primary model, voice notes, fast decisions, calibration (#297), number health (#257), Meta billed cost (#904), verification (#493), response controls, calls, business hours (#906), anti-forward guard (#961).
    assert.equal((html.match(/class="wa-ps-section-body"/g)||[]).length,11);
    assert.match(html, /Meta billed cost &amp; analytics|Meta billed cost & analytics/);
    assert.match(html, /Group anti-forward guard/);
    assert.match(html, /Business hours/);
    assert.match(html, /Enable business hours/);
    assert.match(html, /Number health &amp; outbound budget|Number health & outbound budget/);
    assert.match(html, /Enable outbound budget/);
    assert.match(html, /Incoming calls/);
    assert.match(html, /Auto-reject calls/);
    assert.match(html, /WhatsApp number verification/);
    assert.match(html, /Verify before sending/);
    assert.match(html, /<details class="wa-ai-voice-disclosure">/);
    assert.match(html, /Let AI design the voiceprint/);
    assert.match(html, /Design voice prompt/);
    assert.match(html, /Minimum confidence/);
    assert.match(html, /Natural typing delay/);
    assert.match(html, /Active voice profiles<\/span><strong>0<\/strong>/);
    assert.match(html, /Default voice<\/span><strong dir="ltr">kore<\/strong>/);
    assert.match(html, /85%/);
    assert.match(html, /gemini-3.1-pro/);
  } finally {
    globalThis.window = previousWindow;
  }
});

await test('Only one settings entry and collapsible inspector exist in the workspace', () => {
  const html = render('en', React.createElement(App));
  assert.equal((html.match(/aria-label="Settings"/g) || []).length, 1);
  assert.match(html, /aria-label="Show assistant"/);
  assert.match(html, /aria-controls="wa-agent-panel"/);
});

await test('WhatsApp receipt ticks only reflect explicit outbound statuses', () => {
  const statuses = ['pending', 'sent', 'delivered', 'read', undefined];
  const messages = statuses.map((status, index) => ({
    id: 'receipt-' + index, chatId: chat.id, text: 'Receipt ' + index,
    timestamp: Date.now() + index, isFromMe: true, sender: 'me', type: 'text', status
  }));
  const html = render('en', React.createElement(ChatThread, {
    chat, messages, onSendMessage: noop, onSendReaction: noop,
    onChangeMode: noop, onBack: () => {}, onOpenInspector: () => {}
  }));
  assert.equal((html.match(/aria-label="Pending"/g) || []).length, 1);
  assert.equal((html.match(/aria-label="Sent to WhatsApp"/g) || []).length, 1);
  assert.equal((html.match(/aria-label="Delivered"/g) || []).length, 1);
  assert.equal((html.match(/aria-label="Read"/g) || []).length, 1);
});

await test('Owner access uses a bilingual private login with a password field', () => {
  const props = { onLogin: async () => {}, onRetry: () => {} };
  const en = render('en', React.createElement(OwnerAccessLogin, props));
  const ar = render('ar', React.createElement(OwnerAccessLogin, props));
  assert.match(en, /Owner access/);
  assert.match(en, /Access your workspace/);
  assert.match(en, /type="password"/);
  assert.match(en, /autocomplete="current-password"/i);
  assert.match(ar, /دخول المالك/);
  assert.match(ar, /الدخول لمساحة العمل/);
  assert.match(ar, /dir="rtl"/);
});

await test('Owner can explicitly sign out in Arabic and English when access protection is enabled', () => {
  const props = { onSignOut: async () => {}, pending: false };
  const ar = render('ar', React.createElement(OwnerSignOutButton, props));
  const en = render('en', React.createElement(OwnerSignOutButton, props));
  assert.match(ar, /تسجيل الخروج/);
  assert.match(en, /Sign out/);
  assert.match(en, /type="button"/);
});

await test('assistant editor exposes saved rules in both languages without placeholder sections', () => {
  const persona={name:'Support',language:'ar-EG',tone:'Natural',systemPrompt:'Help',rules:['Confirm availability'],model:'gemini-4-argon',temperature:0.7,minConfidence:0.8,simulateTypingDelay:false,minTypingDelayMs:200,maxTypingDelayMs:600};
  const props={initialPersona:persona,onClose:()=>{},onSave:async()=>persona};
  for (const locale of ['en','ar']) {
    const html=render(locale,React.createElement(PersonaSettingsPage,props));
    assert.match(html,/Confirm availability/);
    assert.match(html,locale==='en'?/Conversation rules/:/قواعد التعامل/);
    assert.match(html,locale==='en'?/Add rule/:/إضافة قاعدة/);
    assert.doesNotMatch(html,/wa-ps-nav-link is-future|bg-slate-900/);
  }
});

await test('General settings opens directly without loading assistant persona and shows real connection states', () => {
  const previousWindow = globalThis.window;
  globalThis.window = { location: { pathname: '/settings/general' } };
  try {
    for (const [language, title, label] of [['en', 'General', 'Interface language'], ['ar', 'عام', 'لغة الواجهة']]) {
      const html = render(language, React.createElement(PersonaSettingsPage, {
        error: true, connectionState: 'connecting', onClose: () => {}, onSave: noop, onOpenConnection: () => {}
      }));
      assert.match(html, new RegExp(`<h1[^>]*>${title}</h1>`));
      assert.match(html, new RegExp(label));
      assert.match(html, language === 'en' ? /Connecting/ : /جارٍ الاتصال/);
      assert.doesNotMatch(html, /Save changes|حفظ التغييرات|Could not load settings|تعذّر تحميل الإعدادات/);
    }
    for (const [state, label] of [[undefined, 'Status unavailable'], ['connected', 'Connected'], ['disconnected', 'Not connected'], ['qr_ready', 'Waiting for phone confirmation'], ['pairing_code_ready', 'Waiting for phone confirmation'], ['failed', 'Connection failed'], ['disabled', 'Pairing unavailable']]) {
      const html = render('en', React.createElement(PersonaSettingsPage, { connectionState: state, onClose: () => {}, onSave: noop, onOpenConnection: () => {} }));
      assert.match(html, new RegExp(label));
      assert.match(html, /Manage connection/);
    }
  } finally {
    globalThis.window = previousWindow;
  }
});

await test('Voice profiles render the design, remix and preview controls in both locales', () => {
  const persona = {
    name:'Assistant',language:'ar-EG',tone:'Natural',systemPrompt:'Help',rules:[],
    model:'gemini-3.8-flash',temperature:0.5,minConfidence:0.8,
    simulateTypingDelay:false,minTypingDelayMs:200,maxTypingDelayMs:600,
    voiceProfiles:[{id:'a',name:'Ahmed',voice:'voice_test-id',model:'gemini-3.8-flash-tts',style:'warm',enabled:true}]
  };
  const previousWindow = globalThis.window;
  globalThis.window = {location:{pathname:'/settings/models'}};
  try {
    const props = {initialPersona:persona,onClose:()=>{},onSave:noop};
    const en = render('en',React.createElement(PersonaSettingsPage,props));
    const ar = render('ar',React.createElement(PersonaSettingsPage,props));
    assert.match(en,/Design new voice/);
    assert.match(en,/Remix current voice/);
    assert.match(en,/Generate preview/);
    assert.match(en,/voice_test-id/);
    assert.match(en,/Voice source/);
    assert.match(en,/Custom voice ID/);
    assert.match(en,/<option value="custom" selected="">/);
    assert.doesNotMatch(en,/<datalist/);
    const preset = render('en',React.createElement(PersonaSettingsPage,{...props,initialPersona:{...persona,voiceProfiles:[{...persona.voiceProfiles[0],voice:'Kore'}]}}));
    assert.match(preset,/<option value="Kore" selected="">Kore/);
    assert.doesNotMatch(preset,/aria-label="Custom voice ID"/);
    assert.match(ar,/تصميم صوت جديد/);
    assert.match(ar,/تعديل الصوت الحالي/);
    assert.match(ar,/توليد تجربة/);
  } finally {globalThis.window=previousWindow;}
});

await test('phone-only contacts use a user icon and omit duplicate identity and default mode labels', () => {
  const phone = {...chat,name:'+12025550123',phoneNumber:'+12025550123',agentMode:'autopilot',unreadCount:0};
  const inbox=render('en',React.createElement(ChatList,{chats:[phone],selectedChatId:phone.id,pendingDraftChatIds:[],onSelectChat:noop}));
  assert.match(inbox,/lucide-user-round/);
  assert.doesNotMatch(inbox,/wa-mode-autopilot/);
  assert.doesNotMatch(inbox,/wa-chat-bottom/);
  const header=render('en',React.createElement(ChatThread,{chat:phone,messages:[],onSendMessage:noop,onRetrySendIntent:noop,onSendReaction:noop,onChangeMode:noop,onBack:noop,onOpenInspector:noop})).match(/<header class="wa-thread-header">[\s\S]*?<\/header>/)?.[0];
  assert.ok(header);
  assert.equal((header.match(/\+12025550123/g)||[]).length,1);
  assert.match(header,/lucide-user-round/);
  assert.match(header,/aria-haspopup="menu"/);
  assert.match(header,/Manage chat data/);
  assert.doesNotMatch(header,/lucide-trash-2/);
});

await test('media placeholders and mixed-direction phone numbers are rendered without raw attachment markers', () => {
  const messages=[
    {id:'image',chatId:chat.id,sender:chat.id,text:'📷 [صورة]',timestamp:1,isFromMe:false,type:'image'},
    {id:'text',chatId:chat.id,sender:chat.id,text:'أهلاً +12025550123.',timestamp:2,isFromMe:true,type:'text'}
  ];
  const html=render('en',React.createElement(ChatThread,{chat,messages,onSendMessage:noop,onRetrySendIntent:noop,onSendReaction:noop,onChangeMode:noop,onBack:noop,onOpenInspector:noop}));
  assert.match(html,/wa-media-placeholder/);
  assert.match(html,/Preview unavailable/);
  assert.doesNotMatch(html,/📷 \[صورة\]/);
  assert.match(html,/<bdi dir="ltr">\+12025550123<\/bdi>/);
});

await test('conversation dates are shown once per local day and multiline composer keeps a labelled send action', () => {
  const messages = [
    {id:'first',chatId:chat.id,sender:chat.id,text:'First',timestamp:new Date(2026,11,5,10).getTime(),isFromMe:false,type:'text'},
    {id:'second',chatId:chat.id,sender:chat.id,text:'Second',timestamp:new Date(2026,11,5,11).getTime(),isFromMe:false,type:'text'},
    {id:'third',chatId:chat.id,sender:chat.id,text:'Third',timestamp:new Date(2026,11,6,10).getTime(),isFromMe:true,type:'text'}
  ];
  for (const language of ['en','ar']) {
    const html = render(language,React.createElement(ChatThread,{chat,messages,onSendMessage:noop,onRetrySendIntent:noop,onSendReaction:noop,onChangeMode:noop,onBack:noop,onOpenInspector:noop}));
    assert.equal((html.match(/class="wa-message-date"/g)||[]).length,2);
    assert.match(html, /<time[^>]+datetime="2026-12-05"/i);
    assert.match(html, /<textarea[^>]*aria-label="(?:Message text|نص الرسالة)"/);
    assert.match(html, /aria-label="(?:Send message|إرسال الرسالة)"/);
  }
});

await test('only conversations with pending replies expose a contextual review entry', () => {
  const props = {chat,messages:[],onSendMessage:noop,onRetrySendIntent:noop,onSendReaction:noop,onChangeMode:noop,onBack:noop,onOpenInspector:noop};
  const pending = render('en',React.createElement(ChatThread,{...props,pendingDraftCount:2}));
  const clear = render('en',React.createElement(ChatThread,{...props,pendingDraftCount:0}));
  assert.match(pending,/aria-label="Review 2 pending replies"/);
  assert.doesNotMatch(clear,/wa-review-trigger/);
});

await test('settings navigation is a single section menu and general settings does not repeat the app breadcrumb', () => {
  const previousWindow = globalThis.window;
  globalThis.window = { location: { pathname: '/settings/general' } };
  try {
    for (const language of ['en','ar']) {
      const html = render(language, React.createElement(PersonaSettingsPage, {onClose:noop,onSave:noop,onOpenKnowledge:noop,onOpenConnection:noop,connectionState:'connected'}));
      assert.match(html, /class="wa-ps-section-nav"/);
      assert.doesNotMatch(html, /wa-ps-rail|wa-ps-sidebar|wa-ps-breadcrumb/);
      assert.equal((html.match(/aria-current="page"/g)||[]).length,1);
      assert.match(html, /wa-ps-general-status/);
      assert.match(html, /wa-general-sla/);
      assert.match(html, /wa-general-notifications/);
      assert.equal((html.match(/class="wa-ps-section-intro"/g)||[]).length,4);
    }
  } finally { globalThis.window = previousWindow; }
});

await test('fresh locale defaults to English while an explicit Arabic locale remains RTL', () => {
  const html=renderToStaticMarkup(React.createElement(LocaleProvider,null,React.createElement(App)));
  assert.match(html,/class="wa-app" dir="ltr"/);
  assert.match(render('ar',React.createElement(App)),/class="wa-app" dir="rtl"/);
});

await test('compact chat list never renders message snippets or timestamps but preserves unread and review state', () => {
  const html=render('en',React.createElement(ChatList,{chats:[{...chat,lastMessage:'PRIVATE_SNIPPET',lastTimestamp:123456789}],selectedChatId:chat.id,pendingDraftChatIds:[chat.id],onSelectChat:noop}));
  assert.doesNotMatch(html,/PRIVATE_SNIPPET|wa-chat-preview|<time/);
  assert.match(html,/1 unread/);
  assert.match(html,/Awaiting approval/);
});
await test('assistant only exposes pending drafts for approval', () => {
  const html=render('en',React.createElement(ModeratorDrawer,{view:'assistant',drafts:[{...draft,status:'sent',proposedReply:'ALREADY_SENT'}],selectedChatId:chat.id,onSelectChat:noop,onApproveDraft:noop,onRejectDraft:noop}));
  assert.doesNotMatch(html,/ALREADY_SENT|Approve &amp; send/);
  assert.match(html,/No replies need review/);
});
await test('memory view shows loading rather than invented empty facts and selected style', () => {
  const html=render('en',React.createElement(ModeratorDrawer,{view:'memory',drafts:[],selectedChatId:chat.id,onSelectChat:noop,onApproveDraft:noop,onRejectDraft:noop}));
  assert.match(html,/Loading/);
  assert.doesNotMatch(html,/No saved facts yet|No custom preferences recorded|aria-pressed="true"/);
});
