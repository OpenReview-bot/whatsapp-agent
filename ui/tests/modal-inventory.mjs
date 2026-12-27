// Modal inventory for the cockpit (issue #228, slice 0).
//
// Every modal/dialog surface in ui/src is enumerated here exactly once. This
// fixture is the checklist for the #228 modal contract: the SSR suite in
// modal-contract-ssr.test.mjs asserts the AGENTS.md dialog semantics against
// it today, and slice 1's browser suite (focus trap, Escape, focus return,
// 320px, RTL mirroring) consumes this same list unchanged when the harness
// pick lands. Adding a modal without an entry here fails the completeness
// guard in the SSR suite.
//
// Entry fields:
//   id         stable slug, used as the test/checklist key
//   surface    cockpit surface that owns the modal (slice 1 grouping)
//   component  exported component that renders the dialog
//   module     path under ui/src
//   kind       'primitive' | 'tool-dialog' | 'inline-dialog' | 'confirm-queue'
//   ssr        'render' — SSR markup carries the open dialog;
//              'static-source' — open state is internal (or the host is
//              client-only), so SSR asserts the source contract and slice 1
//              proves the live behavior
//   heading    accessible-name heading text per locale (the aria-labelledby
//              target); null when the title is supplied by the call site
//   closeLabel localized aria-label of the dismiss (close) button
//   dismiss    Escape mechanism: 'native-cancel' (dialog cancel event),
//              'useModalDismiss' (hook: trap + Escape + focus return), or
//              'tool-dialog' (inherited from the ToolDialog primitive)
//   trigger    how a user opens it (slice 1 flow anchor)
//   callers    modules that raise this surface, when raised indirectly

export const MODAL_INVENTORY = [
  {
    id: 'tool-dialog',
    surface: 'Global',
    component: 'ToolDialog',
    module: 'components/ToolDialog.tsx',
    kind: 'primitive',
    ssr: 'render',
    heading: { en: 'Modal contract probe', ar: 'مسبار عقد النافذة' },
    closeLabel: { en: 'Close', ar: 'إغلاق' },
    dismiss: 'native-cancel',
    trigger: 'Rendered directly by every tool-dialog consumer below',
    notes: 'Top-layer <dialog> via showModal(); browser-managed inertness and focus containment. Every tool-dialog entry inherits this contract.'
  },
  {
    id: 'confirm-action',
    surface: 'Global',
    component: 'ConfirmAction',
    module: 'components/ToolDialog.tsx',
    kind: 'tool-dialog',
    ssr: 'render',
    heading: { en: 'Confirm contract probe', ar: 'مسبار عقد التأكيد' },
    closeLabel: { en: 'Close', ar: 'إغلاق' },
    dismiss: 'tool-dialog',
    trigger: 'Destructive or sending actions across the cockpit',
    notes: 'Cancel/confirm footer over ToolDialog; title and confirm label are call-site supplied and localized there.'
  },
  {
    id: 'context-compression-modal',
    surface: 'Inbox',
    component: 'ContextCompressionModal',
    module: 'components/ContextCompressionModal.tsx',
    kind: 'tool-dialog',
    ssr: 'render',
    heading: { en: 'Context & memory', ar: 'سياق المحادثة وذاكرتها' },
    closeLabel: { en: 'Close', ar: 'إغلاق' },
    dismiss: 'tool-dialog',
    trigger: 'Chat thread context/memory action'
  },
  {
    id: 'pairing-modal',
    surface: 'Global',
    component: 'PairingModal',
    module: 'components/PairingModal.tsx',
    kind: 'tool-dialog',
    ssr: 'render',
    heading: { en: 'Link WhatsApp', ar: 'ربط حساب واتساب' },
    closeLabel: { en: 'Close', ar: 'إغلاق' },
    dismiss: 'tool-dialog',
    trigger: 'Header connection action',
    notes: 'Nests a ConfirmAction (disconnect confirmation) covered by the confirm-action entry.'
  },
  {
    id: 'sticker-studio-modal',
    surface: 'Inbox',
    component: 'StickerStudioModal',
    module: 'components/StickerStudioModal.tsx',
    kind: 'tool-dialog',
    ssr: 'render',
    heading: { en: 'WhatsApp Sticker Studio', ar: 'استوديو ملصقات واتساب' },
    closeLabel: { en: 'Close', ar: 'إغلاق' },
    dismiss: 'tool-dialog',
    trigger: 'Chat composer sticker action'
  },
  {
    id: 'confirm-host-queue',
    surface: 'Global',
    component: 'ConfirmHost',
    module: 'components/confirm-dialog.tsx',
    kind: 'confirm-queue',
    ssr: 'static-source',
    heading: null,
    closeLabel: { en: 'Close', ar: 'إغلاق' },
    dismiss: 'tool-dialog',
    trigger: 'confirmDialog()/confirmThen() calls from the callers below',
    callers: [
      'components/BrandBrainPage.tsx',
      'components/CrmHubPage.tsx',
      'components/GroupMetadataCard.tsx',
      'components/IntegrationsPage.tsx',
      'components/McpConnectionsPanel.tsx',
      'components/team-coordinator/CeoCommandPanel.tsx',
      'components/team-coordinator/CeoRemindersPanel.tsx',
      'components/team-coordinator/DecisionQueue.tsx',
      'components/team-coordinator/EnrollmentRequests.tsx',
      'components/team-coordinator/FollowUpTaskLink.tsx',
      'components/team-coordinator/ProjectGrantAvailability.tsx',
      'components/team-coordinator/ProjectLibraries.tsx',
      'components/team-coordinator/TeamRuntimeControlsPanel.tsx',
      'components/team-coordinator/ceo-roster-editor.ts'
    ],
    notes: 'Renders ConfirmAction one request at a time; the host is client-only (server snapshot is empty), so SSR asserts the source contract and the queue semantics stay with confirm-dialog.test.ts.'
  },
  {
    id: 'broadcast-confirmations',
    surface: 'Broadcast',
    component: 'ConfirmAction',
    module: 'components/BroadcastPage.tsx',
    kind: 'tool-dialog',
    ssr: 'static-source',
    heading: null,
    closeLabel: { en: 'Close', ar: 'إغلاق' },
    dismiss: 'tool-dialog',
    trigger: 'Discard-changes, launch-approved and cancel-campaign actions',
    notes: 'Two inline ConfirmAction instances; titles are localized at the call site, contract inherited from confirm-action.'
  },
  {
    id: 'status-confirmations',
    surface: 'Status',
    component: 'ConfirmAction',
    module: 'components/StatusPage.tsx',
    kind: 'tool-dialog',
    ssr: 'static-source',
    heading: null,
    closeLabel: { en: 'Close', ar: 'إغلاق' },
    dismiss: 'tool-dialog',
    trigger: 'Delete-status action on a posted Status',
    notes: 'One inline ConfirmAction; the title is localized at the call site, contract inherited from confirm-action.'
  },
  {
    id: 'persona-confirmation',
    surface: 'Customization',
    component: 'ConfirmAction',
    module: 'components/PersonaSettingsPage.tsx',
    kind: 'tool-dialog',
    ssr: 'static-source',
    heading: null,
    closeLabel: { en: 'Close', ar: 'إغلاق' },
    dismiss: 'tool-dialog',
    trigger: 'Settings actions that need confirmation (confirmation state)',
    notes: 'Single ConfirmAction instance driven by confirmation state; contract inherited from confirm-action.'
  },
  {
    id: 'mcp-connector-dialog',
    surface: 'Integrations',
    component: 'McpConnectorDialog',
    module: 'components/McpConnectorDialog.tsx',
    kind: 'tool-dialog',
    ssr: 'render',
    heading: { en: 'Connect MCP or Tool', ar: 'ربط MCP أو أداة جديدة' },
    closeLabel: { en: 'Close', ar: 'إغلاق' },
    dismiss: 'tool-dialog',
    trigger: 'Connect tool / MCP button inside McpConnectionsPanel',
    notes: 'Renders ToolDialog over preset/credential form; contract inherited from tool-dialog.'
  },
  {
    id: 'chat-manage-dialog',
    surface: 'Inbox',
    component: 'ChatManageDialog',
    module: 'components/ChatManageDialog.tsx',
    kind: 'inline-dialog',
    ssr: 'static-source',
    heading: { en: 'Manage conversation data', ar: 'إدارة بيانات المحادثة' },
    closeLabel: { en: 'Close', ar: 'إلغاء' },
    dismiss: 'useModalDismiss',
    trigger: 'Chat thread manage-data action (clear messages / delete conversation)',
    notes: 'Open <dialog> over a presentation backdrop; useModalDismiss provides the focus trap, Escape dismiss and focus return. Open state is internal, so SSR asserts the source contract.'
  },
  {
    id: 'persona-factory-reset-dialog',
    surface: 'Customization',
    component: 'PersonaSettingsPage',
    module: 'components/PersonaSettingsPage.tsx',
    kind: 'inline-dialog',
    ssr: 'static-source',
    heading: { en: 'Confirm factory reset', ar: 'تأكيد إعادة ضبط المصنع' },
    closeLabel: { en: 'Close', ar: 'إغلاق' },
    dismiss: 'native-cancel',
    trigger: 'Data & privacy settings, factory reset action',
    notes: 'Top-layer <dialog> via showModal() over a presentation backdrop; typed RESET confirmation. Open state is internal, so SSR asserts the source contract.'
  }
];

// Modules allowed to contain a raw <dialog> element or aria-modal: the
// primitive and the two inline-dialog owners. Any other file rendering one
// is a modal missing from the inventory above.
export const DIALOG_ELEMENT_MODULES = [
  'components/ToolDialog.tsx',
  'components/ChatManageDialog.tsx',
  'components/PersonaSettingsPage.tsx'
];
