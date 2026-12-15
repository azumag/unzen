/**
 * Degree-1 coded sharing for LINEAR maps — a minimal prototype of the idea in
 * "GenomeOcean Anywhere" (arXiv 2609.35882): the trusted party sends each
 * untrusted browser a masked copy of the activation instead of the plaintext,
 * and reconstructs the true output from a subset of the results.
 *
 * Construction (Lagrange/Shamir-style, degree 1, over the reals):
 *
 *   share_i = x + alpha_i * r        (r: random mask known only to the owner)
 *
 * For a linear map f, f(share_i) = f(x) + alpha_i * f(r), i.e. a straight
 * line in alpha. Any two results determine the line, and f(x) is its value at
 * alpha = 0. In the paper the extra worker is redundancy for worker loss.
 * This module additionally (an Unzen addition, not from the paper) checks that
 * every extra result lies on the same line, so a single faulty or dishonest
 * worker whose deviation exceeds the tolerance is detected (detected, not
 * identified; see the bound next to DEFAULT_TOLERANCE). This matches Unzen's "verify
 * before accepting a worker result" stance.
 *
 * Deliberate limits (see docs/research-2026-12-dispatch-and-coded-privacy.md):
 * - Linear only. A nonlinear op such as SiLU breaks the line; higher-degree
 *   coding needs more workers per op and is not implemented here.
 * - Not information-theoretic security. Real-valued (float) masking only hides
 *   x statistically, and the hiding depends on the mask scale versus the
 *   precision WebGPU computes in (f16/f32). Treat as a design probe.
 * - The mask r must be fresh per request: reusing r and alpha leaks
 *   differences between inputs. alpha itself never needs to reach a worker.
 * - Any party holding two shares can reconstruct x. Unzen relays everything
 *   through the Coordinator, so a deployment must encrypt each share for its
 *   worker end-to-end, or the Coordinator becomes the party that sees x.
 * - Detection limits: deviations below the tolerance pass, and two colluding
 *   workers can choose errors that stay on one line and pass the check.
 * - Evidence level: synthetic contract test only. No browser/GPU involved.
 */

export interface CodedShare {
  /** Evaluation point. Non-zero, finite and distinct within one request. */
  readonly alpha: number;
  readonly values: ArrayLike<number>;
}

export interface DecodedLinearResult {
  /** Reconstructed f(x). */
  readonly values: Float64Array;
  /** Number of results beyond the two used for reconstruction that were checked. */
  readonly checkedResults: number;
}

export interface DecodeOptions {
  /**
   * Largest accepted deviation of an extra result from the interpolated line,
   * in output units. Absolute on purpose: a tolerance relative to the masked
   * results grows with the mask, and one relative to the recovered output
   * can be widened by the very worker being checked.
   */
  readonly tolerance?: number;
}

/**
 * Default tolerance for float64 contract tests. A worker computing in f32 on
 * large masked values carries rounding error proportional to the mask, so a
 * real GPU deployment must raise it to that level and accept that deviations
 * below it are undetectable.
 *
 * What a pass guarantees (single faulty worker): a deviation d at a checked
 * point moves the recovered value by roughly d * |alpha_pair| / gap, where gap
 * is the distance between alphas. With MIN_RELATIVE_ALPHA_GAP below that
 * factor stays around 10 or less, so the recovered error is bounded by about
 * 10 * tolerance. Closer alphas would let a large tampering pass unnoticed.
 */
const DEFAULT_TOLERANCE = 1e-4;

function assertFiniteVector(values: ArrayLike<number>, label: string): void {
  for (let i = 0; i < values.length; i += 1) {
    if (!Number.isFinite(values[i])) throw new Error(`${label}[${i}] must be finite`);
  }
}

/**
 * Every pair of alphas must differ by at least 10% of the larger magnitude.
 * Interpolation divides by the gap: near-equal alphas cancel catastrophically
 * (1 vs 1+1e-12 gave percent-level errors even in float64), and they amplify
 * how far an undetected deviation moves the recovered value (see above).
 */
const MIN_RELATIVE_ALPHA_GAP = 0.1;

/** Alpha 0 would make the share equal to the plaintext; (near-)duplicates add no information. */
function assertAlphas(alphas: readonly number[], label: string): void {
  if (alphas.length < 2) throw new Error(`${label} needs at least two evaluation points`);
  for (const alpha of alphas) {
    if (!Number.isFinite(alpha) || alpha === 0) {
      throw new Error(`${label} alpha must be finite and non-zero`);
    }
  }
  for (let i = 0; i < alphas.length; i += 1) {
    for (let j = i + 1; j < alphas.length; j += 1) {
      const scale = Math.max(Math.abs(alphas[i]), Math.abs(alphas[j]));
      if (Math.abs(alphas[i] - alphas[j]) < MIN_RELATIVE_ALPHA_GAP * scale) {
        throw new Error(`${label} alphas must be distinct and well separated`);
      }
    }
  }
}

/** Owner side: build one masked share per alpha. */
export function encodeLinearShares(
  x: ArrayLike<number>,
  mask: ArrayLike<number>,
  alphas: readonly number[],
): CodedShare[] {
  if (x.length !== mask.length) throw new Error('mask length must equal input length');
  assertFiniteVector(x, 'x');
  assertFiniteVector(mask, 'mask');
  for (let i = 0; i < mask.length; i += 1) {
    // A zero mask element leaves that share element equal to the plaintext.
    if (mask[i] === 0) throw new Error(`mask[${i}] must be non-zero`);
  }
  assertAlphas(alphas, 'encode');
  return alphas.map((alpha) => ({
    alpha,
    values: Float64Array.from(x, (value, i) => value + alpha * mask[i]),
  }));
}

/** Pick the pair of results with the widest alpha gap: the best-conditioned interpolation. */
function widestPair(results: readonly CodedShare[]): [number, number] {
  let best: [number, number] = [0, 1];
  let bestGap = -1;
  for (let i = 0; i < results.length; i += 1) {
    for (let j = i + 1; j < results.length; j += 1) {
      const gap = Math.abs(results[i].alpha - results[j].alpha);
      if (gap > bestGap) {
        bestGap = gap;
        best = [i, j];
      }
    }
  }
  return best;
}

/**
 * Owner side: reconstruct f(x) from worker results f(share_i).
 * Interpolates at alpha = 0 from the widest-gap pair and checks every other
 * result against that line; any disagreement fails closed.
 */
export function decodeLinearResults(
  results: readonly CodedShare[],
  options: DecodeOptions = {},
): DecodedLinearResult {
  assertAlphas(results.map((result) => result.alpha), 'decode');
  const length = results[0].values.length;
  results.forEach((result, index) => {
    if (result.values.length !== length) throw new Error(`result ${index} length mismatch`);
    assertFiniteVector(result.values, `result ${index}`);
  });

  const tolerance = options.tolerance ?? DEFAULT_TOLERANCE;
  if (!Number.isFinite(tolerance) || tolerance < 0) {
    throw new Error('tolerance must be a non-negative finite number');
  }
  const [a, b] = widestPair(results);
  const first = results[a];
  const second = results[b];
  const slope = new Float64Array(length);
  const values = new Float64Array(length);
  for (let i = 0; i < length; i += 1) {
    slope[i] = (second.values[i] - first.values[i]) / (second.alpha - first.alpha);
    values[i] = first.values[i] - first.alpha * slope[i];
  }

  for (let k = 0; k < results.length; k += 1) {
    if (k === a || k === b) continue;
    const result = results[k];
    for (let i = 0; i < length; i += 1) {
      const predicted = values[i] + result.alpha * slope[i];
      if (Math.abs(result.values[i] - predicted) > tolerance) {
        throw new Error(`coded results are inconsistent at result ${k}, element ${i}`);
      }
    }
  }

  return { values, checkedResults: results.length - 2 };
}
