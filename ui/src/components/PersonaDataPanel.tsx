import { AlertTriangle, Brush, HardDrive, LogOut, RefreshCw, Trash2 } from 'lucide-react';
import { useLocale } from '../locale-context';
import { PortableExportPanel } from './PortableExportPanel';
import { ClientTokensPanel } from './ClientTokensPanel';
import type { PersonaWorkspaceActivity } from './persona-workspace-activity';

function formatBytes(bytes?: number): string {
  if (bytes === undefined) return '...';
  if (bytes <= 0) return '0 KB';
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/** The data section of the persona settings page: storage, cleanup and resets. */
export function PersonaDataPanel({ workspace }: { workspace: PersonaWorkspaceActivity }) {
  const { tr } = useLocale();
  const { stats, statsPending, actionInProgress, fetchStats, handleCleanWorkspace, handleResetTarget, setShowFactoryConfirm } = workspace;
  return (
    <>
    <section className="wa-ps-card">
      <div className="wa-ps-card-head">
        <div>
          <h2 className="flex items-center gap-2">
            <HardDrive size={18} />
            {tr('إحصائيات واستخدام التخزين', 'Storage & data overview')}
          </h2>
          <p>{tr('حجم قاعدة البيانات المحلية وعدد العناصر المخزنة', 'Local SQLite database size and stored entity metrics')}</p>
        </div>
        <button
          type="button"
          className="wa-ps-text-action"
          onClick={() => void fetchStats()}
          disabled={statsPending}
          title={tr('تحديث الإحصائيات', 'Refresh stats')}
        >
          <RefreshCw size={14} className={statsPending ? 'animate-spin' : ''} />
          {tr('تحديث', 'Refresh')}
        </button>
      </div>
      <div className="wa-ps-section-body">

      <div className="wa-ps-stats-grid">
        <div className="wa-ps-stat-box">
          <span className="wa-ps-stat-box-value">{formatBytes(stats?.dbSizeBytes)}</span>
          <span className="wa-ps-stat-box-label">{tr('حجم قاعدة البيانات', 'Database size')}</span>
        </div>
        <div className="wa-ps-stat-box">
          <span className="wa-ps-stat-box-value">{stats?.chatsCount?.toLocaleString() ?? '—'}</span>
          <span className="wa-ps-stat-box-label">{tr('المحادثات', 'Chats')}</span>
        </div>
        <div className="wa-ps-stat-box">
          <span className="wa-ps-stat-box-value">{stats?.messagesCount?.toLocaleString() ?? '—'}</span>
          <span className="wa-ps-stat-box-label">{tr('الرسائل', 'Messages')}</span>
        </div>
        <div className="wa-ps-stat-box">
          <span className="wa-ps-stat-box-value">{stats?.draftsCount?.toLocaleString() ?? '—'}</span>
          <span className="wa-ps-stat-box-label">{tr('المسودات المعلقة', 'Pending drafts')}</span>
        </div>
        <div className="wa-ps-stat-box">
          <span className="wa-ps-stat-box-value">{stats?.memoriesCount?.toLocaleString() ?? '—'}</span>
          <span className="wa-ps-stat-box-label">{tr('عناصر الذاكرة', 'Memory items')}</span>
        </div>
        <div className="wa-ps-stat-box">
          <span className="wa-ps-stat-box-value">{stats?.foldsCount?.toLocaleString() ?? '—'}</span>
          <span className="wa-ps-stat-box-label">{tr('سجلات التلخيص والطي', 'Summarized folds')}</span>
        </div>
      </div>
      </div>
    </section>

    <section className="wa-ps-card">
      <div className="wa-ps-card-head">
        <div>
          <h2 className="flex items-center gap-2">
            <Brush size={18} />
            {tr('تنظيف الكاش والملفات المؤقتة', 'Cache & temporary files cleaner')}
          </h2>
          <p>{tr('حذف المجلدات المؤقتة، إفراغ سجلات WAL، واستعادة المساحة التالفة عبر VACUUM', 'Remove temporary test folders, truncate SQLite WAL logs, and reclaim unused disk space with VACUUM')}</p>
        </div>
      </div>
      <div className="wa-ps-section-body">
      <button
        type="button"
        className="wa-ps-button wa-ps-button-primary"
        onClick={() => void handleCleanWorkspace()}
        disabled={actionInProgress !== null}
      >
        <Brush size={16} />
        {actionInProgress === 'clean' ? tr('جارٍ التنظيف...', 'Cleaning...') : tr('تنظيف مساحة العمل والكاش الآن', 'Clean workspace & cache now')}
      </button>
      </div>
    </section>

    <section className="wa-ps-card">
      <div className="wa-ps-card-head">
        <div>
          <h2>{tr('حذف مخصص للبيانات', 'Granular data deletion')}</h2>
          <p>{tr('حذف فئات معينة من البيانات دون التأثير على بقية إعدادات النظام', 'Delete specific categories of records without affecting other settings')}</p>
        </div>
      </div>
      <div className="wa-ps-section-body">

      <div className="wa-ps-action-list">
        <div className="wa-ps-action-item">
          <div className="wa-ps-action-item-info">
            <strong>{tr('كل المحادثات والرسائل', 'All conversations & messages')}</strong>
            <small>{tr('حذف جميع سجلات المحادثات والرسائل الواردة والصادرة بالكامل', 'Purge all conversation threads and messages')}</small>
          </div>
          <button
            type="button"
            className="wa-ps-button wa-ps-button-danger"
            onClick={() => handleResetTarget('chats', tr('كل المحادثات والرسائل', 'All chats and messages'))}
            disabled={actionInProgress !== null}
          >
            <Trash2 size={15} />
            {actionInProgress === 'chats' ? tr('جارٍ الحذف...', 'Deleting...') : tr('حذف المحادثات', 'Clear chats')}
          </button>
        </div>

        <div className="wa-ps-action-item">
          <div className="wa-ps-action-item-info">
            <strong>{tr('المسودات المقترحة المعلقة', 'Pending AI drafts')}</strong>
            <small>{tr('مسح كل مسودات الردود التلقائية التي تنتظر الموافقة', 'Clear all pending AI draft responses awaiting review')}</small>
          </div>
          <button
            type="button"
            className="wa-ps-button wa-ps-button-danger"
            onClick={() => handleResetTarget('drafts', tr('المسودات المقترحة', 'Drafts'))}
            disabled={actionInProgress !== null}
          >
            <Trash2 size={15} />
            {actionInProgress === 'drafts' ? tr('جارٍ الحذف...', 'Deleting...') : tr('حذف المسودات', 'Clear drafts')}
          </button>
        </div>

        <div className="wa-ps-action-item">
          <div className="wa-ps-action-item-info">
            <strong>{tr('ذاكرة العملاء وملفاتهم', 'Contact memories & dossiers')}</strong>
            <small>{tr('مسح الحقائق والالتزامات وسجلات الذاكرة الخاصة بجهات الاتصال', 'Wipe custom facts, commitments, and contact dossiers')}</small>
          </div>
          <button
            type="button"
            className="wa-ps-button wa-ps-button-danger"
            onClick={() => handleResetTarget('memories', tr('ذاكرة العملاء', 'Contact memories'))}
            disabled={actionInProgress !== null}
          >
            <Trash2 size={15} />
            {actionInProgress === 'memories' ? tr('جارٍ الحذف...', 'Deleting...') : tr('تفريغ الذاكرة', 'Clear memory')}
          </button>
        </div>

        <div className="wa-ps-action-item">
          <div className="wa-ps-action-item-info">
            <strong>{tr('قواعد التعلم والتصحيح الذاتي', 'Self-correction & learning rules')}</strong>
            <small>{tr('إعادة ضبط دليل القواعد وسجل الانعكاسات على الإعدادات الافتراضية', 'Reset procedural workbook rules and reflection history to defaults')}</small>
          </div>
          <button
            type="button"
            className="wa-ps-button wa-ps-button-danger"
            onClick={() => handleResetTarget('learning', tr('قواعد التعلم', 'Learning rules'))}
            disabled={actionInProgress !== null}
          >
            <Trash2 size={15} />
            {actionInProgress === 'learning' ? tr('جارٍ الحذف...', 'Deleting...') : tr('إعادة ضبط التعلم', 'Reset learning')}
          </button>
        </div>

        <div className="wa-ps-action-item">
          <div className="wa-ps-action-item-info">
            <strong>{tr('جلسة واتساب ومفاتيح الربط', 'WhatsApp session & auth keys')}</strong>
            <small>{tr('تسجيل الخروج وفصل الحساب وحذف مفاتيح التشفير من القرص بالكامل', 'Log out of WhatsApp, disconnect account, and purge encryption keys from disk')}</small>
          </div>
          <button
            type="button"
            className="wa-ps-button wa-ps-button-danger"
            onClick={() => handleResetTarget('session', tr('جلسة واتساب', 'WhatsApp session'))}
            disabled={actionInProgress !== null}
          >
            <LogOut size={15} />
            {actionInProgress === 'session' ? tr('جارٍ الفصل...', 'Disconnecting...') : tr('فصل الحساب وحذف الجلسة', 'Disconnect & purge')}
          </button>
        </div>
      </div>
      </div>
    </section>

    <section className="wa-ps-card wa-ps-card-danger">
      <div className="wa-ps-card-head">
        <div>
          <h2 className="flex items-center gap-2">
            <AlertTriangle size={18} />
            {tr('منطقة الخطر: إعادة ضبط المصنع الكاملة', 'Danger zone: Factory reset everything')}
          </h2>
          <p>{tr('حذف شامل وغير قابل للاسترجاع لكل المحادثات، الذكريات، المسودات، القواعد، والجلسة', 'Irrevocably erase all conversations, memories, drafts, learning rules, session keys, and cache')}</p>
        </div>
      </div>
      <div className="wa-ps-section-body">
      <button
        type="button"
        className="wa-ps-button wa-ps-button-danger"
        onClick={() => setShowFactoryConfirm(true)}
        disabled={actionInProgress !== null}
      >
        <AlertTriangle size={16} />
        {tr('إعادة ضبط المصنع وحذف كل شيء', 'Factory reset everything')}
      </button>
      </div>
    </section>
    <PortableExportPanel />
    <ClientTokensPanel />
    </>
  );
}
