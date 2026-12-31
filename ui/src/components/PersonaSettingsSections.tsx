import { ArrowLeft, ArrowRight } from 'lucide-react';
import { DeviceNotificationsSection } from './DeviceNotificationsSection';
import { useLocale } from '../locale-context';
import type { PersonaSettingsPageProps, SettingsSection } from './PersonaSettingsPage';
import { SlaSettingsPanel } from './SlaSettingsPanel';
import { SetupChecklistPanel } from './SetupChecklistPanel';

/** The settings side navigation and the general settings section of the persona settings page. */

export interface SettingsNavigationProps {
  active: SettingsSection;
  navigate: (section: SettingsSection) => void;
  onClose: () => void;
  onOpenKnowledge?: () => void;
}

export function SettingsNavigation({ active, navigate, onOpenKnowledge }: SettingsNavigationProps) {
  const { tr } = useLocale();
  const sections = [
    { id: 'general', label: tr('عام', 'General') },
    { id: 'assistant', label: tr('المساعد الذكي', 'AI assistant') },
    { id: 'models', label: tr('النماذج ومزودو الخدمة', 'Models & providers') },
    { id: 'patches', label: tr('حزم الإعدادات (Fable-Patch)', 'Fable-Patch') },
    { id: 'audit', label: tr('سجل التعديلات', 'Audit log') },
    { id: 'data', label: tr('البيانات والخصوصية', 'Data & privacy') },
  ] as const;
  return (
    <nav className="wa-ps-section-nav" aria-label={tr('أقسام الإعدادات', 'Settings sections')}>
      <div className="wa-ps-section-nav-inner">
        {sections.map(section => <button key={section.id} type="button"
          className="wa-ps-section-link"
          onClick={() => navigate(section.id)}
          aria-current={active === section.id ? 'page' : undefined}>{section.label}</button>)}
        <button type="button" className="wa-ps-section-link wa-ps-knowledge-link" onClick={onOpenKnowledge} disabled={!onOpenKnowledge}>
          {tr('المعرفة', 'Knowledge')}<ArrowRight className="wa-ps-external-arrow" size={14} aria-hidden="true" />
        </button>
      </div>
    </nav>
  );
}

export function GeneralSettingsPage({ connectionState, onOpenConnection, ...navigation }: Omit<SettingsNavigationProps, 'active'> & Pick<PersonaSettingsPageProps, 'connectionState' | 'onOpenConnection'>) {
  const { language, direction, tr, setLanguage } = useLocale();
  const statusText = {
    connected: tr('متصل', 'Connected'),
    disconnected: tr('غير متصل', 'Not connected'),
    connecting: tr('جارٍ الاتصال', 'Connecting'),
    qr_ready: tr('بانتظار تأكيد الهاتف', 'Waiting for phone confirmation'),
    pairing_code_ready: tr('بانتظار تأكيد الهاتف', 'Waiting for phone confirmation'),
    failed: tr('فشل الاتصال', 'Connection failed'),
    disabled: tr('الربط غير متاح', 'Pairing unavailable'),
  };
  return <main className="wa-premium-settings wa-ps-general" dir={direction} aria-label={tr('الإعدادات', 'Settings')}>

    <SettingsNavigation {...navigation} active="general" />
    <section className="wa-ps-main" aria-labelledby="wa-ps-title">
      <header className="wa-ps-page-header">
        <div className="wa-ps-header-copy">
          <button type="button" className="wa-ps-mobile-back" onClick={navigation.onClose}>{language === 'ar' ? <ArrowRight size={16} /> : <ArrowLeft size={16} />}{tr('المحادثات', 'Back to chats')}</button>
          <h1 id="wa-ps-title">{tr('عام', 'General')}</h1>
          <p>{tr('تفضيلات الواجهة واتصال حساب واتساب', 'Interface preferences and WhatsApp account connection')}</p>
        </div>
      </header>
      <div className="wa-ps-scroll-area">
        <div className="wa-ps-general-content">
          <section className="wa-ps-general-section" aria-labelledby="wa-general-preferences">
            <div className="wa-ps-section-intro">
              <h2 id="wa-general-preferences">{tr('تفضيلات التطبيق', 'App preferences')}</h2>
              <p>{tr('خصص تجربة استخدام التطبيق.', 'Personalize your workspace experience.')}</p>
            </div>
            <div className="wa-ps-general-row">
              <div className="wa-ps-general-copy">
                <label htmlFor="wa-general-language">{tr('لغة الواجهة', 'Interface language')}</label>
                <p id="wa-general-language-help">{tr('تتغير لغة الواجهة فورًا دون تغيير لغة ردود المساعد.', 'Changes the interface immediately without changing the language of assistant replies.')}</p>
              </div>
              <select id="wa-general-language" aria-describedby="wa-general-language-help" value={language} onChange={event => setLanguage(event.target.value === 'en' ? 'en' : 'ar')}>
                <option value="ar" lang="ar">العربية</option>
                <option value="en" lang="en">English</option>
              </select>
            </div>
          </section>
          <section className="wa-ps-general-section" aria-labelledby="wa-general-connection">
            <div className="wa-ps-section-intro">
              <h2 id="wa-general-connection">{tr('حساب واتساب', 'WhatsApp account')}</h2>
              <p>{tr('تابع حالة ربط حسابك وأدر الاتصال.', 'Check and manage your linked account.')}</p>
            </div>
            <div className="wa-ps-general-row">
              <div className="wa-ps-general-copy">
                <strong>{tr('حالة الاتصال', 'Connection status')}</strong>
                <output className="wa-ps-general-status"><span aria-hidden="true" className={`wa-ps-status-dot ${connectionState === 'connected' ? 'is-online' : ''}`} />{connectionState ? statusText[connectionState] : tr('الحالة غير متاحة', 'Status unavailable')}</output>
              </div>
              <button type="button" className="wa-ps-button wa-ps-button-quiet" onClick={onOpenConnection} disabled={!onOpenConnection}>{tr('إدارة الاتصال', 'Manage connection')}</button>
            </div>
          </section>
          <DeviceNotificationsSection />
          <SetupChecklistPanel />
          <SlaSettingsPanel />
        </div>
      </div>
    </section>
  </main>;
}
