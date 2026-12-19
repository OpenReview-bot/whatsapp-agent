export type InteractionKind = 'question' | 'approval' | 'handoff';
export type InteractionTargetType = 'agent' | 'owner';
export type InteractionStatus = 'pending' | 'answered' | 'approved' | 'rejected' | 'expired';

export interface StructuredInteraction {
  id: string;
  workspaceId: string;
  kind: InteractionKind;
  fromAgentId: string;
  toActorType: InteractionTargetType;
  toActorId: string;
  idempotencyKey: string;
  payload: Readonly<Record<string, unknown>>;
  status: InteractionStatus;
  response?: Readonly<Record<string, unknown>>;
  createdAt: number;
  resolvedAt: number | null;
}

export interface CreateInteractionInput {
  workspaceId?: string;
  kind: InteractionKind;
  fromAgentId: string;
  toActorType: InteractionTargetType;
  toActorId: string;
  idempotencyKey: string;
  payload: Readonly<Record<string, unknown>>;
}

const MAX_INTERACTIONS = 2_000;

/**
 * Idempotent structured interaction store for agent-to-agent and
 * agent-to-owner questions, approvals, and handoffs.
 */
export class StructuredInteractionStore {
  private readonly items: StructuredInteraction[] = [];
  private readonly byKey = new Map<string, string>();

  create(input: CreateInteractionInput, now = Date.now()): { interaction: StructuredInteraction; duplicate: boolean } {
    const workspaceId = input.workspaceId ?? 'default';
    const fullKey = `${workspaceId}:${input.idempotencyKey}`;
    const existingId = this.byKey.get(fullKey);
    if (existingId) {
      const existing = this.items.find((i) => i.id === existingId);
      if (existing) return { interaction: { ...existing }, duplicate: true };
    }

    const interaction: StructuredInteraction = {
      id: `int_${crypto.randomUUID().slice(0, 8)}`,
      workspaceId,
      kind: input.kind,
      fromAgentId: input.fromAgentId,
      toActorType: input.toActorType,
      toActorId: input.toActorId,
      idempotencyKey: input.idempotencyKey,
      payload: { ...input.payload },
      status: 'pending',
      createdAt: now,
      resolvedAt: null,
    };

    if (this.items.length >= MAX_INTERACTIONS) {
      const evicted = this.items.shift();
      if (evicted) this.byKey.delete(`${evicted.workspaceId}:${evicted.idempotencyKey}`);
    }
    this.items.push(interaction);
    this.byKey.set(fullKey, interaction.id);
    return { interaction: { ...interaction }, duplicate: false };
  }

  resolve(
    interactionId: string,
    status: Exclude<InteractionStatus, 'pending'>,
    response?: Readonly<Record<string, unknown>>,
    now = Date.now(),
  ): StructuredInteraction | undefined {
    const item = this.items.find((i) => i.id === interactionId);
    if (!item) return undefined;
    if (item.status !== 'pending') return { ...item };
    item.status = status;
    item.response = response ? { ...response } : undefined;
    item.resolvedAt = now;
    return { ...item };
  }

  listPending(toActorId?: string, workspaceId = 'default'): StructuredInteraction[] {
    const out: StructuredInteraction[] = [];
    for (const item of this.items) {
      if (item.workspaceId !== workspaceId || item.status !== 'pending') continue;
      if (toActorId && item.toActorId !== toActorId) continue;
      out.push({ ...item });
    }
    return out;
  }
}
