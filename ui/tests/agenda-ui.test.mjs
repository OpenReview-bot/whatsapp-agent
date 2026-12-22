import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

const root = fileURLToPath(new URL('..', import.meta.url));
const vite = await createServer({ root, configFile: false, server: { middlewareMode: true }, appType: 'custom' });
after(() => vite.close());
const { LocaleProvider } = await vite.ssrLoadModule('/src/i18n.tsx');
const { AgendaWeekGrid, MicrosoftTenantPicker, OAuthTokenOncePanel, PersonFilterFields, ReminderChannelsPanel, AgendaMessageSettingsPanel, AgendaDeliveryBadge, AgendaConsentAliasesPanel, AgendaBookingOffersPanel } =
  await vite.ssrLoadModule('/src/components/AgendaPage.tsx');
const { personFilterPersonsFromText, reminderLeadsFromText } = await vite.ssrLoadModule('/src/api/agenda.ts');
const { PublicBookingSlotsView, PublicBookingConfirmationView, PublicBookingManageView, PublicWaitlistStatusView } =
  await vite.ssrLoadModule('/src/components/PublicBookingPage.tsx');
const { parsePublicRoute } = await vite.ssrLoadModule('/src/marketing/routing.ts');
const render = (language, props) => renderToStaticMarkup(
  React.createElement(LocaleProvider, { initial: language }, React.createElement(AgendaWeekGrid, props)));

// Monday 2026-12-21, schedule timezone UTC.
const SLOT = Date.parse('2026-12-21T09:00:00Z');
const baseProps = {
  weekStartKey: '2026-12-21',
  timeZone: 'UTC',
  slots: [
    { startMs: SLOT, endMs: SLOT + 30 * 60_000, providerId: 'p1', timeZone: 'UTC' },
    { startMs: SLOT + 60 * 60_000, endMs: SLOT + 90 * 60_000, providerId: 'p1', timeZone: 'UTC' },
  ],
  appointments: [{
    id: 'appt-1', brandId: 'b1', providerId: 'p1', serviceId: 'consult',
    contactId: '201234567890@s.whatsapp.net', startMs: SLOT + 120 * 60_000,
    endMs: SLOT + 150 * 60_000, status: 'confirmed', syncState: 'synced',
    externalEventId: 'wa123', syncAttempts: 0, outcomeAtMs: null,
    meetingState: 'created', meetingUrl: 'https://meet.google.com/ui-link',
  }],
  slotsStatus: 'ok',
  calendarState: 'verified',
};

await test('#461 agenda week grid renders slots and draggable appointment chips', () => {
  const html = render('en', baseProps);
  assert.match(html, /wa-agenda-grid/);
  assert.match(html, /09:00/);
  assert.match(html, /wa-agenda-chip is-confirmed/);
  assert.match(html, /draggable="true"/);
  assert.match(html, /201234567890/);
  assert.match(html, /verified against the external calendar/);
  // #461 remainder: the chip carries the Meet join link.
  assert.match(html, /wa-agenda-meeting-link/);
  assert.match(html, /href="https:\/\/meet\.google\.com\/ui-link"/);
  assert.match(html, /Join meeting/);
});

await test('#461 agenda grid fails closed visibly when the calendar is stale', () => {
  const html = render('en', { ...baseProps, slots: [], slotsStatus: 'sync_stale', calendarState: 'stale' });
  assert.match(html, /could not be verified/);
  assert.doesNotMatch(html, /wa-agenda-slot/);
});

await test('#461 agenda grid renders in Arabic with outcome actions for past confirmations', () => {
  const now = Date.now();
  const todayKey = new Date(now).toISOString().slice(0, 10);
  const weekday = new Date(`${todayKey}T00:00:00Z`).getUTCDay();
  const mondayKey = new Date(Date.parse(`${todayKey}T00:00:00Z`) - ((weekday + 6) % 7) * 86_400_000)
    .toISOString().slice(0, 10);
  const past = {
    ...baseProps,
    weekStartKey: mondayKey,
    appointments: [{
      ...baseProps.appointments[0],
      startMs: now - 60 * 60_000,
      endMs: now - 30 * 60_000,
    }],
  };
  const html = render('ar', past);
  assert.match(html, /حضر/);
  assert.match(html, /لم يحضر/);
  assert.match(html, /إلغاء/);
});

const renderPicker = (language, choice) => renderToStaticMarkup(React.createElement(
  LocaleProvider, { initial: language },
  React.createElement(MicrosoftTenantPicker, {
    choice, customGuid: '', onChoice: () => {}, onCustomGuid: () => {},
  })));

const renderPanel = (language, result) => renderToStaticMarkup(React.createElement(
  LocaleProvider, { initial: language },
  React.createElement(OAuthTokenOncePanel, { result, onDismiss: () => {} })));

await test('#461 microsoft tenant picker offers named tenants and a custom GUID field', () => {
  const named = renderPicker('en', 'organizations');
  assert.match(named, /Microsoft tenant/);
  assert.match(named, /value="common"/);
  assert.match(named, /value="organizations" selected=""/);
  assert.match(named, /value="consumers"/);
  assert.doesNotMatch(named, /Tenant id \(GUID\)/);
  const custom = renderPicker('ar', 'custom');
  assert.match(custom, /مستأجر Microsoft/);
  assert.match(custom, /معرّف المستأجر \(GUID\)/);
  assert.match(custom, /123e4567-e89b-12d3-a456-426614174000/);
});

const renderFields = (language, enabled, personsText) => renderToStaticMarkup(React.createElement(
  LocaleProvider, { initial: language },
  React.createElement(PersonFilterFields, {
    enabled, personsText, onEnabled: () => {}, onPersonsText: () => {},
  })));

await test('#461 person filter fields explain the fail-closed rule in both locales', () => {
  const off = renderFields('en', false, '');
  assert.match(off, /Filter events by person \(shared calendar\)/);
  assert.doesNotMatch(off, /People \(email or WhatsApp number/);
  const on = renderFields('en', true, 'dr@example.com');
  assert.match(on, /People \(email or WhatsApp number, one per line\)/);
  assert.match(on, /dr@example\.com/);
  assert.match(on, /cannot be verified always still block/);
  const ar = renderFields('ar', true, '');
  assert.match(ar, /تصفية الأحداث حسب الشخص/);
  assert.match(ar, /تظل حاجبة دائمًا/);
  assert.deepEqual(personFilterPersonsFromText('dr@example.com\n 201111222333@s.whatsapp.net, nurse@example.com;'),
    ['dr@example.com', '201111222333@s.whatsapp.net', 'nurse@example.com']);
  const grid = render('en', { ...baseProps, personFilter: { enabled: true, persons: ['dr@example.com'] } });
  assert.match(grid, /Person filter on \(dr@example\.com\)/);
  assert.doesNotMatch(render('en', baseProps), /Person filter on/);
});

const renderReminders = (language, props) => renderToStaticMarkup(React.createElement(
  LocaleProvider, { initial: language },
  React.createElement(ReminderChannelsPanel, {
    channels: { leadMinutes: [1440, 60], email: true, sms: true, whatsapp: true },
    status: {
      transports: {
        smtp: { hostEnv: 'WA_REMINDER_SMTP_HOST', portEnv: null, secure: 'starttls', userEnv: null, passEnv: null, fromEnv: 'WA_REMINDER_SMTP_FROM' },
        smsWebhook: null,
      },
      whatsappConfigured: true, emailConfigured: true, smsConfigured: false,
      deliveryCounts: { sent: 2, suppressed: 1, uncertain: 1 }, suppressions: 1,
      optout: { smsInboundConfigured: true, emailUnsubscribeConfigured: true, events: 2 },
    },
    deliveries: [{
      id: 'rem:a', reservationId: 'a', contactId: '201111222333@s.whatsapp.net', channel: 'sms',
      leadMinutes: 60, startMs: SLOT, address: '201111222333', state: 'unconfigured',
      attempts: 0, nextAttemptMs: null, lastError: 'sms_unconfigured',
    }, {
      id: 'rem:b', reservationId: 'a', contactId: '201111222333@s.whatsapp.net', channel: 'whatsapp',
      leadMinutes: 1440, startMs: SLOT, address: null, state: 'uncertain',
      attempts: 1, nextAttemptMs: null, lastError: 'send_uncertain',
      sendIntentId: 'intent-1', sendRevision: 1, sendState: 'uncertain',
      nativeMessageId: null, unifiedState: 'uncertain',
    }],
    suppressions: [{ channel: 'email', address: 'person@example.test', reason: 'unsubscribe', source: 'email_unsubscribe', createdAtMs: SLOT, updatedAtMs: SLOT }],
    optoutEvents: [
      { id: 'opt:1', channel: 'sms', address: '201111222333', action: 'suppressed', source: 'sms_webhook', keyword: 'stop', providerMessageId: 'm-1', createdAtMs: SLOT },
      { id: 'opt:2', channel: 'sms', address: '201111222333', action: 'unsuppressed', source: 'sms_webhook', keyword: 'start', providerMessageId: 'm-2', createdAtMs: SLOT },
    ],
    onSaveChannels: () => {}, onSaveTransports: () => {}, onSuppress: () => {},
    onUnsuppress: () => {}, onTest: () => {},
    ...props,
  })));

await test('#461 reminder channels panel renders config, ledger states, and suppressions in both locales', () => {
  const en = renderReminders('en', {});
  assert.match(en, /Appointment reminders/);
  assert.match(en, /WhatsApp reminders/);
  assert.match(en, /WhatsApp: on/);
  assert.match(en, /Uncertain — may have arrived/);
  assert.match(en, /Channel unconfigured/);
  assert.match(en, /person@example\.test/);
  assert.match(en, /WA_REMINDER_SMTP_HOST/);
  assert.match(en, /Opt-out ingestion/);
  assert.match(en, /email unsubscribe/);
  assert.match(en, /Suppressed/);
  assert.match(en, /Re-enabled/);
  assert.match(en, /inbound STOP/);
  const ar = renderReminders('ar', {});
  assert.match(ar, /تذكيرات المواعيد/);
  assert.match(ar, /تذكير واتساب/);
  assert.match(ar, /القناة غير مهيأة/);
  assert.match(ar, /استقبال الإلغاء/);
  assert.match(ar, /أعيد التفعيل/);
  assert.deepEqual(reminderLeadsFromText('1440, 60; nope'), [1440, 60]);
  assert.deepEqual(reminderLeadsFromText(''), []);
});

await test('#461 oauth token panel shows the refresh token once with env-var instructions', () => {
  const result = {
    providerId: 'p1', kind: 'microsoft', tenant: 'organizations',
    refreshTokenEnv: 'WA_CAL_REFRESH', refreshToken: ['dummy', 'refresh', 'value'].join('-'),
    health: {
      providerId: 'p1', kind: 'microsoft', mode: 'oauth_refresh', state: 'ok',
      expiresAtMs: null, refreshRotated: false, tenant: 'organizations', detail: 'ok',
    },
  };
  const en = renderPanel('en', result);
  assert.match(en, /wa-agenda-oauth-result/);
  assert.match(en, /WA_CAL_REFRESH=dummy-refresh-value/);
  assert.match(en, /shown once only/);
  assert.match(en, /never stored on the server/);
  assert.match(en, /verified healthy/);
  const ar = renderPanel('ar', result);
  assert.match(ar, /يُعرض مرة واحدة فقط/);
  assert.match(ar, /لا يُحفظ الرمز على الخادم/);
});

const renderPub = (language, component, props) => renderToStaticMarkup(
  React.createElement(LocaleProvider, { initial: language }, React.createElement(component, props)));
const pubBooking = {
  status: 'confirmed', startMs: SLOT, endMs: SLOT + 30 * 60_000, timeZone: 'UTC',
  title: 'Consultation', name: 'Sara Nour', contactMasked: '•••78',
  meetingUrl: 'https://meet.google.com/pub-link', canCancel: true, canReschedule: true,
  managePath: '/book/manage/pb1.fixture.sig',
};

await test('#461 public booking slots render selectable times grouped by day', () => {
  const html = renderPub('en', PublicBookingSlotsView, {
    timeZone: 'UTC',
    slots: [{ startMs: SLOT, endMs: SLOT + 30 * 60_000 }, { startMs: SLOT + 60 * 60_000, endMs: SLOT + 90 * 60_000 }],
    selectedStartMs: SLOT,
    onSelect: () => undefined,
  });
  assert.match(html, /wa-pub-slot is-selected/);
  assert.match(html, /09:00/);
  assert.match(html, /10:00/);
  const empty = renderPub('en', PublicBookingSlotsView, { timeZone: 'UTC', slots: [], selectedStartMs: null, onSelect: () => undefined });
  assert.match(empty, /No available times/);
});

await test('#461 public confirmation carries the Meet link and manage path, never the raw contact', () => {
  const html = renderPub('en', PublicBookingConfirmationView, { booking: pubBooking });
  assert.match(html, /Your booking is confirmed/);
  assert.match(html, /href="https:\/\/meet\.google\.com\/pub-link"/);
  assert.match(html, /\/book\/manage\/pb1\.fixture\.sig/);
  assert.match(html, /Sara Nour/);
  assert.doesNotMatch(html, /12345678/);
});

await test('#461 public manage view offers reschedule and cancel only while live', () => {
  const html = renderPub('ar', PublicBookingManageView, {
    booking: pubBooking,
    slots: [{ startMs: SLOT + 60 * 60_000, endMs: SLOT + 90 * 60_000 }],
    onCancel: () => undefined, onReschedule: () => undefined, busy: false,
  });
  assert.match(html, /إلغاء الحجز/);
  assert.match(html, /إعادة الجدولة/);
  const cancelled = renderPub('en', PublicBookingManageView, {
    booking: { ...pubBooking, status: 'cancelled', canCancel: false, canReschedule: false, meetingUrl: null },
    slots: [], onCancel: () => undefined, onReschedule: () => undefined, busy: false,
  });
  assert.match(cancelled, /Cancelled/);
  assert.doesNotMatch(cancelled, /Cancel booking/);
});

await test('#461 public waitlist status shows queue place and the claim action only while offered', () => {
  const base = {
    status: 'waiting', position: 2, title: 'Consultation', timeZone: 'UTC', name: 'Sara Nour',
    contactMasked: '•••78', earliestMs: SLOT, latestMs: SLOT + 4 * 60 * 60_000, offer: null,
    waitlistPath: '/book/waitlist/pw1.fixture.sig',
  };
  const waiting = renderPub('en', PublicWaitlistStatusView, {
    waitlist: base, onClaim: () => undefined, onLeave: () => undefined, busy: false,
  });
  assert.match(waiting, /On the waitlist/);
  assert.match(waiting, /Your place in line: 2/);
  assert.match(waiting, /Leave the waitlist/);
  assert.doesNotMatch(waiting, /Claim this spot/);
  assert.doesNotMatch(waiting, /12345678/);
  const offered = renderPub('ar', PublicWaitlistStatusView, {
    waitlist: { ...base, status: 'offered', position: 1, offer: { startMs: SLOT, endMs: SLOT + 30 * 60_000, expiresAtMs: SLOT } },
    onClaim: () => undefined, onLeave: () => undefined, busy: false,
  });
  assert.match(offered, /توفّر موعد لك/);
  assert.match(offered, /تأكيد هذا الموعد/);
  const left = renderPub('en', PublicWaitlistStatusView, {
    waitlist: { ...base, status: 'left', position: 0 }, onClaim: () => undefined, onLeave: () => undefined, busy: false,
  });
  assert.match(left, /You left the waitlist/);
  assert.doesNotMatch(left, /Leave the waitlist/);
});

await test('#461 public booking routes parse outside the owner gate', () => {
  assert.deepEqual(parsePublicRoute('/book/consult'), { type: 'booking', slug: 'consult' });
  assert.deepEqual(parsePublicRoute('/book/manage/pb1.abc.def'), { type: 'booking-manage', token: 'pb1.abc.def' });
  assert.deepEqual(parsePublicRoute('/book/waitlist/pw1.abc.def'), { type: 'booking-waitlist', token: 'pw1.abc.def' });
  assert.equal(parsePublicRoute('/book/'), null);
  assert.equal(parsePublicRoute('/book/a/b'), null);
  assert.equal(parsePublicRoute('/'), null);
});

await test('#461 offer message settings panel renders the offer template and held delivery reasons in ar/en', () => {
  const settings = {
    offerTemplate: { name: 'agenda_offer', language: 'ar', variables: ['name', 'service', 'link'] },
  };
  const renderOfferPanel = (language) => renderToStaticMarkup(
    React.createElement(LocaleProvider, { initial: language },
      React.createElement(AgendaMessageSettingsPanel, { settings, onSave: () => undefined })));
  const en = renderOfferPanel('en');
  assert.match(en, /Waitlist offer messages/);
  assert.doesNotMatch(en, /Booking reminder template/);
  assert.match(en, /agenda_offer/);
  assert.match(en, /Waitlist offer template/);
  const ar = renderOfferPanel('ar');
  assert.match(ar, /رسائل عروض قائمة الانتظار/);
  const held = renderToStaticMarkup(
    React.createElement(LocaleProvider, { initial: 'en' },
      React.createElement(AgendaDeliveryBadge, {
        state: 'held', route: 'template',
        holdReason: 'template_not_configured: the 24-hour window is closed',
      })));
  assert.match(held, /Held/);
  assert.match(held, /template_not_configured/);
  const sent = renderToStaticMarkup(
    React.createElement(LocaleProvider, { initial: 'ar' },
      React.createElement(AgendaDeliveryBadge, { state: 'sent', route: 'template', holdReason: null })));
  assert.match(sent, /أُرسل بقالب معتمد/);
});

await test('#461 consent aliases panel renders active/revoked identities in ar/en', () => {
  const aliases = [
    { jid: '201012345678@s.whatsapp.net', state: 'active', consentedAtMs: SLOT, revokedAtMs: null },
    { jid: '201099988877@s.whatsapp.net', state: 'revoked', consentedAtMs: SLOT, revokedAtMs: SLOT },
  ];
  const renderAliasPanel = (language) => renderToStaticMarkup(
    React.createElement(LocaleProvider, { initial: language },
      React.createElement(AgendaConsentAliasesPanel, { aliases, onRevoke: () => undefined })));
  const en = renderAliasPanel('en');
  assert.match(en, /Visitor consent identities/);
  assert.match(en, /201012345678/);
  assert.match(en, /Active/);
  assert.match(en, /Revoked/);
  assert.match(en, /Revoke/);
  const ar = renderAliasPanel('ar');
  assert.match(ar, /هويات الزوار بموافقتهم/);
  assert.match(ar, /مفعّلة/);
  assert.match(ar, /ملغاة/);
});

await test('#461 booking offers panel renders offer states in ar/en', () => {
  const offers = [
    {
      id: 'offer-1', chatId: '201012345678@s.whatsapp.net', serviceId: 'consult', providerId: 'p1',
      mode: 'book', appointmentId: 'appt-1', claimedStartMs: SLOT,
      slots: [{ startMs: SLOT, endMs: SLOT + 30 * 60_000 }], state: 'confirmed',
      expiresMs: SLOT, createdAtMs: SLOT,
    },
    {
      id: 'offer-2', chatId: '201099988877@s.whatsapp.net', serviceId: 'consult', providerId: 'p1',
      mode: 'book', appointmentId: null, claimedStartMs: null,
      slots: [{ startMs: SLOT, endMs: SLOT + 30 * 60_000 }], state: 'offered',
      expiresMs: SLOT, createdAtMs: SLOT,
    },
  ];
  const renderOffersPanel = (language) => renderToStaticMarkup(
    React.createElement(LocaleProvider, { initial: language },
      React.createElement(AgendaBookingOffersPanel, { offers })));
  const en = renderOffersPanel('en');
  assert.match(en, /In-chat booking offers/);
  assert.match(en, /201012345678/);
  assert.match(en, /Booked/);
  assert.match(en, /Awaiting pick/);
  const ar = renderOffersPanel('ar');
  assert.match(ar, /عروض الحجز داخل المحادثة/);
  assert.match(ar, /تم الحجز/);
  assert.match(ar, /بانتظار الاختيار/);
});
