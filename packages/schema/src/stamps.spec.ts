import { describe, expect, it } from 'vitest';
import { millisOf } from './stamps';

describe('millisOf (#349)', () => {
  it('reads anything with a toMillis method, as a Timestamp', () => {
    expect(millisOf({ toMillis: () => 1234 })).toBe(1234);
    class Stamp {
      constructor(private readonly ms: number) {}
      toMillis() {
        return this.ms;
      }
    }
    expect(millisOf(new Stamp(5678))).toBe(5678);
  });

  it('is undefined for anything else', () => {
    for (const v of [undefined, null, 0, 1234, 'x', new Date(1234), {}, [], { toMillis: 5 }]) {
      expect(millisOf(v)).toBeUndefined();
    }
  });
});
