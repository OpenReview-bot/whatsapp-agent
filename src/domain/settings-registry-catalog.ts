import { DEFAULT_SLA_SETTINGS } from './conversation-sla';
import { createSettingsRegistry, type NumberSetting, type SettingDefinition } from './settings-registry';

/**
 * #928: the settings declared so far. Each group adopts the registry on its own; the conversation SLA
 * group is first, with the same defaults and bounds its store and patch validator use today.
 */
const SLA_GROUP = 'sla';
const SLA_MAX_TARGET_MINUTES = 90 * 24 * 60;

const slaMinutes = (name: keyof typeof DEFAULT_SLA_SETTINGS, ar: string, en: string): NumberSetting => ({
  key: `${SLA_GROUP}.${name}`, group: SLA_GROUP, type: 'number', integer: true, unit: 'minutes', min: 0, max: SLA_MAX_TARGET_MINUTES,
  default: Number(DEFAULT_SLA_SETTINGS[name]), label: { ar, en },
});

const SLA_SETTINGS: readonly SettingDefinition[] = [
  { key: 'sla.enabled', group: SLA_GROUP, type: 'boolean', default: DEFAULT_SLA_SETTINGS.enabled, label: { ar: 'متابعة مواعيد الرد', en: 'Response-time tracking' } },
  slaMinutes('pickupTargetMinutes', 'أقصى وقت لاستلام المحادثة', 'Pickup target'),
  slaMinutes('firstResponseTargetMinutes', 'أقصى وقت لأول رد', 'First response target'),
  slaMinutes('resolutionTargetMinutes', 'أقصى وقت لحل المحادثة', 'Resolution target'),
  slaMinutes('escalationTargetMinutes', 'التصعيد بعد', 'Escalate after'),
  slaMinutes('escalationStepMinutes', 'الوقت بين كل تصعيد والتاني', 'Time between escalations'),
  slaMinutes('expiryTargetMinutes', 'انتهاء المتابعة بعد', 'Stop tracking after'),
  { key: 'sla.maxEscalations', group: SLA_GROUP, type: 'number', integer: true, unit: 'count', min: 0, max: 10, default: DEFAULT_SLA_SETTINGS.maxEscalations, label: { ar: 'أقصى عدد تصعيدات', en: 'Most escalations' } },
  { key: 'sla.maxNotificationsPerCycle', group: SLA_GROUP, type: 'number', integer: true, unit: 'count', min: 0, max: 20, default: DEFAULT_SLA_SETTINGS.maxNotificationsPerCycle, label: { ar: 'أقصى تنبيهات في كل دورة', en: 'Most notices per cycle' } },
  { key: 'sla.autoResumeAutopilot', group: SLA_GROUP, type: 'boolean', default: DEFAULT_SLA_SETTINGS.autoResumeAutopilot, label: { ar: 'رجوع الرد الآلي بعد انتهاء المتابعة', en: 'Resume autopilot after tracking ends' } },
  { key: 'sla.autoResumeKillSwitch', group: SLA_GROUP, type: 'boolean', default: DEFAULT_SLA_SETTINGS.autoResumeKillSwitch, label: { ar: 'رفع الإيقاف المؤقت بعد انتهاء المتابعة', en: 'Lift the pause after tracking ends' } },
];

export const SETTINGS_REGISTRY = createSettingsRegistry([...SLA_SETTINGS]);
