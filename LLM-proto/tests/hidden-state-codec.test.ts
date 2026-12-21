import { describe, expect, it } from 'vitest';
import {
  decodeHiddenState,
  elementBytesForDtype,
  encodeHiddenState,
  HIDDEN_STATE_CODEC_MAGIC,
} from '../src/hidden-state-codec.js';
import { syntheticHiddenStates } from './helpers/synthetic-hidden-states.js';

function randomBytes(length: number, seed = 1): Uint8Array {
  // xorshift32: deterministic, no crypto dependency, incompressible enough.
  let state = seed >>> 0 || 1;
  const bytes = new Uint8Array(length);
  for (let index = 0; index < length; index++) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    bytes[index] = state & 0xff;
  }
  return bytes;
}

describe('elementBytesForDtype', () => {
  it.each([
    ['float16', 2],
    ['bfloat16', 2],
    ['float32', 4],
    ['int8', 1],
    ['uint8', 1],
  ] as const)('%s -> %d', (dtype, expected) => {
    expect(elementBytesForDtype(dtype)).toBe(expected);
  });

  it('rejects a dtype the relay does not carry', () => {
    expect(() => elementBytesForDtype('float64' as never)).toThrow(/unsupported/);
  });
});

describe('encodeHiddenState / decodeHiddenState round trip', () => {
  it.each([
    ['float16 hidden states', 'float16', syntheticHiddenStates({ tokens: 16, hidden: 64, dtype: 'float16' })],
    ['bfloat16 hidden states', 'bfloat16', syntheticHiddenStates({ tokens: 16, hidden: 64, dtype: 'bfloat16' })],
    ['float32 hidden states', 'float32', syntheticHiddenStates({ tokens: 16, hidden: 64, dtype: 'float32' })],
    ['random bytes as float16', 'float16', randomBytes(4096)],
    ['random bytes as int8', 'int8', randomBytes(1001)],
    ['one float16 element', 'float16', new Uint8Array([0x00, 0x3c])],
  ] as const)('restores %s bit for bit', async (_label, dtype, input) => {
    const encoded = await encodeHiddenState(input, dtype);
    const decoded = await decodeHiddenState(encoded.frame);
    expect(decoded.dtype).toBe(dtype);
    expect(decoded.bytes).toEqual(input);
  });

  it('keeps NaN payloads, signed zero and infinities exactly (no float round trip)', async () => {
    // float16 bit patterns: quiet NaN with payload, -0, +Inf, -Inf, subnormal.
    const bits = new Uint16Array([0x7e01, 0x8000, 0x7c00, 0xfc00, 0x0001, 0x7fff]);
    const input = new Uint8Array(bits.buffer);
    const decoded = await decodeHiddenState((await encodeHiddenState(input, 'float16')).frame);
    expect(decoded.bytes).toEqual(input);
  });

  it('does not alias or mutate the caller buffer', async () => {
    const input = syntheticHiddenStates({ tokens: 4, hidden: 32, dtype: 'float16' });
    const before = input.slice();
    const encoded = await encodeHiddenState(input, 'float16');
    input.fill(0);
    const decoded = await decodeHiddenState(encoded.frame);
    expect(decoded.bytes).toEqual(before);
  });

  it('accepts a subarray view and encodes only its window', async () => {
    const backing = randomBytes(64);
    const view = backing.subarray(8, 40);
    const decoded = await decodeHiddenState((await encodeHiddenState(view, 'float16')).frame);
    expect(decoded.bytes).toEqual(backing.slice(8, 40));
  });
});

describe('encodeHiddenState', () => {
  it('starts every frame with the codec magic', async () => {
    const { frame } = await encodeHiddenState(new Uint8Array([1, 2]), 'float16');
    expect(new TextDecoder().decode(frame.subarray(0, 4))).toBe(HIDDEN_STATE_CODEC_MAGIC);
  });

  it('shrinks LLM-like float16 hidden states, mostly through the high byte plane', async () => {
    const input = syntheticHiddenStates({ tokens: 64, hidden: 576, dtype: 'float16' });
    const { frame, stats } = await encodeHiddenState(input, 'float16');
    // Frame bytes, not just payload: the header is part of what crosses the relay.
    // The synthetic fp16 data is pessimistic (see the helper): ~86% here versus
    // BloomBee's 46% on real activations, so only a modest bound is asserted.
    expect(frame.byteLength).toBeLessThan(input.byteLength * 0.9);
    expect(stats.frameBytes).toBe(frame.byteLength);
    expect(stats.rawBytes).toBe(input.byteLength);
    // Plane order is most significant byte first (sign + exponent).
    const [high, low] = stats.planes;
    expect(high.mode).toBe('deflate');
    expect(high.storedBytes).toBeLessThan(high.rawBytes * 0.8);
    // The near-random low mantissa byte is stored raw without trying deflate.
    expect(low.mode).toBe('raw');
    expect(low.storedBytes).toBe(low.rawBytes);
  });

  it('compresses bfloat16 more than float16 because its high byte is sign + exponent only', async () => {
    const f16 = await encodeHiddenState(syntheticHiddenStates({ tokens: 64, hidden: 576, dtype: 'float16' }), 'float16');
    const bf16 = await encodeHiddenState(syntheticHiddenStates({ tokens: 64, hidden: 576, dtype: 'bfloat16' }), 'bfloat16');
    expect(bf16.stats.frameBytes).toBeLessThan(f16.stats.frameBytes);
    expect(bf16.stats.frameBytes).toBeLessThan(bf16.stats.rawBytes * 0.8);
  });

  it('stores a near-random plane raw without trying deflate', async () => {
    const input = randomBytes(8192, 7);
    const { frame, stats } = await encodeHiddenState(input, 'float16');
    expect(stats.planes.every((plane) => plane.mode === 'raw')).toBe(true);
    // Worst case is the raw bytes plus a small fixed header, never a blow-up.
    expect(frame.byteLength).toBeLessThanOrEqual(input.byteLength + 32);
  });

  it('stores a plane raw when deflate does not make it smaller', async () => {
    // Two float16 zeros: each 2-byte plane has zero entropy, but zlib's own
    // header and trailer make it larger than 2 bytes, so it is kept raw.
    const { stats } = await encodeHiddenState(new Uint8Array(4), 'float16');
    expect(stats.planes.map((plane) => plane.mode)).toEqual(['raw', 'raw']);
  });

  it.each([
    ['an empty buffer', new Uint8Array(0), 'float16', /non-empty/],
    ['a length that is not a whole number of elements', new Uint8Array(3), 'float16', /multiple of 2/],
    ['a non-Uint8Array', [1, 2] as unknown as Uint8Array, 'float16', /Uint8Array/],
  ] as const)('rejects %s', async (_label, input, dtype, message) => {
    await expect(encodeHiddenState(input, dtype)).rejects.toThrow(message);
  });
});

describe('decodeHiddenState trust boundary', () => {
  async function validFrame(): Promise<Uint8Array> {
    const input = syntheticHiddenStates({ tokens: 8, hidden: 64, dtype: 'float16' });
    return (await encodeHiddenState(input, 'float16')).frame;
  }

  it('rejects a frame without the magic', async () => {
    const frame = await validFrame();
    frame[0] ^= 0xff;
    await expect(decodeHiddenState(frame)).rejects.toThrow(/magic/);
  });

  it('rejects an unknown version', async () => {
    const frame = await validFrame();
    frame[4] = 99;
    await expect(decodeHiddenState(frame)).rejects.toThrow(/version/);
  });

  it('rejects a truncated frame', async () => {
    const frame = await validFrame();
    await expect(decodeHiddenState(frame.subarray(0, frame.byteLength - 1))).rejects.toThrow(
      /length|truncated|corrupt/,
    );
  });

  it('rejects trailing bytes after the last plane', async () => {
    const frame = await validFrame();
    const padded = new Uint8Array(frame.byteLength + 1);
    padded.set(frame);
    await expect(decodeHiddenState(padded)).rejects.toThrow(/trailing/);
  });

  it('rejects corrupted compressed bytes instead of returning wrong values', async () => {
    const frame = await validFrame();
    // Flip a byte inside the first (compressed) plane body. Raw deflate can
    // decode such a flip into different values without an error; the zlib
    // Adler-32 trailer turns it into a rejection.
    frame[frame.byteLength >> 2] ^= 0x5a;
    await expect(decodeHiddenState(frame)).rejects.toThrow(/corrupt/);
  });

  it('refuses to inflate past maxDecodedBytes (decompression bomb guard)', async () => {
    // Highly compressible input: a few hundred bytes of frame for 1 MiB of output.
    const zeros = new Uint8Array(1024 * 1024);
    const { frame } = await encodeHiddenState(zeros, 'float16');
    expect(frame.byteLength).toBeLessThan(16 * 1024);
    await expect(decodeHiddenState(frame, { maxDecodedBytes: 64 * 1024 })).rejects.toThrow(
      /maxDecodedBytes/,
    );
  });

  it('rejects a non-Uint8Array frame', async () => {
    await expect(decodeHiddenState('UZHS' as unknown as Uint8Array)).rejects.toThrow(/Uint8Array/);
  });

  describe('hand-built hostile frames', () => {
    const dtypeCode = { float16: 1, uint8: 5 } as const;

    async function zlib(data: Uint8Array): Promise<Uint8Array> {
      const stream = new Blob([data as Uint8Array<ArrayBuffer>]).stream()
        .pipeThrough(new CompressionStream('deflate'));
      return new Uint8Array(await new Response(stream).arrayBuffer());
    }

    /** Frame with arbitrary header fields and planes (mode, stored bytes). */
    function frameOf(
      dtype: number,
      rawBytes: number,
      planes: readonly (readonly [number, Uint8Array])[],
      reserved = 0,
    ): Uint8Array {
      const size = 12 + planes.reduce((sum, [, data]) => sum + 5 + data.byteLength, 0);
      const frame = new Uint8Array(size);
      const view = new DataView(frame.buffer);
      frame.set(new TextEncoder().encode('UZHS'), 0);
      view.setUint8(4, 1);
      view.setUint8(5, dtype);
      view.setUint16(6, reserved, true);
      view.setUint32(8, rawBytes, true);
      let offset = 12;
      for (const [mode, data] of planes) {
        view.setUint8(offset, mode);
        view.setUint32(offset + 1, data.byteLength, true);
        frame.set(data, offset + 5);
        offset += 5 + data.byteLength;
      }
      return frame;
    }

    it('accepts a well-formed hand-built frame (the builder matches the format)', async () => {
      const plane = new Uint8Array(4096);
      const decoded = await decodeHiddenState(frameOf(dtypeCode.uint8, 4096, [[1, await zlib(plane)]]));
      expect(decoded.bytes).toEqual(plane);
    });

    it('stops a plane that inflates past its declared length', async () => {
      // 64 KiB of zeros compresses to ~80 bytes; declare only 1 KiB of output.
      const stored = await zlib(new Uint8Array(64 * 1024));
      await expect(decodeHiddenState(frameOf(dtypeCode.uint8, 1024, [[1, stored]])))
        .rejects.toThrow(/inflates past/);
    });

    it('rejects a plane that inflates short', async () => {
      const stored = await zlib(new Uint8Array(1024));
      await expect(decodeHiddenState(frameOf(dtypeCode.uint8, 2048, [[1, stored]])))
        .rejects.toThrow(/length mismatch/);
    });

    it('rejects a plane whose zlib checksum trailer was cut off, even at the right length', async () => {
      const stored = await zlib(new Uint8Array(4096));
      await expect(decodeHiddenState(frameOf(dtypeCode.uint8, 4096, [[1, stored.subarray(0, stored.byteLength - 4)]])))
        .rejects.toThrow(/corrupt/);
    });

    it('rejects zlib data followed by junk', async () => {
      const stored = await zlib(new Uint8Array(4096));
      const withJunk = new Uint8Array(stored.byteLength + 3);
      withJunk.set(stored);
      withJunk.set([1, 2, 3], stored.byteLength);
      await expect(decodeHiddenState(frameOf(dtypeCode.uint8, 4096, [[1, withJunk]])))
        .rejects.toThrow(/corrupt/);
    });

    it('rejects a compressed plane that is not smaller than the raw plane (non-canonical)', async () => {
      await expect(decodeHiddenState(frameOf(dtypeCode.uint8, 8, [[1, new Uint8Array(8)]])))
        .rejects.toThrow(/not smaller/);
    });

    it('rejects a declared size beyond deflate\'s 1032:1 limit before allocating it', async () => {
      await expect(decodeHiddenState(frameOf(dtypeCode.uint8, 1_000_000, [[1, new Uint8Array(20)]])))
        .rejects.toThrow(/more output than deflate/);
    });

    it.each([
      ['an unknown dtype code', () => frameOf(99, 2, [[0, new Uint8Array(1)], [0, new Uint8Array(1)]]), /dtype code/],
      ['non-zero reserved bytes', () => frameOf(dtypeCode.uint8, 1, [[0, new Uint8Array(1)]], 1), /reserved/],
      ['a raw plane of the wrong length', () => frameOf(dtypeCode.uint8, 4, [[0, new Uint8Array(3)]]), /raw plane length/],
      ['an unknown plane mode', () => frameOf(dtypeCode.uint8, 1, [[7, new Uint8Array(1)]]), /plane mode/],
      ['a raw length that is not whole float16 elements', () => frameOf(dtypeCode.float16, 3, []), /whole number/],
      ['a missing second plane', () => frameOf(dtypeCode.float16, 2, [[0, new Uint8Array(1)]]), /truncated/],
    ] as const)('rejects %s', async (_label, build, message) => {
      await expect(decodeHiddenState(build())).rejects.toThrow(message);
    });

    it('rejects a frame larger than maxDecodedBytes allows before copying it', async () => {
      const big = new Uint8Array(12 + 20 + 1024 + 1);
      await expect(decodeHiddenState(big, { maxDecodedBytes: 1024 })).rejects.toThrow(/larger than/);
    });

    it.each([0, -1, 1.5, Number.NaN])('rejects maxDecodedBytes %s', async (value) => {
      const frame = await validFrame();
      await expect(decodeHiddenState(frame, { maxDecodedBytes: value })).rejects.toThrow(/maxDecodedBytes/);
    });
  });
});
