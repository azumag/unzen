/**
 * Lossless codec for the hidden-state tensors that cross the Coordinator relay.
 *
 * Idea (BloomBee, arXiv 2604.21072, 2026-05): the bytes of a serialized float
 * tensor have very different entropy per byte position. In fp16 the high byte
 * (sign, 5-bit exponent, top 2 mantissa bits) measured 2.80 bits/byte on
 * LLaMA-13B activations, while the low byte (remaining mantissa) measured 7.70.
 * Splitting the stream into byte planes before a general-purpose compressor
 * let BloomBee shrink activations to 46% of their size versus 69% for plain
 * ZSTD on the interleaved stream. Because the transform is lossless, the next
 * segment receives exactly the bits the previous one produced: no accuracy
 * re-validation, logits equivalence tests stay valid, and the Coordinator's
 * checkpoint digest can cover the compressed frame unchanged.
 *
 * Differences from BloomBee, and why:
 * - Compressor: zlib-wrapped deflate ("deflate" in the standard
 *   CompressionStream API) instead of ZSTD. Browsers, Node 22 and Cloudflare
 *   Workers all ship it natively, so no Wasm compressor has to be downloaded
 *   and audited. ZSTD in the browser
 *   would need a Wasm build; revisit only if real measurements show deflate is
 *   the bottleneck (see the design doc). The zlib wrapper (not deflate-raw)
 *   adds 6 bytes per plane for an Adler-32 checksum: a raw deflate stream can
 *   decode a flipped byte into different values without any error, and this
 *   codec promises "the exact bits or an error". The Coordinator's SHA-256
 *   over the frame remains the authoritative integrity check.
 * - Per-plane fallback: each plane is stored raw when deflate does not make it
 *   smaller. The fp16 low byte is close to random (BloomBee's 7.70 bits/byte),
 *   so it usually ends up raw and costs almost nothing to decode. The worst
 *   case is therefore input size plus a fixed header, never an expansion.
 * - Where it runs: on the producing worker (encode) and the consuming worker
 *   (decode). The Coordinator relays the frame as opaque bytes and does not
 *   need to decompress, which keeps its CPU budget and attack surface as is.
 *
 * Frame layout (all integers little endian):
 *   0  4  magic "UZHS"
 *   4  1  version (1)
 *   5  1  dtype code (see DTYPE_CODES)
 *   6  2  reserved, must be 0
 *   8  4  raw byte length (whole elements)
 *   12    planes, most significant byte first; each plane:
 *         1 mode (0 raw, 1 deflate = zlib RFC 1950), 4 stored length, stored bytes
 *
 * Trust boundary: decodeHiddenState() treats the frame as attacker-controlled.
 * Every length is checked against the frame and against maxDecodedBytes before
 * allocation, a compressed plane must be smaller than its raw size and within
 * deflate's 1032:1 limit, and compressed bytes are fed
 * to the inflater in 16 KiB slices so that reading stops as soon as a plane
 * would exceed its exact expected size (decompression-bomb guard).
 * Encodings are not unique: different zlib builds or levels produce different
 * valid frames for the same tensor. The relay SHA-256 vouches for the exact
 * bytes relayed; to compare outputs of different producers, compare the
 * decoded bytes, not frame digests.
 */

export const HIDDEN_STATE_CODEC_MAGIC = 'UZHS';
const MAGIC_BYTES = new TextEncoder().encode(HIDDEN_STATE_CODEC_MAGIC);
const VERSION = 1;
const HEADER_BYTES = 12;
const PLANE_HEADER_BYTES = 5;
const MODE_RAW = 0;
const MODE_DEFLATE = 1;
/** DEFLATE's maximum expansion ratio is 1032:1 (RFC 1951 length/distance limits). */
const MAX_DEFLATE_RATIO = 1032;
/** zlib header + Adler-32 trailer, plus slack for block headers. */
const ZLIB_OVERHEAD_BYTES = 64;
/**
 * Compressed bytes handed to the inflater per pull. Bounds the output one
 * step can produce to INFLATE_SLICE_BYTES * MAX_DEFLATE_RATIO (~16 MiB) even in
 * a DecompressionStream implementation that inflates each written chunk to
 * the end before the reader sees any output (as Chromium's does).
 */
const INFLATE_SLICE_BYTES = 16 * 1024;

/**
 * Planes whose byte entropy is above this are stored raw without trying
 * deflate. Order-0 entropy bounds what order-0 coding (deflate's Huffman stage)
 * gains; deflate's LZ77 stage can do better only on repeated runs, which are
 * unlikely in mantissa noise. At 7.5 bits/byte deflate would therefore save
 * about 6% at best, while it costs as much CPU as on a compressible plane (measured: ~45 ms for a 1 MiB fp16 low
 * plane in Node 22 that then compressed to 100%). BloomBee measured 7.70
 * bits/byte for the fp16 low byte of real LLaMA-13B activations.
 */
const SKIP_DEFLATE_ENTROPY_BITS = 7.5;

/**
 * Default decode ceiling: the local Coordinator accepts at most 16 MiB per
 * JSON request (browser-harness checkpoint-transport-contract.js). That limit
 * applies to the base64 JSON, so today's binary hidden states are at most
 * about 12 MiB; 16 MiB keeps headroom for a future binary transport.
 */
export const DEFAULT_MAX_DECODED_BYTES = 16 * 1024 * 1024;

export type HiddenStateDtype = 'float16' | 'bfloat16' | 'float32' | 'int8' | 'uint8';

const DTYPE_CODES: Readonly<Record<HiddenStateDtype, number>> = {
  float16: 1,
  bfloat16: 2,
  float32: 3,
  int8: 4,
  uint8: 5,
};
const ELEMENT_BYTES: Readonly<Record<HiddenStateDtype, number>> = {
  float16: 2,
  bfloat16: 2,
  float32: 4,
  int8: 1,
  uint8: 1,
};

const MAX_ELEMENT_BYTES = 4;

export type PlaneMode = 'raw' | 'deflate';

export interface PlaneStats {
  readonly mode: PlaneMode;
  readonly rawBytes: number;
  readonly storedBytes: number;
}

export interface EncodedHiddenState {
  readonly frame: Uint8Array;
  readonly stats: {
    readonly rawBytes: number;
    readonly frameBytes: number;
    /** Most significant byte plane first. */
    readonly planes: readonly PlaneStats[];
  };
}

export interface DecodedHiddenState {
  readonly dtype: HiddenStateDtype;
  readonly bytes: Uint8Array;
}

export interface DecodeHiddenStateOptions {
  readonly maxDecodedBytes?: number;
}

export function elementBytesForDtype(dtype: HiddenStateDtype): number {
  if (!Object.hasOwn(ELEMENT_BYTES, dtype)) {
    throw new Error(`unsupported hidden-state dtype: ${String(dtype)}`);
  }
  return ELEMENT_BYTES[dtype];
}

function dtypeFromCode(code: number): HiddenStateDtype {
  for (const [dtype, value] of Object.entries(DTYPE_CODES)) {
    if (value === code) return dtype as HiddenStateDtype;
  }
  throw new Error(`hidden-state frame has an unknown dtype code: ${code}`);
}

/**
 * Copy of the caller's view, so later mutation of their buffer cannot change
 * the frame. instanceof deliberately rejects a Uint8Array from another realm
 * (iframe/worker); callers receive relay bytes in their own realm.
 */
function ownedBytes(value: unknown, label: string): Uint8Array {
  if (!(value instanceof Uint8Array)) {
    throw new Error(`${label} must be a Uint8Array`);
  }
  return new Uint8Array(value);
}

/**
 * Byte-plane split: plane 0 holds byte (elementBytes - 1) of every element,
 * i.e. the most significant byte of a little-endian value; the last plane
 * holds byte 0. For 1-byte dtypes this is the identity.
 */
function splitPlanes(bytes: Uint8Array, elementBytes: number): Uint8Array[] {
  const count = bytes.byteLength / elementBytes;
  const planes = Array.from({ length: elementBytes }, () => new Uint8Array(count));
  for (let element = 0; element < count; element++) {
    const base = element * elementBytes;
    for (let plane = 0; plane < elementBytes; plane++) {
      planes[plane][element] = bytes[base + elementBytes - 1 - plane];
    }
  }
  return planes;
}

function joinPlanes(planes: readonly Uint8Array[], elementBytes: number, rawBytes: number): Uint8Array {
  const bytes = new Uint8Array(rawBytes);
  const count = rawBytes / elementBytes;
  for (let element = 0; element < count; element++) {
    const base = element * elementBytes;
    for (let plane = 0; plane < elementBytes; plane++) {
      bytes[base + elementBytes - 1 - plane] = planes[plane][element];
    }
  }
  return bytes;
}

/** Order-0 (histogram) entropy of a byte plane, in bits per byte. */
function byteEntropyBits(plane: Uint8Array): number {
  const counts = new Uint32Array(256);
  for (let index = 0; index < plane.byteLength; index++) counts[plane[index]]++;
  let bits = 0;
  for (const count of counts) {
    if (count === 0) continue;
    const probability = count / plane.byteLength;
    bits -= probability * Math.log2(probability);
  }
  return bits;
}

async function deflate(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as Uint8Array<ArrayBuffer>]).stream()
    .pipeThrough(new CompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * Inflate into a buffer of exactly expectedBytes. Reading stops (and the
 * stream is cancelled) as soon as the output would exceed that size, so a
 * small hostile frame cannot make the receiver allocate or spin on a large
 * output. Malformed deflate data surfaces as an error from the stream.
 */
async function inflateExact(data: Uint8Array, expectedBytes: number): Promise<Uint8Array> {
  // Feed the compressed bytes in small slices instead of Blob.stream(), whose
  // chunk size is up to the browser (it may hand over the whole frame at once).
  let fed = 0;
  const source = new ReadableStream<BufferSource>({
    pull(controller) {
      if (fed >= data.byteLength) {
        controller.close();
        return;
      }
      const end = Math.min(fed + INFLATE_SLICE_BYTES, data.byteLength);
      controller.enqueue(data.slice(fed, end));
      fed = end;
    },
  }, { highWaterMark: 0 });
  const reader = source
    .pipeThrough(new DecompressionStream('deflate'))
    .getReader();
  const output = new Uint8Array(expectedBytes);
  let written = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (written + value.byteLength > expectedBytes) {
        throw new Error('hidden-state plane inflates past its declared length');
      }
      output.set(value, written);
      written += value.byteLength;
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    if (error instanceof Error && error.message.startsWith('hidden-state')) throw error;
    throw new Error('hidden-state plane is corrupt (deflate stream rejected)');
  }
  if (written !== expectedBytes) {
    throw new Error('hidden-state plane is corrupt (inflated length mismatch)');
  }
  return output;
}

export async function encodeHiddenState(
  input: Uint8Array,
  dtype: HiddenStateDtype,
): Promise<EncodedHiddenState> {
  const bytes = ownedBytes(input, 'hidden-state input');
  const elementBytes = elementBytesForDtype(dtype);
  if (bytes.byteLength === 0) {
    throw new Error('hidden-state input must be non-empty');
  }
  if (bytes.byteLength % elementBytes !== 0) {
    throw new Error(`hidden-state input length must be a multiple of ${elementBytes} for ${dtype}`);
  }
  if (bytes.byteLength > 0xffff_ffff) {
    throw new Error('hidden-state input exceeds the 4 GiB frame limit');
  }

  const planes = splitPlanes(bytes, elementBytes);
  const stored: { mode: number; data: Uint8Array }[] = [];
  for (const plane of planes) {
    if (byteEntropyBits(plane) > SKIP_DEFLATE_ENTROPY_BITS) {
      stored.push({ mode: MODE_RAW, data: plane });
      continue;
    }
    const compressed = await deflate(plane);
    stored.push(
      compressed.byteLength < plane.byteLength
        ? { mode: MODE_DEFLATE, data: compressed }
        : { mode: MODE_RAW, data: plane },
    );
  }

  const frameBytes = HEADER_BYTES +
    stored.reduce((sum, plane) => sum + PLANE_HEADER_BYTES + plane.data.byteLength, 0);
  const frame = new Uint8Array(frameBytes);
  const view = new DataView(frame.buffer);
  frame.set(MAGIC_BYTES, 0);
  view.setUint8(4, VERSION);
  view.setUint8(5, DTYPE_CODES[dtype]);
  view.setUint32(8, bytes.byteLength, true);
  let offset = HEADER_BYTES;
  for (const plane of stored) {
    view.setUint8(offset, plane.mode);
    view.setUint32(offset + 1, plane.data.byteLength, true);
    frame.set(plane.data, offset + PLANE_HEADER_BYTES);
    offset += PLANE_HEADER_BYTES + plane.data.byteLength;
  }

  return {
    frame,
    stats: {
      rawBytes: bytes.byteLength,
      frameBytes,
      planes: stored.map((plane, index) => ({
        mode: plane.mode === MODE_RAW ? 'raw' : 'deflate',
        rawBytes: planes[index].byteLength,
        storedBytes: plane.data.byteLength,
      })),
    },
  };
}

export async function decodeHiddenState(
  input: Uint8Array,
  options: DecodeHiddenStateOptions = {},
): Promise<DecodedHiddenState> {
  const maxDecodedBytes = options.maxDecodedBytes ?? DEFAULT_MAX_DECODED_BYTES;
  if (!Number.isSafeInteger(maxDecodedBytes) || maxDecodedBytes <= 0) {
    throw new Error('maxDecodedBytes must be a positive safe integer');
  }
  if (!(input instanceof Uint8Array)) {
    throw new Error('hidden-state frame must be a Uint8Array');
  }
  // A valid frame is never larger than its raw bytes plus headers (planes are
  // stored raw when deflate does not help), so bound the copy below by that.
  if (input.byteLength > HEADER_BYTES + PLANE_HEADER_BYTES * MAX_ELEMENT_BYTES + maxDecodedBytes) {
    throw new Error('hidden-state frame is larger than maxDecodedBytes allows');
  }
  const frame = ownedBytes(input, 'hidden-state frame');
  if (frame.byteLength < HEADER_BYTES) {
    throw new Error('hidden-state frame is truncated (header)');
  }
  for (let index = 0; index < MAGIC_BYTES.length; index++) {
    if (frame[index] !== MAGIC_BYTES[index]) {
      throw new Error('hidden-state frame has the wrong magic');
    }
  }
  const view = new DataView(frame.buffer);
  const version = view.getUint8(4);
  if (version !== VERSION) {
    throw new Error(`hidden-state frame version ${version} is not supported`);
  }
  const dtype = dtypeFromCode(view.getUint8(5));
  if (view.getUint16(6, true) !== 0) {
    throw new Error('hidden-state frame reserved bytes must be zero');
  }
  const elementBytes = ELEMENT_BYTES[dtype];
  const rawBytes = view.getUint32(8, true);
  if (rawBytes === 0 || rawBytes % elementBytes !== 0) {
    throw new Error('hidden-state frame raw length is not a whole number of elements');
  }
  // Checked before any plane is allocated or inflated.
  if (rawBytes > maxDecodedBytes) {
    throw new Error(
      `hidden-state frame declares ${rawBytes} bytes, above maxDecodedBytes ${maxDecodedBytes}`,
    );
  }

  const planeBytes = rawBytes / elementBytes;
  const planes: Uint8Array[] = [];
  let offset = HEADER_BYTES;
  for (let plane = 0; plane < elementBytes; plane++) {
    if (offset + PLANE_HEADER_BYTES > frame.byteLength) {
      throw new Error('hidden-state frame is truncated (plane header)');
    }
    const mode = view.getUint8(offset);
    const storedBytes = view.getUint32(offset + 1, true);
    const start = offset + PLANE_HEADER_BYTES;
    if (storedBytes > frame.byteLength - start) {
      throw new Error('hidden-state frame is truncated (plane length exceeds frame)');
    }
    const data = frame.subarray(start, start + storedBytes);
    if (mode === MODE_RAW) {
      if (storedBytes !== planeBytes) {
        throw new Error('hidden-state raw plane length does not match the declared size');
      }
      planes.push(data);
    } else if (mode === MODE_DEFLATE) {
      // The encoder stores a plane raw unless deflate made it strictly
      // smaller, so a compressed plane that is not smaller is a shape no
      // honest encoder produces and is rejected. A plane larger than deflate's maximum ratio allows is
      // rejected before its output buffer is allocated.
      if (storedBytes >= planeBytes) {
        throw new Error('hidden-state compressed plane is not smaller than its raw size');
      }
      if (planeBytes > storedBytes * MAX_DEFLATE_RATIO + ZLIB_OVERHEAD_BYTES) {
        throw new Error('hidden-state compressed plane declares more output than deflate can produce');
      }
      planes.push(await inflateExact(data, planeBytes));
    } else {
      throw new Error(`hidden-state frame has an unknown plane mode: ${mode}`);
    }
    offset = start + storedBytes;
  }
  if (offset !== frame.byteLength) {
    throw new Error('hidden-state frame has trailing bytes after the last plane');
  }
  return { dtype, bytes: joinPlanes(planes, elementBytes, rawBytes) };
}
