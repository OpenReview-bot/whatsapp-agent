import { hashChatId, logEvent } from '../observability/safe-log';

/**
 * #960: who a tool call acts for. The trusted adapter mints it at turn start (the inbound pipeline
 * for a customer message, the approval route for an owner, a scheduler for a system job); nothing
 * the model writes, no tool argument and no MCP client can set or widen it.
 */
export type TurnActor = Readonly<
  | { kind: 'customer'; chatId: string }
  | { kind: 'owner'; via: 'approval' | 'operator' }
  | { kind: 'system'; capability: string }
>;

export const ACTOR_SCOPE_REFUSAL = 'Actor scope refusal';

export type ActorRefusalCode =
  | 'customer_write_needs_owner_approval'
  | 'customer_actor_chat_mismatch'
  | 'system_capability_mismatch';

/** off: no check. report: log what would be refused and run it. enforce: refuse. */
export type ActorToolAuthMode = 'off' | 'report' | 'enforce';

export function actorToolAuthMode(env: Readonly<Record<string, string | undefined>>): ActorToolAuthMode {
  const value = env.WA_ACTOR_BOUND_TOOL_AUTH?.trim().toLowerCase();
  if (value === 'enforce' || value === 'off') return value;
  return 'report';
}

export function customerActor(chatId: string): TurnActor {
  if (!chatId.trim()) throw new Error('A customer actor needs the chat it came from');
  return Object.freeze({ kind: 'customer', chatId });
}

export function ownerActor(via: 'approval' | 'operator'): TurnActor {
  return Object.freeze({ kind: 'owner', via });
}

/** A scheduled or system job acts only within the one tool scope it was started for. */
export function systemActor(capability: string): TurnActor {
  if (!capability.trim()) throw new Error('A system actor needs a named capability');
  return Object.freeze({ kind: 'system', capability });
}

export class ActorScopeRefusal extends Error {
  constructor(readonly code: ActorRefusalCode, toolName: string) {
    super(`${ACTOR_SCOPE_REFUSAL}: '${toolName}' is not available to this turn (${code})`);
    this.name = 'ActorScopeRefusal';
  }
}

interface ToolShape { name: string; kind: 'read' | 'write'; scope: string }

/**
 * The actor rule for one call. Reads keep their #439 chat scoping; this decides writes.
 * A customer turn never runs a write by itself: the call becomes a draft, and the owner's
 * approval runs it as an owner. A system job writes only inside its named capability.
 */
export function actorRefusal(actor: TurnActor, tool: ToolShape, customerChatId?: string): ActorRefusalCode | null {
  if (actor.kind === 'customer' && customerChatId !== undefined && actor.chatId !== customerChatId) {
    return 'customer_actor_chat_mismatch';
  }
  if (tool.kind !== 'write') return null;
  if (actor.kind === 'customer') return 'customer_write_needs_owner_approval';
  if (actor.kind === 'system' && actor.capability !== tool.scope) return 'system_capability_mismatch';
  return null;
}

/** Metadata only: the tool, the actor kind, a hashed chat and the reason. Never text or numbers. */
export function logActorRefusal(mode: ActorToolAuthMode, actor: TurnActor, toolName: string, code: ActorRefusalCode): void {
  logEvent('warn', mode === 'enforce' ? 'tool_actor_refused' : 'tool_actor_would_refuse', {
    tool: toolName,
    actor: actor.kind,
    reason: code,
    ...(actor.kind === 'customer' ? { chat: hashChatId(actor.chatId) } : {}),
  });
}
