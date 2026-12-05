import { TestBed } from '@angular/core/testing';
import {
  RECORDS,
  type RecordData,
  Timestamp,
  defineRecord,
  isCollectionHome,
  isSealed,
} from '@mossgoblin/schema';
import { z } from 'zod';
import { DELETED, FakeStamp } from '../testing/fake-db';
import { RECORD_TIME, describeRecord, recordStores } from '../testing/records';
import { TEST_NOTE_KEY } from '../testing/sealed';
import { HELD_RECORDS_KEY } from './records';

// The app's records (2026-12-05, #392). Every registered collection
// record runs the standard cases (testing/records.ts), so a new record
// gets them by being registered; below, what the store does that no
// registered record shows yet: an upgrade on read, deletes, a held
// write kept across a reload and kept for its own gardener.

for (const def of RECORDS) if (isCollectionHome(def.home)) describeRecord(def);

/** A made-up record at version 2, shaped as Kitchen's will be. */
const Shelf = z.object({
  v: z.literal(2),
  names: z.array(z.string()).min(1),
  note: z.string().optional(),
  stock: z.enum(['have', 'out']).optional(),
  bins: z.record(z.string(), z.object({ label: z.string(), at: Timestamp })),
  updatedAt: Timestamp,
});
const shelf = defineRecord({
  name: 'Shelf',
  module: 'kitchen',
  home: { collection: 'shelves', id: { pattern: 's-[a-z0-9]{1,20}' } },
  schema: Shelf,
  version: 2,
  upgrade: {
    0: (old) => ({ ...old, v: 1, names: old['names'] ?? [old['name']] }),
    1: (old) => ({ ...old, v: 2, bins: old['bins'] ?? {} }),
  },
  sealed: ['names', 'note', 'bins.*.label'],
  sealedLists: ['names'],
  maps: { bins: { maxKeys: 50 } },
  example: (now) => ({ id: 's-1', data: { v: 2, names: ['salt'], bins: {}, updatedAt: now() } }),
  worstCase: (now) => ({
    id: 's-1',
    writes: [{ v: 2, names: ['salt'], bins: {}, updatedAt: now() }],
  }),
});

describeRecord(shelf);

describe('RecordStore', () => {
  it('reads an old version upgraded, and leaves it stored as it was', () => {
    const { db, stores } = recordStores({ key: TEST_NOTE_KEY });
    db.put('users/u1/shelves/s-1', { name: 'salt', updatedAt: new FakeStamp(1) });
    const read = stores.of(shelf).listenDoc('u1', 's-1').read();
    expect(read?.storedVersion).toBe(0);
    expect(read?.value?.names).toEqual(['salt']);
    expect(read?.value?.bins).toEqual({});
    expect(db.server.get('users/u1/shelves/s-1')).not.toHaveProperty('v');
  });

  it('deletes the paths named in remove, in the same merge', () => {
    const { db, stores } = recordStores({ key: TEST_NOTE_KEY });
    const store = stores.of(shelf);
    store.create('u1', 's-1', {
      v: 2,
      names: ['salt'],
      note: 'top',
      bins: { a: { label: 'left', at: RECORD_TIME } },
      updatedAt: RECORD_TIME,
    });
    store.write('u1', 's-1', { stock: 'out' }, { remove: ['note', 'bins.a'] });
    const last = db.writes[db.writes.length - 1];
    expect(last.merge).toBe(true);
    expect(last.data?.['note']).toBe(DELETED);
    expect((last.data?.['bins'] as RecordData)['a']).toBe(DELETED);
    const stored = db.server.get('users/u1/shelves/s-1')!;
    expect(stored).not.toHaveProperty('note');
    expect(stored['bins']).toEqual({});
    expect(stored['stock']).toBe('out');
    expect((stored['names'] as string[]).every(isSealed)).toBe(true);
  });

  it('writes a time as a Firestore time', () => {
    const { db, stores } = recordStores({ key: TEST_NOTE_KEY });
    stores.of(shelf).write('u1', 's-1', { updatedAt: RECORD_TIME });
    expect(db.server.get('users/u1/shelves/s-1')?.['updatedAt']).toEqual(
      new FakeStamp(RECORD_TIME.getTime()),
    );
  });

  it('writes plain fields at once without the key', () => {
    const { db, stores } = recordStores();
    expect(stores.of(shelf).write('u1', 's-1', { stock: 'have' }).held).toBe(false);
    expect(db.server.get('users/u1/shelves/s-1')).toEqual({ stock: 'have' });
  });

  it('keeps a held write across a reload, and writes it for its own gardener only', () => {
    const storage = new Map<string, string>();
    const kept: Storage = {
      get length() {
        return storage.size;
      },
      clear: () => storage.clear(),
      getItem: (k) => storage.get(k) ?? null,
      key: (i) => [...storage.keys()][i] ?? null,
      removeItem: (k) => void storage.delete(k),
      setItem: (k, v) => void storage.set(k, String(v)),
    };
    const first = recordStores({ storage: kept });
    first.stores
      .of(shelf)
      .write('u1', 's-1', { note: 'top shelf', bins: { a: { label: 'left', at: RECORD_TIME } } });
    expect(storage.get(HELD_RECORDS_KEY)).toContain('top shelf');
    TestBed.resetTestingModule();
    // Another gardener signs in with a key here: it is not his to write.
    const other = recordStores({ storage: kept, uid: 'u2', key: TEST_NOTE_KEY });
    other.stores.of(shelf);
    other.key.set(TEST_NOTE_KEY);
    TestBed.tick();
    expect(other.db.server.size).toBe(0);
    expect(storage.get(HELD_RECORDS_KEY)).toBeDefined();
    TestBed.resetTestingModule();
    // His own load, with the key: written sealed, the time a time.
    const back = recordStores({ storage: kept, key: TEST_NOTE_KEY });
    back.stores.of(shelf);
    back.key.set(TEST_NOTE_KEY);
    TestBed.tick();
    const stored = back.db.server.get('users/u1/shelves/s-1')!;
    expect(isSealed(stored['note'])).toBe(true);
    const bin = (stored['bins'] as Record<string, RecordData>)['a'];
    expect(isSealed(bin['label'])).toBe(true);
    expect(bin['at']).toEqual(new FakeStamp(RECORD_TIME.getTime()));
    expect(storage.has(HELD_RECORDS_KEY)).toBe(false);
  });
});
