export interface HandoffEvent {
  eventId: string;
  scopeKey: string;
  facts: Readonly<Record<string, unknown>>;
}

export interface HandoffWatcher {
  id: string;
  sourceAgentId: string;
  targetAgentId: string;
  description: string;
  predicate: (event: HandoffEvent) => boolean;
  oneShot?: boolean;
}

export interface TriggeredHandoff {
  watcherId: string;
  sourceAgentId: string;
  targetAgentId: string;
  eventId: string;
  scopeKey: string;
  at: number;
}

/**
 * Event-driven, predicate-based multi-agent handoff router.
 * Agents coordinate through explicit state predicates rather than open-ended
 * agent-to-agent chat loops, keeping token burn near zero.
 */
export class HandoffWatcherRegistry {
  private readonly watchers = new Map<string, HandoffWatcher>();
  private readonly firedOnce = new Set<string>();

  register(watcher: HandoffWatcher): void {
    this.watchers.set(watcher.id, watcher);
  }

  unregister(watcherId: string): boolean {
    this.firedOnce.delete(watcherId);
    return this.watchers.delete(watcherId);
  }

  evaluate(event: HandoffEvent, now = Date.now()): TriggeredHandoff[] {
    const triggered: TriggeredHandoff[] = [];
    for (const watcher of this.watchers.values()) {
      const onceKey = `${watcher.id}:${event.scopeKey}`;
      if (watcher.oneShot && this.firedOnce.has(onceKey)) continue;
      if (!watcher.predicate(event)) continue;
      if (watcher.oneShot) this.firedOnce.add(onceKey);
      triggered.push({
        watcherId: watcher.id,
        sourceAgentId: watcher.sourceAgentId,
        targetAgentId: watcher.targetAgentId,
        eventId: event.eventId,
        scopeKey: event.scopeKey,
        at: now,
      });
    }
    return triggered;
  }
}
