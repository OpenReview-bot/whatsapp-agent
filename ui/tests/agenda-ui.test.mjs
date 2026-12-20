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
const { AgendaWeekGrid, AgendaMessageSettingsPanel, AgendaDeliveryBadge, AgendaConsentAliasesPanel, AgendaBookingOffersPanel } = await vite.ssrLoadModule('/src/components/AgendaPage.tsx');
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

await test('#461 message settings panel renders templates and held delivery reasons in ar/en', () => {
  const settings = {
    offerTemplate: { name: 'agenda_offer', language: 'ar', variables: ['name', 'service', 'link'] },
    reminderTemplate: null, remindersEnabled: true, reminderLeadMinutes: 1440,
  };
  const renderPanel = (language) => renderToStaticMarkup(
    React.createElement(LocaleProvider, { initial: language },
      React.createElement(AgendaMessageSettingsPanel, { settings, onSave: () => undefined })));
  const en = renderPanel('en');
  assert.match(en, /Appointment messages &amp; reminders/);
  assert.match(en, /agenda_offer/);
  assert.match(en, /Waitlist offer template/);
  const ar = renderPanel('ar');
  assert.match(ar, /رسائل المواعيد والتذكيرات/);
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
  const renderPanel = (language) => renderToStaticMarkup(
    React.createElement(LocaleProvider, { initial: language },
      React.createElement(AgendaConsentAliasesPanel, { aliases, onRevoke: () => undefined })));
  const en = renderPanel('en');
  assert.match(en, /Visitor consent identities/);
  assert.match(en, /201012345678/);
  assert.match(en, /Active/);
  assert.match(en, /Revoked/);
  assert.match(en, /Revoke/);
  const ar = renderPanel('ar');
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
  const renderPanel = (language) => renderToStaticMarkup(
    React.createElement(LocaleProvider, { initial: language },
      React.createElement(AgendaBookingOffersPanel, { offers })));
  const en = renderPanel('en');
  assert.match(en, /In-chat booking offers/);
  assert.match(en, /201012345678/);
  assert.match(en, /Booked/);
  assert.match(en, /Awaiting pick/);
  const ar = renderPanel('ar');
  assert.match(ar, /عروض الحجز داخل المحادثة/);
  assert.match(ar, /تم الحجز/);
  assert.match(ar, /بانتظار الاختيار/);
});
