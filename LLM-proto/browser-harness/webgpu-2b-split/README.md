# WebGPU two-browser split harness

Browser query parsing is centralized in `browser-runtime-config.js`. Both `runner-bootstrap.js` and `runner-v3.js` read the same resolved runtime configuration so preflight and execution cannot drift on omitted-query defaults or numeric parsing.

Current shared defaults are:

- worker role: `segment0` (owned by `runtime-validation.js` as `DEFAULT_BROWSER_WORKER_ROLE`);
- run ID: the canonical browser default from `run-id.js`;
- checkpoint wait: the canonical timeout from `checkpoint-wait-config.js`;
- model: `onnx-community/Llama-3.2-1B-Instruct`;
- split root: `/models`;
- KV heads: `8`;
- head size: `64`;
- artifact budget mode: `absolute`.

The browser worker registration contract remains defined in `runtime-validation.js`: explicit roles are limited to `segment0`, `segment1`, and `standby`, and explicit worker IDs retain the Coordinator-compatible syntax. When `worker` is omitted, `runner-v3.js` still generates an ID prefixed with the resolved role.

`browser-runtime-config.js` only resolves query values. Validation remains fail-closed in bootstrap before external runtime loading, with execution-side defenses kept where they already exist. Coordinator trust checks remain authoritative for registration and run evidence.

## Opt-in repeated run timing

By default each segment runs once and `segment0ExecutionMs` / `segment1ExecutionMs` record that single cold run. Opening the page with `?timingRuns=N` (and optionally `&timingWarmup=W`, default `2`) runs the same session once cold, `W` more times untimed and `N` timed times (`run-timing.js`, total capped at 1000). The `*ExecutionMs` fields keep meaning the first run; the result record additionally carries `segment0RunTiming` / `segment1RunTiming` (`firstRunMs` (same value as `*ExecutionMs`), `warmupRuns`, `sampleCount`, `p50Ms`, `p95Ms`, `minMs`, `maxMs`, `firstToP50Ratio`) as unattested supplemental telemetry. Each timed run includes uploading the CPU input tensors and reading outputs back to the CPU, because no `preferredOutputLocation` is set. Segment0 runs `1 + W + N` times before posting its checkpoint, so for large `N` raise segment1's `&checkpointWaitMs=` or press segment1's Execute after segment0 finishes. Invalid values fail in bootstrap before ONNX Runtime is loaded. These are per-run times for one segment; they are not per-dispatch or per-token costs (session creation and checkpoint relay are excluded). See `../../docs/research-2026-12-dispatch-and-coded-privacy.md`.

## Resume evidence contract

Result payloads use an explicit boolean `resumedFromCheckpoint` field. The browser runner emits `false` for the primary `segment1` role and `true` for `standby`. The Coordinator requires an actual JSON boolean, binds it to the authenticated registered worker role before mutating result state, and includes the exact value in the immutable result digest. A primary result claiming resume or a standby result denying resume is rejected as `result-resume-role-mismatch`; missing or coercible values are rejected as malformed result payloads.

This field is evidence metadata only. Synthetic Coordinator coverage does not by itself prove physical worker-loss/resume behavior; that still requires the distinct-browser runtime evidence tracked by issue #167.

## Exact byte evidence

Browser-side evidence totals that are intended to be exact use `exact-byte-sum.js`. The helper accepts only non-negative safe integers and checks `Number.MAX_SAFE_INTEGER - value` before every addition, so an aggregate fails closed before JavaScript integer precision can be lost. `runner-v3.js` uses this contract for both the locally produced segment-0 boundary total and the Coordinator-returned checkpoint boundary total. The endpoint five-way WebGPU diagnostic reuses the same browser helper for its full physical dependency byte total.

## Tensor shape arithmetic

Browser runtime tensor element counts are computed with a shared pre-multiplication safe-integer guard in `runtime-validation.js`. Received checkpoint tensors and logits require positive safe-integer dimensions. Metadata-driven empty KV tensors may explicitly contain zero dimensions, but all other dimensions must still be non-negative safe integers and the product is rejected before it could exceed `Number.MAX_SAFE_INTEGER`. This keeps validation and typed-array allocation from relying on a rounded JavaScript dimension product.
