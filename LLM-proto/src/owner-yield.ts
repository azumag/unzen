/**
 * Owner-first participation: shrink or hand off a volunteer device's share of
 * the pipeline while its owner is using the machine.
 *
 * Research basis: "Contention-Aware On-Device LLM Inference" (arXiv
 * 2612.27983, 2026-12-17) throttles an LLM's GPU/KV use when another app
 * contends for the device and kept a game above 95.6% of its FPS with at most
 * 0.5% overhead. Unzen's twist is that the "other app" is the device owner's
 * own work, and that Unzen can move the work to another browser instead of
 * only running slower.
 *
 * Signals (all optional; a browser that lacks one reports 'unknown'):
 * - presence: the Idle Detection API (IdleDetector, Chromium, needs the
 *   'idle-detection' permission) reports userState 'active' | 'idle' and
 *   screenState 'locked'. It is the only web signal for "the owner is at the
 *   keyboard" while the Unzen tab is in the background.
 * - pressure: the Compute Pressure API (PressureObserver, Chromium) reports
 *   'nominal' | 'fair' | 'serious' | 'critical' for the whole machine, so it
 *   captures the owner's other apps without seeing them.
 * - slowdownRatio: Unzen's own segment run time divided by its calm baseline
 *   (run-timing.js already measures steady-state runs). It works in every
 *   browser and is the closest web proxy for GPU contention, which neither
 *   API above measures directly.
 *
 * Policy, deliberately simple and conservative toward the owner:
 * - yield (share 0): critical pressure, our runs at least 2x slower, or the
 *   owner is active while the machine is under serious pressure / our runs
 *   are 1.3x slower. The worker finishes the segment it holds (the checkpoint
 *   is the hand-off point) and takes no new one.
 * - reduced (share 0.5): owner active, serious pressure, or 1.3x slowdown.
 * - full (share 1): otherwise.
 * Backing off is immediate; coming back waits calmMs with no signal at the
 * current level or stricter and returns one level at a time (so yield steps
 * down to reduced while the owner is still typing, once contention is gone).
 * This keeps typing bursts from making the device flap in and out of the
 * pipeline (each re-entry can cost an artifact load).
 *
 * The share scale feeds AdaptiveChunkDispatcher telemetry (ownerShareScale).
 * It is separate from gpuBusyRatio/cpuBusyRatio, which describe Unzen's own
 * load budget on the device, not the owner's activity.
 */

export type OwnerPresence = 'active' | 'idle' | 'locked' | 'unknown';
export type ComputePressure = 'nominal' | 'fair' | 'serious' | 'critical' | 'unknown';
export type OwnerYieldLevel = 'full' | 'reduced' | 'yield';

export interface OwnerActivitySignals {
  readonly presence: OwnerPresence;
  readonly pressure: ComputePressure;
  /**
   * Segment run time / calm baseline, from a run that finished recently.
   * Omit it otherwise: a yielded worker runs no segments, so re-sending the
   * last (slow) value would keep it yielded forever.
   */
  readonly slowdownRatio?: number;
}

export interface OwnerActivitySample extends OwnerActivitySignals {
  /** Monotonic milliseconds (performance.now() in a browser). */
  readonly now: number;
}

export interface OwnerActivityClassification {
  readonly level: OwnerYieldLevel;
  readonly reasons: readonly string[];
}

/**
 * `reasons` are the signals in this sample. While a stricter level is being
 * held during the calm window they can be empty (e.g. level 'yield', reasons []).
 */
export interface OwnerYieldDecision extends OwnerActivityClassification {
  readonly shareScale: 0 | 0.5 | 1;
}

export interface OwnerYieldControllerOptions {
  /** Calm time required before each step back toward full share. */
  readonly calmMs?: number;
}

const PRESENCES: readonly OwnerPresence[] = ['active', 'idle', 'locked', 'unknown'];
const PRESSURES: readonly ComputePressure[] = ['nominal', 'fair', 'serious', 'critical', 'unknown'];
const SEVERITY: Readonly<Record<OwnerYieldLevel, number>> = { full: 0, reduced: 1, yield: 2 };
const LEVELS: readonly OwnerYieldLevel[] = ['full', 'reduced', 'yield'];
const SHARE_SCALE: Readonly<Record<OwnerYieldLevel, 0 | 0.5 | 1>> = { full: 1, reduced: 0.5, yield: 0 };

/** Slowdown at which our own runs show the device is contended. */
const CONTENDED_SLOWDOWN = 1.3;
/** Slowdown at which we are clearly competing with the owner for the GPU. */
const SEVERE_SLOWDOWN = 2;
/** Default calm window: long enough to ride over a pause in typing. */
export const DEFAULT_OWNER_CALM_MS = 30_000;

/** Instantaneous level for one set of signals, with the reasons that drove it. */
export function classifyOwnerActivity(signals: OwnerActivitySignals): OwnerActivityClassification {
  if (!PRESENCES.includes(signals.presence)) {
    throw new Error(`unknown owner presence: ${String(signals.presence)}`);
  }
  if (!PRESSURES.includes(signals.pressure)) {
    throw new Error(`unknown compute pressure: ${String(signals.pressure)}`);
  }
  const slowdown = signals.slowdownRatio;
  if (slowdown !== undefined && (!Number.isFinite(slowdown) || slowdown <= 0)) {
    throw new Error('slowdownRatio must be a finite positive number');
  }

  const reasons: string[] = [];
  const ownerActive = signals.presence === 'active';
  if (ownerActive) reasons.push('owner-active');
  if (signals.pressure === 'serious' || signals.pressure === 'critical') {
    reasons.push(`pressure-${signals.pressure}`);
  }
  const contended = slowdown !== undefined && slowdown >= CONTENDED_SLOWDOWN;
  if (contended) reasons.push('runs-slowed');

  const severe = signals.pressure === 'critical' ||
    (slowdown !== undefined && slowdown >= SEVERE_SLOWDOWN) ||
    (ownerActive && (signals.pressure === 'serious' || contended));
  if (severe) return { level: 'yield', reasons };
  if (reasons.length > 0) return { level: 'reduced', reasons };
  return { level: 'full', reasons };
}

/** Classification plus hysteresis over time. One instance per worker tab. */
export class OwnerYieldController {
  private readonly calmMs: number;
  private level: OwnerYieldLevel = 'full';
  private lastNow?: number;
  /** Last time the signals justified the current level (or a stricter one). */
  private lastPressureAt = 0;

  constructor(options: OwnerYieldControllerOptions = {}) {
    const calmMs = options.calmMs ?? DEFAULT_OWNER_CALM_MS;
    if (!Number.isFinite(calmMs) || calmMs < 0) {
      throw new Error('calmMs must be a finite non-negative number');
    }
    this.calmMs = calmMs;
  }

  observe(sample: OwnerActivitySample): OwnerYieldDecision {
    if (!Number.isFinite(sample.now) || (this.lastNow !== undefined && sample.now < this.lastNow)) {
      throw new Error('owner activity samples must have finite, monotonic timestamps');
    }
    this.lastNow = sample.now;
    const target = classifyOwnerActivity(sample);

    if (SEVERITY[target.level] >= SEVERITY[this.level]) {
      // Back off at once; equal severity just confirms the current level.
      this.level = target.level;
      this.lastPressureAt = sample.now;
    } else if (sample.now - this.lastPressureAt >= this.calmMs) {
      // Calm for a full window: step back one level and start a new window.
      this.level = LEVELS[SEVERITY[this.level] - 1];
      this.lastPressureAt = sample.now;
    }
    return { level: this.level, shareScale: SHARE_SCALE[this.level], reasons: target.reasons };
  }
}
