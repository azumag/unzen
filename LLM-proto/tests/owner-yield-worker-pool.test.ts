/**
 * Owner-first yielding on the WorkerPool paths (Pipeline / SpanPipeline).
 *
 * A device whose owner started working stops taking new work but stays
 * registered (its cached artifacts stay useful), finishes the span it holds,
 * and becomes routable again when the owner is done. This is the "comes back"
 * counterpart of drain() from docs/worker-churn-tolerance.md.
 * See docs/research-2026-12-lossless-relay-and-owner-yield.md §3.4.
 */
import { describe, expect, it } from 'vitest';
import { CheckpointStore } from '../src/checkpoint.js';
import { Coordinator } from '../src/coordinator.js';
import { createFixtureModelManifest } from '../src/model-manifest-fixtures.js';
import type { SpanAssignment, SpanResult } from '../src/protocol.js';
import { SpanPipeline, type SpanExecutor } from '../src/span-pipeline.js';
import { workerId, WorkerStatus, WorkerTier, type WorkerId } from '../src/types.js';
import { WorkerPool, type WorkerPoolChange } from '../src/worker-pool.js';
import { makeCheckpoint, makeRequest, makeSegments } from './test-helpers.js';

function register(pool: WorkerPool, id: string, tier = WorkerTier.TIER_2, vramMB = 8_400): WorkerId {
  const stable = workerId(id);
  pool.register({ workerId: stable, tier, vramMB });
  return stable;
}

function spanResult(worker: WorkerId, assignment: SpanAssignment, totalSegments: number): SpanResult {
  const start = assignment.segments[0].index;
  const end = assignment.segments[assignment.segments.length - 1].index;
  const base = { requestId: assignment.requestId, startSegment: start, endSegment: end, workerId: worker, processingTimeMs: 1 };
  return end < totalSegments - 1
    ? { ...base, checkpoint: makeCheckpoint(assignment.requestId, end) }
    : { ...base, output: { tokens: [7], text: 'done' } };
}

describe('WorkerPool.setOwnerYield', () => {
  it('stops offering a yielding idle worker without removing it', () => {
    const pool = new WorkerPool();
    const owner = register(pool, 'owner-pc', WorkerTier.TIER_1);
    const spare = register(pool, 'spare-pc', WorkerTier.TIER_3);

    expect(pool.setOwnerYield(owner, true)).toBe(true);

    expect(pool.isAssignable(owner)).toBe(false);
    expect(pool.getAvailableWorker(1)?.id).toBe(spare);
    expect(pool.get(owner)?.status).toBe(WorkerStatus.IDLE);
    expect(pool.size).toBe(2);
  });

  it('lets a busy worker finish its span, then keeps it out until it resumes', () => {
    const pool = new WorkerPool();
    const owner = register(pool, 'owner-pc');
    const events: WorkerPoolChange[] = [];
    pool.subscribe((change) => events.push(change));

    pool.markBusy(owner, 0);
    pool.setOwnerYield(owner, true);
    pool.markIdle(owner);
    expect(pool.isAssignable(owner)).toBe(false);
    // Not lost (it keeps no request waiting) and not available while yielding.
    expect(events).toEqual([]);

    pool.setOwnerYield(owner, false);
    expect(pool.isAssignable(owner)).toBe(true);
    expect(events).toEqual([{ kind: 'available', workerId: owner }]);
  });

  it('does not report availability on resume while the worker is still busy', () => {
    const pool = new WorkerPool();
    const owner = register(pool, 'owner-pc');
    pool.markBusy(owner, 0);
    pool.setOwnerYield(owner, true);
    const events: WorkerPoolChange[] = [];
    pool.subscribe((change) => events.push(change));

    pool.setOwnerYield(owner, false);
    pool.markIdle(owner);

    expect(events).toEqual([{ kind: 'available', workerId: owner }]);
  });

  it('forgets the yield on re-registration (a new tab sends its own state) and on removal', () => {
    const pool = new WorkerPool();
    const owner = register(pool, 'owner-pc');
    pool.setOwnerYield(owner, true);
    register(pool, 'owner-pc');
    expect(pool.isAssignable(owner)).toBe(true);

    pool.setOwnerYield(owner, true);
    pool.unregister(owner);
    register(pool, 'owner-pc');
    expect(pool.isAssignable(owner)).toBe(true);
  });

  it('returns false for an unknown worker and ignores repeated calls', () => {
    const pool = new WorkerPool();
    expect(pool.setOwnerYield(workerId('ghost'), true)).toBe(false);
    const owner = register(pool, 'owner-pc');
    const events: WorkerPoolChange[] = [];
    pool.subscribe((change) => events.push(change));
    pool.setOwnerYield(owner, false); // already not yielding
    pool.setOwnerYield(owner, true);
    pool.setOwnerYield(owner, true);
    expect(events).toEqual([]);
  });

  it('keeps the yield across a disconnect and heartbeat revival (same tab)', () => {
    const pool = new WorkerPool();
    const owner = register(pool, 'owner-pc');
    pool.setOwnerYield(owner, true);
    const events: WorkerPoolChange[] = [];
    pool.subscribe((change) => events.push(change));

    pool.markDisconnected(owner);
    pool.heartbeat(owner);
    expect(pool.isAssignable(owner)).toBe(false);
    pool.setOwnerYield(owner, false);

    expect(events).toEqual([
      { kind: 'lost', workerId: owner },
      { kind: 'joined', workerId: owner },
      { kind: 'available', workerId: owner },
    ]);
  });

  it('lets drain win over a yield', () => {
    const pool = new WorkerPool();
    const idle = register(pool, 'idle-owner');
    pool.setOwnerYield(idle, true);
    expect(pool.drain(idle)).toBe('removed');

    const busy = register(pool, 'busy-owner');
    pool.markBusy(busy, 0);
    pool.setOwnerYield(busy, true);
    expect(pool.drain(busy)).toBe('draining');
    const events: WorkerPoolChange[] = [];
    pool.subscribe((change) => events.push(change));
    pool.markIdle(busy);
    expect(pool.get(busy)).toBeUndefined();
    expect(events).toEqual([{ kind: 'lost', workerId: busy }]);
  });

  it('reports an unknown worker as not assignable', () => {
    expect(new WorkerPool().isAssignable(workerId('ghost'))).toBe(false);
  });

  it('rejects a non-boolean yielding flag', () => {
    const pool = new WorkerPool();
    const owner = register(pool, 'owner-pc');
    expect(() => pool.setOwnerYield(owner, 'yes' as never)).toThrow(/boolean/);
  });
});

describe('SpanPipeline with a yielding owner', () => {
  it('routes around a yielding device', async () => {
    const segments = makeSegments(2);
    const pool = new WorkerPool();
    const owner = register(pool, 'owner-pc', WorkerTier.TIER_1);
    const spare = register(pool, 'spare-pc', WorkerTier.TIER_3);
    pool.setOwnerYield(owner, true);
    const calls: WorkerId[] = [];
    const executor: SpanExecutor = {
      execute: async (worker, assignment) => {
        calls.push(worker);
        return spanResult(worker, assignment, segments.length);
      },
    };

    const result = await new SpanPipeline(segments, pool, new CheckpointStore(), executor, {
      maxRetries: 0,
      retryDelayMs: 0,
    }).run(makeRequest(segments.length, 0, 'yield-route'));

    expect(result.text).toBe('done');
    expect(calls).toEqual([spare]);
  });

  it('reroutes without blame when a later span\'s device starts yielding before its turn', async () => {
    // Each device fits one segment, so the route is owner-a then owner-b.
    const segments = makeSegments(2);
    const pool = new WorkerPool();
    const first = register(pool, 'a-first', WorkerTier.TIER_1, 2_100);
    const second = register(pool, 'b-second', WorkerTier.TIER_1, 2_100);
    register(pool, 'c-backup', WorkerTier.TIER_3, 2_100);
    const calls: WorkerId[] = [];
    const executor: SpanExecutor = {
      execute: async (worker, assignment) => {
        calls.push(worker);
        // The second device's owner starts working while the first span runs.
        if (worker === first) pool.setOwnerYield(second, true);
        return spanResult(worker, assignment, segments.length);
      },
    };

    const result = await new SpanPipeline(segments, pool, new CheckpointStore(), executor, {
      maxRetries: 0,
      retryDelayMs: 0,
    }).run(makeRequest(segments.length, 0, 'yield-reroute'));

    expect(result.text).toBe('done');
    // The second span is rerouted to whichever free device fits; never the yielding one.
    expect(calls).toHaveLength(2);
    expect(calls[0]).toBe(first);
    expect(calls).not.toContain(second);
    // Yielding is not a failure: the device stays registered and healthy.
    expect(pool.get(second)?.status).toBe(WorkerStatus.IDLE);
  });

  it('wakes a request waiting for a device when a yielding owner resumes', async () => {
    const segments = makeSegments(2);
    const pool = new WorkerPool();
    const owner = register(pool, 'owner-pc');
    pool.setOwnerYield(owner, true);
    const executor: SpanExecutor = {
      execute: async (worker, assignment) => spanResult(worker, assignment, segments.length),
    };

    setTimeout(() => pool.setOwnerYield(owner, false), 20);
    const result = await new SpanPipeline(segments, pool, new CheckpointStore(), executor, {
      maxRetries: 0,
      retryDelayMs: 0,
      joinWaitMs: 5_000,
    }).run(makeRequest(segments.length, 0, 'yield-resume'));

    expect(result.text).toBe('done');
  });
});

describe('Coordinator worker:owner-yield', () => {
  function makeCoordinator(): Coordinator {
    return new Coordinator(
      { execute: async () => { throw new Error('unused'); } },
      createFixtureModelManifest({ totalSegments: 1 }),
      { allowFixtureManifest: true, totalSegments: 1 },
    );
  }

  it('stops and resumes offering the named worker', () => {
    const coordinator = makeCoordinator();
    const owner = workerId('owner-pc');
    coordinator.handleWorkerMessage({
      type: 'worker:register',
      payload: { workerId: owner, tier: WorkerTier.TIER_2, vramMB: 4_096 },
    });

    expect(coordinator.handleWorkerMessage({
      type: 'worker:owner-yield',
      payload: { workerId: owner, yielding: true },
    })).toBeNull();
    expect(coordinator.idleWorkerCount).toBe(0);
    expect(coordinator.workerCount).toBe(1);

    coordinator.handleWorkerMessage({
      type: 'worker:owner-yield',
      payload: { workerId: owner, yielding: false },
    });
    expect(coordinator.idleWorkerCount).toBe(1);
  });

  it.each([
    ['a non-boolean yielding flag', { workerId: 'owner-pc', yielding: 'true' }],
    ['a missing yielding flag', { workerId: 'owner-pc' }],
    ['an empty workerId', { workerId: '', yielding: true }],
  ])('rejects %s at the boundary', (_label, payload) => {
    expect(() => makeCoordinator().handleWorkerMessage({ type: 'worker:owner-yield', payload }))
      .toThrow();
  });
});
