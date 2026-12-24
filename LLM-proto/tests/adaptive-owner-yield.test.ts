import { describe, expect, it } from 'vitest';
import {
  AdaptiveChunkDispatcher,
  type WorkerTelemetry,
} from '../src/adaptive-chunk-dispatcher.js';
import { OwnerYieldController } from '../src/owner-yield.js';
import { WorkerTier } from '../src/types.js';
import { makeSegments } from './test-helpers.js';

const baseTelemetry: WorkerTelemetry = {
  uptimeMs: 2 * 60 * 60 * 1000,
  vramFreeMB: 8400,
  gpuBusyRatio: 0.01,
  cpuBusyRatio: 0.01,
  cacheHits: [],
  tokensPerSecond: 18,
  checkpointBytesPerSecond: 8 * 1024 * 1024,
  failureRate: 0,
  heartbeatJitterMs: 25,
};

function dispatcherWith(ownerShareScale: number | undefined): AdaptiveChunkDispatcher {
  const dispatcher = new AdaptiveChunkDispatcher({ segments: makeSegments(4) });
  dispatcher.registerWorker({
    id: 'owner-pc',
    tier: WorkerTier.TIER_2,
    telemetry: { ...baseTelemetry, tokensPerSecond: 25, ownerShareScale },
  });
  dispatcher.registerWorker({
    id: 'spare-pc',
    tier: WorkerTier.TIER_2,
    telemetry: { ...baseTelemetry, tokensPerSecond: 5 },
  });
  return dispatcher;
}

describe('AdaptiveChunkDispatcher ownerShareScale', () => {
  it('treats a missing ownerShareScale as full share (existing telemetry is unchanged)', () => {
    const report = dispatcherWith(undefined).run('owner-missing');
    expect(report.assignments[0]).toMatchObject({ workerId: 'owner-pc', selectedChunkLength: 4 });
    expect(report.skippedWorkers).toEqual([]);
  });

  it('prefers a device whose owner is away over one whose owner is working', () => {
    const report = dispatcherWith(0.5).run('owner-reduced-preference');
    expect(report.assignments[0]).toMatchObject({ workerId: 'spare-pc', selectedChunkLength: 4 });
  });

  it('halves the span of a device whose owner is working when it is still needed', () => {
    const dispatcher = new AdaptiveChunkDispatcher({ segments: makeSegments(4) });
    dispatcher.registerWorker({
      id: 'owner-pc',
      tier: WorkerTier.TIER_2,
      telemetry: { ...baseTelemetry, tokensPerSecond: 25, ownerShareScale: 0.5 },
    });
    dispatcher.registerWorker({
      id: 'small-pc',
      tier: WorkerTier.TIER_2,
      // Fits one segment only, so owner-pc is still the best first pick.
      telemetry: { ...baseTelemetry, vramFreeMB: 2100, tokensPerSecond: 5 },
    });
    const report = dispatcher.run('owner-reduced');
    expect(report.assignments[0]).toMatchObject({
      workerId: 'owner-pc',
      startSegment: 0,
      endSegment: 1,
      selectedChunkLength: 2,
    });
    // Never more than half of its 4-segment capacity, and no rolling chunk:
    // the next segment crosses to the other device at the checkpoint.
    const ownerAssignments = report.assignments.filter((assignment) => assignment.workerId === 'owner-pc');
    expect(ownerAssignments.every((assignment) => assignment.selectedChunkLength <= 2)).toBe(true);
    expect(report.assignments[1].workerId).toBe('small-pc');
  });

  it('gives no segment to a device that yields, and says why', () => {
    const report = dispatcherWith(0).run('owner-yield');
    expect(report.assignments.every((assignment) => assignment.workerId === 'spare-pc')).toBe(true);
    expect(report.skippedWorkers).toEqual([
      {
        workerId: 'owner-pc',
        reason: 'owner-yield',
        loadReadings: { gpuBusyRatio: 0.01, cpuBusyRatio: 0.01 },
      },
    ]);
  });

  it('takes the stricter of the load budget and the owner share', () => {
    const dispatcher = new AdaptiveChunkDispatcher({ segments: makeSegments(4) });
    dispatcher.registerWorker({
      id: 'near-budget-owner-away',
      tier: WorkerTier.TIER_2,
      // 0.024 is within 75-100% of the default 3% budget -> load scale 0.5.
      telemetry: { ...baseTelemetry, gpuBusyRatio: 0.024, ownerShareScale: 1 },
    });
    expect(dispatcher.run('stricter').assignments[0].selectedChunkLength).toBe(2);
  });

  it('applies a heartbeat that reports the owner starting to work', () => {
    const dispatcher = dispatcherWith(1);
    dispatcher.updateHeartbeat('owner-pc' as never, { ...baseTelemetry, tokensPerSecond: 25, ownerShareScale: 0 });
    expect(dispatcher.run('heartbeat').skippedWorkers.map((skip) => skip.reason)).toEqual(['owner-yield']);
  });

  it('works end to end with the OwnerYieldController decision', () => {
    const controller = new OwnerYieldController();
    const decision = controller.observe({ now: 0, presence: 'active', pressure: 'serious' });
    const report = dispatcherWith(decision.shareScale).run('controller');
    expect(report.skippedWorkers.map((skip) => skip.workerId)).toEqual(['owner-pc']);
  });

  it.each([
    ['negative', -0.1],
    ['above one', 1.5],
    ['NaN', Number.NaN],
    ['a string', '0.5'],
  ])('rejects a %s ownerShareScale', (_label, value) => {
    const dispatcher = new AdaptiveChunkDispatcher({ segments: makeSegments(1) });
    expect(() => dispatcher.registerWorker({
      id: 'bad',
      tier: WorkerTier.TIER_2,
      telemetry: { ...baseTelemetry, ownerShareScale: value as number },
    })).toThrow(/ownerShareScale/);
  });

  it('reads an accessor-backed ownerShareScale exactly once (no 1-then-0 swap)', () => {
    let reads = 0;
    const telemetry = { ...baseTelemetry } as WorkerTelemetry;
    Object.defineProperty(telemetry, 'ownerShareScale', {
      enumerable: true,
      get() {
        reads += 1;
        return reads === 1 ? 1 : 0;
      },
    });
    const dispatcher = new AdaptiveChunkDispatcher({ segments: makeSegments(1) });
    dispatcher.registerWorker({ id: 'accessor', tier: WorkerTier.TIER_2, telemetry });
    expect(reads).toBe(1);
    expect(dispatcher.run('accessor').assignments[0].workerId).toBe('accessor');
  });

  it('keeps the last good telemetry when a heartbeat has a bad ownerShareScale', () => {
    const dispatcher = dispatcherWith(0);
    expect(() => dispatcher.updateHeartbeat('owner-pc' as never, {
      ...baseTelemetry,
      ownerShareScale: 2,
    })).toThrow(/ownerShareScale/);
    expect(dispatcher.run('kept').skippedWorkers.map((skip) => skip.reason)).toEqual(['owner-yield']);
  });
});
