import { describe, expect, it } from 'vitest';
import {
  classifyOwnerActivity,
  OwnerYieldController,
  type OwnerActivitySample,
} from '../src/owner-yield.js';

const calm: Omit<OwnerActivitySample, 'now'> = { presence: 'idle', pressure: 'nominal' };

describe('classifyOwnerActivity', () => {
  it.each([
    ['owner away and no pressure', { presence: 'idle', pressure: 'nominal' }, 'full'],
    ['screen locked', { presence: 'locked', pressure: 'fair' }, 'full'],
    ['signals unavailable', { presence: 'unknown', pressure: 'unknown' }, 'full'],
    ['owner at the keyboard, machine relaxed', { presence: 'active', pressure: 'nominal' }, 'reduced'],
    ['serious pressure while owner is away', { presence: 'idle', pressure: 'serious' }, 'reduced'],
    ['our own runs got 1.5x slower', { presence: 'unknown', pressure: 'unknown', slowdownRatio: 1.5 }, 'reduced'],
    ['owner active and serious pressure', { presence: 'active', pressure: 'serious' }, 'yield'],
    ['owner active and our runs slowed', { presence: 'active', pressure: 'nominal', slowdownRatio: 1.3 }, 'yield'],
    ['critical pressure even if owner is away', { presence: 'idle', pressure: 'critical' }, 'yield'],
    ['our runs take twice as long', { presence: 'idle', pressure: 'nominal', slowdownRatio: 2 }, 'yield'],
  ] as const)('%s -> %s', (_label, sample, level) => {
    expect(classifyOwnerActivity(sample).level).toBe(level);
  });

  it('explains which signals drove the level', () => {
    expect(classifyOwnerActivity({ presence: 'active', pressure: 'serious' }).reasons).toEqual([
      'owner-active',
      'pressure-serious',
    ]);
  });

  it.each([
    ['an unknown presence', { presence: 'away', pressure: 'nominal' }],
    ['an unknown pressure', { presence: 'idle', pressure: 'high' }],
    ['a non-finite slowdown', { presence: 'idle', pressure: 'nominal', slowdownRatio: Number.NaN }],
    ['a zero slowdown', { presence: 'idle', pressure: 'nominal', slowdownRatio: 0 }],
  ])('rejects %s', (_label, sample) => {
    expect(() => classifyOwnerActivity(sample as never)).toThrow();
  });
});

describe('OwnerYieldController', () => {
  it('starts at full share', () => {
    const controller = new OwnerYieldController();
    expect(controller.observe({ now: 0, ...calm })).toMatchObject({ level: 'full', shareScale: 1 });
  });

  it('backs off immediately when the owner starts working', () => {
    const controller = new OwnerYieldController();
    controller.observe({ now: 0, ...calm });
    expect(controller.observe({ now: 100, presence: 'active', pressure: 'nominal' }))
      .toMatchObject({ level: 'reduced', shareScale: 0.5 });
    expect(controller.observe({ now: 200, presence: 'active', pressure: 'critical' }))
      .toMatchObject({ level: 'yield', shareScale: 0 });
  });

  it('jumps straight from full to yield when contention is severe', () => {
    const controller = new OwnerYieldController();
    controller.observe({ now: 0, ...calm });
    expect(controller.observe({ now: 1, presence: 'idle', pressure: 'critical' }).level).toBe('yield');
  });

  it('returns only after calmMs of calm, one level at a time', () => {
    const controller = new OwnerYieldController({ calmMs: 1_000 });
    controller.observe({ now: 0, presence: 'active', pressure: 'critical' });
    expect(controller.observe({ now: 500, ...calm }).level).toBe('yield');
    expect(controller.observe({ now: 999, ...calm }).level).toBe('yield');
    expect(controller.observe({ now: 1_000, ...calm }).level).toBe('reduced');
    expect(controller.observe({ now: 1_500, ...calm }).level).toBe('reduced');
    expect(controller.observe({ now: 2_000, ...calm }).level).toBe('full');
  });

  it('restarts the calm timer when the owner comes back during the wait', () => {
    const controller = new OwnerYieldController({ calmMs: 1_000 });
    controller.observe({ now: 0, presence: 'active', pressure: 'nominal' });
    controller.observe({ now: 600, ...calm });
    controller.observe({ now: 700, presence: 'active', pressure: 'nominal' });
    expect(controller.observe({ now: 1_600, ...calm }).level).toBe('reduced');
    expect(controller.observe({ now: 2_600, ...calm }).level).toBe('full');
  });

  it('stops at reduced while the owner stays at the keyboard after contention ends', () => {
    const controller = new OwnerYieldController({ calmMs: 1_000 });
    controller.observe({ now: 0, presence: 'active', pressure: 'critical' });
    controller.observe({ now: 10, presence: 'active', pressure: 'nominal' });
    expect(controller.observe({ now: 1_010, presence: 'active', pressure: 'nominal' }).level).toBe('reduced');
    expect(controller.observe({ now: 5_000, presence: 'active', pressure: 'nominal' }).level).toBe('reduced');
  });

  it('rejects time going backwards', () => {
    const controller = new OwnerYieldController();
    controller.observe({ now: 10, ...calm });
    expect(() => controller.observe({ now: 9, ...calm })).toThrow(/monotonic/);
  });

  it('rejects a negative or non-finite calmMs', () => {
    expect(() => new OwnerYieldController({ calmMs: -1 })).toThrow();
    expect(() => new OwnerYieldController({ calmMs: Number.POSITIVE_INFINITY })).toThrow();
  });
});
