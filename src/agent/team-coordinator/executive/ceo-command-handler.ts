import type { GeminiClient } from '../../../ai/gemini-client';
import type { ModeratorAgent } from '../../../ai/moderator-agent';
import type { MemoryStore } from '../../../domain/memory-store';
import type { ChatMessage } from '../../../domain/types';
import type { SSEEventType } from '../../../server/sse';
import { isRecord } from '../../../domain/sqlite-values';
import { normalizePhoneDigits, type CeoExecutiveSettingsStore, type CeoFollowUpThread, type FollowUpThreadState } from './ceo-settings';
import { classifyEmployeeReply, type ClassifiedEmployeeReply } from './reply-classifier';
import { isAcknowledgementOnly, messagesCeoNow, routeEmployeeReply, type ReplyRouting, type ReplyRoutingReason } from './reply-triage';
import { EXECUTIVE_LOCALE_LANGUAGE, executiveMessages } from './message-templates';
import type { ConflictMediator } from './conflict-mediator';
import { describeErrorDetail, logEvent } from '../../../observability/safe-log';
import { saveExecutiveDraft, startSentCommandFollowUps } from './executive-drafts';

export interface CeoCommandHandlerDeps {
  store: CeoExecutiveSettingsStore;
  memoryStore: Pick<MemoryStore, 'getMessages' | 'saveDraft' | 'getDraftOutcome' | 'getChat' | 'saveChat'>;
  geminiClient: Pick<GeminiClient, 'generateContent'>;
  /** #254: logicalId names the message, so a retry of the same reply is not sent twice. */
  sendDirectMessage: (chatId: string, text: string, logicalId: string) => Promise<void>;
  sendDirectVoiceMessage?: (chatId: string, text: string, logicalId: string) => Promise<void>;
  publishSse: (event: SSEEventType, data: unknown) => void;
  conflictMediator?: Pick<ConflictMediator, 'mediate'>;
}

interface ParsedCeoCommand {
  isExecutiveCommand: boolean;
  isStatusInquiry?: boolean;
  statusAnswer?: string;
  targetPhone?: string;
  employeeName?: string;
  messageToSend?: string;
  taskSummary?: string;
  sendAsVoiceNote?: boolean;
}

type DecisionResult = Awaited<ReturnType<ModeratorAgent['processInboundMessage']>>;

function buildReplyDecision(replyText: string, intent = 'executive_command'): DecisionResult {
  return {
    decision: {
      action: 'reply',
      intent,
      replyText,
      reasoning: 'Verified CEO executive command handler',
      confidence: 1,
      simulatedDelayMs: 0,
      sendAsVoiceNote: false,
    },
    shouldSendImmediately: true,
  };
}

/** A staff message is the executive module's: the customer lanes must not answer it. */
function staffTurn(intent: 'executive_employee_reply' | 'executive_staff_message'): DecisionResult {
  return {
    decision: {
      action: 'ignore',
      intent,
      reasoning: 'Team member chat handled by the executive module',
      confidence: 1,
      simulatedDelayMs: 0,
    },
    shouldSendImmediately: false,
  };
}

const DELEGATION_NOTE = '[CEO Follow-up Task]';

/**
 * Older versions wrote a lead dossier, or a task note on an existing dossier, when the CEO
 * delegated a task. The task lines are dropped; a dossier that held nothing else is archived.
 * Returns how many changed; running it again changes nothing.
 */
export function retireDelegatedLeadDossiers(deps: {
  store: Pick<CeoExecutiveSettingsStore, 'listFollowUpChatIds'>;
  memoryStore: Pick<MemoryStore, 'getDossier' | 'saveDossier' | 'listDossiers'>;
}): number {
  // Approval-mode delegations wrote a dossier without a follow-up thread, so recent dossiers are scanned too.
  const dossiers = new Map(deps.memoryStore.listDossiers().map((d) => [d.chatId, d]));
  for (const chatId of deps.store.listFollowUpChatIds()) {
    const dossier = dossiers.has(chatId) ? undefined : deps.memoryStore.getDossier(chatId);
    if (dossier) dossiers.set(chatId, dossier);
  }
  let retired = 0;
  for (const dossier of dossiers.values()) {
    if (!dossier.notes?.includes(DELEGATION_NOTE)) continue;
    const notes = dossier.notes.split('\n').filter((line) => !line.startsWith(DELEGATION_NOTE)).join('\n').trim();
    const onlyDelegation = dossier.stage === 'lead' && !notes && !dossier.facts.length && !dossier.commitments.length;
    deps.memoryStore.saveDossier({ ...dossier, stage: onlyDelegation ? 'archived' : dossier.stage, notes, updatedAt: Date.now() });
    retired++;
  }
  return retired;
}

function parseJsonResponse(raw: string): ParsedCeoCommand | null {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced?.[1]?.trim() ?? trimmed;
  try {
    const parsed: unknown = JSON.parse(candidate);
    if (!isRecord(parsed)) return null;
    if (typeof parsed.isExecutiveCommand !== 'boolean') return null;
    return {
      isExecutiveCommand: parsed.isExecutiveCommand,
      isStatusInquiry: typeof parsed.isStatusInquiry === 'boolean' ? parsed.isStatusInquiry : undefined,
      statusAnswer: typeof parsed.statusAnswer === 'string' ? parsed.statusAnswer : undefined,
      targetPhone: typeof parsed.targetPhone === 'string' ? parsed.targetPhone : undefined,
      employeeName: typeof parsed.employeeName === 'string' ? parsed.employeeName : undefined,
      messageToSend: typeof parsed.messageToSend === 'string' ? parsed.messageToSend : undefined,
      taskSummary: typeof parsed.taskSummary === 'string' ? parsed.taskSummary : undefined,
      sendAsVoiceNote: typeof parsed.sendAsVoiceNote === 'boolean' ? parsed.sendAsVoiceNote : undefined,
    };
  } catch {
    return null;
  }
}

function mapDecisionChoice(text: string): 'A' | 'B' | null {
  const cleaned = text.trim().toUpperCase();
  if (cleaned === 'A' || cleaned === 'أ' || cleaned === 'OPTION A') return 'A';
  if (cleaned === 'B' || cleaned === 'ب' || cleaned === 'OPTION B') return 'B';
  return null;
}

export class CeoCommandHandler {
  constructor(private readonly deps: CeoCommandHandlerDeps) {}

  /**
   * Returns null only when the message is not the executive module's. Team members' chats
   * always get a decision, so the customer lanes never answer staff.
   */
  async tryHandle(message: ChatMessage): Promise<DecisionResult | null> {
    if (message.isFromMe) return null;
    startSentCommandFollowUps(this.deps);
    if (!this.deps.store.isVerifiedCeoSender(message.sender)) return this.handleStaffMessage(message);
    if ((message.type !== 'text' && message.type !== 'audio') || !message.text.trim()) return null;

    const choice = mapDecisionChoice(message.text);
    if (choice) {
      const openConflict = this.deps.store.listConflicts(10).find((c) => c.status === 'escalated_to_ceo');
      if (openConflict) {
        const chosen = openConflict.options.find((o) => o.key === choice);
        const resolutionText = chosen?.label ?? `Option ${choice}`;
        this.deps.store.resolveConflict(openConflict.id, 'resolved', resolutionText);
        await this.deps.sendDirectMessage(
          openConflict.threadChatId,
          `📌 تحديث قرار من الـ CEO بخصوص "${openConflict.summary}":\n${resolutionText}`,
          `conflict_decision:${openConflict.id}`
        ).catch((err: unknown) => logEvent('warn', 'executive_conflict_notify_failed', { error: describeErrorDetail(err) }));
        return buildReplyDecision(`✅ تم تنفيذ قرار (${choice}) وإبلاغ الفريق:\n"${resolutionText}"`, 'executive_conflict_resolution');
      }
    }

    const recent = this.deps.memoryStore.getMessages(message.chatId, 6);
    const contextLines = recent
      .map((m) => `${m.isFromMe ? 'Assistant' : 'CEO'}: ${m.text}`)
      .join('\n');

    const roster = this.deps.store.listRoster(true);
    const rosterContext = roster.length === 0
      ? 'None'
      : roster.map((m) => `- ${m.name} (${m.role}): ${m.phone}${m.aliases.length ? ` [aliases: ${m.aliases.join(', ')}]` : ''}`).join('\n');

    // #308: how the CEO likes messages to the team written. Style only: it never changes who gets
    // a message or whether the CEO approves it first.
    const preferenceLines = this.deps.store.preferences.promptLines(['tone', 'content'], (chatId) => {
      const digits = chatId.replace(/@.*/, '');
      return roster.find((member) => member.phone.replace(/\D/g, '').replace(/^00/, '') === digits)?.name;
    });

    const followUpThreads = this.deps.store.listFollowUpThreads(10);
    const followUpContext = followUpThreads.length === 0
      ? 'None'
      : followUpThreads.map((t) => {
          const phone = t.chatId.replace(/@.*/, '');
          const label = t.employeeName ? `${t.employeeName} (+${phone})` : `+${phone}`;
          const msgs = this.deps.memoryStore.getMessages(t.chatId, 8);
          const employeeReplies = msgs.filter((m) => !m.isFromMe && m.timestamp >= t.createdAt);
          const msgLines = msgs.length === 0
            ? '  (no messages recorded)'
            : msgs.map((m) => `  - [${m.isFromMe ? 'Assistant' : label}] ${m.text}`).join('\n');
          return [
            `- Employee: ${label} | State: ${t.state} | Status: ${t.status} | Task: ${t.taskSummary} | Has inbound reply since follow-up started: ${employeeReplies.length > 0 ? 'YES' : 'NO'}`,
            msgLines,
          ].join('\n');
        }).join('\n');

    const prompt = [
      'You are the executive assistant router for the verified CEO.',
      'Determine whether the CEO\'s latest message (text or transcribed voice note) is:',
      '1) An instruction to send a message or follow up with a team member / another WhatsApp number:',
      '   - isExecutiveCommand: true, isStatusInquiry: false',
      '   - targetPhone: phone number digits (resolve from Team Roster below if CEO only gave a name or role!)',
      '   - employeeName: person\'s name if mentioned or matched in Team Roster',
      '   - messageToSend: natural, polite, ready-to-send WhatsApp message in the same language/tone the CEO wants (addressed to the employee, NOT to the CEO)',
      '   - taskSummary: short 1-sentence summary of the task/follow-up goal',
      '   - sendAsVoiceNote: true if the CEO requested a voice note / فويس نوت / رسالة صوتية / بصوت, otherwise false',
      '2) A question/inquiry about whether a tracked employee replied or what their status is:',
      '   - isExecutiveCommand: false, isStatusInquiry: true',
      '   - statusAnswer: accurate, concise reply in the CEO\'s language grounded STRICTLY in the Active follow-up threads & messages below (quote or summarize their actual reply if present; never say they did not reply if an inbound reply is shown).',
      '3) Neither (general chat, greeting, unrelated question):',
      '   - return {"isExecutiveCommand": false, "isStatusInquiry": false}.',
      'Return ONLY valid JSON.',
      ...(preferenceLines.length > 0 ? [
        '',
        'The CEO\'s preferences for messages to the team. Follow them when writing messageToSend: they shape its wording and content, and they never change targetPhone, employeeName, or which of the three cases applies.',
        ...preferenceLines,
      ] : []),
      '',
      'Team Roster:',
      rosterContext,
      '',
      'Active follow-up threads & employee chat messages:',
      followUpContext,
      '',
      'Recent CEO conversation:',
      contextLines,
      '',
      `Latest CEO message: ${message.text}`,
    ].join('\n');

    let parsed: ParsedCeoCommand | null = null;
    try {
      const response = await this.deps.geminiClient.generateContent(
        [{ role: 'user', parts: [{ text: prompt }] }],
        { temperature: 0.1 }
      );
      parsed = parseJsonResponse(response.text);
    } catch {
      return null;
    }

    if (!parsed) return null;
    if (!parsed.isExecutiveCommand) {
      if (parsed.isStatusInquiry && parsed.statusAnswer?.trim()) {
        return buildReplyDecision(parsed.statusAnswer.trim(), 'executive_status_inquiry');
      }
      return null;
    }

    let digits = normalizePhoneDigits(parsed.targetPhone);
    let resolvedName = parsed.employeeName;
    if (!digits && parsed.employeeName) {
      const rosterMatch = this.deps.store.resolveRosterMember(parsed.employeeName);
      if (rosterMatch) {
        digits = normalizePhoneDigits(rosterMatch.phone);
        resolvedName = rosterMatch.name;
      }
    }
    if (!digits) {
      return buildReplyDecision(
        'تمام، ابعتلي رقم الواتساب بتاع الموظف (مثلاً +201111104875) أو ضيفه في دليل الفريق عشان أقدر أتابع معاه.'
      );
    }

    const messageToSend = parsed.messageToSend?.trim();
    if (!messageToSend) {
      return buildReplyDecision(
        `تمام، معاك رقم +${digits}. تحب أقوله إيه بالظبط؟`
      );
    }

    const targetChatId = `${digits}@s.whatsapp.net`;
    const employeeLabel = resolvedName ? `${resolvedName} (+${digits})` : `+${digits}`;
    const taskSummary = parsed.taskSummary?.trim() || message.text.slice(0, 160);
    const settings = this.deps.store.getSettings();

    // Executive messages go out as autopilot sends, which need an autopilot chat. The customer
    // lanes stay out because tryHandle claims every message from an active follow-up. No lead
    // dossier is written, and an existing customer chat stays as the owner set it.
    if (!this.deps.memoryStore.getChat(targetChatId)) {
      this.deps.memoryStore.saveChat({
        id: targetChatId,
        name: resolvedName || `+${digits}`,
        phoneNumber: `+${digits}`,
        unreadCount: 0,
        lastMessage: '',
        lastTimestamp: Date.now(),
        isGroup: false,
        agentMode: 'autopilot',
      });
    }

    if (settings.executionMode === 'approval') {
      const draftId = `ceo_draft_${crypto.randomUUID()}`;
      saveExecutiveDraft(this.deps, {
        id: draftId,
        chatId: targetChatId,
        incomingMessageId: message.id,
        incomingText: `[أمر CEO]: ${message.text}`,
        proposedReply: messageToSend,
        reasoning: `طلب متابعة من الـ CEO إلى ${employeeLabel} (وضع الموافقة)`,
        confidence: 1,
        createdAt: Date.now(),
        sendAsVoiceNote: Boolean(parsed.sendAsVoiceNote),
      }, 'command');
      this.deps.store.savePendingCommand({
        draftId,
        chatId: targetChatId,
        employeeName: resolvedName ?? null,
        taskSummary,
        ceoChatId: message.chatId,
      });

      return buildReplyDecision(
        `📝 جهّزت مسودة ${parsed.sendAsVoiceNote ? 'الفويس نوت' : 'الرسالة'} لـ ${employeeLabel} في وضع الموافقة (Approval Mode):\n\n"${messageToSend}"\n\nتقدر تعتمدها من الداشبورد (أو تحول الوضع لـ Direct عشان أبعت علطول). التتبع هيبدأ أول ما المسودة تتبعت.`
      );
    }

    try {
      const asVoice = Boolean(parsed.sendAsVoiceNote && this.deps.sendDirectVoiceMessage);
      if (asVoice && this.deps.sendDirectVoiceMessage) {
        await this.deps.sendDirectVoiceMessage(targetChatId, messageToSend, `command:${message.chatId}:${message.id}`);
      } else {
        await this.deps.sendDirectMessage(targetChatId, messageToSend, `command:${message.chatId}:${message.id}`);
      }
      this.deps.store.upsertFollowUpThread({
        chatId: targetChatId,
        employeeName: resolvedName ?? null,
        taskSummary,
        ceoChatId: message.chatId,
      });
      this.deps.publishSse('chat_updated', { chatId: targetChatId });
      return buildReplyDecision(
        `${asVoice ? '🎙️ تم إرسال فويس نوت' : '✅ تم إرسال الرسالة'} لـ ${employeeLabel} مباشرة:\n\n"${messageToSend}"\n\nوأنا متابع معاه الردود أول ما يرد.`
      );
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      return buildReplyDecision(
        `⚠️ ماقدرتش أبعت الرسالة لـ ${employeeLabel} دلوقتي: ${reason}`
      );
    }
  }

  private async handleStaffMessage(message: ChatMessage): Promise<DecisionResult | null> {
    const activeThreads = this.deps.store.listFollowUpThreadsForChat(message.chatId, 'active');
    const thread = activeThreads.length > 0
      ? this.selectTargetThread(activeThreads, message.text)
      : this.deps.store.getFollowUpThread(message.chatId);
    if (thread?.status === 'active') {
      // A caption counts as the reply. A failure here must not hand the employee to the customer lanes.
      if (message.text.trim()) {
        await this.handleEmployeeReply(message, thread)
          .catch((err: unknown) => logEvent('warn', 'executive_employee_reply_failed', { error: describeErrorDetail(err) }));
      }
      return staffTurn('executive_employee_reply');
    }
    // A command draft to this chat that has not gone out yet already makes it a staff chat.
    const isStaff = this.deps.store.getRosterMemberByChatId(message.chatId)?.active || this.deps.store.hasPendingCommand(message.chatId);
    return isStaff ? staffTurn('executive_staff_message') : null;
  }

  private selectTargetThread(threads: CeoFollowUpThread[], text: string): CeoFollowUpThread | undefined {
    const first = threads[0];
    if (!first || threads.length <= 1) return first;
    const normalized = text.toLowerCase();
    let bestThread = first;
    let bestScore = 0;
    for (const t of threads) {
      const words = t.taskSummary.toLowerCase().split(/\s+/).filter((w) => w.length > 2);
      let score = 0;
      for (const w of words) {
        if (normalized.includes(w)) score++;
      }
      if (score > bestScore) {
        bestScore = score;
        bestThread = t;
      }
    }
    return bestThread;
  }

  /** Returns whether the CEO's copy went out. */
  private async forwardToCeo(thread: CeoFollowUpThread, message: ChatMessage, text: string): Promise<boolean> {
    try {
      await this.deps.sendDirectMessage(thread.ceoChatId, text, `reply_forward:${message.chatId}:${message.id}`);
      this.deps.publishSse('chat_updated', { chatId: thread.ceoChatId });
      return true;
    } catch (err) {
      logEvent('warn', 'executive_forward_failed', { error: describeErrorDetail(err) });
      return false;
    }
  }

  private async handleEmployeeReply(message: ChatMessage, thread: CeoFollowUpThread): Promise<void> {
    const now = Date.now();
    const phone = thread.chatId.replace(/@.*/, '');
    const label = thread.employeeName ? `${thread.employeeName} (+${phone})` : `+${phone}`;
    const settings = this.deps.store.getSettings();
    const replyText = message.text.trim();
    // #306: an acknowledgement needs no model call and never reaches the CEO under the default policy.
    // A file's caption is never one: the file itself may be the finished work.
    const acknowledgement = message.type === 'text' && isAcknowledgementOnly(replyText);
    const classified: ClassifiedEmployeeReply = acknowledgement
      ? { intent: 'general_update', etaMinutesFromNow: null, blockerReason: null, peerNameOrRole: null, ceoSummary: null }
      : await classifyEmployeeReply(this.deps.geminiClient, {
        employeeLabel: label,
        taskSummary: thread.taskSummary,
        messageText: replyText,
        rosterNames: this.deps.store.listRoster(true).map((m) => `${m.name} (${m.role})`),
        ceoLanguage: EXECUTIVE_LOCALE_LANGUAGE[settings.messageLocale],
      });
    const route: { routing: ReplyRouting; reason: ReplyRoutingReason } = acknowledgement
      ? { routing: 'ignore', reason: 'acknowledgement' }
      : routeEmployeeReply(classified.intent, classified.unreadable === true);
    const summary = classified.intent === 'sick_leave' ? null : classified.ceoSummary;
    const record = (messagedCeo: boolean) => this.deps.store.recordReplyRouting({
      chatId: thread.chatId, taskKey: thread.taskKey, messageId: message.id, routing: route.routing, reason: route.reason, messagedCeo, summary,
    }, now);

    const firstInterval = (settings.nudgeIntervalsMinutes[0] ?? 180) * 60_000;
    const messageCeo = messagesCeoNow(settings.notifyPolicy, route.routing);
    const verbatim = (badge: string) => `${badge} من ${label} بخصوص "${thread.taskSummary}":\n\n"${replyText}"`;

    if (acknowledgement || classified.unreadable) {
      // An acknowledgement or a reply nobody could read says nothing new about the task, so an agreed time,
      // a blocker or a snooze stays as it is. It still answers an open check-in the way #303 handles any
      // answer, and a plain reminder the way any reply did before.
      const answered = thread.checkInSentAt !== null
        ? { state: 'replied' as const, etaAt: null, checkInSentAt: null, nextNudgeAt: now + firstInterval }
        : thread.state === 'pending' || thread.state === 'replied' ? { state: 'replied' as const, nextNudgeAt: null } : {};
      this.deps.store.updateFollowUpThreadState(thread.id || thread.chatId, { lastEmployeeReplyAt: now, ...answered }, now);
      const text = settings.notifyPolicy === 'all'
        ? verbatim('📩 رد جديد')
        : executiveMessages(settings.messageLocale).employeeReply({
          label, task: thread.taskSummary, kind: 'unreadable', summary: null, blocker: null, decisionNeeded: false,
        });
      record(messageCeo && await this.forwardToCeo(thread, message, text));
      return;
    }

    let nextState: FollowUpThreadState = 'replied';
    let nextStatus: 'active' | 'completed' = 'active';
    let etaAt: number | null = null;
    let snoozedUntil: number | null = null;
    let nextNudgeAt: number | null = null;
    let waitingOnMemberId: string | null = null;
    let badge = '📩 رد جديد';

    if (classified.intent === 'done') {
      nextState = 'completed';
      nextStatus = 'completed';
      badge = '✅ تم الإنجاز';
    } else if (classified.intent === 'sick_leave') {
      nextState = 'sick_snoozed';
      snoozedUntil = now + 24 * 60 * 60_000;
      badge = '🤒 إجازة / تعب (تم إيقاف المتابعة 24 ساعة)';
    } else if (classified.intent === 'eta_committed' && classified.etaMinutesFromNow) {
      nextState = 'eta_committed';
      etaAt = now + classified.etaMinutesFromNow * 60_000;
      nextNudgeAt = etaAt + 30 * 60_000;
      badge = `⏱️ التزم بموعد (خلال ${classified.etaMinutesFromNow} دقيقة)`;
    } else if (classified.intent === 'blocked') {
      nextState = 'blocked';
      badge = '⚠️ متوقف (Blocker)';
    } else if (classified.intent === 'waiting_on_peer') {
      nextState = 'blocked';
      const match = classified.peerNameOrRole ? this.deps.store.resolveRosterMember(classified.peerNameOrRole) : undefined;
      // A loose name or role match can land on the employee who is replying; they never wait on themselves.
      const peer = match?.chatId === message.chatId ? undefined : match;
      waitingOnMemberId = peer?.id ?? null;
      badge = `🔗 منتظر زميل (${peer?.name ?? classified.peerNameOrRole ?? 'غير محدد'})`;
    } else if (thread.checkInSentAt !== null || (route.routing === 'digest' && settings.notifyPolicy !== 'all')) {
      // #303: an answer to the check-in that names no new time keeps the missed task followed up.
      // #306: so does a reply kept for the digest, since the CEO was not told about it right away.
      nextNudgeAt = now + firstInterval;
    }

    const updatedThread = this.deps.store.updateFollowUpThreadState(thread.id || thread.chatId, {
      status: nextStatus,
      state: nextState,
      etaAt,
      snoozedUntil,
      nextNudgeAt,
      // #306: the reason for an absence is the employee's own business; the digest shows only the state.
      blockerReason: classified.intent === 'sick_leave' ? null : classified.blockerReason,
      waitingOnMemberId,
      lastEmployeeReplyAt: now,
      checkInSentAt: null,
    }, now);
    // #295: any other report means the employee is no longer waiting the way they said.
    // A wait that names nobody also ends the waits on whoever was named before.
    if (classified.intent !== 'waiting_on_peer' || !classified.peerNameOrRole) this.deps.store.closeMediationWaits(thread.chatId, now);

    // 'all' keeps the word-for-word forward owners had before #306; the default sends a summary.
    const notifyText = settings.notifyPolicy === 'all'
      ? verbatim(badge)
      : executiveMessages(settings.messageLocale).employeeReply({
        label,
        task: thread.taskSummary,
        kind: classified.intent === 'sick_leave' ? 'absence'
          : classified.intent === 'done' || classified.intent === 'waiting_on_peer' ? classified.intent : 'other',
        summary,
        blocker: classified.intent === 'sick_leave' ? null : classified.blockerReason,
        decisionNeeded: route.routing === 'decide',
      });
    record(messageCeo && await this.forwardToCeo(thread, message, notifyText));

    if (classified.intent === 'waiting_on_peer' && classified.peerNameOrRole && this.deps.conflictMediator && updatedThread) {
      await this.deps.conflictMediator.mediate({
        thread: updatedThread,
        employeeMessageText: replyText,
        peerNameOrRole: classified.peerNameOrRole,
        sourceMessageId: message.id,
      }).catch((err) => {
        logEvent('warn', 'executive_mediation_failed', { error: describeErrorDetail(err) });
      });
    }
  }
}
