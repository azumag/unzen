/**
 * Local Coordinator + static server for issue #165 real two-browser split PoC.
 *
 * The server is intentionally simple: browsers never contact each other.
 * Segment 0 uploads the measured boundary tensors to this Coordinator, and
 * segment 1 (or a standby segment-1 browser) retrieves them from here.
 *
 * For the real P0, the Coordinator also issues an HttpOnly probe cookie per
 * browser cookie jar. Tabs in the same Chrome profile share that cookie while
 * distinct profiles use distinct cookie jars. Checkpoint/result writes must
 * return the cookie issued for the registered worker generation, and final
 * profile-isolation evidence is bound to the identities that actually wrote
 * the run rather than to mutable worker IDs alone.
 *
 * A run ID is an immutable execution namespace. The first accepted checkpoint
 * binds the model manifest, token input, source worker generation and boundary
 * tensors to a Coordinator-issued checkpoint ID/digest. Results must name that
 * exact checkpoint; conflicting checkpoint/result writes are rejected rather
 * than replacing previously captured evidence.
 */
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveWebgpuDiagnosticPort } from './server-port.mjs';
import { isPathWithinRoot } from './server-safe-path.mjs';

const ROOT = fileURLToPath(new URL('.', import.meta.url));
const DEFAULT_PORT = 8791;
const MODELS_DIR = process.env.MODELS_DIR ? resolve(process.env.MODELS_DIR) : undefined;
const MAX_JSON_BYTES = 16 * 1024 * 1024;
const FATAL_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const PROFILE_PROBE_COOKIE = 'unzen_profile_probe';
const SHA256_HEX = /^[a-f0-9]{64}$/;
const TENSOR_TYPE_BYTES = Object.freeze({
  float64: 8,
  float32: 4,
  float16: 2,
  int64: 8,
  int32: 4,
  int16: 2,
  int8: 1,
  uint64: 8,
  uint32: 4,
  uint16: 2,
  uint8: 1,
  bool: 1,
});
const CANONICAL_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.onnx': 'application/octet-stream',
  '.bin': 'application/octet-stream',
  '.data': 'application/octet-stream',
  '.wasm': 'application/wasm',
};

export function createCoordinatorState() {
  return {
    workers: new Map(),
    checkpoints: new Map(),
    results: new Map(),
  };
}

function json(res, status, value) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(value));
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_JSON_BYTES) {
      throw new Error(`request body exceeds ${MAX_JSON_BYTES} bytes`);
    }
    chunks.push(chunk);
  }
  let text;
  try {
    text = FATAL_UTF8_DECODER.decode(Buffer.concat(chunks));
  } catch {
    throw new Error('request body is not valid UTF-8');
  }
  return text ? JSON.parse(text) : {};
}

function safeRunId(raw) {
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(raw)) throw new Error('invalid run id');
  return raw;
}

function safeWorkerId(raw) {
  if (typeof raw !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(raw)) {
    throw new Error('invalid worker id');
  }
  return raw;
}

function sha256Json(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function sameNumberArray(left, right) {
  return Array.isArray(left)
    && Array.isArray(right)
    && left.length === right.length
    && left.every((value, index) => value === right[index]);
}

function isFiniteNonNegativeNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function decodedBase64ByteLength(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length % 4 !== 0) return undefined;
  if (!CANONICAL_BASE64.test(value)) return undefined;
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  return (value.length / 4) * 3 - padding;
}

function validateBoundaryTensors(tensors) {
  if (!Array.isArray(tensors) || tensors.length !== 2) {
    return { ok: false, status: 400, error: 'exactly-two-boundary-tensors-required' };
  }
  const names = new Set();
  let tensorBytes = 0;
  for (const [index, tensor] of tensors.entries()) {
    if (!tensor || typeof tensor !== 'object' || Array.isArray(tensor)) {
      return { ok: false, status: 400, error: 'invalid-boundary-tensor', index, reason: 'tensor-object-required' };
    }
    if (typeof tensor.name !== 'string' || tensor.name.length === 0 || tensor.name.length > 1024) {
      return { ok: false, status: 400, error: 'invalid-boundary-tensor', index, reason: 'invalid-name' };
    }
    if (names.has(tensor.name)) {
      return { ok: false, status: 400, error: 'invalid-boundary-tensor', index, reason: 'duplicate-name', name: tensor.name };
    }
    names.add(tensor.name);
    const elementBytes = TENSOR_TYPE_BYTES[tensor.type];
    if (!elementBytes) {
      return { ok: false, status: 400, error: 'invalid-boundary-tensor', index, reason: 'unsupported-type', type: tensor.type };
    }
    if (!Array.isArray(tensor.dims) || tensor.dims.length === 0 || tensor.dims.length > 8) {
      return { ok: false, status: 400, error: 'invalid-boundary-tensor', index, reason: 'invalid-dims' };
    }
    let elementCount = 1;
    for (const dimension of tensor.dims) {
      if (!Number.isSafeInteger(dimension) || dimension <= 0) {
        return { ok: false, status: 400, error: 'invalid-boundary-tensor', index, reason: 'invalid-dimension' };
      }
      if (elementCount > Math.floor(Number.MAX_SAFE_INTEGER / dimension)) {
        return { ok: false, status: 400, error: 'invalid-boundary-tensor', index, reason: 'tensor-size-overflow' };
      }
      elementCount *= dimension;
    }
    if (elementCount > Math.floor(Number.MAX_SAFE_INTEGER / elementBytes)) {
      return { ok: false, status: 400, error: 'invalid-boundary-tensor', index, reason: 'tensor-size-overflow' };
    }
    const expectedBytes = elementCount * elementBytes;
    if (!Number.isSafeInteger(tensor.bytes) || tensor.bytes !== expectedBytes) {
      return {
        ok: false,
        status: 400,
        error: 'invalid-boundary-tensor',
        index,
        reason: 'declared-byte-length-mismatch',
        declaredBytes: tensor.bytes,
        expectedBytes,
      };
    }
    const decodedBytes = decodedBase64ByteLength(tensor.base64);
    if (decodedBytes === undefined) {
      return { ok: false, status: 400, error: 'invalid-boundary-tensor', index, reason: 'invalid-base64' };
    }
    if (decodedBytes !== expectedBytes) {
      return {
        ok: false,
        status: 400,
        error: 'invalid-boundary-tensor',
        index,
        reason: 'encoded-byte-length-mismatch',
        decodedBytes,
        expectedBytes,
      };
    }
    tensorBytes += expectedBytes;
  }
  return { ok: true, tensorBytes };
}

function validateCheckpointBinding(body) {
  if (typeof body.manifestDigest !== 'string' || !SHA256_HEX.test(body.manifestDigest)) {
    return { ok: false, status: 400, error: 'invalid-checkpoint-binding', reason: 'manifest-digest-required' };
  }
  if (!Array.isArray(body.inputTokenIds) || body.inputTokenIds.length === 0
    || !body.inputTokenIds.every((tokenId) => Number.isSafeInteger(tokenId) && tokenId >= 0)) {
    return { ok: false, status: 400, error: 'invalid-checkpoint-binding', reason: 'invalid-input-token-ids' };
  }
  if (!isFiniteNonNegativeNumber(body.segmentExecutionMs)) {
    return { ok: false, status: 400, error: 'invalid-checkpoint-binding', reason: 'invalid-segment-execution-ms' };
  }
  return { ok: true };
}

function checkpointDigestFor(body, sourceWorkerIdentity) {
  return sha256Json({
    manifestDigest: body.manifestDigest,
    inputTokenIds: body.inputTokenIds,
    segmentExecutionMs: body.segmentExecutionMs,
    sourceWorkerIdentity: {
      workerId: sourceWorkerIdentity.workerId,
      role: sourceWorkerIdentity.role,
      generation: sourceWorkerIdentity.generation,
      profileProbeHash: sourceWorkerIdentity.profileProbeHash,
    },
    tensors: body.tensors.map((tensor) => ({
      name: tensor.name,
      type: tensor.type,
      dims: tensor.dims,
      bytes: tensor.bytes,
      base64: tensor.base64,
    })),
  });
}

function validateResultPayload(body) {
  if (body.status !== 'pass') {
    return { ok: false, status: 400, error: 'invalid-result-payload', reason: 'status-must-be-pass' };
  }
  if (body.relayOwner !== 'coordinator' || body.directWorkerNetworking !== false) {
    return { ok: false, status: 400, error: 'invalid-result-payload', reason: 'relay-semantics-mismatch' };
  }
  if (!Array.isArray(body.logitsShape) || body.logitsShape.length !== 3) {
    return { ok: false, status: 400, error: 'invalid-result-payload', reason: 'invalid-logits-shape' };
  }
  if (!body.logitsShape.every((dimension) => Number.isSafeInteger(dimension) && dimension > 0) || body.logitsShape[0] !== 1) {
    return { ok: false, status: 400, error: 'invalid-result-payload', reason: 'invalid-logits-shape' };
  }
  const vocabSize = body.logitsShape[2];
  if (!Number.isSafeInteger(body.top1TokenId) || body.top1TokenId < 0 || body.top1TokenId >= vocabSize) {
    return { ok: false, status: 400, error: 'invalid-result-payload', reason: 'top1-token-out-of-range' };
  }
  if (typeof body.top1Logit !== 'number' || !Number.isFinite(body.top1Logit)) {
    return { ok: false, status: 400, error: 'invalid-result-payload', reason: 'top1-logit-must-be-finite' };
  }
  if (body.tokenText != null && typeof body.tokenText !== 'string') {
    return { ok: false, status: 400, error: 'invalid-result-payload', reason: 'token-text-must-be-string-or-null' };
  }
  if (!Array.isArray(body.inputTokenIds) || body.inputTokenIds.length === 0
    || !body.inputTokenIds.every((tokenId) => Number.isSafeInteger(tokenId) && tokenId >= 0)) {
    return { ok: false, status: 400, error: 'invalid-result-payload', reason: 'invalid-input-token-ids' };
  }
  if (!Number.isSafeInteger(body.boundaryBytes) || body.boundaryBytes <= 0) {
    return { ok: false, status: 400, error: 'invalid-result-payload', reason: 'invalid-boundary-bytes' };
  }
  if (!isFiniteNonNegativeNumber(body.segment0ExecutionMs)) {
    return { ok: false, status: 400, error: 'invalid-result-payload', reason: 'invalid-segment0-execution-ms' };
  }
  if (!isFiniteNonNegativeNumber(body.segment1ExecutionMs)) {
    return { ok: false, status: 400, error: 'invalid-result-payload', reason: 'invalid-segment1-execution-ms' };
  }
  if (typeof body.resumedFromCheckpoint !== 'boolean') {
    return { ok: false, status: 400, error: 'invalid-result-payload', reason: 'resumed-from-checkpoint-boolean-required' };
  }
  return { ok: true };
}

function validateResultBinding(body, checkpoint) {
  if (!checkpoint) {
    return { ok: false, status: 409, error: 'checkpoint-not-ready-for-result' };
  }
  if (body.manifestDigest !== checkpoint.manifestDigest) {
    return { ok: false, status: 409, error: 'result-manifest-mismatch' };
  }
  if (body.checkpointId !== checkpoint.checkpointId) {
    return {
      ok: false,
      status: 409,
      error: 'result-checkpoint-id-mismatch',
      expectedCheckpointId: checkpoint.checkpointId,
    };
  }
  if (body.checkpointDigest !== checkpoint.checkpointDigest) {
    return {
      ok: false,
      status: 409,
      error: 'result-checkpoint-digest-mismatch',
      expectedCheckpointDigest: checkpoint.checkpointDigest,
    };
  }
  if (body.checkpointSourceWorkerGeneration !== checkpoint.sourceWorkerIdentity?.generation) {
    return {
      ok: false,
      status: 409,
      error: 'result-checkpoint-generation-mismatch',
      expectedSourceWorkerGeneration: checkpoint.sourceWorkerIdentity?.generation,
    };
  }
  if (!sameNumberArray(body.inputTokenIds, checkpoint.inputTokenIds)) {
    return { ok: false, status: 409, error: 'result-input-token-mismatch' };
  }
  if (body.boundaryBytes !== checkpoint.tensorBytes) {
    return {
      ok: false,
      status: 409,
      error: 'result-boundary-byte-mismatch',
      expectedBoundaryBytes: checkpoint.tensorBytes,
    };
  }
  if (body.segment0ExecutionMs !== checkpoint.segmentExecutionMs) {
    return {
      ok: false,
      status: 409,
      error: 'result-segment0-execution-ms-mismatch',
      expectedSegment0ExecutionMs: checkpoint.segmentExecutionMs,
    };
  }
  return { ok: true };
}

function validateResumeEvidenceBinding(body, segment1WorkerIdentity) {
  const expectedResumedFromCheckpoint = segment1WorkerIdentity.role === 'standby';
  if (body.resumedFromCheckpoint !== expectedResumedFromCheckpoint) {
    return {
      ok: false,
      status: 409,
      error: 'result-resume-role-mismatch',
      role: segment1WorkerIdentity.role,
      expectedResumedFromCheckpoint,
    };
  }
  return { ok: true };
}

// Digest authority for stored result records (unzen#1630). `resultDigest`
// attests only the immutable core run result projected below; it is never a
// digest of the whole stored JSON record. Field classes:
//   digestBound       - hashed into resultDigestFor(); a retry that changes one
//                       of these is a new result identity and returns 409.
//   coordinatorDerived - written by the Coordinator, never trusted from the
//                       client payload as-is. Overlaps digestBound where the
//                       canonical identity itself is digested.
//   supplemental      - client-reported telemetry retained verbatim in the
//                       stored record but explicitly unattested. A retry that
//                       differs only here stays idempotent and the first
//                       stored record is not replaced.
//   validatedGate     - fixed-value mandatory gate. A differing value is
//                       rejected before result state exists, so digest binding
//                       would add nothing.
// EVIDENCE-CONTRACT.md documents the same classes; the authority test asserts
// the two stay in sync so evidence consumers can check the digest scope
// instead of assuming it covers the full record.
export const RESULT_DIGEST_AUTHORITY = Object.freeze({
  digestBound: Object.freeze([
    'checkpointId',
    'checkpointDigest',
    'checkpointSourceWorkerGeneration',
    'manifestDigest',
    'segment0WorkerId',
    'segment1WorkerIdentity',
    'inputTokenIds',
    'boundaryBytes',
    'segment0ExecutionMs',
    'segment1ExecutionMs',
    'top1TokenId',
    'top1Logit',
    'logitsShape',
    'tokenText',
    'resumedFromCheckpoint',
  ]),
  coordinatorDerived: Object.freeze([
    'runId',
    'resultDigest',
    'segment0WorkerId',
    'segment1Role',
    'segment1WorkerIdentity',
    'profileIsolationConfirmed',
    'profileIsolationEvidence',
    'storedAt',
  ]),
  supplemental: Object.freeze([
    'schemaVersion',
    'kind',
    'segment1WorkerId',
    'artifactCache',
    'adapter',
    'logitsFinite',
    'logitsElementCount',
    'artifactLayout',
    'segmentExternalData',
    'segment0RunTiming',
    'segment1RunTiming',
  ]),
  validatedGate: Object.freeze([
    'status',
    'relayOwner',
    'directWorkerNetworking',
  ]),
});

// Exported so evidence consumers and tests can assert the documented digest
// scope against the projection actually hashed, rather than re-deriving it.
export function resultDigestInputFor(body, checkpoint, segment1WorkerIdentity) {
  return {
    checkpointId: body.checkpointId,
    checkpointDigest: body.checkpointDigest,
    checkpointSourceWorkerGeneration: body.checkpointSourceWorkerGeneration,
    manifestDigest: body.manifestDigest,
    segment0WorkerId: checkpoint.sourceWorkerIdentity.workerId,
    segment1WorkerIdentity: {
      workerId: segment1WorkerIdentity.workerId,
      role: segment1WorkerIdentity.role,
      generation: segment1WorkerIdentity.generation,
      profileProbeHash: segment1WorkerIdentity.profileProbeHash,
    },
    inputTokenIds: body.inputTokenIds,
    boundaryBytes: body.boundaryBytes,
    segment0ExecutionMs: body.segment0ExecutionMs,
    segment1ExecutionMs: body.segment1ExecutionMs,
    top1TokenId: body.top1TokenId,
    top1Logit: body.top1Logit,
    logitsShape: body.logitsShape,
    tokenText: body.tokenText ?? null,
    resumedFromCheckpoint: body.resumedFromCheckpoint,
  };
}

function resultDigestFor(body, checkpoint, segment1WorkerIdentity) {
  return sha256Json(resultDigestInputFor(body, checkpoint, segment1WorkerIdentity));
}

function parseCookies(raw) {
  const cookies = new Map();
  for (const item of String(raw ?? '').split(';')) {
    const separator = item.indexOf('=');
    if (separator <= 0) continue;
    const key = item.slice(0, separator).trim();
    const value = item.slice(separator + 1).trim();
    if (key) cookies.set(key, value);
  }
  return cookies;
}

function hashProfileProbeToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

function profileProbeForRequest(req, res) {
  const cookies = parseCookies(req.headers.cookie);
  let token = cookies.get(PROFILE_PROBE_COOKIE);
  let newlyIssued = false;
  if (!token) {
    token = randomUUID();
    newlyIssued = true;
    // HttpOnly is intentional: browser code does not get to manufacture the
    // proof value. SameSite=Strict keeps this localhost-only diagnostic probe
    // out of cross-site requests.
    res.setHeader(
      'Set-Cookie',
      `${PROFILE_PROBE_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict`,
    );
  }
  return { hash: hashProfileProbeToken(token), newlyIssued };
}

function profileProbeHashFromRequest(req) {
  const token = parseCookies(req.headers.cookie).get(PROFILE_PROBE_COOKIE);
  return token ? hashProfileProbeToken(token) : undefined;
}

function workerIdentityForRequest(state, req, workerId, allowedRoles) {
  const worker = state.workers.get(workerId);
  if (!worker) {
    return { ok: false, status: 409, error: 'worker-must-register-first', workerId };
  }
  if (!allowedRoles.includes(worker.role)) {
    return {
      ok: false,
      status: 409,
      error: 'worker-role-mismatch',
      workerId,
      role: worker.role,
      expectedRoles: allowedRoles,
    };
  }
  const requestProbeHash = profileProbeHashFromRequest(req);
  if (!requestProbeHash) {
    return { ok: false, status: 409, error: 'profile-probe-cookie-required', workerId };
  }
  if (requestProbeHash !== worker.profileProbeHash) {
    return {
      ok: false,
      status: 409,
      error: 'profile-probe-cookie-mismatch',
      workerId,
      generation: worker.generation,
    };
  }
  worker.profileProbeConfirmed = true;
  return {
    ok: true,
    identity: {
      workerId: worker.workerId,
      role: worker.role,
      generation: worker.generation,
      profileProbeHash: worker.profileProbeHash,
    },
  };
}

async function statSafe(path) {
  try {
    return await stat(path);
  } catch {
    return undefined;
  }
}

async function serveFile(
  urlPath,
  res,
  {
    headOnly = false,
    modelsDir = MODELS_DIR,
    readFileFn = readFile,
  } = {},
) {
  let base = ROOT;
  let pathname = urlPath;
  if (pathname === '/') pathname = '/index.html';
  const isModelArtifactRequest = pathname.startsWith('/models/');
  if (isModelArtifactRequest) {
    if (!modelsDir) {
      res.writeHead(404).end('MODELS_DIR is not configured');
      return;
    }
    base = resolve(modelsDir);
    pathname = pathname.slice('/models/'.length);
  }

  const target = normalize(join(base, pathname));
  const resolvedBase = resolve(base);
  const resolvedTarget = resolve(target);
  if (!isPathWithinRoot(resolvedBase, resolvedTarget)) {
    res.writeHead(403).end('forbidden');
    return;
  }

  let file = resolvedTarget;
  let fileInfo = await statSafe(file);
  if (fileInfo?.isDirectory()) {
    file = join(file, 'index.html');
    fileInfo = await statSafe(file);
  }
  if (!fileInfo?.isFile()) {
    res.writeHead(404).end('not found');
    return;
  }

  const headers = {
    'Content-Type': MIME[extname(file)] ?? 'application/octet-stream',
    'Cache-Control': isModelArtifactRequest ? 'public, max-age=3600' : 'no-store',
  };
  if (headOnly) {
    res.writeHead(200, headers);
    res.end();
    return;
  }

  let body;
  try {
    body = await readFileFn(file);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
      res.writeHead(404).end('not found');
      return;
    }
    throw error;
  }
  res.writeHead(200, headers);
  res.end(body);
}

function resolveProfileIsolation(state, runId, resultBody, segment1Identity) {
  const checkpoint = state.checkpoints.get(runId);
  if (!checkpoint) {
    return { ok: false, status: 409, error: 'checkpoint-not-ready-for-profile-isolation' };
  }
  const sourceIdentity = checkpoint.sourceWorkerIdentity;
  if (!sourceIdentity) {
    return { ok: false, status: 409, error: 'checkpoint-source-identity-missing' };
  }
  if (sourceIdentity.profileProbeHash === segment1Identity.profileProbeHash) {
    return {
      ok: false,
      status: 409,
      error: 'profile-isolation-not-proven',
      reason: 'segment0 and segment1 writes used the same Coordinator-issued browser profile probe',
      sourceWorkerId: sourceIdentity.workerId,
      segment1WorkerId: segment1Identity.workerId,
    };
  }
  const reportedSourceWorkerId = resultBody.segment0WorkerId ?? sourceIdentity.workerId;
  if (reportedSourceWorkerId !== sourceIdentity.workerId) {
    return {
      ok: false,
      status: 409,
      error: 'result-source-worker-mismatch',
      sourceWorkerId: sourceIdentity.workerId,
      reportedSourceWorkerId,
    };
  }
  return {
    ok: true,
    evidence: {
      method: 'coordinator-issued-http-only-cookie',
      confirmed: true,
      sourceWorkerId: sourceIdentity.workerId,
      sourceWorkerGeneration: sourceIdentity.generation,
      segment1WorkerId: segment1Identity.workerId,
      segment1WorkerGeneration: segment1Identity.generation,
      sourceProfileProbeHash: sourceIdentity.profileProbeHash,
      segment1ProfileProbeHash: segment1Identity.profileProbeHash,
    },
  };
}

export function createSplitHarnessServer({
  state = createCoordinatorState(),
  modelsDir = MODELS_DIR,
  readFileFn = readFile,
} = {}) {
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
      if (req.method === 'GET' && url.pathname === '/api/health') {
        json(res, 200, {
          ok: true,
          workers: state.workers.size,
          checkpoints: state.checkpoints.size,
          results: state.results.size,
          directWorkerNetworking: false,
          browserProfileIsolationEnforced: true,
          immutableRunBindings: true,
        });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/workers/register') {
        const body = await readJson(req);
        const workerId = safeWorkerId(body.workerId);
        const role = body.role;
        if (typeof role !== 'string' || !['segment0', 'segment1', 'standby'].includes(role)) {
          json(res, 400, { ok: false, error: 'invalid worker role' });
          return;
        }
        const profileProbe = profileProbeForRequest(req, res);
        const previous = state.workers.get(workerId);
        const generation = Number(previous?.generation ?? 0) + 1;
        state.workers.set(workerId, {
          workerId,
          role,
          generation,
          registeredAt: Date.now(),
          adapter: body.adapter ?? null,
          profileProbeHash: profileProbe.hash,
          profileProbeConfirmed: !profileProbe.newlyIssued,
        });
        json(res, 201, {
          ok: true,
          workerId,
          role,
          generation,
          profileProbeAssigned: profileProbe.newlyIssued,
          profileProbeConfirmed: !profileProbe.newlyIssued,
          profileProbeHash: profileProbe.hash,
        });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/workers') {
        json(res, 200, { workers: [...state.workers.values()] });
        return;
      }

      const checkpointMatch = url.pathname.match(/^\/api\/runs\/([^/]+)\/checkpoint$/);
      if (checkpointMatch) {
        const runId = safeRunId(checkpointMatch[1]);
        if (req.method === 'POST') {
          const body = await readJson(req);
          const validatedTensors = validateBoundaryTensors(body.tensors);
          if (!validatedTensors.ok) {
            json(res, validatedTensors.status, validatedTensors);
            return;
          }
          const validatedBinding = validateCheckpointBinding(body);
          if (!validatedBinding.ok) {
            json(res, validatedBinding.status, validatedBinding);
            return;
          }
          const sourceWorkerId = safeWorkerId(body.sourceWorkerId);
          const sourceIdentity = workerIdentityForRequest(state, req, sourceWorkerId, ['segment0']);
          if (!sourceIdentity.ok) {
            json(res, sourceIdentity.status, sourceIdentity);
            return;
          }
          const checkpointDigest = checkpointDigestFor(body, sourceIdentity.identity);
          const existing = state.checkpoints.get(runId);
          if (existing) {
            if (existing.checkpointDigest === checkpointDigest) {
              json(res, 200, {
                ok: true,
                idempotent: true,
                runId,
                relayOwner: 'coordinator',
                checkpointId: existing.checkpointId,
                checkpointDigest: existing.checkpointDigest,
                manifestDigest: existing.manifestDigest,
                sourceWorkerGeneration: existing.sourceWorkerIdentity.generation,
                profileProbeConfirmed: true,
                tensorBytes: existing.tensorBytes,
              });
              return;
            }
            json(res, 409, {
              ok: false,
              error: 'run-checkpoint-conflict',
              reason: state.results.has(runId) ? 'completed-run-is-immutable' : 'run-already-bound-to-different-checkpoint',
              runId,
              existingCheckpointId: existing.checkpointId,
              existingCheckpointDigest: existing.checkpointDigest,
            });
            return;
          }
          const checkpointId = `checkpoint-${randomUUID()}`;
          const record = {
            ...body,
            sourceWorkerId,
            sourceWorkerIdentity: sourceIdentity.identity,
            runId,
            checkpointId,
            checkpointDigest,
            tensorBytes: validatedTensors.tensorBytes,
            relayOwner: 'coordinator',
            directWorkerNetworking: false,
            storedAt: Date.now(),
          };
          state.checkpoints.set(runId, record);
          json(res, 201, {
            ok: true,
            idempotent: false,
            runId,
            relayOwner: 'coordinator',
            checkpointId,
            checkpointDigest,
            manifestDigest: body.manifestDigest,
            sourceWorkerGeneration: sourceIdentity.identity.generation,
            profileProbeConfirmed: true,
            tensorBytes: validatedTensors.tensorBytes,
          });
          return;
        }
        if (req.method === 'GET') {
          const record = state.checkpoints.get(runId);
          if (!record) {
            json(res, 404, { ok: false, error: 'checkpoint-not-ready' });
            return;
          }
          json(res, 200, record);
          return;
        }
      }

      const resultMatch = url.pathname.match(/^\/api\/runs\/([^/]+)\/result$/);
      if (resultMatch) {
        const runId = safeRunId(resultMatch[1]);
        if (req.method === 'POST') {
          const body = await readJson(req);
          const segment1WorkerId = safeWorkerId(body.segment1WorkerId);
          const segment1Identity = workerIdentityForRequest(
            state,
            req,
            segment1WorkerId,
            ['segment1', 'standby'],
          );
          if (!segment1Identity.ok) {
            json(res, segment1Identity.status, segment1Identity);
            return;
          }
          const validatedResult = validateResultPayload(body);
          if (!validatedResult.ok) {
            json(res, validatedResult.status, validatedResult);
            return;
          }
          const resumeBinding = validateResumeEvidenceBinding(body, segment1Identity.identity);
          if (!resumeBinding.ok) {
            json(res, resumeBinding.status, resumeBinding);
            return;
          }
          const checkpoint = state.checkpoints.get(runId);
          const validatedBinding = validateResultBinding(body, checkpoint);
          if (!validatedBinding.ok) {
            json(res, validatedBinding.status, validatedBinding);
            return;
          }
          const isolation = resolveProfileIsolation(state, runId, body, segment1Identity.identity);
          if (!isolation.ok) {
            json(res, isolation.status, isolation);
            return;
          }
          const resultDigest = resultDigestFor(body, checkpoint, segment1Identity.identity);
          const existingResult = state.results.get(runId);
          if (existingResult) {
            if (existingResult.resultDigest === resultDigest) {
              json(res, 200, {
                ok: true,
                idempotent: true,
                runId,
                resultDigest: existingResult.resultDigest,
                checkpointId: existingResult.checkpointId,
                checkpointDigest: existingResult.checkpointDigest,
                profileIsolationConfirmed: true,
                profileIsolationEvidence: existingResult.profileIsolationEvidence,
              });
              return;
            }
            json(res, 409, {
              ok: false,
              error: 'run-result-conflict',
              reason: 'completed-run-is-immutable',
              runId,
              existingResultDigest: existingResult.resultDigest,
            });
            return;
          }
          const record = {
            ...body,
            runId,
            resultDigest,
            tokenText: body.tokenText ?? null,
            segment0WorkerId: checkpoint.sourceWorkerIdentity.workerId,
            segment1Role: segment1Identity.identity.role,
            segment1WorkerIdentity: segment1Identity.identity,
            profileIsolationConfirmed: true,
            profileIsolationEvidence: isolation.evidence,
            storedAt: Date.now(),
          };
          state.results.set(runId, record);
          json(res, 201, {
            ok: true,
            idempotent: false,
            runId,
            resultDigest,
            checkpointId: checkpoint.checkpointId,
            checkpointDigest: checkpoint.checkpointDigest,
            profileIsolationConfirmed: true,
            profileIsolationEvidence: isolation.evidence,
          });
          return;
        }
        if (req.method === 'GET') {
          const record = state.results.get(runId);
          if (!record) {
            json(res, 404, { ok: false, error: 'result-not-ready' });
            return;
          }
          json(res, 200, record);
          return;
        }
      }

      if (url.pathname === '/worker-peer/direct') {
        json(res, 403, {
          ok: false,
          rejected: true,
          reason: 'direct worker-to-worker networking is forbidden; relay through Coordinator',
        });
        return;
      }

      if (req.method === 'GET' || req.method === 'HEAD') {
        await serveFile(url.pathname, res, {
          headOnly: req.method === 'HEAD',
          modelsDir,
          readFileFn,
        });
        return;
      }
      res.writeHead(404).end('not found');
    } catch (error) {
      json(res, 400, { ok: false, error: String(error?.message ?? error) });
    }
  });
  return { server, state };
}

export async function listenSplitHarness({ port = process.env.PORT } = {}) {
  const resolvedPort = resolveWebgpuDiagnosticPort(port, DEFAULT_PORT);
  const { server, state } = createSplitHarnessServer();
  await new Promise((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise);
    server.listen(resolvedPort, '127.0.0.1', resolvePromise);
  });
  return { server, state, port: resolvedPort };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  listenSplitHarness().then(({ port }) => {
    console.log(`Unzen real two-browser split harness: http://127.0.0.1:${port}`);
    console.log(`MODELS_DIR=${MODELS_DIR ?? '(not configured)'}`);
    console.log('Browser profile isolation: enforced via Coordinator-issued HttpOnly probe cookie');
    console.log('Run integrity: run IDs are immutable and results must bind the accepted checkpoint digest');
  }).catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}