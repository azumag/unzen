/**
 * Structured error taxonomy for the Coordinator (issue #103).
 *
 * The issue requires separating worker health from task failure:
 *   - A task-specific failure (invalid input, unsupported language) must NOT
 *     disconnect a healthy worker.
 *   - Worker-health, transport, protocol, identity, and integrity failures ARE
 *     isolatable (the worker or its generation is quarantined).
 *
 * Every surfaced error carries a machine-readable code so the retry policy,
 * the worker-health bookkeeping, and the cancellation handling can switch on
 * the code instead of `instanceof` or message text.
 */

// --- Error codes (discriminated, exhaustive taxonomy) ---

export const ErrorCode = {
  /** The worker disconnected mid-execution. */
  WorkerDisconnected: 'worker-disconnected',
  /** Heartbeats stopped arriving; the worker is presumed gone. */
  HeartbeatTimeout: 'heartbeat-timeout',
  /** Transient transport failure (reconnect may help). */
  TransportTransient: 'transport-transient',
  /** Transient runtime failure (e.g. WebGPU context lost). */
  RuntimeTransient: 'runtime-transient',
  /** The request is not supported by the assigned worker. */
  UnsupportedRequest: 'unsupported-request',
  /** The input payload is invalid. */
  InvalidInput: 'invalid-input',
  /** The context window was exceeded. */
  ContextOverflow: 'context-overflow',
  /** Model weights / runtime preparation failed on the worker. */
  ModelPreparationFailure: 'model-preparation-failure',
  /** The user cancelled the request. Never retried, never triggers fallback. */
  UserCancellation: 'user-cancelled',
  /** The request deadline (or lease) expired. */
  DeadlineExceeded: 'deadline-exceeded',
  /** A single segment/span execution exceeded its per-segment timeout. */
  SegmentTimeout: 'segment-timeout',
  /** The worker violated the wire protocol. */
  ProtocolViolation: 'protocol-violation',
  /** A result/failure did not match the active lease identity. */
  ResultIdentityMismatch: 'result-identity-mismatch',
  /** A checkpoint envelope failed integrity / ownership validation. */
  CheckpointIntegrityMismatch: 'checkpoint-integrity-mismatch',
  /** Tampering or signature/integrity-security failure. */
  IntegritySecurityFailure: 'integrity-security-failure',
  /** A heartbeat/state mutation from an unknown worker. */
  UnknownWorker: 'unknown-worker',
  /** A heartbeat/state mutation from an unknown or revoked generation. */
  StaleGeneration: 'stale-generation',
  /** A lease expired or was reclaimed before the result arrived. */
  LeaseExpired: 'lease-expired',
  /** The request does not exist in the repository. */
  RequestNotFound: 'request-not-found',
  /** A completion was already committed for the request (late duplicate). */
  DuplicateCompletion: 'duplicate-completion',
  /** An illegal state transition was attempted. */
  StateTransitionViolation: 'state-transition-violation',
} as const;

export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

// --- Base error classes ---

/**
 * Base class for all Coordinator-domain errors.
 * Mirrors `core/packages/shared` UnzenError semantics but keeps LLM-proto
 * free of a dependency on the core package.
 */
export class UnzenError extends Error {
  readonly code: ErrorCode;

  constructor(message: string, code: ErrorCode) {
    super(message);
    this.name = 'UnzenError';
    this.code = code;
  }
}

/**
 * User cancellation. Mirrors `core` UnzenCancelledError (issue #106 contract):
 * a cancel must settle the execution with this error and MUST never trigger
 * retry or fallback — the user who pressed "cancel" does not want the work
 * silently continued elsewhere.
 */
export class UnzenCancelledError extends UnzenError {
  constructor(message: string) {
    super(message, ErrorCode.UserCancellation);
    this.name = 'UnzenCancelledError';
  }
}

/** State-transition violation (late update from a terminal state, etc.). */
export class StateTransitionError extends UnzenError {
  constructor(message: string) {
    super(message, ErrorCode.StateTransitionViolation);
    this.name = 'StateTransitionError';
  }
}

/** A single segment/span exceeded its timeout; the work was aborted. */
export class SegmentTimeoutError extends UnzenError {
  constructor(message: string) {
    super(message, ErrorCode.SegmentTimeout);
    this.name = 'SegmentTimeoutError';
  }
}

/**
 * The worker running a segment/span left the pool (tab closed, heartbeat
 * timeout, re-registration on a new connection) before it returned a result.
 * The in-flight execution was aborted as soon as the pool reported the loss,
 * instead of waiting for the segment timeout. Retryable from the last
 * checkpoint; see docs/worker-churn-tolerance.md.
 */
export class WorkerLostError extends UnzenError {
  constructor(message: string) {
    super(message, ErrorCode.WorkerDisconnected);
    this.name = 'WorkerLostError';
  }
}

/** The overall request deadline was exceeded. */
export class DeadlineError extends UnzenError {
  constructor(message: string) {
    super(message, ErrorCode.DeadlineExceeded);
    this.name = 'DeadlineError';
  }
}

// --- Classification helpers ---

/** The taxonomy code is a closed set; this narrows arbitrary strings. */
export function classifyErrorCode(code: string): ErrorCode | undefined {
  for (const candidate of Object.values(ErrorCode)) {
    if (candidate === code) return candidate as ErrorCode;
  }
  return undefined;
}

/** Best-effort extraction of a taxonomy code from any thrown value. */
export function errorCodeOf(error: unknown): ErrorCode | undefined {
  let isUnzenError = false;
  try {
    isUnzenError = error instanceof UnzenError;
  } catch {
    return undefined;
  }
  if (!isUnzenError) return undefined;

  let code: unknown;
  try {
    code = (error as UnzenError).code;
  } catch {
    return undefined;
  }
  return typeof code === 'string' ? classifyErrorCode(code) : undefined;
}

/**
 * Classify an arbitrary thrown value (or an already-aborted signal) into an
 * ErrorCode. AbortError / aborted signals map to UserCancellation so the
 * timeout-vs-cancel distinction is preserved at the Coordinator boundary.
 */
export function classifyError(error: unknown): ErrorCode {
  const code = errorCodeOf(error);
  if (code !== undefined) return code;
  if (isAbortLike(error)) return ErrorCode.UserCancellation;
  return ErrorCode.RuntimeTransient;
}

/** True when the thrown value is an AbortError / aborted signal. */
function isAbortLike(error: unknown): boolean {
  if (typeof error === 'object' && error !== null) {
    try {
      const candidate = error as { name?: unknown };
      if (candidate.name === 'AbortError') return true;
    } catch {
      // Continue to the AbortSignal check. A hostile name accessor must not
      // escape error classification or suppress a genuine signal check.
    }
  }

  let isAbortSignal = false;
  try {
    isAbortSignal = error instanceof AbortSignal;
  } catch {
    return false;
  }
  if (!isAbortSignal) return false;

  try {
    return (error as AbortSignal).aborted === true;
  } catch {
    return false;
  }
}

// --- Policy helpers ---

/** True when the failure is a deliberate user cancellation. */
export function isCancellation(code: ErrorCode): boolean {
  return code === ErrorCode.UserCancellation;
}

/**
 * True when the failure is attributed to the worker and the worker (or its
 * generation) should be isolated from future assignments. Task-level failures
 * (invalid input, unsupported language, context overflow) never harm a healthy
 * worker.
 */
export function isIsolatable(code: ErrorCode): boolean {
  switch (code) {
    case ErrorCode.InvalidInput:
    case ErrorCode.UnsupportedRequest:
    case ErrorCode.ContextOverflow:
    case ErrorCode.UserCancellation:
    case ErrorCode.DeadlineExceeded:
    case ErrorCode.RequestNotFound:
    case ErrorCode.DuplicateCompletion:
    case ErrorCode.StateTransitionViolation:
    case ErrorCode.UnknownWorker:
      return false;
    default:
      return true;
  }
}

export enum RetryPolicy {
  /** Retry the segment, possibly on a different worker. */
  Retryable = 'retryable',
  /** Fail the request; retrying cannot help. */
  NotRetryable = 'not-retryable',
}

/** Retry policy keyed by error code (issue #103 deliverable 8). */
export function retryPolicyFor(code: ErrorCode): RetryPolicy {
  switch (code) {
    case ErrorCode.WorkerDisconnected:
    case ErrorCode.HeartbeatTimeout:
    case ErrorCode.TransportTransient:
    case ErrorCode.RuntimeTransient:
    case ErrorCode.ModelPreparationFailure:
    case ErrorCode.SegmentTimeout:
      return RetryPolicy.Retryable;
    default:
      return RetryPolicy.NotRetryable;
  }
}
