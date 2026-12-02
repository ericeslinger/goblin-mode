import { keyedStore } from './keyed-store';

// The store a module over NotesService's context gets (#349 pass 4,
// review of #369): its own keys reach storage; any other is refused
// before storage is touched.
describe('keyedStore', () => {
  const backing = () => {
    const data = new Map<string, unknown>([['goblin.pendingSaves', { a: 1 }]]);
    const calls: string[] = [];
    const store = {
      get: <T>(key: string) => {
        calls.push(`get ${key}`);
        return data.get(key) as T | undefined;
      },
      set: (key: string, value: unknown) => {
        calls.push(`set ${key}`);
        data.set(key, value);
      },
      remove: (key: string) => {
        calls.push(`remove ${key}`);
        data.delete(key);
      },
    };
    return { data, calls, store };
  };

  it('reads, writes and removes its own keys', () => {
    const { data, calls, store } = backing();
    const own = keyedStore(() => store, ['goblin.publicCopyWrites']);
    own.set('goblin.publicCopyWrites', { x: 1 });
    expect(own.get('goblin.publicCopyWrites')).toEqual({ x: 1 });
    own.remove('goblin.publicCopyWrites');
    expect(data.has('goblin.publicCopyWrites')).toBe(false);
    expect(calls).toEqual([
      'set goblin.publicCopyWrites',
      'get goblin.publicCopyWrites',
      'remove goblin.publicCopyWrites',
    ]);
  });

  it('refuses any other key, and leaves storage as it was', () => {
    const { data, calls, store } = backing();
    const own = keyedStore(() => store, ['goblin.pendingConcepts', 'goblin.pendingMoods']);
    // A key outside its type is a compile error; a cast is how one gets here.
    const other = 'goblin.pendingSaves' as 'goblin.pendingConcepts';
    expect(() => own.get(other)).toThrow(/goblin\.pendingSaves/);
    expect(() => own.set(other, {})).toThrow(/goblin\.pendingSaves/);
    expect(() => own.remove(other)).toThrow(/goblin\.pendingSaves/);
    expect(calls).toEqual([]);
    expect(data.get('goblin.pendingSaves')).toEqual({ a: 1 });
  });

  it('reads the store when used, not when made', () => {
    let current: ReturnType<typeof backing> | undefined;
    const own = keyedStore(() => current!.store, ['goblin.publicCopyWrites']);
    current = backing();
    own.set('goblin.publicCopyWrites', 1);
    expect(current.data.get('goblin.publicCopyWrites')).toBe(1);
  });
});
