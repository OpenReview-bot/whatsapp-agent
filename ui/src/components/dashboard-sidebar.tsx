import type { Dispatch, SetStateAction } from 'react';
import {
  Blocks,
  BookOpen,
  CalendarDays,
  CircleDashed,
  Kanban,
  MessageCircle,
  Radio,
  Settings2,
  Smartphone,
  Users,
  Webhook,
} from 'lucide-react';
import type { SystemStatus } from '../api/types';
import type { useLocale } from '../locale-context';
import type { SidebarGroup, SidebarItem } from './layout/AppSidebar';
import { StatusDot } from './ui/status-dot';

export type DashboardPage = 'chats' | 'settings' | 'brain' | 'broadcast' | 'status' | 'team' | 'crm' | 'agenda' | 'integrations';

export interface DashboardSidebarInput {
  tr: ReturnType<typeof useLocale>['tr'];
  status: SystemStatus | null;
  page: DashboardPage;
  pendingDraftChatIds: string[];
  guardNavigation: (target: () => void) => void;
  setIsPairingOpen: Dispatch<SetStateAction<boolean>>;
  navigateToInbox: (view: 'assistant' | 'drafts' | 'memory') => void;
  openSettings: () => void;
  openBrain: () => void;
  openBroadcast: () => void;
  openStatus: () => void;
  openTeam: () => void;
  openCrm: () => void;
  openAgenda: () => void;
  openIntegrations: () => void;
}

/**
 * The dashboard sidebar: page titles, the workspace navigation and the footer health rows (webhook alerts,
 * egress proxy, Meta number health, linked device and settings).
 */
export function useDashboardSidebar({
  tr, status, page, pendingDraftChatIds, guardNavigation, setIsPairingOpen, navigateToInbox,
  openSettings, openBrain, openBroadcast, openStatus, openTeam, openCrm, openAgenda, openIntegrations,
}: DashboardSidebarInput): {
  pageTitles: Record<DashboardPage, string>; sidebarGroups: SidebarGroup[]; sidebarFooterItems: SidebarItem[]; transportMute: boolean;
} {
  const pageTitles: Record<DashboardPage, string> = {
    chats: tr('الدردشات', 'Inbox'),
    settings: tr('الإعدادات', 'Settings'),
    brain: tr('التخصيص', 'Customization'),
    broadcast: tr('البث الذكي', 'Broadcast'),
    status: tr('حالة واتساب', 'WhatsApp Status'),
    team: tr('الفريق', 'Team'),
    crm: tr('CRM', 'CRM'),
    agenda: tr('الأجندة', 'Agenda'),
    integrations: tr('الـ Integrations', 'Integrations'),
  };

  const sidebarGroups: SidebarGroup[] = [
    {
      id: 'workspace',
      heading: tr('مساحة العمل', 'Workspace'),
      items: [
        {
          id: 'chats',
          label: tr('الدردشات', 'Inbox'),
          ariaLabel: tr('الدردشات', 'Inbox'),
          icon: <MessageCircle size={17} />,
          active: page === 'chats',
          badge: pendingDraftChatIds.length > 0 ? pendingDraftChatIds.length : undefined,
          onClick: () => navigateToInbox('assistant'),
        },
        {
          id: 'broadcast',
          label: tr('البث الذكي', 'Broadcast'),
          ariaLabel: tr('البث الذكي', 'Broadcast'),
          icon: <Radio size={17} />,
          active: page === 'broadcast',
          onClick: () => guardNavigation(openBroadcast),
        },
        {
          id: 'status',
          label: tr('حالة واتساب', 'WhatsApp Status'),
          ariaLabel: tr('حالة واتساب', 'WhatsApp Status'),
          icon: <CircleDashed size={17} />,
          active: page === 'status',
          onClick: () => guardNavigation(openStatus),
        },
        {
          id: 'brain',
          label: tr('التخصيص', 'Customization'),
          ariaLabel: tr('التخصيص', 'Customization'),
          icon: <BookOpen size={17} />,
          active: page === 'brain',
          onClick: () => guardNavigation(openBrain),
        },
        {
          id: 'team',
          label: tr('الفريق', 'Team'),
          ariaLabel: tr('الفريق', 'Team'),
          icon: <Users size={17} />,
          active: page === 'team',
          onClick: () => guardNavigation(openTeam),
        },
        {
          id: 'crm',
          label: 'CRM',
          ariaLabel: 'CRM',
          icon: <Kanban size={17} />,
          active: page === 'crm',
          onClick: () => guardNavigation(openCrm),
        },
        {
          id: 'agenda',
          label: tr('الأجندة', 'Agenda'),
          ariaLabel: tr('الأجندة', 'Agenda'),
          icon: <CalendarDays size={17} />,
          active: page === 'agenda',
          onClick: () => guardNavigation(openAgenda),
        },
        {
          id: 'integrations',
          label: tr('الـ Integrations', 'Integrations'),
          ariaLabel: tr('الـ Integrations', 'Integrations'),
          icon: <Blocks size={17} />,
          active: page === 'integrations',
          onClick: () => guardNavigation(openIntegrations),
        },
      ],
    },
  ];

  // #451: connected-but-silent must not read as healthy. The watchdog
  // recycles the socket; while mute lasts (or its alert is active) the
  // device label says so instead of a plain "Connected".
  const transportMute = status?.transportHealth?.mute === true || status?.transportHealth?.alertActive === true;
  const deviceStatusLabel =
    status?.demo === true
      ? tr('DEMO — بيانات تجريبية', 'DEMO — synthetic data')
      : status?.state === 'connected' && transportMute
      ? tr('متصل لكن صامت — جارٍ الإصلاح التلقائي', 'Connected but silent — auto-repair running')
      : status?.state === 'connected'
      ? tr('متصل', 'Connected')
      : status?.state === 'connecting'
      ? tr('جارٍ الاتصال...', 'Connecting...')
      : status?.state === 'qr_ready' || status?.state === 'pairing_code_ready'
      ? tr('بانتظار مسح الرمز أو الربط', 'Awaiting pairing')
      : status?.state === 'failed'
      ? tr('فشل الاتصال', 'Connection failed')
      : tr('غير متصل', 'Disconnected');

  // #413: Meta phone quality + messaging tier, with freshness named — a stale
  // or unavailable health signal is never shown as healthy.
  const metaHealth = status?.metaPhoneHealth;
  const metaHealthLabel = !metaHealth
    ? ''
    : metaHealth.unavailable || metaHealth.state === 'unavailable' || metaHealth.state === 'pending'
      ? tr('صحة رقم Meta غير متاحة', 'Meta number health unavailable')
      : `${tr('جودة Meta', 'Meta quality')} ${metaHealth.qualityRating ?? 'UNKNOWN'} · ${metaHealth.messagingLimitState === 'unavailable'
        ? tr('الحد غير متاح', 'tier unavailable')
        : metaHealth.messagingLimit?.kind === 'unlimited'
          ? tr('غير محدود', 'unlimited')
          : metaHealth.messagingLimit?.perDay
            ? `${metaHealth.messagingLimit.perDay.toLocaleString()}/${tr('يوم', 'day')}`
            : tr('حد غير معروف', 'unknown tier')}${metaHealth.stale ? ` (${tr('بيانات قديمة', 'stale')})` : ''}`;
  const metaHealthVariant: 'success' | 'neutral' = !metaHealth || metaHealth.unavailable || metaHealth.state === 'unavailable' || metaHealth.state === 'pending'
    ? 'neutral'
    : metaHealth.qualityRating === 'GREEN' && !metaHealth.stale && metaHealth.messagingLimitState !== 'unavailable'
      ? 'success'
      : 'neutral';

  // #494: proxied egress is visible where the owner looks, with its
  // reachability named — a configured-but-dead proxy fails closed, so
  // the label must never read as healthy while it is unreachable.
  const egressProxy = status?.transportHealth?.egressProxy;
  const egressProxyLabel = !egressProxy?.configured
    ? ''
    : egressProxy.state === 'reachable'
      ? `${tr('بروكسي الخروج', 'Egress proxy')} ${egressProxy.endpoint ?? ''} · ${tr('يعمل', 'reachable')}`
      : egressProxy.state === 'invalid'
        ? tr('بروكسي الخروج: إعداد غير صالح — الاتصال متوقف', 'Egress proxy: invalid config — connection refused')
        : egressProxy.state === 'unreachable'
          ? tr('بروكسي الخروج: غير متاح — الاتصال متوقف', 'Egress proxy: unreachable — connection refused')
          : `${tr('بروكسي الخروج', 'Egress proxy')} ${egressProxy.endpoint ?? ''}`;

  // #453: a tripped webhook breaker must be visible where the owner looks,
  // not only inside the CRM hub. Acknowledged alerts stay quiet here.
  const webhookAlertsActive = status?.webhookAlerts?.active ?? 0;
  const webhookAlertsLabel = webhookAlertsActive > 0
    ? tr(`${webhookAlertsActive} تنبيه ويب هوك يحتاج انتباهًا`, `${webhookAlertsActive} webhook alert(s) need attention`)
    : '';

  const sidebarFooterItems: SidebarItem[] = [
    ...(webhookAlertsActive > 0 ? [{
      id: 'webhook-alerts',
      label: tr('تنبيهات الويب هوك', 'Webhook Alerts'),
      ariaLabel: webhookAlertsLabel,
      icon: <Webhook size={17} />,
      trailing: (
        <StatusDot
          variant="neutral"
          label={webhookAlertsLabel}
          isPulsing
        />
      ),
      onClick: () => guardNavigation(openCrm),
    }] : []),
    ...(egressProxy?.configured ? [{
      id: 'egress-proxy',
      label: tr('بروكسي الخروج', 'Egress Proxy'),
      ariaLabel: tr('حالة بروكسي الخروج', 'Egress proxy status'),
      icon: <Smartphone size={17} />,
      trailing: (
        <StatusDot
          variant={egressProxy.state === 'reachable' ? 'success' : 'neutral'}
          label={egressProxyLabel}
          isPulsing={egressProxy.state === 'unknown'}
        />
      ),
      onClick: () => setIsPairingOpen(true),
    }] : []),
    ...(metaHealth ? [{
      id: 'meta-health',
      label: tr('صحة رقم Meta', 'Meta Number Health'),
      ariaLabel: tr('صحة رقم Meta', 'Meta number health'),
      icon: <Smartphone size={17} />,
      trailing: (
        <StatusDot
          variant={metaHealthVariant}
          label={metaHealthLabel}
          isPulsing={metaHealth.state === 'pending'}
        />
      ),
      onClick: () => setIsPairingOpen(true),
    }] : []),
    {
      id: 'device',
      label: tr('الجهاز المرتبط', 'Linked Device'),
      ariaLabel: tr('إدارة الجهاز المرتبط', 'Linked device'),
      icon: <Smartphone size={17} />,
      trailing: (
        <StatusDot
          variant={status?.state === 'connected' && !transportMute ? 'success' : 'neutral'}
          label={deviceStatusLabel}
          isPulsing={status?.state === 'connecting' || transportMute}
        />
      ),
      onClick: () => setIsPairingOpen(true),
    },
    {
      id: 'settings',
      label: tr('الإعدادات', 'Settings'),
      ariaLabel: tr('الإعدادات', 'Settings'),
      icon: <Settings2 size={17} />,
      active: page === 'settings',
      onClick: openSettings,
    },
  ];

  return { pageTitles, sidebarGroups, sidebarFooterItems, transportMute };
}
