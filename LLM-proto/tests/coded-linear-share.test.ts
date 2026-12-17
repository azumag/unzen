import { describe, expect, it } from 'vitest';
import {
  decodeLinearResults,
  encodeLinearShares,
  type CodedShare,
} from '../src/coded-linear-share.js';

/** Small dense linear map standing in for one expert's FFN matmul. */
const W = [
  [0.5, -1.25, 2.0],
  [3.0, 0.25, -0.75],
];

function matVec(matrix: number[][], vector: ArrayLike<number>): Float64Array {
  return Float64Array.from(matrix, (row) => row.reduce((sum, w, j) => sum + w * vector[j], 0));
}

/** What each untrusted worker computes: the linear map applied to its own share only. */
function workerApply(share: CodedShare, f: (v: ArrayLike<number>) => Float64Array): CodedShare {
  return { alpha: share.alpha, values: f(share.values) };
}

const x = [0.3, -1.7, 2.2];
const mask = [11.0, -7.5, 4.25];
const alphas = [1, 2, 3];

describe('encodeLinearShares', () => {
  it('produces one masked share per alpha, none equal to the plaintext', () => {
    const shares = encodeLinearShares(x, mask, alphas);
    expect(shares.map((share) => share.alpha)).toEqual(alphas);
    for (const share of shares) {
      expect(Array.from(share.values)).not.toEqual(x);
    }
  });

  it.each([
    ['alpha 0 (would send the plaintext)', [0, 1]],
    ['duplicate alphas', [1, 1]],
    ['fewer than two alphas', [1]],
    ['non-finite alpha', [1, Number.NaN]],
    ['alphas too close to interpolate stably', [1, 1 + 1e-12]],
    ['alphas close enough to amplify an undetected error', [1, 100, 100.001]],
  ])('rejects %s', (_label, badAlphas) => {
    expect(() => encodeLinearShares(x, mask, badAlphas)).toThrow();
  });

  it('rejects a mask whose length differs from the input', () => {
    expect(() => encodeLinearShares(x, [1, 2], alphas)).toThrow();
  });

  it('rejects a zero mask element (that share element would be the plaintext)', () => {
    expect(() => encodeLinearShares([5, 6], [3, 0], alphas)).toThrow('mask');
  });

  it('rejects non-finite input values', () => {
    expect(() => encodeLinearShares([1, Number.POSITIVE_INFINITY, 0], mask, alphas)).toThrow();
  });
});

describe('decodeLinearResults', () => {
  const expected = Array.from(matVec(W, x));
  const results = encodeLinearShares(x, mask, alphas)
    .map((share) => workerApply(share, (v) => matVec(W, v)));

  it.each([
    [[0, 1]],
    [[0, 2]],
    [[1, 2]],
  ])('recovers W·x from any two of three worker results %j', (pick) => {
    const decoded = decodeLinearResults(pick.map((index) => results[index]));
    expect(decoded.checkedResults).toBe(0);
    decoded.values.forEach((value, i) => expect(value).toBeCloseTo(expected[i], 10));
  });

  it('uses a third result to confirm consistency', () => {
    const decoded = decodeLinearResults(results);
    expect(decoded.checkedResults).toBe(1);
    decoded.values.forEach((value, i) => expect(value).toBeCloseTo(expected[i], 10));
  });

  it('checks every extra result when four are returned', () => {
    const four = encodeLinearShares(x, mask, [1, 2, 3, -4])
      .map((share) => workerApply(share, (v) => matVec(W, v)));
    const decoded = decodeLinearResults(four);
    expect(decoded.checkedResults).toBe(2);
    decoded.values.forEach((value, i) => expect(value).toBeCloseTo(expected[i], 10));
  });

  function tamper(result: CodedShare, delta: number): CodedShare {
    return {
      alpha: result.alpha,
      values: Float64Array.from(result.values, (value, i) => (i === 0 ? value + delta : value)),
    };
  }

  it.each([0, 1, 2])('fails closed when result %i of three is wrong (a faulty or dishonest worker)', (bad) => {
    const tampered = results.map((result, index) => (index === bad ? tamper(result, 0.5) : result));
    expect(() => decodeLinearResults(tampered)).toThrow('inconsistent');
  });

  it('scales the consistency tolerance by the recovered output, not by the large mask', () => {
    // With a large mask the masked results are ~1000x the true output. A
    // tolerance relative to the masked values would accept a ~44% error here.
    const big = encodeLinearShares([1], [1000], [1, 2, 3]).map((share) => workerApply(share, (v) => Float64Array.from(v)));
    expect(() => decodeLinearResults([tamper(big[0], 0.29), big[1], big[2]])).toThrow('inconsistent');
  });

  it('rejects an invalid tolerance', () => {
    expect(() => decodeLinearResults(results, { tolerance: -1 })).toThrow('tolerance');
  });

  it('cannot detect two colluding workers whose errors stay on one line (documents the limitation)', () => {
    // d_i = c * (alpha_i - alpha_3): the three results still lie on a line, so
    // the check passes while the recovered value is wrong.
    const c = 0.7;
    const colluding = [
      tamper(results[0], c * (results[0].alpha - results[2].alpha)),
      tamper(results[1], c * (results[1].alpha - results[2].alpha)),
      results[2],
    ];
    const decoded = decodeLinearResults(colluding);
    expect(Math.abs(decoded.values[0] - expected[0])).toBeGreaterThan(1);
  });

  it('cannot recover a nonlinear map from degree-1 shares (documents the limitation)', () => {
    const silu = (v: ArrayLike<number>) => Float64Array.from(v, (t) => t / (1 + Math.exp(-t)));
    const nonlinear = encodeLinearShares(x, mask, [1, 2]).map((share) => workerApply(share, silu));
    const decoded = decodeLinearResults(nonlinear);
    const truth = silu(x);
    const maxError = Math.max(...Array.from(decoded.values, (value, i) => Math.abs(value - truth[i])));
    expect(maxError).toBeGreaterThan(0.1);
  });

  it.each([
    ['fewer than two results', () => [results[0]]],
    ['duplicate alphas', () => [results[0], { ...results[1], alpha: results[0].alpha }]],
    ['length mismatch', () => [results[0], { alpha: 2, values: new Float64Array(1) }]],
    ['non-finite value', () => [results[0], { alpha: 2, values: Float64Array.of(Number.NaN, 0) }]],
  ])('rejects %s', (_label, build) => {
    expect(() => decodeLinearResults(build() as CodedShare[])).toThrow();
  });
});
