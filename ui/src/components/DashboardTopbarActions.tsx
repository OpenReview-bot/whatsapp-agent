import { PanelRight, Wifi, WifiOff } from 'lucide-react';
import type { SystemStatus } from '../api/types';
import { useLocale } from '../locale-context';
import { OwnerSignOutButton } from './OwnerAccessGate';
import { NoticeBell } from './NoticeBell';
import type { DashboardPage } from './dashboard-sidebar';

export interface DashboardTopbarActionsProps {
  status: SystemStatus | null;
  transportMute: boolean;
  page: DashboardPage;
  ownerAccessRequired: boolean;
  signingOut: boolean;
  signOutError: boolean;
  pendingDraftCount: number;
  inspectorVisible: boolean;
  onOpenPairing: () => void;
  onSignOut: () => Promise<void>;
  onToggleInspector: () => void;
}

/** The dashboard top bar: language switch, WhatsApp connection, sign-out and the assistant toggle. */
export function DashboardTopbarActions({
  status, transportMute, page, ownerAccessRequired, signingOut, signOutError, pendingDraftCount,
  inspectorVisible, onOpenPairing, onSignOut, onToggleInspector,
}: DashboardTopbarActionsProps) {
  const { tr, language, setLanguage } = useLocale();
  return (
    <>
      <fieldset className="wa-language-switch" style={{ minInlineSize: 0, margin: 0 }} aria-label={tr('لغة الواجهة', 'Interface language')}>
        <button type="button" aria-pressed={language === 'ar'} className={language === 'ar' ? 'is-active' : ''} onClick={() => setLanguage('ar')}>عربي</button>
        <button type="button" aria-pressed={language === 'en'} className={language === 'en' ? 'is-active' : ''} onClick={() => setLanguage('en')}>EN</button>
      </fieldset>
      <button type="button" className={'wa-connection ' + (status?.state === 'connected' && !transportMute ? 'is-connected' : 'is-disconnected')} onClick={onOpenPairing} aria-label={tr('حالة ربط واتساب', 'WhatsApp connection status')}>
        {status?.state === 'connected' && !transportMute ? <Wifi size={16} /> : <WifiOff size={16} />}
        <span>{status?.state === 'connected' && transportMute ? tr('متصل لكن صامت', 'Connected but silent') : status?.state === 'connected' ? tr('متصل', 'Connected') : status?.state === 'connecting' ? tr('جارٍ الاتصال', 'Connecting') : tr('ربط واتساب', 'Link WhatsApp')}</span>
      </button>
      <NoticeBell />
      {ownerAccessRequired && (
        <>
          <span className="wa-header-separator" aria-hidden="true" />
          {signOutError && <span role="alert" className="wa-signout-error">{tr('تعذّر تسجيل الخروج', 'Could not sign out')}</span>}
          <OwnerSignOutButton onSignOut={onSignOut} pending={signingOut} />
        </>
      )}
      {page === 'chats' && (
        <button type="button" className="wa-header-agent-trigger" onClick={onToggleInspector} aria-controls="wa-agent-panel" aria-expanded={inspectorVisible} aria-label={(inspectorVisible ? tr('طي المساعد', 'Hide assistant') : tr('عرض المساعد', 'Show assistant')) + (pendingDraftCount > 0 ? ' ' + pendingDraftCount : '')}>
          <span aria-hidden="true" style={{ display: 'contents' }}><PanelRight size={17} /></span>
          <span>{inspectorVisible ? tr('طي المساعد', 'Hide assistant') : tr('عرض المساعد', 'Show assistant')}</span>
          {pendingDraftCount > 0 && <span className="saas-nav-badge wa-count">{pendingDraftCount}</span>}
        </button>
      )}
    </>
  );
}
