/**
 * Deterministic, LLM-shaped hidden states for codec tests and measurements.
 *
 * Why synthetic: the test environment cannot download model weights, and the
 * codec's compression ratio depends only on the value distribution, not on the
 * model. The generator reproduces the two properties that drive byte-plane
 * entropy in real decoder hidden states:
 * - per-channel scales spread over roughly an order of magnitude (lognormal),
 *   so the exponent byte takes a handful of common values;
 * - a few "massive activation" channels that are large and nearly constant
 *   across tokens (Sun et al., "Massive Activations in Large Language Models",
 *   2024), which real residual streams carry from early layers on.
 * Real browser tensors are still needed to confirm the ratio (see
 * docs/research-2026-12-lossless-relay-and-owner-yield.md).
 */

export type SyntheticDtype = 'float16' | 'bfloat16' | 'float32';

export interface SyntheticHiddenStateOptions {
  readonly tokens: number;
  readonly hidden: number;
  readonly dtype: SyntheticDtype;
  readonly seed?: number;
  /** Number of massive-activation channels (default 2). */
  readonly massiveChannels?: number;
}

/** Mulberry32 PRNG: tiny, deterministic, good enough for test data. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gaussian(random: () => number): number {
  // Box-Muller; 1 - random() keeps log() away from 0.
  return Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
}

const f32 = new Float32Array(1);
const u32 = new Uint32Array(f32.buffer);

/** IEEE 754 binary32 -> binary16 bits, round to nearest even (matches GPU f16 casts). */
export function float32ToFloat16Bits(value: number): number {
  f32[0] = value;
  const bits = u32[0];
  const sign = (bits >>> 16) & 0x8000;
  const exponent = (bits >>> 23) & 0xff;
  let mantissa = bits & 0x7fffff;
  if (exponent === 0xff) return sign | 0x7c00 | (mantissa ? 0x200 : 0);
  let halfExponent = exponent - 127 + 15;
  if (halfExponent >= 0x1f) return sign | 0x7c00;
  if (halfExponent <= 0) {
    if (halfExponent < -10) return sign;
    // Subnormal half: shift the implicit-1 mantissa into place and round.
    mantissa |= 0x800000;
    const shift = 14 - halfExponent;
    let half = mantissa >>> shift;
    const roundBit = (mantissa >>> (shift - 1)) & 1;
    const sticky = (mantissa & ((1 << (shift - 1)) - 1)) !== 0;
    if (roundBit && (sticky || (half & 1))) half++;
    return sign | half;
  }
  const roundBit = (mantissa >>> 12) & 1;
  const sticky = (mantissa & 0xfff) !== 0 ? 1 : 0;
  mantissa >>>= 13;
  if (roundBit && (sticky || (mantissa & 1))) {
    mantissa++;
    if (mantissa === 0x400) {
      mantissa = 0;
      halfExponent++;
      if (halfExponent >= 0x1f) return sign | 0x7c00;
    }
  }
  return sign | (halfExponent << 10) | mantissa;
}

/** binary32 -> bfloat16 bits, round to nearest even (NaN kept quiet). */
export function float32ToBfloat16Bits(value: number): number {
  f32[0] = value;
  const bits = u32[0];
  if ((bits & 0x7fffffff) > 0x7f800000) return (bits >>> 16) | 0x40;
  return ((bits + 0x7fff + ((bits >>> 16) & 1)) >>> 16) & 0xffff;
}

/**
 * Little-endian bytes of a [tokens, hidden] tensor in the requested dtype.
 * Values go double -> binary32 -> 16-bit, so f16/bf16 are rounded twice; that
 * is harmless for test data and matches a GPU that computes in f32 first.
 */
export function syntheticHiddenStates(options: SyntheticHiddenStateOptions): Uint8Array {
  const { tokens, hidden, dtype } = options;
  const random = mulberry32(options.seed ?? 0x5eed);
  const massive = Math.min(options.massiveChannels ?? 2, hidden);
  const channelScale = Float64Array.from({ length: hidden }, () => Math.exp(0.5 * gaussian(random)));
  const massiveValue = Float64Array.from({ length: massive }, () => (random() < 0.5 ? -1 : 1) * (100 + 200 * random()));

  const count = tokens * hidden;
  const elementBytes = dtype === 'float32' ? 4 : 2;
  const bytes = new Uint8Array(count * elementBytes);
  const view = new DataView(bytes.buffer);
  for (let token = 0; token < tokens; token++) {
    for (let channel = 0; channel < hidden; channel++) {
      const value = channel < massive
        ? massiveValue[channel] * (1 + 0.01 * gaussian(random))
        : channelScale[channel] * gaussian(random);
      const offset = (token * hidden + channel) * elementBytes;
      if (dtype === 'float32') view.setFloat32(offset, value, true);
      else if (dtype === 'float16') view.setUint16(offset, float32ToFloat16Bits(value), true);
      else view.setUint16(offset, float32ToBfloat16Bits(value), true);
    }
  }
  return bytes;
}
