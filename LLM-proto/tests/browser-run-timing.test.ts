import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_RUN_TIMING_WARMUP_RUNS,
  RUN_TIMING_MAX_RUNS,
  measureRepeatedRuns,
  readRunTimingQuery,
  summarizeRunTimings,
} from '../browser-harness/webgpu-2b-split/run-timing.js';
import { RESULT_DIGEST_AUTHORITY } from '../browser-harness/webgpu-2b-split/serve.mjs';

/** Deterministic clock: each call returns the next scripted timestamp. */
function scriptedClock(timestamps: number[]): () => number {
  let index = 0;
  return () => {
    if (index >= timestamps.length) throw new Error('clock exhausted');
    const value = timestamps[index];
    index += 1;
    return value;
  };
}

describe('summarizeRunTimings', () => {
  it('separates the cold first run from warm samples and reports nearest-rank percentiles', () => {
    const summary = summarizeRunTimings(200, [5, 1, 4, 2, 3, 6, 7, 8, 9, 10]);
    expect(summary).toEqual({
      firstRunMs: 200,
      sampleCount: 10,
      minMs: 1,
      p50Ms: 5,
      p95Ms: 10,
      maxMs: 10,
      firstToP50Ratio: 40,
    });
  });

  it('returns a null ratio when the warm median is zero instead of dividing by zero', () => {
    expect(summarizeRunTimings(3, [0, 0, 0]).firstToP50Ratio).toBeNull();
  });

  it('does not reorder the caller-owned sample array', () => {
    const samples = [3, 1, 2];
    summarizeRunTimings(10, samples);
    expect(samples).toEqual([3, 1, 2]);
  });

  it.each([
    ['empty samples', 1, []],
    ['negative sample', 1, [-1]],
    ['NaN sample', 1, [Number.NaN]],
    ['infinite first run', Number.POSITIVE_INFINITY, [1]],
    ['negative first run', -1, [1]],
  ])('fails closed on %s', (_label, firstRunMs, samples) => {
    expect(() => summarizeRunTimings(firstRunMs as number, samples as number[])).toThrow();
  });
});

describe('measureRepeatedRuns', () => {
  it('times the first run separately, discards warmup runs and returns the last result', async () => {
    let calls = 0;
    const run = async () => {
      calls += 1;
      return `result-${calls}`;
    };
    // first run: 0 -> 100 (100ms), warmup is untimed, measured: 100 -> 103, 103 -> 105
    const now = scriptedClock([0, 100, 100, 103, 103, 105]);

    const outcome = await measureRepeatedRuns({ run, warmupRuns: 2, measuredRuns: 2, now });

    expect(calls).toBe(5);
    expect(outcome.lastResult).toBe('result-5');
    expect(outcome.timing.firstRunMs).toBe(100);
    expect(outcome.timing.warmupRuns).toBe(2);
    expect(outcome.timing.sampleCount).toBe(2);
    expect(outcome.timing.minMs).toBe(2);
    expect(outcome.timing.maxMs).toBe(3);
  });

  it('propagates a run failure instead of reporting partial timings', async () => {
    let calls = 0;
    const run = async () => {
      calls += 1;
      if (calls === 2) throw new Error('device lost');
      return calls;
    };
    await expect(
      measureRepeatedRuns({ run, warmupRuns: 0, measuredRuns: 3, now: () => 0 }),
    ).rejects.toThrow('device lost');
  });

  it('rejects a non-function run', async () => {
    await expect(measureRepeatedRuns({ run: 1, warmupRuns: 0, measuredRuns: 1 } as never))
      .rejects.toThrow('run must be a function');
  });

  it.each([
    ['fractional warmup', { warmupRuns: 0.5, measuredRuns: 1 }],
    ['negative warmup', { warmupRuns: -1, measuredRuns: 1 }],
    ['zero measured runs', { warmupRuns: 0, measuredRuns: 0 }],
    ['run budget exceeded', { warmupRuns: RUN_TIMING_MAX_RUNS, measuredRuns: 1 }],
    ['non-function clock', { warmupRuns: 0, measuredRuns: 1, now: 5 }],
  ])('rejects %s before calling run', async (_label, options) => {
    const run = vi.fn(async () => 1);
    await expect(measureRepeatedRuns({ run, ...options } as never)).rejects.toThrow();
    expect(run).not.toHaveBeenCalled();
  });
});

describe('readRunTimingQuery', () => {
  it('keeps repeated timing off unless timingRuns is given, so default runs are unchanged', () => {
    expect(readRunTimingQuery(new URLSearchParams())).toBeNull();
  });

  it('uses the default warmup when only timingRuns is given', () => {
    expect(readRunTimingQuery(new URLSearchParams({ timingRuns: '20' })))
      .toEqual({ warmupRuns: DEFAULT_RUN_TIMING_WARMUP_RUNS, measuredRuns: 20 });
  });

  it('accepts an explicit warmup, including zero', () => {
    expect(readRunTimingQuery(new URLSearchParams({ timingRuns: '5', timingWarmup: '0' })))
      .toEqual({ warmupRuns: 0, measuredRuns: 5 });
  });

  it.each([
    ['zero runs', { timingRuns: '0' }],
    ['fractional runs', { timingRuns: '1.5' }],
    ['non-numeric runs', { timingRuns: 'many' }],
    ['empty runs', { timingRuns: '' }],
    ['negative warmup', { timingRuns: '5', timingWarmup: '-1' }],
    ['warmup without runs', { timingWarmup: '3' }],
    ['budget exceeded', { timingRuns: String(RUN_TIMING_MAX_RUNS), timingWarmup: '0' }],
  ])('fails closed at startup on %s', (_label, query) => {
    expect(() => readRunTimingQuery(new URLSearchParams(query))).toThrow();
  });
});

describe('run timing in the split result record', () => {
  it('classifies both segment timings as unattested supplemental telemetry, outside the digest', () => {
    expect(RESULT_DIGEST_AUTHORITY.supplemental).toContain('segment0RunTiming');
    expect(RESULT_DIGEST_AUTHORITY.supplemental).toContain('segment1RunTiming');
    expect(RESULT_DIGEST_AUTHORITY.digestBound).not.toContain('segment0RunTiming');
    expect(RESULT_DIGEST_AUTHORITY.digestBound).not.toContain('segment1RunTiming');
  });
});
