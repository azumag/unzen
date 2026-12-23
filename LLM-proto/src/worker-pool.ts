/**
 * WorkerPool: manages browser workers with tier-based priority selection.
 *
 * Workers are categorized into 3 tiers (PLAN.md 4.5.4):
 *   Tier 1: 24h devices (signage, kiosks) - highest priority
 *   Tier 2: Long-running (OBS, extensions, Electron)
 *   Tier 3: Normal web visitors - burst capacity
 *
 * Selection prioritizes lower-tier (more stable) workers first.
 * Heartbeat monitoring detects disconnected workers for cleanup.
 *
 * Churn tolerance (docs/worker-churn-tolerance.md): browsers join and leave
 * while requests run. `subscribe()` lets pipelines react to a join or a loss
 * immediately instead of polling or waiting for a segment timeout, and
 * `drain()` is the graceful leave used when a contributor presses stop or the
 * tab is being hidden: no new work, finish the current span, then leave.
 */

import {
  workerId,
  type WorkerId,
  type WorkerInfo,
  WorkerStatus,
  WorkerTier,
} from './types.js';
import type { WorkerRegistration } from './protocol.js';
import { WorkerLostError } from './errors.js';
import { withAbortableTimeout } from './pipeline-utils.js';

function describeRuntimeValue(value: unknown): string {
  if (value === null) return 'null';
  const kind = typeof value;
  if (kind === 'object' || kind === 'function') return 'unknown';
  return String(value);
}

/**
 * A membership change reported by pool methods.
 *
 * - `joined`: a worker registered, or a disconnected worker came back via
 *   heartbeat. It is IDLE; routable unless it is yielding to its owner
 *   (isAssignable). A yield survives a disconnect and heartbeat revival,
 *   because it is the same tab whose owner is still busy.
 * - `available`: a busy worker finished and is IDLE again, or a yielding
 *   worker resumed while idle (setOwnerYield). Not reported while yielding.
 * - `lost`: the worker can no longer deliver in-flight work (unregistered,
 *   marked disconnected, replaced by a re-registration on a new connection,
 *   or removed after a drain finished). Pipelines abort the span it was
 *   running. A worker already DISCONNECTED is not reported lost again.
 *
 * Writes through a live `WorkerInfo` view bypass notifications; only pool
 * methods report changes, which is what the transport/heartbeat layer uses.
 */
export interface WorkerPoolChange {
  readonly kind: 'joined' | 'available' | 'lost';
  readonly workerId: WorkerId;
}

export type WorkerPoolListener = (change: WorkerPoolChange) => void;

/** Outcome of `WorkerPool.drain()`. */
export type DrainOutcome = 'removed' | 'draining' | 'unknown';

export class WorkerPool {
  private readonly workers = new Map<WorkerId, WorkerInfo>();
  private readonly workerViews = new WeakMap<WorkerInfo, WorkerInfo>();
  private readonly listeners = new Set<WorkerPoolListener>();
  /** Busy workers that asked to leave once their current span finishes. */
  private readonly draining = new Set<WorkerId>();
  /**
   * Workers whose owner is using the device (src/owner-yield.ts share 0).
   * They stay registered, keep their cached artifacts and current span, but
   * are not offered new work until they resume. Cleared by re-registration
   * (the new tab reports its own state) and by removal.
   */
  private readonly yielding = new Set<WorkerId>();

  /**
   * Receive membership changes synchronously after each pool mutation.
   * Returns an unsubscribe function. A throwing listener is isolated so one
   * consumer cannot block pool bookkeeping or starve other listeners.
   */
  subscribe(listener: WorkerPoolListener): () => void {
    if (typeof listener !== 'function') {
      throw new TypeError('WorkerPool listener must be a function');
    }
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Graceful leave. An idle (or already disconnected) worker is removed now.
   * A busy worker keeps its current span, receives no new work, and is
   * removed instead of becoming idle when that span ends.
   */
  drain(id: WorkerId): DrainOutcome {
    const stableId = workerId(id);
    const worker = this.workers.get(stableId);
    if (!worker) return 'unknown';
    if (worker.status !== WorkerStatus.BUSY) {
      this.remove(stableId);
      return 'removed';
    }
    this.draining.add(stableId);
    return 'draining';
  }

  /**
   * Owner-first yield: the temporary counterpart of drain(). Returns false
   * for an unknown worker. Resuming an idle worker reports `available`, so a
   * request waiting with joinWaitMs reroutes onto it. Yielding never reports
   * `lost`: the worker can still deliver the span it holds.
   */
  setOwnerYield(id: WorkerId, yielding: boolean): boolean {
    if (typeof yielding !== 'boolean') {
      throw new TypeError('WorkerPool.setOwnerYield yielding must be a boolean');
    }
    const stableId = workerId(id);
    const worker = this.workers.get(stableId);
    if (!worker) return false;
    if (yielding) {
      this.yielding.add(stableId);
    } else if (this.yielding.delete(stableId) && worker.status === WorkerStatus.IDLE) {
      this.emit('available', stableId);
    }
    return true;
  }

  /** True when the worker is idle and may be offered new work now. */
  isAssignable(id: WorkerId): boolean {
    const stableId = workerId(id);
    const worker = this.workers.get(stableId);
    return worker !== undefined && this.isAssignableRecord(worker);
  }

  /** Register a new worker. Returns a guarded live WorkerInfo view. */
  register(registration: WorkerRegistration): WorkerInfo {
    const validated = this.validateRegistration(registration);
    const previous = this.workers.get(validated.workerId);
    // A pending drain or yield belonged to the old connection.
    this.draining.delete(validated.workerId);
    this.yielding.delete(validated.workerId);

    const info: WorkerInfo = {
      id: validated.workerId,
      tier: validated.tier,
      vramMB: validated.vramMB,
      status: WorkerStatus.IDLE,
      lastHeartbeat: Date.now(),
    };
    this.workers.set(validated.workerId, info);
    // Re-registration means a new connection: whatever the old record was
    // running can no longer be delivered. The new record is stored first so
    // abort listeners already observe the pool's final state.
    if (previous !== undefined && previous.status !== WorkerStatus.DISCONNECTED) {
      this.emit('lost', validated.workerId);
    }
    this.emit('joined', validated.workerId);
    return this.viewOf(info);
  }

  /** Remove a worker from the pool. Returns true if the worker existed. */
  unregister(id: WorkerId): boolean {
    return this.remove(workerId(id));
  }

  /** Update heartbeat timestamp. Returns false if worker is unknown. */
  heartbeat(id: WorkerId): boolean {
    const stableId = workerId(id);
    const worker = this.workers.get(stableId);
    if (!worker) return false;
    worker.lastHeartbeat = Date.now();
    // Reconnect if previously marked as disconnected
    if (worker.status === WorkerStatus.DISCONNECTED) {
      worker.status = WorkerStatus.IDLE;
      this.emit('joined', stableId);
    }
    return true;
  }

  /**
   * Find the best available worker that meets VRAM requirements.
   * Selection priority: Tier 1 > Tier 2 > Tier 3, then by VRAM (descending).
   * Returns null if no suitable worker is available.
   */
  getAvailableWorker(requiredVramMB: number): WorkerInfo | null {
    this.assertValidVramRequirement(requiredVramMB);

    let best: WorkerInfo | null = null;

    for (const worker of this.workers.values()) {
      if (!this.isAssignableRecord(worker)) continue;
      if (worker.vramMB < requiredVramMB) continue;

      if (!best) {
        best = worker;
        continue;
      }

      // Prefer lower tier (more stable)
      if (worker.tier < best.tier) {
        best = worker;
      } else if (worker.tier === best.tier && worker.vramMB > best.vramMB) {
        // Same tier: prefer more VRAM
        best = worker;
      }
    }

    return best ? this.viewOf(best) : null;
  }

  /** Mark a worker as busy processing a specific segment. */
  markBusy(id: WorkerId, segmentIndex: number): void {
    this.assertValidSegmentIndex(segmentIndex);
    const stableId = workerId(id);
    const worker = this.workers.get(stableId);
    if (!worker) return;
    worker.status = WorkerStatus.BUSY;
    worker.currentSegment = segmentIndex;
  }

  /** Mark a worker as idle (segment completed or reassigned). */
  markIdle(id: WorkerId): void {
    const stableId = workerId(id);
    const worker = this.workers.get(stableId);
    if (!worker) return;
    if (this.draining.has(stableId)) {
      // The drained worker finished its last span: leave instead of idling.
      this.remove(stableId);
      return;
    }
    worker.status = WorkerStatus.IDLE;
    worker.currentSegment = undefined;
    // A yielding worker is idle but not offered work; setOwnerYield(false)
    // reports `available` when it resumes.
    if (!this.yielding.has(stableId)) this.emit('available', stableId);
  }

  /**
   * Find workers whose heartbeat is older than the given timeout.
   * These should be marked disconnected and their segments reassigned.
   */
  getTimedOutWorkers(timeoutMs: number): WorkerInfo[] {
    this.assertValidHeartbeatTimeout(timeoutMs);

    const now = Date.now();
    const timedOut: WorkerInfo[] = [];
    for (const worker of this.workers.values()) {
      if (worker.status === WorkerStatus.DISCONNECTED) continue;
      if (now - worker.lastHeartbeat > timeoutMs) {
        timedOut.push(this.viewOf(worker));
      }
    }
    return timedOut;
  }

  /** Mark a worker as disconnected (heartbeat timeout). */
  markDisconnected(id: WorkerId): void {
    const stableId = workerId(id);
    const worker = this.workers.get(stableId);
    if (!worker) return;
    if (this.draining.has(stableId)) {
      // It was leaving anyway; do not keep a record a heartbeat could revive.
      this.remove(stableId);
      return;
    }
    if (worker.status === WorkerStatus.DISCONNECTED) return;
    worker.status = WorkerStatus.DISCONNECTED;
    worker.currentSegment = undefined;
    this.emit('lost', stableId);
  }

  /** Get a guarded live worker view by ID. */
  get(id: WorkerId): WorkerInfo | undefined {
    const worker = this.workers.get(workerId(id));
    return worker ? this.viewOf(worker) : undefined;
  }

  /** Number of registered workers. */
  get size(): number {
    return this.workers.size;
  }

  /** Number of idle workers ready for assignment. */
  get idleCount(): number {
    let count = 0;
    for (const worker of this.workers.values()) {
      if (this.isAssignableRecord(worker)) count++;
    }
    return count;
  }

  /** Iterate over guarded live worker views. Used by SpanRouter for routing decisions. */
  *allWorkers(): IterableIterator<WorkerInfo> {
    for (const worker of this.workers.values()) {
      yield this.viewOf(worker);
    }
  }

  private isAssignableRecord(worker: WorkerInfo): boolean {
    return worker.status === WorkerStatus.IDLE && !this.yielding.has(worker.id);
  }

  private remove(stableId: WorkerId): boolean {
    this.draining.delete(stableId);
    this.yielding.delete(stableId);
    const worker = this.workers.get(stableId);
    if (worker === undefined) return false;
    this.workers.delete(stableId);
    // A disconnected worker was already reported lost when it disconnected.
    if (worker.status !== WorkerStatus.DISCONNECTED) this.emit('lost', stableId);
    return true;
  }

  private emit(kind: WorkerPoolChange['kind'], id: WorkerId): void {
    const change: WorkerPoolChange = Object.freeze({ kind, workerId: id });
    // Snapshot so a listener that unsubscribes during dispatch is safe.
    for (const listener of [...this.listeners]) {
      try {
        listener(change);
      } catch {
        // Listener faults are the consumer's problem; pool state is already
        // committed and other consumers must still hear about the change.
      }
    }
  }

  /**
   * Keep routing identity/capability fields behind a runtime fence while
   * retaining validated live-write compatibility for operational fields.
   *
   * The view is cached per stored record so repeated reads preserve object
   * identity. Re-registration installs a fresh stored record and therefore a
   * fresh view; retained views from the old record cannot mutate its replacement.
   */
  private viewOf(worker: WorkerInfo): WorkerInfo {
    const existing = this.workerViews.get(worker);
    if (existing) return existing;

    const view = new Proxy(worker, {
      set(target, property, value): boolean {
        WorkerPool.assertMutableViewProperty(property);
        WorkerPool.assertValidOperationalViewValue(property, value);
        return Reflect.set(target, property, value);
      },
      deleteProperty(target, property): boolean {
        WorkerPool.assertMutableViewProperty(property);
        WorkerPool.assertDeletableOperationalViewProperty(property);
        return Reflect.deleteProperty(target, property);
      },
      defineProperty(target, property, descriptor): boolean {
        WorkerPool.assertMutableViewProperty(property);
        WorkerPool.assertValidOperationalViewDescriptor(property, descriptor);
        return Reflect.defineProperty(target, property, descriptor);
      },
      preventExtensions(): boolean {
        throw new Error('WorkerPool live view must remain extensible');
      },
      setPrototypeOf(): boolean {
        throw new Error('WorkerPool live view prototype is immutable');
      },
    });
    this.workerViews.set(worker, view);
    return view;
  }

  /** Fail closed before a public live view can spoof routing identity/capacity/prototype. */
  private static assertMutableViewProperty(property: PropertyKey): void {
    if (property === '__proto__') {
      throw new Error('WorkerPool live view prototype is immutable');
    }
    if (property !== 'id' && property !== 'tier' && property !== 'vramMB') return;
    throw new Error(`WorkerPool protected field ${String(property)} is immutable`);
  }

  /** Validate operational live writes before they can corrupt routing/liveness state. */
  private static assertValidOperationalViewValue(property: PropertyKey, value: unknown): void {
    if (property === 'status') {
      if (
        value !== WorkerStatus.IDLE &&
        value !== WorkerStatus.BUSY &&
        value !== WorkerStatus.DISCONNECTED
      ) {
        throw new Error('WorkerPool status must be a valid WorkerStatus');
      }
      return;
    }

    if (property === 'lastHeartbeat') {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        throw new Error('WorkerPool lastHeartbeat must be a non-negative finite number');
      }
      return;
    }

    if (property === 'currentSegment') {
      if (
        value !== undefined &&
        (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
      ) {
        throw new Error('WorkerPool currentSegment must be undefined or a non-negative safe integer');
      }
    }
  }

  /** Required liveness/routing fields cannot disappear through a live view. */
  private static assertDeletableOperationalViewProperty(property: PropertyKey): void {
    if (property !== 'status' && property !== 'lastHeartbeat') return;
    throw new Error(`WorkerPool required field ${String(property)} cannot be deleted`);
  }

  /**
   * Prevent descriptor-based validation bypasses or locks on operational state.
   * Existing ordinary data-property attributes may be retained by omitting them.
   */
  private static assertValidOperationalViewDescriptor(
    property: PropertyKey,
    descriptor: PropertyDescriptor,
  ): void {
    if (property !== 'status' && property !== 'lastHeartbeat' && property !== 'currentSegment') {
      return;
    }

    if (descriptor.get !== undefined || descriptor.set !== undefined) {
      throw new Error(`WorkerPool operational field ${String(property)} cannot be an accessor`);
    }
    if (descriptor.writable === false || descriptor.configurable === false) {
      throw new Error(`WorkerPool operational field ${String(property)} must remain mutable`);
    }
    if (descriptor.enumerable === false) {
      throw new Error(`WorkerPool operational field ${String(property)} must remain enumerable`);
    }
    if (Object.prototype.hasOwnProperty.call(descriptor, 'value')) {
      WorkerPool.assertValidOperationalViewValue(property, descriptor.value);
    }
  }

  /**
   * Fail closed at the legacy wire-protocol boundary before a worker can affect
   * routing state. TypeScript types do not protect runtime WebSocket payloads.
   * Capture each declared field once so validation and committed routing state
   * are bound to the same caller-observed values.
   */
  private validateRegistration(registration: WorkerRegistration): WorkerRegistration {
    let isArray = false;
    if (typeof registration === 'object' && registration !== null) {
      try {
        isArray = Array.isArray(registration);
      } catch {
        throw new Error('worker registration must be a non-null object');
      }
    }
    if (
      typeof registration !== 'object' ||
      registration === null ||
      isArray
    ) {
      throw new Error('worker registration must be a non-null object');
    }

    let rawWorkerId: unknown;
    try {
      rawWorkerId = registration.workerId;
    } catch {
      throw new Error('workerId could not be read');
    }
    if (typeof rawWorkerId !== 'string' || rawWorkerId.trim().length === 0) {
      throw new Error('workerId must be a non-empty string');
    }
    const stableWorkerId = workerId(rawWorkerId);

    let tier: unknown;
    try {
      tier = registration.tier;
    } catch {
      throw new Error('worker tier could not be read');
    }
    if (
      tier !== WorkerTier.TIER_1 &&
      tier !== WorkerTier.TIER_2 &&
      tier !== WorkerTier.TIER_3
    ) {
      throw new Error(`worker tier must be 1, 2, or 3; found ${describeRuntimeValue(tier)}`);
    }

    let vramMB: unknown;
    try {
      vramMB = registration.vramMB;
    } catch {
      throw new Error('worker vramMB could not be read');
    }
    if (typeof vramMB !== 'number' || !Number.isFinite(vramMB) || vramMB <= 0) {
      throw new Error(
        `worker vramMB must be a positive finite number; found ${describeRuntimeValue(vramMB)}`,
      );
    }

    return Object.freeze({
      workerId: stableWorkerId,
      tier,
      vramMB,
    });
  }

  /** Fail closed before JavaScript comparison semantics can turn NaN into a routing match. */
  private assertValidVramRequirement(requiredVramMB: number): void {
    if (!Number.isFinite(requiredVramMB) || requiredVramMB <= 0) {
      throw new Error(
        `requiredVramMB must be a positive finite number; found ${describeRuntimeValue(requiredVramMB)}`,
      );
    }
  }

  /** Fail closed before malformed timeout arithmetic can corrupt liveness decisions. */
  private assertValidHeartbeatTimeout(timeoutMs: number): void {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new Error(
        `timeoutMs must be a positive finite number; found ${describeRuntimeValue(timeoutMs)}`,
      );
    }
  }

  /** Keep the busy-state routing cursor within the model's non-negative segment domain. */
  private assertValidSegmentIndex(segmentIndex: number): void {
    if (!Number.isSafeInteger(segmentIndex) || segmentIndex < 0) {
      throw new Error(
        `segmentIndex must be a non-negative safe integer; found ${describeRuntimeValue(segmentIndex)}`,
      );
    }
  }
}

/** Handle returned by `watchWorkerLoss`. */
export interface WorkerLossWatch {
  /** Aborted as soon as the worker is lost (or immediately if it already is). */
  readonly signal: AbortSignal;
  /** True once the watched worker was lost. */
  lost(): boolean;
  /** Stop listening. Always call once the execution settles. */
  dispose(): void;
}

/**
 * Abort signal tied to one worker's membership. Pipelines pass it as the
 * external signal of `withAbortableTimeout`, so a span or segment stops the
 * moment the transport/heartbeat layer reports the worker gone, rather than
 * after the (much longer) execution timeout. A worker that is already absent
 * or disconnected yields an already-aborted signal.
 */
export function watchWorkerLoss(pool: WorkerPool, id: WorkerId): WorkerLossWatch {
  const stableId = workerId(id);
  const controller = new AbortController();
  const current = pool.get(stableId);
  let unsubscribe: () => void = () => {};
  if (current === undefined || current.status === WorkerStatus.DISCONNECTED) {
    controller.abort();
  } else {
    unsubscribe = pool.subscribe((change) => {
      if (change.kind === 'lost' && change.workerId === stableId) {
        unsubscribe();
        controller.abort();
      }
    });
  }
  return {
    signal: controller.signal,
    lost: () => controller.signal.aborted,
    dispose: () => unsubscribe(),
  };
}

/**
 * `withAbortableTimeout` that also stops when the worker leaves the pool.
 *
 * Churn tolerance (docs/worker-churn-tolerance.md): a closed tab or a
 * heartbeat timeout reported to the pool aborts the execution at once instead
 * of after `timeoutMs`, which for a span is spanSize × per-segment timeout.
 * Lampas relies on a 3 s transport idle timeout for the same purpose; here the
 * transport owner calls unregister()/markDisconnected() and the signal
 * follows. The loss is surfaced as a retryable WorkerLostError so it is never
 * confused with caller cancellation (AbortError → UserCancellation).
 */
export function withWorkerLossTimeout<T>(
  pool: WorkerPool,
  workerId: WorkerId,
  factory: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  const loss = watchWorkerLoss(pool, workerId);
  return withAbortableTimeout(factory, timeoutMs, label, loss.signal)
    .catch((error: unknown) => {
      if (loss.lost()) {
        throw new WorkerLostError(`${label}: worker ${workerId} left before returning a result`);
      }
      throw error;
    })
    .finally(() => loss.dispose());
}
