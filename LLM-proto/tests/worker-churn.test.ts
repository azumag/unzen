/**
 * Worker churn tolerance (browser join / leave while a request is running).
 *
 * Browser workers open and close tabs at will. These tests pin the behaviour
 * that lets a request survive that churn instead of waiting out timeouts:
 *   - WorkerPool change notifications and graceful drain,
 *   - SpanPipeline: abort a span as soon as its worker leaves, skip workers
 *     that left before their span started, a retry budget that only counts
 *     failures without checkpoint progress, and an optional wait for a newly
 *     joining browser when no route exists,
 *   - Pipeline: abort a segment as soon as its worker leaves,
 *   - Coordinator: the `worker:leaving` message drains the worker.
 *
 * See docs/worker-churn-tolerance.md.
 */
import { describe, expect, it } from 'vitest';
import { CheckpointStore } from '../src/checkpoint.js';
import { Coordinator } from '../src/coordinator.js';
import { WorkerLostError } from '../src/errors.js';
import { Pipeline, type SegmentExecutor } from '../src/pipeline.js';
import type { SpanAssignment, SpanResult } from '../src/protocol.js';
import { SpanPipeline, type SpanExecutor } from '../src/span-pipeline.js';
import {
  InferenceStatus,
  workerId,
  WorkerStatus,
  WorkerTier,
  type WorkerId,
} from '../src/types.js';
import { WorkerPool, watchWorkerLoss, type WorkerPoolChange } from '../src/worker-pool.js';
import { makeCheckpoint, makeRequest, makeSegments } from './test-helpers.js';
import { createFixtureModelManifest } from '../src/model-manifest-fixtures.js';

const HOUR_MS = 3_600_000;

function register(pool: WorkerPool, id: string, vramMB = 4_200): WorkerId {
  const stable = workerId(id);
  pool.register({ workerId: stable, tier: WorkerTier.TIER_2, vramMB });
  return stable;
}

function spanResult(
  worker: WorkerId,
  assignment: SpanAssignment,
  totalSegments: number,
): SpanResult {
  const start = assignment.segments[0].index;
  const end = assignment.segments[assignment.segments.length - 1].index;
  if (end < totalSegments - 1) {
    return {
      requestId: assignment.requestId,
      startSegment: start,
      endSegment: end,
      workerId: worker,
      checkpoint: makeCheckpoint(assignment.requestId, end),
      processingTimeMs: 1,
    };
  }
  return {
    requestId: assignment.requestId,
    startSegment: start,
    endSegment: end,
    workerId: worker,
    output: { tokens: [7], text: 'done' },
    processingTimeMs: 1,
  };
}

function listenerCount(pool: WorkerPool): number {
  return (pool as unknown as { listeners: Set<unknown> }).listeners.size;
}

/** Resolve when `signal` aborts; never resolves otherwise (models a hung browser). */
function untilAborted(signal: AbortSignal | undefined): Promise<never> {
  return new Promise((_, reject) => {
    signal?.addEventListener('abort', () => reject(new Error('aborted by coordinator')), {
      once: true,
    });
  });
}

describe('WorkerPool change notifications', () => {
  it('reports joins, availability and losses from pool methods', () => {
    const pool = new WorkerPool();
    const events: WorkerPoolChange[] = [];
    pool.subscribe((change) => events.push(change));

    const a = register(pool, 'a');
    pool.markBusy(a, 0);
    pool.markIdle(a);
    pool.markDisconnected(a);
    pool.markDisconnected(a); // already disconnected: no second loss
    pool.heartbeat(a); // revives a disconnected worker
    pool.unregister(a);
    pool.unregister(a); // unknown: nothing to report

    expect(events).toEqual([
      { kind: 'joined', workerId: a },
      { kind: 'available', workerId: a },
      { kind: 'lost', workerId: a },
      { kind: 'joined', workerId: a },
      { kind: 'lost', workerId: a },
    ]);
  });

  it('treats re-registration of a live id as the old connection leaving', () => {
    const pool = new WorkerPool();
    const a = register(pool, 'a');
    pool.markBusy(a, 0);
    const events: WorkerPoolChange[] = [];
    pool.subscribe((change) => events.push(change));

    register(pool, 'a');

    expect(events).toEqual([
      { kind: 'lost', workerId: a },
      { kind: 'joined', workerId: a },
    ]);
  });

  it('stores the new record before reporting the old connection lost', () => {
    const pool = new WorkerPool();
    const a = register(pool, 'a');
    pool.markBusy(a, 0);
    const statusAtLoss: Array<WorkerStatus | undefined> = [];
    pool.subscribe((change) => {
      if (change.kind === 'lost') statusAtLoss.push(pool.get(a)?.status);
    });

    register(pool, 'a');

    expect(statusAtLoss).toEqual([WorkerStatus.IDLE]);
  });

  it('does not report an already disconnected worker as lost again', () => {
    const pool = new WorkerPool();
    const a = register(pool, 'a');
    const b = register(pool, 'b');
    pool.markDisconnected(a);
    pool.markDisconnected(b);
    const events: WorkerPoolChange[] = [];
    pool.subscribe((change) => events.push(change));

    register(pool, 'a');
    expect(pool.drain(b)).toBe('removed');

    expect(events).toEqual([{ kind: 'joined', workerId: a }]);
  });

  it('stops notifying after unsubscribe and isolates throwing listeners', () => {
    const pool = new WorkerPool();
    const seen: string[] = [];
    pool.subscribe(() => {
      throw new Error('listener bug');
    });
    const unsubscribe = pool.subscribe((change) => seen.push(change.kind));

    const a = register(pool, 'a');
    unsubscribe();
    pool.unregister(a);

    expect(seen).toEqual(['joined']);
    expect(pool.size).toBe(0);
  });
});

describe('WorkerPool.drain (graceful leave)', () => {
  it('removes an idle worker immediately', () => {
    const pool = new WorkerPool();
    const a = register(pool, 'a');
    expect(pool.drain(a)).toBe('removed');
    expect(pool.get(a)).toBeUndefined();
  });

  it('lets a busy worker finish, then removes it instead of making it idle', () => {
    const pool = new WorkerPool();
    const a = register(pool, 'a');
    pool.markBusy(a, 3);
    const events: WorkerPoolChange[] = [];
    pool.subscribe((change) => events.push(change));

    expect(pool.drain(a)).toBe('draining');
    expect(pool.get(a)?.status).toBe(WorkerStatus.BUSY);

    pool.markIdle(a);
    expect(pool.get(a)).toBeUndefined();
    expect(pool.idleCount).toBe(0);
    expect(events).toEqual([{ kind: 'lost', workerId: a }]);
  });

  it('does not revive a draining worker that dropped, and forgets drain on re-registration', () => {
    const pool = new WorkerPool();
    const a = register(pool, 'a');
    pool.markBusy(a, 0);
    pool.drain(a);
    pool.markDisconnected(a);
    expect(pool.get(a)).toBeUndefined();

    register(pool, 'a');
    pool.markBusy(a, 0);
    pool.markIdle(a);
    expect(pool.get(a)?.status).toBe(WorkerStatus.IDLE);
  });

  it('reports unknown workers', () => {
    expect(new WorkerPool().drain(workerId('ghost'))).toBe('unknown');
  });
});

describe('watchWorkerLoss', () => {
  it('aborts when the watched worker leaves, and not for other workers', () => {
    const pool = new WorkerPool();
    const a = register(pool, 'a');
    const b = register(pool, 'b');
    const watch = watchWorkerLoss(pool, a);

    pool.unregister(b);
    expect(watch.signal.aborted).toBe(false);

    pool.markDisconnected(a);
    expect(watch.signal.aborted).toBe(true);
    expect(watch.lost()).toBe(true);
    watch.dispose();
  });

  it('starts aborted when the worker is already gone or disconnected', () => {
    const pool = new WorkerPool();
    const a = register(pool, 'a');
    pool.markDisconnected(a);
    expect(watchWorkerLoss(pool, a).signal.aborted).toBe(true);
    expect(watchWorkerLoss(pool, workerId('ghost')).signal.aborted).toBe(true);
  });
});

describe('SpanPipeline churn tolerance', () => {
  it('aborts a span the moment its worker leaves and resumes elsewhere without waiting for the timeout', async () => {
    const segments = makeSegments(4);
    const pool = new WorkerPool();
    // Both can hold the whole model; the stable tier-1 browser is routed first.
    const leaver = workerId('a-leaver');
    const stayer = workerId('b-stayer');
    pool.register({ workerId: leaver, tier: WorkerTier.TIER_1, vramMB: 8_400 });
    pool.register({ workerId: stayer, tier: WorkerTier.TIER_3, vramMB: 8_400 });
    const calls: string[] = [];
    let leaverSignal: AbortSignal | undefined;

    const executor: SpanExecutor = {
      execute: async (worker, assignment, signal) => {
        const start = assignment.segments[0].index;
        calls.push(`${worker}:${start}`);
        if (worker === leaver) {
          leaverSignal = signal;
          // The browser tab closes mid-span; the transport layer reports it.
          queueMicrotask(() => pool.unregister(leaver));
          return untilAborted(signal);
        }
        return spanResult(worker, assignment, segments.length);
      },
    };

    const started = Date.now();
    const result = await new SpanPipeline(segments, pool, new CheckpointStore(), executor, {
      maxRetries: 1,
      retryDelayMs: 0,
      // An hour-long timeout proves recovery came from the loss signal.
      perSegmentTimeoutMs: HOUR_MS,
    }).run(makeRequest(segments.length, 0, 'span-leave'));

    expect(result.text).toBe('done');
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(leaverSignal?.aborted).toBe(true);
    expect(calls).toEqual([`${leaver}:0`, `${stayer}:0`]);
  });

  it('aborts a span when the heartbeat monitor marks its worker disconnected', async () => {
    const segments = makeSegments(2);
    const pool = new WorkerPool();
    const silent = workerId('a-silent');
    const backup = workerId('b-backup');
    pool.register({ workerId: silent, tier: WorkerTier.TIER_1, vramMB: 8_400 });
    pool.register({ workerId: backup, tier: WorkerTier.TIER_3, vramMB: 8_400 });
    const calls: WorkerId[] = [];

    const executor: SpanExecutor = {
      execute: async (worker, assignment, signal) => {
        calls.push(worker);
        if (worker === silent) {
          queueMicrotask(() => pool.markDisconnected(silent));
          return untilAborted(signal);
        }
        return spanResult(worker, assignment, segments.length);
      },
    };

    const result = await new SpanPipeline(segments, pool, new CheckpointStore(), executor, {
      maxRetries: 1,
      retryDelayMs: 0,
      perSegmentTimeoutMs: HOUR_MS,
    }).run(makeRequest(segments.length, 0, 'span-heartbeat'));

    expect(result.text).toBe('done');
    expect(calls).toEqual([silent, backup]);
    expect(listenerCount(pool)).toBe(0);
  });

  it('keeps a browser that reconnects mid-span routable and finishes on it', async () => {
    const segments = makeSegments(2);
    const pool = new WorkerPool();
    const only = register(pool, 'only', 8_400);
    let calls = 0;

    const executor: SpanExecutor = {
      execute: async (worker, assignment, signal) => {
        calls += 1;
        if (calls === 1) {
          // Same browser, new WebSocket: the old connection's span is gone.
          queueMicrotask(() => register(pool, 'only', 8_400));
          return untilAborted(signal);
        }
        return spanResult(worker, assignment, segments.length);
      },
    };

    const result = await new SpanPipeline(segments, pool, new CheckpointStore(), executor, {
      maxRetries: 1,
      retryDelayMs: 0,
      perSegmentTimeoutMs: HOUR_MS,
    }).run(makeRequest(segments.length, 0, 'span-reconnect'));

    expect(result.text).toBe('done');
    expect(calls).toBe(2);
    expect(pool.get(only)?.status).toBe(WorkerStatus.IDLE);
  });

  it('lets a draining browser finish its span, then stops using it', async () => {
    const segments = makeSegments(2);
    const pool = new WorkerPool();
    const leaving = workerId('a-leaving');
    const staying = workerId('b-staying');
    pool.register({ workerId: leaving, tier: WorkerTier.TIER_1, vramMB: 8_400 });
    pool.register({ workerId: staying, tier: WorkerTier.TIER_3, vramMB: 8_400 });
    const calls: WorkerId[] = [];

    const executor: SpanExecutor = {
      execute: async (worker, assignment) => {
        calls.push(worker);
        // The contributor presses stop while the span is running.
        if (worker === leaving) expect(pool.drain(leaving)).toBe('draining');
        return spanResult(worker, assignment, segments.length);
      },
    };
    const pipeline = new SpanPipeline(segments, pool, new CheckpointStore(), executor, {
      maxRetries: 0,
      retryDelayMs: 0,
    });

    expect((await pipeline.run(makeRequest(segments.length, 0, 'drain-1'))).text).toBe('done');
    expect(pool.get(leaving)).toBeUndefined();
    expect((await pipeline.run(makeRequest(segments.length, 0, 'drain-2'))).text).toBe('done');
    expect(calls).toEqual([leaving, staying]);
  });

  it('rethrows a worker loss as WorkerLostError when no retry is left', async () => {
    const segments = makeSegments(2);
    const pool = new WorkerPool();
    const leaver = register(pool, 'only', 8_400);
    const executor: SpanExecutor = {
      execute: (_worker, _assignment, signal) => {
        queueMicrotask(() => pool.unregister(leaver));
        return untilAborted(signal);
      },
    };

    await expect(new SpanPipeline(segments, pool, new CheckpointStore(), executor, {
      maxRetries: 0,
      retryDelayMs: 0,
      perSegmentTimeoutMs: HOUR_MS,
    }).run(makeRequest(segments.length, 0, 'span-lost-final'))).rejects.toBeInstanceOf(WorkerLostError);
  });

  it('does not assign a span to a worker that left after the route was computed', async () => {
    const segments = makeSegments(4);
    const pool = new WorkerPool();
    const first = register(pool, 'a-first');
    const gone = register(pool, 'b-gone');
    const calls: string[] = [];

    const executor: SpanExecutor = {
      execute: async (worker, assignment) => {
        const start = assignment.segments[0].index;
        calls.push(`${worker}:${start}`);
        if (start === 0) {
          // b-gone was routed for segments 2-3 but closes its tab now.
          pool.unregister(gone);
        }
        return spanResult(worker, assignment, segments.length);
      },
    };

    const request = makeRequest(segments.length, 0, 'stale-route');
    const result = await new SpanPipeline(segments, pool, new CheckpointStore(), executor, {
      // No retry budget: the stale route follows progress, so it is free.
      maxRetries: 0,
      retryDelayMs: 0,
    }).run(request);

    expect(result.text).toBe('done');
    expect(calls).toEqual([`${first}:0`, `${first}:2`]);
    expect(request.status).toBe(InferenceStatus.COMPLETED);
  });

  it('keeps going through repeated departures as long as each one follows checkpoint progress', async () => {
    const segments = makeSegments(6);
    const pool = new WorkerPool();
    for (const id of ['w1', 'w2', 'w3', 'w4', 'w5']) register(pool, id);
    const firstTryAt = new Set<number>();
    const failures: number[] = [];

    const executor: SpanExecutor = {
      execute: async (worker, assignment) => {
        const start = assignment.segments[0].index;
        if (start > 0 && !firstTryAt.has(start)) {
          // The first browser to receive each later span disappears.
          firstTryAt.add(start);
          failures.push(start);
          pool.unregister(worker);
          throw new Error('tab closed');
        }
        return spanResult(worker, assignment, segments.length);
      },
    };

    const result = await new SpanPipeline(segments, pool, new CheckpointStore(), executor, {
      maxRetries: 0,
      retryDelayMs: 0,
    }).run(makeRequest(segments.length, 0, 'progress-budget'));

    expect(result.text).toBe('done');
    expect(failures).toEqual([2, 4]);
  });

  it('still gives up after maxRetries consecutive failures without progress', async () => {
    const segments = makeSegments(2);
    const pool = new WorkerPool();
    for (const id of ['w1', 'w2', 'w3', 'w4']) register(pool, id, 8_400);
    let attempts = 0;
    const executor: SpanExecutor = {
      execute: async () => {
        attempts += 1;
        throw new Error('flaky browser');
      },
    };

    await expect(new SpanPipeline(segments, pool, new CheckpointStore(), executor, {
      maxRetries: 1,
      retryDelayMs: 0,
    }).run(makeRequest(segments.length, 0, 'no-progress'))).rejects.toThrow('flaky browser');
    expect(attempts).toBe(2);
  });

  it('waits for a newly joining browser when no route exists and joinWaitMs is set', async () => {
    const segments = makeSegments(2);
    const pool = new WorkerPool();
    const executor: SpanExecutor = {
      execute: async (worker, assignment) => spanResult(worker, assignment, segments.length),
    };

    setTimeout(() => register(pool, 'late-joiner', 8_400), 20);
    const result = await new SpanPipeline(segments, pool, new CheckpointStore(), executor, {
      maxRetries: 0,
      retryDelayMs: 0,
      joinWaitMs: 5_000,
    }).run(makeRequest(segments.length, 0, 'join-wait'));

    expect(result.text).toBe('done');
  });

  it('gives one joining browser to one of two waiting requests and the other waits its turn', async () => {
    const segments = makeSegments(2);
    const pool = new WorkerPool();
    const executor: SpanExecutor = {
      execute: async (worker, assignment) => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return spanResult(worker, assignment, segments.length);
      },
    };
    const pipeline = new SpanPipeline(segments, pool, new CheckpointStore(), executor, {
      maxRetries: 0,
      retryDelayMs: 0,
      joinWaitMs: 5_000,
    });

    setTimeout(() => register(pool, 'joiner', 8_400), 10);
    const results = await Promise.all([
      pipeline.run(makeRequest(segments.length, 0, 'waiter-a')),
      pipeline.run(makeRequest(segments.length, 0, 'waiter-b')),
    ]);

    expect(results.map((result) => result.text)).toEqual(['done', 'done']);
    expect(listenerCount(pool)).toBe(0);
  });

  it('keeps the old fail-fast behaviour when joinWaitMs is not set', async () => {
    const segments = makeSegments(2);
    const pool = new WorkerPool();
    const executor: SpanExecutor = {
      execute: async (worker, assignment) => spanResult(worker, assignment, segments.length),
    };

    setTimeout(() => register(pool, 'too-late', 8_400), 20);
    await expect(new SpanPipeline(segments, pool, new CheckpointStore(), executor, {
      maxRetries: 0,
      retryDelayMs: 0,
    }).run(makeRequest(segments.length, 0, 'no-join-wait'))).rejects.toThrow(/No viable route/);
  });

  it('gives up when nobody joins within joinWaitMs', async () => {
    const segments = makeSegments(2);
    const pool = new WorkerPool();
    const executor: SpanExecutor = {
      execute: async (worker, assignment) => spanResult(worker, assignment, segments.length),
    };

    const started = Date.now();
    await expect(new SpanPipeline(segments, pool, new CheckpointStore(), executor, {
      maxRetries: 0,
      retryDelayMs: 0,
      joinWaitMs: 30,
    }).run(makeRequest(segments.length, 0, 'join-timeout'))).rejects.toThrow(/No viable route/);
    expect(Date.now() - started).toBeGreaterThanOrEqual(25);
    expect(listenerCount(pool)).toBe(0);
  });

  it('keeps the last span failure as the cause of a terminal no-route error', async () => {
    const segments = makeSegments(2);
    const pool = new WorkerPool();
    register(pool, 'only', 8_400);
    const executor: SpanExecutor = {
      execute: async () => {
        throw new Error('webgpu device lost');
      },
    };

    const failure = await new SpanPipeline(segments, pool, new CheckpointStore(), executor, {
      maxRetries: 1,
      retryDelayMs: 0,
    }).run(makeRequest(segments.length, 0, 'cause')).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toMatch(/No viable route/);
    expect(((failure as Error).cause as Error).message).toBe('webgpu device lost');
  });

  it('ignores pool changes that still leave no route while waiting for a join', async () => {
    const segments = makeSegments(2);
    const pool = new WorkerPool();
    const executor: SpanExecutor = {
      execute: async (worker, assignment) => spanResult(worker, assignment, segments.length),
    };

    // A too-small browser joins first; it must not burn the wait.
    setTimeout(() => register(pool, 'tiny', 100), 5);
    setTimeout(() => register(pool, 'big', 8_400), 30);
    const result = await new SpanPipeline(segments, pool, new CheckpointStore(), executor, {
      maxRetries: 0,
      retryDelayMs: 0,
      joinWaitMs: 5_000,
    }).run(makeRequest(segments.length, 0, 'join-filter'));

    expect(result.text).toBe('done');
  });

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648, '10'])(
    'rejects joinWaitMs %s',
    (value) => {
      expect(() => new SpanPipeline(makeSegments(1), new WorkerPool(), new CheckpointStore(), {
        execute: async () => {
          throw new Error('unused');
        },
      }, { joinWaitMs: value as number })).toThrow(/joinWaitMs/);
    },
  );
});

describe('Pipeline churn tolerance', () => {
  it('aborts a segment the moment its worker leaves and retries elsewhere before the timeout', async () => {
    const segments = makeSegments(1);
    const pool = new WorkerPool();
    const leaver = register(pool, 'a-leaver', 8_400);
    const stayer = workerId('b-stayer');
    pool.register({ workerId: stayer, tier: WorkerTier.TIER_3, vramMB: 8_400 });
    const calls: WorkerId[] = [];

    const executor: SegmentExecutor = {
      execute: async (worker, assignment, options) => {
        calls.push(worker);
        if (worker === leaver) {
          queueMicrotask(() => pool.unregister(leaver));
          return untilAborted(options?.signal);
        }
        return {
          requestId: assignment.requestId,
          segmentIndex: assignment.segment.index,
          workerId: worker,
          output: { tokens: [1], text: 'ok' },
          processingTimeMs: 1,
        };
      },
    };

    const started = Date.now();
    const result = await new Pipeline(segments, pool, new CheckpointStore(), executor, {
      maxRetries: 1,
      retryDelayMs: 0,
      segmentTimeoutMs: HOUR_MS,
    }).run(makeRequest(segments.length, 0, 'pipeline-leave'));

    expect(result.text).toBe('ok');
    expect(calls).toEqual([leaver, stayer]);
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

function makeCoordinator(): Coordinator {
  return new Coordinator(
    {
      execute: async () => {
        throw new Error('unused');
      },
    },
    createFixtureModelManifest({ totalSegments: 1 }),
    { allowFixtureManifest: true, totalSegments: 1 },
  );
}

describe('Pipeline reconnect', () => {
  it('keeps a browser that reconnects mid-segment routable and finishes on it', async () => {
    const segments = makeSegments(1);
    const pool = new WorkerPool();
    const only = register(pool, 'only', 8_400);
    let calls = 0;

    const executor: SegmentExecutor = {
      execute: async (worker, assignment, options) => {
        calls += 1;
        if (calls === 1) {
          queueMicrotask(() => register(pool, 'only', 8_400));
          return untilAborted(options?.signal);
        }
        return {
          requestId: assignment.requestId,
          segmentIndex: assignment.segment.index,
          workerId: worker,
          output: { tokens: [1], text: 'ok' },
          processingTimeMs: 1,
        };
      },
    };

    const result = await new Pipeline(segments, pool, new CheckpointStore(), executor, {
      maxRetries: 1,
      retryDelayMs: 0,
      segmentTimeoutMs: HOUR_MS,
    }).run(makeRequest(segments.length, 0, 'pipeline-reconnect'));

    expect(result.text).toBe('ok');
    expect(calls).toBe(2);
    expect(pool.get(only)?.status).toBe(WorkerStatus.IDLE);
  });
});

describe('Coordinator worker:leaving', () => {
  it('drains the worker named by the message', () => {
    const coordinator = makeCoordinator();
    const a = workerId('leaving');
    coordinator.handleWorkerMessage({
      type: 'worker:register',
      payload: { workerId: a, tier: WorkerTier.TIER_3, vramMB: 4_096 },
    });
    expect(coordinator.workerCount).toBe(1);

    const reply = coordinator.handleWorkerMessage({
      type: 'worker:leaving',
      payload: { workerId: a },
    });

    expect(reply).toBeNull();
    expect(coordinator.workerCount).toBe(0);
  });

  it('rejects a malformed leaving message at the boundary', () => {
    const coordinator = makeCoordinator();
    expect(() => coordinator.handleWorkerMessage({
      type: 'worker:leaving',
      payload: { workerId: '' },
    })).toThrow();
  });
});
