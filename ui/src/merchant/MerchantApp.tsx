import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { loadFacebookSdk, runEmbeddedSignup } from '../meta-embedded-signup-sdk';
import {
  MerchantApiError, merchantApi, type AutomationSettings, type Automations, type DraftDetail, type Inbox, type InboxFilter,
  type Overview, type Persona, type Stats,
} from './api';
import { AutomationsTab } from './AutomationsTab';
import { InboxTab } from './InboxTab';
import { OverviewTab } from './OverviewTab';
import { PersonaTab } from './PersonaTab';
import { MERCHANT_STRINGS, type MerchantLocale, type MerchantStrings } from './strings';

export type MerchantTab = 'overview' | 'inbox' | 'automations' | 'persona';

export interface MerchantShellProps {
  t: MerchantStrings;
  locale: MerchantLocale;
  overview: Overview | null;
  tab: MerchantTab;
  onTab: (tab: MerchantTab) => void;
  onLocale: () => void;
  onLogout: () => void;
  children: ReactNode;
}

/** The page frame: store name, plan, the quota banner and the four tabs. Arabic pages read right to left. */
export function MerchantShell({ t, locale, overview, tab, onTab, onLocale, onLogout, children }: MerchantShellProps) {
  const tabs: Array<[MerchantTab, string]> = [['overview', t.tabOverview], ['inbox', t.tabInbox], ['automations', t.tabAutomations], ['persona', t.tabPersona]];
  return (
    <div dir={locale === 'ar' ? 'rtl' : 'ltr'} lang={locale} className="mx-auto max-w-5xl space-y-4 p-4">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-xl font-semibold">{overview?.store.name ?? t.appTitle}</h1>
          {overview ? <p className="text-sm text-slate-500">{t.plan}: {overview.plan.label}</p> : null}
        </div>
        <div className="flex gap-2 text-sm">
          <button type="button" className="rounded border px-2 py-1" onClick={onLocale}>{t.language}</button>
          <button type="button" className="rounded border px-2 py-1" onClick={onLogout}>{t.logout}</button>
        </div>
      </header>
      {overview?.quotaExhausted ? <p role="alert" className="rounded-lg bg-amber-50 p-3 text-amber-900">{t.quotaExhausted}</p> : null}
      <div role="tablist" className="flex flex-wrap gap-2 border-b pb-2">
        {tabs.map(([id, label]) => (
          <button key={id} type="button" role="tab" aria-selected={tab === id}
            className={`rounded-lg px-3 py-1 ${tab === id ? 'bg-emerald-600 text-white' : 'bg-white'}`} onClick={() => onTab(id)}>{label}</button>
        ))}
      </div>
      <main>{children}</main>
    </div>
  );
}

/** The first overview load syncs with the server once; state changes only in the promise's callbacks. */
function useFirstOverview(setOverview: (value: Overview) => void, setStats: (value: Stats) => void, setEnded: (value: boolean) => void): void {
  useEffect(() => {
    let active = true;
    void Promise.all([merchantApi.overview(), merchantApi.stats()]).then(([nextOverview, nextStats]) => {
      if (active) { setOverview(nextOverview); setStats(nextStats); }
      return null;
    }, (error: unknown) => {
      if (active && error instanceof MerchantApiError && error.status === 401) setEnded(true);
      return null;
    });
    return () => { active = false; };
  }, [setOverview, setStats, setEnded]);
}

/** Runs Meta's signup popup and saves the number. False when signup is not set up; a cancelled popup changes nothing. */
async function runWhatsappSignup(): Promise<boolean> {
  const { signup } = await merchantApi.whatsapp();
  if (signup.state !== 'ready' || !signup.appId || !signup.configId || !signup.graphVersion) return false;
  const sdk = await loadFacebookSdk(signup.appId, signup.graphVersion);
  const result = await runEmbeddedSignup(sdk, signup.configId);
  if (result.ok) await merchantApi.connectWhatsapp({ code: result.code, wabaId: result.wabaId, phoneNumberId: result.phoneNumberId });
  return true;
}

export function MerchantApp() {
  const [locale, setLocale] = useState<MerchantLocale>('ar');
  const [tab, setTab] = useState<MerchantTab>('overview');
  const [overview, setOverview] = useState<Overview | null>(null);
  const [stats, setStats] = useState<Stats | null>(null);
  const [automations, setAutomations] = useState<Automations | null>(null);
  const [persona, setPersona] = useState<Persona | null>(null);
  const [inbox, setInbox] = useState<Inbox | null>(null);
  const [detail, setDetail] = useState<DraftDetail | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [ended, setEnded] = useState(false);
  const t = MERCHANT_STRINGS[locale];

  const guard = useCallback(async (work: () => Promise<void>, failure?: string) => {
    try {
      await work();
    } catch (error) {
      if (error instanceof MerchantApiError && error.status === 401) setEnded(true);
      else if (error instanceof MerchantApiError && error.code === 'cooldown') setNotice(t.refreshCooldown);
      else setNotice(failure ?? t.saveFailed);
    }
  }, [t]);

  const loadOverview = useCallback(() => guard(async () => {
    const [nextOverview, nextStats] = await Promise.all([merchantApi.overview(), merchantApi.stats()]);
    setOverview(nextOverview);
    setStats(nextStats);
  }), [guard]);

  useFirstOverview(setOverview, setStats, setEnded);

  const openTab = (next: MerchantTab) => {
    setTab(next);
    if (next === 'automations') void guard(async () => setAutomations(await merchantApi.automations()));
    if (next === 'persona') void guard(async () => setPersona(await merchantApi.persona()));
    if (next === 'inbox') void guard(async () => setInbox(await merchantApi.inbox('drafts')));
    if (next === 'overview') void loadOverview();
  };

  const connectWhatsapp = () => guard(async () => {
    if (await runWhatsappSignup()) await loadOverview();
    else setNotice(t.whatsappUnavailable);
  });

  const saveAutomations = (change: Partial<AutomationSettings>) => guard(async () => {
    const saved = await merchantApi.saveAutomations(change);
    setAutomations((current) => (current ? { ...current, settings: saved.settings } : current));
  });

  const savePersona = (change: Partial<Omit<Persona['profile'], 'lastManualSyncMs'>>) => guard(async () => {
    const saved = await merchantApi.savePersona(change);
    setPersona((current) => (current ? { ...current, profile: saved.profile } : current));
    setNotice(t.saved);
    if (change.replyMode) await loadOverview();
  });

  if (ended) return <p dir={locale === 'ar' ? 'rtl' : 'ltr'} className="p-6">{t.sessionEnded}</p>;
  return (
    <MerchantShell t={t} locale={locale} overview={overview} tab={tab} onTab={openTab}
      onLocale={() => setLocale(locale === 'ar' ? 'en' : 'ar')}
      onLogout={() => void guard(async () => { await merchantApi.logout(); setEnded(true); })}>
      <MerchantTabBody t={t} locale={locale} tab={tab} overview={overview} stats={stats} notice={notice} inbox={inbox} detail={detail}
        automations={automations} persona={persona}
        actions={{
          refreshCatalog: () => void guard(async () => { await merchantApi.refreshCatalog(); setNotice(t.refreshQueued); }),
          connectWhatsapp: () => void connectWhatsapp(),
          createTemplates: () => void guard(async () => { await merchantApi.provisionTemplates(); await loadOverview(); }),
          filterInbox: (filter) => void guard(async () => { setDetail(null); setInbox(await merchantApi.inbox(filter)); }),
          selectDraft: (id) => void guard(async () => setDetail(await merchantApi.draft(id))),
          saveAutomations: (change) => void saveAutomations(change),
          savePersona: (change) => void savePersona(change),
        }} />
    </MerchantShell>
  );
}

export interface MerchantActions {
  refreshCatalog: () => void;
  connectWhatsapp: () => void;
  createTemplates: () => void;
  filterInbox: (filter: InboxFilter) => void;
  selectDraft: (id: string) => void;
  saveAutomations: (change: Partial<AutomationSettings>) => void;
  savePersona: (change: Partial<Omit<Persona['profile'], 'lastManualSyncMs'>>) => void;
}

export interface MerchantTabBodyProps {
  t: MerchantStrings;
  locale: MerchantLocale;
  tab: MerchantTab;
  overview: Overview | null;
  stats: Stats | null;
  notice: string | null;
  inbox: Inbox | null;
  detail: DraftDetail | null;
  automations: Automations | null;
  persona: Persona | null;
  actions: MerchantActions;
}

/** The open tab, drawn from what has loaded so far. */
export function MerchantTabBody({ t, locale, tab, overview, stats, notice, inbox, detail, automations, persona, actions }: MerchantTabBodyProps) {
  if (!overview) return <p>{t.loading}</p>;
  if (tab === 'inbox') return <InboxTab t={t} locale={locale} inbox={inbox} detail={detail} onFilter={actions.filterInbox} onSelectDraft={actions.selectDraft} />;
  if (tab === 'automations') return automations ? <AutomationsTab t={t} automations={automations} onSave={actions.saveAutomations} /> : <p>{t.loading}</p>;
  if (tab === 'persona') return persona ? <PersonaTab t={t} persona={persona} status={notice} onSave={actions.savePersona} /> : <p>{t.loading}</p>;
  return (
    <OverviewTab t={t} overview={overview} stats={stats} notice={notice} onRefreshCatalog={actions.refreshCatalog}
      onConnectWhatsapp={actions.connectWhatsapp} onCreateTemplates={actions.createTemplates}
      onReplyMode={(replyMode) => actions.savePersona({ replyMode })} />
  );
}
