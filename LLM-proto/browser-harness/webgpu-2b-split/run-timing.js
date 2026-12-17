// Repeated-run timing for ORT WebGPU `session.run()` diagnostics.
//
// Why this exists: the harnesses that call ORT directly (webgpu-2b-split,
// endpoint-*) currently wrap a single
// `performance.now()` pair around the first `session.run()`. That first run
// includes WGSL shader compilation, pipeline creation and buffer allocation,
// so it is not the per-token steady-state cost that matters for #167 (many
// ~200MiB segments, each adding run/dispatch/readback overhead per token).
// Maczan, "WebGPU dispatch overhead" (arXiv 2604.02344, 2026-04) shows how
// naive WebGPU timing misleads (naive single-op benchmarks overstate
// per-dispatch cost ~20x); we take only the methodological lesson. Repeating
// `session.run()` does NOT measure per-dispatch cost; it measures the warm
// per-run cost of one segment. The benchmark shape used is the usual one:
// cold run reported separately, warmup discarded, then N timed runs
// summarised by percentiles. Field names follow the existing WebGPU worker
// telemetry (`sampleCount`, `p50Ms`, `p95Ms`) so D2 can feed it directly.
// It does not prove anything about a real browser:
// numbers it produces are self-reported runtime evidence (level 2) until they
// are captured with environment metadata and verified.

/**
 * Upper bound on total runs (first + warmup + measured). A diagnostic page
 * must not be able to keep a volunteer's GPU busy indefinitely.
 */
export const RUN_TIMING_MAX_RUNS = 1000;

/** Warm-up runs discarded when only `timingRuns` is given (first run is always separate). */
export const DEFAULT_RUN_TIMING_WARMUP_RUNS = 2;

function parseQueryInteger(raw, name) {
  // Number('') is 0 and Number('1e1') is 10; accept only plain decimal digits.
  if (!/^\d+$/.test(raw)) throw new Error(`${name} must be a non-negative integer: ${raw}`);
  return Number(raw);
}

/**
 * Opt-in switch for repeated `session.run()` timing in the split runner.
 * Absent `timingRuns` means off, so default runs keep their single-run
 * behaviour and cost. Invalid values fail at page load, before any model is
 * fetched, matching the other runtime preflights.
 */
export function readRunTimingQuery(params) {
  if (!params || typeof params.get !== 'function') {
    throw new TypeError('run timing query requires URLSearchParams-compatible input');
  }
  const rawRuns = params.get('timingRuns');
  const rawWarmup = params.get('timingWarmup');
  if (rawRuns === null) {
    if (rawWarmup !== null) throw new Error('timingWarmup requires timingRuns');
    return null;
  }
  const measuredRuns = parseQueryInteger(rawRuns, 'timingRuns');
  const warmupRuns = rawWarmup === null
    ? DEFAULT_RUN_TIMING_WARMUP_RUNS
    : parseQueryInteger(rawWarmup, 'timingWarmup');
  if (measuredRuns < 1) throw new Error('timingRuns must be at least 1');
  if (1 + warmupRuns + measuredRuns > RUN_TIMING_MAX_RUNS) {
    throw new Error(`total runs must not exceed ${RUN_TIMING_MAX_RUNS}`);
  }
  return { warmupRuns, measuredRuns };
}

function assertNonNegativeFinite(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error(`${label} must be a non-negative finite number`);
  }
}

/** Nearest-rank percentile on an already sorted, non-empty array. */
function nearestRank(sorted, percentile) {
  const rank = Math.ceil((percentile / 100) * sorted.length);
  return sorted[Math.max(rank, 1) - 1];
}

/**
 * Summarise one cold first run and the warm samples that followed it.
 * `firstToP50Ratio` shows how far a single-shot measurement would have
 * overstated the warm per-run cost; it is null when the warm p50 is 0.
 */
export function summarizeRunTimings(firstRunMs, samples) {
  assertNonNegativeFinite(firstRunMs, 'firstRunMs');
  if (!Array.isArray(samples) || samples.length === 0) {
    throw new Error('samples must be a non-empty array');
  }
  samples.forEach((value, index) => assertNonNegativeFinite(value, `samples[${index}]`));

  // Copy before sorting: the caller keeps its samples in run order.
  const sorted = [...samples].sort((a, b) => a - b);
  const p50Ms = nearestRank(sorted, 50);
  return {
    firstRunMs,
    sampleCount: sorted.length,
    minMs: sorted[0],
    p50Ms,
    p95Ms: nearestRank(sorted, 95),
    maxMs: sorted[sorted.length - 1],
    firstToP50Ratio: p50Ms > 0 ? firstRunMs / p50Ms : null,
  };
}

/**
 * Run `run` once cold, `warmupRuns` more times untimed, then `measuredRuns`
 * timed times. Returns the result of the final run (so callers can still
 * compare logits against a reference) and the timing summary.
 *
 * Failures propagate unchanged: a device loss halfway through must not be
 * reported as a shorter but "successful" measurement.
 *
 * Intermediate results are dropped. That is fine for ORT's default CPU
 * outputs; if a caller switches to `preferredOutputLocation: 'gpu-buffer'`,
 * `run` itself must dispose earlier outputs or GPU memory leaks, and `await
 * run()` then no longer waits for GPU completion, so the timing changes meaning.
 */
export async function measureRepeatedRuns({
  run,
  warmupRuns,
  measuredRuns,
  now = () => performance.now(),
}) {
  if (typeof run !== 'function') throw new TypeError('run must be a function');
  if (typeof now !== 'function') throw new TypeError('now must be a function');
  if (!Number.isSafeInteger(warmupRuns) || warmupRuns < 0) {
    throw new Error('warmupRuns must be a non-negative safe integer');
  }
  if (!Number.isSafeInteger(measuredRuns) || measuredRuns < 1) {
    throw new Error('measuredRuns must be a positive safe integer');
  }
  if (1 + warmupRuns + measuredRuns > RUN_TIMING_MAX_RUNS) {
    throw new Error(`total runs must not exceed ${RUN_TIMING_MAX_RUNS}`);
  }

  const coldStarted = now();
  let lastResult = await run();
  const firstRunMs = now() - coldStarted;

  for (let index = 0; index < warmupRuns; index += 1) {
    lastResult = await run();
  }

  const samples = [];
  for (let index = 0; index < measuredRuns; index += 1) {
    const started = now();
    lastResult = await run();
    samples.push(now() - started);
  }

  return {
    lastResult,
    timing: { warmupRuns, ...summarizeRunTimings(firstRunMs, samples) },
  };
}
