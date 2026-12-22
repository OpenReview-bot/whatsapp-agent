import { describe, expect, test } from 'bun:test';
import { ChatLaneScheduler } from '../src/transport/chat-lanes';

// #448 L7: per-chat order, cross-chat parallelism, bounded concurrency.

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((_resolve) => { resolve = _resolve; });
  return { promise, resolve };
};

describe('ChatLaneScheduler', () => {
  test('a slow lane does not hold up another lane', async () => {
    const lanes = new ChatLaneScheduler(2);
    const gate = deferred();
    const order: string[] = [];
    const slow = lanes.run('a', async () => { await gate.promise; order.push('a'); });
    await lanes.run('b', async () => { order.push('b'); });
    expect(order).toEqual(['b']);
    gate.resolve();
    await slow;
    expect(order).toEqual(['b', 'a']);
  });

  test('keeps arrival order inside a lane, and a failure does not block the next task', async () => {
    const lanes = new ChatLaneScheduler(4);
    const gate = deferred();
    const order: number[] = [];
    const first = lanes.run('a', async () => { await gate.promise; order.push(1); throw new Error('boom'); });
    const second = lanes.run('a', async () => { order.push(2); });
    gate.resolve();
    const failure: unknown = await first.then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    await second;
    expect(order).toEqual([1, 2]);
  });

  test('never runs more lanes at once than the cap', async () => {
    const lanes = new ChatLaneScheduler(2);
    let running = 0;
    let peak = 0;
    const gates = [deferred(), deferred(), deferred()];
    const runs = gates.map((gate, i) => lanes.run(`lane-${i}`, async () => {
      running += 1;
      peak = Math.max(peak, running);
      await gate.promise;
      running -= 1;
    }));
    await Promise.resolve();
    for (const gate of gates) gate.resolve();
    await Promise.all(runs);
    expect(peak).toBe(2);
    expect(lanes.laneCount).toBe(0);
  });
});
