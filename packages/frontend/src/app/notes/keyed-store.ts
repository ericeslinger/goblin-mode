// The device's storage as a module over NotesService's context sees it
// (#349 pass 4, 2026-12-02, review of #369): only the keys that module
// owns, so the public copy's writes cannot read or drop the pending
// concepts, nor either of them the held saves (`goblin.pendingSaves`)
// or any other key. The keys are its type, so the compiler refuses
// another; one reached for anyway (a cast) throws, and the store is
// left as it was.
import type { LocalStore } from '../platform/local-store';

/** `LocalStore`'s calls, for keys `K` only. */
export interface KeyedStore<K extends string> {
  get<T>(key: K): T | undefined;
  set(key: K, value: unknown): void;
  remove(key: K): void;
}

/** `store()` (read when used) reaching only `keys`. */
export function keyedStore<const K extends string>(
  store: () => Pick<LocalStore, 'get' | 'set' | 'remove'>,
  keys: readonly K[],
): KeyedStore<K> {
  const own = (key: string): void => {
    if (!(keys as readonly string[]).includes(key)) {
      throw new Error(`not a key this module may reach: ${key}`);
    }
  };
  return {
    get: <T>(key: K): T | undefined => {
      own(key);
      return store().get<T>(key);
    },
    set: (key: K, value: unknown): void => {
      own(key);
      store().set(key, value);
    },
    remove: (key: K): void => {
      own(key);
      store().remove(key);
    },
  };
}
