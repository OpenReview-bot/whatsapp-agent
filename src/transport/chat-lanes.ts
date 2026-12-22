/**
 * #448 L7: per-chat ordered, cross-chat bounded-concurrency execution.
 *
 * Work for one lane (a chat) runs strictly in arrival order, so turn-taking,
 * bubble withdrawal (#432) and event dedupe still see one event at a time
 * per chat. Different lanes run in parallel up to `maxConcurrent`, so a slow
 * handler on one chat no longer delays every other chat's events.
 *
 * A lane task waits for its predecessor before taking a concurrency slot,
 * so a waiting lane never holds a slot and the scheduler cannot deadlock.
 */

export const DEFAULT_LANE_CONCURRENCY = 4;

export class ChatLaneScheduler {
  private readonly tails = new Map<string, Promise<void>>();
  private active = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(private readonly maxConcurrent = DEFAULT_LANE_CONCURRENCY) {
    if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1) throw new Error('maxConcurrent must be a positive integer');
  }

  /** Runs `task` after every earlier task of the same lane; rejects with the task's error. */
  run<T>(lane: string, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(lane) ?? Promise.resolve();
    const result = previous.then(async () => {
      await this.acquire();
      try {
        return await task();
      } finally {
        this.release();
      }
    });
    // The tail never rejects, so one failed task does not poison its lane.
    const tail = result.then(() => undefined, () => undefined);
    this.tails.set(lane, tail);
    void tail.then(() => {
      if (this.tails.get(lane) === tail) this.tails.delete(lane);
      return undefined;
    });
    return result;
  }

  /** Lanes with queued or running work (for tests and diagnostics). */
  get laneCount(): number {
    return this.tails.size;
  }

  private acquire(): Promise<void> {
    if (this.active < this.maxConcurrent) {
      this.active += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.waiting.push(() => {
        this.active += 1;
        resolve();
      });
    });
  }

  private release(): void {
    this.active -= 1;
    this.waiting.shift()?.();
  }
}
