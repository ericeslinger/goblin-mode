import { computed } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import {
  HabitDef,
  RECORDS,
  type RecordData,
  RecordMapKey,
  SEALED_STAND_IN,
  Timestamp,
  defineRecord,
  isCollectionHome,
  isSealed,
  sealRecord,
  sealedText,
} from '@mossgoblin/schema';
import { z } from 'zod';
import { DELETED, FakeDb, FakeStamp } from '../testing/fake-db';
import { RECORD_TIME, describeRecord, recordStores } from '../testing/records';
import { TEST_NOTE_KEY } from '../testing/sealed';
import { HELD_RECORDS_KEY, HELD_RECORDS_MAX_AGE_MS, type HeldWrite } from './records';

// The app's records (2026-12-05, #392; review of #395). Every registered
// collection record runs the standard cases (testing/records.ts), so a
// new record gets them by being registered; below, what the store does
// that no registered record shows yet: an upgrade on read, deletes, a
// held write kept across a reload, for its own gardener, beside another
// tab's, kept when refused or held too long, and a batch across records.

for (const def of RECORDS) if (isCollectionHome(def.home)) describeRecord(def);

/**
 * A made-up record at version 2, shaped as Kitchen's will be: version 1
 * added `stock`, version 2 a `label` made from the first name's text.
 */
const Shelf = z.object({
  v: z.literal(2),
  names: z.array(sealedText()).min(1).max(20),
  note: sealedText().optional(),
  stock: z.enum(['have', 'out']).optional(),
  bins: z.record(RecordMapKey, z.object({ label: sealedText(), at: Timestamp })).optional(),
  label: sealedText().optional(),
  updatedAt: Timestamp,
});
const shelf = defineRecord({
  name: 'Shelf',
  module: 'kitchen',
  home: { collection: 'shelves', id: { pattern: 's-[a-z0-9]{1,20}' } },
  schema: Shelf,
  version: 2,
  upgrade: {
    0: (old) => (old['stock'] === undefined ? { ...old, stock: 'have' } : old),
    1: (old) => {
      const first = (old['names'] as unknown[] | undefined)?.[0];
      if (old['label'] !== undefined || typeof first !== 'string') return old;
      return { ...old, label: first.toUpperCase() };
    },
  },
  sealed: ['names', 'note', 'bins.*.label', 'label'],
  sealedLists: ['names'],
  maps: { bins: { maxKeys: 50 } },
  bounds: { names: { min: 1, max: 20 }, note: { max: 4000 }, label: { max: 4000 } },
  example: (now) => ({
    id: 's-1',
    data: {
      v: 2,
      names: [SEALED_STAND_IN],
      note: SEALED_STAND_IN,
      label: SEALED_STAND_IN,
      bins: { a: { label: SEALED_STAND_IN, at: now() } },
      updatedAt: now(),
    },
  }),
  worstCase: (now) => ({
    id: 's-1',
    writes: [{ v: 2, names: [SEALED_STAND_IN], updatedAt: now() }],
  }),
});

describeRecord(shelf);

/** A Storage over `m`, which outlives a TestBed: a reload, or a second tab. */
function storageOver(m: Map<string, string>): Storage {
  return {
    get length() {
      return m.size;
    },
    clear: () => m.clear(),
    getItem: (k) => m.get(k) ?? null,
    key: (i) => [...m.keys()][i] ?? null,
    removeItem: (k) => void m.delete(k),
    setItem: (k, v) => void m.set(k, String(v)),
  };
}

const keptIn = (m: Map<string, string>): Record<string, HeldWrite> =>
  JSON.parse(m.get(HELD_RECORDS_KEY) ?? '{}');

describe('RecordStore', () => {
  it('reads an old version upgraded from its opened text, and leaves it stored as it was', () => {
    const { db, stores } = recordStores({ key: TEST_NOTE_KEY });
    const store = stores.of(shelf);
    store.write('u1', 's-1', { names: ['salt'], updatedAt: RECORD_TIME });
    const sealed = db.server.get('users/u1/shelves/s-1')!;
    db.put('users/u1/shelves/s-1', { names: sealed['names'], updatedAt: new FakeStamp(1) });
    const read = store.listenDoc('u1', 's-1').read();
    expect(read?.storedVersion).toBe(0);
    expect(read?.value?.names).toEqual(['salt']);
    expect(read?.value?.label).toBe('SALT');
    expect(db.server.get('users/u1/shelves/s-1')).not.toHaveProperty('v');
  });

  it('deletes the paths named in remove, in the same merge', () => {
    const { db, stores } = recordStores({ key: TEST_NOTE_KEY });
    const store = stores.of(shelf);
    store.create('u1', 's-1', {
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

  it('writes plain fields at once without the key, stamping v once read', async () => {
    const { db, stores } = recordStores();
    expect(stores.of(shelf).write('u1', 's-1', { stock: 'have' }).held).toBe(false);
    // Never heard: written at once without v, then stamped from the cache.
    expect(db.server.get('users/u1/shelves/s-1')).toEqual({ stock: 'have' });
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(db.server.get('users/u1/shelves/s-1')).toEqual({ stock: 'have', v: 2 });
  });

  it('stamps a document it has heard, or one its whole collection says is new, at once', () => {
    const { db, stores } = recordStores({ key: TEST_NOTE_KEY });
    const store = stores.of(shelf);
    store.listen('u1').reads();
    store.write('u1', 's-1', { stock: 'have' });
    expect(db.writes[0].data?.['v']).toBe(2);
    expect(db.getDoc).not.toHaveBeenCalled();
  });

  // Carried from the review of #396 (#392 stage 2c, 2026-12-05): a
  // collection heard whole from the cache alone does not say a document
  // is new; the server's answer does.
  it('takes a document missing from the collection as new only once the server answered', () => {
    const db = new FakeDb({ cacheFirst: true });
    const { stores } = recordStores({ key: TEST_NOTE_KEY, db });
    const store = stores.of(shelf);
    const live = store.listen('u1');
    expect(live.heard()).toBe(true);
    store.write('u1', 's-1', { stock: 'have' });
    expect(db.writes[0].data).toEqual({ stock: 'have' });
    db.serve();
    store.write('u1', 's-2', { stock: 'have' });
    expect(db.writes.at(-1)!.data?.['v']).toBe(2);
  });

  it('stamps an older document forward once read, its upgrade from its opened text', async () => {
    const { db, stores } = recordStores({ key: TEST_NOTE_KEY });
    const store = stores.of(shelf);
    // Another device's older build left it at version 0, unheard here.
    const names = [sealRecord(shelf, TEST_NOTE_KEY, 'u1', 's-1', { names: ['salt'] })['names']];
    db.put('users/u1/shelves/s-1', { names: names[0], updatedAt: new FakeStamp(1) });
    store.write('u1', 's-1', { stock: 'out' });
    expect(db.writes[0].data).toEqual({ stock: 'out' });
    for (let i = 0; i < 10; i++) await Promise.resolve();
    const stored = db.server.get('users/u1/shelves/s-1')!;
    expect(stored['v']).toBe(2);
    expect(isSealed(stored['label'])).toBe(true);
  });

  it('is made from inside a computed without writing a signal there', () => {
    const { stores } = recordStores({ key: TEST_NOTE_KEY });
    const made = computed(() => stores.of(shelf).def.name);
    expect(made()).toBe('Shelf');
  });

  it('refuses a record whose text another module seals', () => {
    const { stores } = recordStores({ key: TEST_NOTE_KEY });
    const padded = defineRecord({ ...shelf, sealedBy: 'shelf-label.ts' });
    expect(() => stores.of(padded)).toThrow(/sealed by shelf-label.ts/);
  });

  it('keeps a held write across a reload, and writes it for its own gardener only', () => {
    const storage = new Map<string, string>();
    const kept = storageOver(storage);
    const first = recordStores({ storage: kept });
    first.stores
      .of(shelf)
      .write('u1', 's-1', { note: 'top shelf', bins: { a: { label: 'left', at: RECORD_TIME } } });
    // Held as written, plain on this device until the key comes, as a
    // note's save is (DESIGN.md, Records and note meta, The app).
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

  it('keeps what another tab holds when this one holds too', () => {
    const storage = new Map<string, string>();
    const a = recordStores({ storage: storageOver(storage) });
    const storeA = a.stores.of(shelf);
    TestBed.resetTestingModule();
    const b = recordStores({ storage: storageOver(storage) });
    b.stores.of(shelf).write('u1', 's-2', { note: 'from tab b' });
    // Tab a, loaded before b held anything, holds after it.
    storeA.write('u1', 's-1', { note: 'from tab a' });
    const notes = Object.values(keptIn(storage)).map((w) => w.set['note']);
    expect(notes.sort()).toEqual(['from tab a', 'from tab b']);
  });

  it('keeps a held write the server refuses, with its text, and holds later ones behind it', async () => {
    const storage = new Map<string, string>();
    const { db, key, stores } = recordStores({ storage: storageOver(storage) });
    const store = stores.of(shelf);
    store.write('u1', 's-1', { note: 'top shelf' });
    db.refuse('users/u1/shelves/s-1');
    db.offline();
    key.set(TEST_NOTE_KEY);
    TestBed.tick();
    expect(stores.waitingForKey()).toBe(false);
    db.online();
    await Promise.resolve();
    await Promise.resolve();
    expect(stores.failed()).toEqual([
      expect.objectContaining({ collection: 'shelves', id: 's-1', failed: 'refused' }),
    ]);
    expect(JSON.stringify(stores.failed())).not.toContain('top shelf');
    expect(storage.get(HELD_RECORDS_KEY)).toContain('top shelf');
    // A later write to it waits behind it, and is not laid over reads.
    expect(store.write('u1', 's-1', { stock: 'out' })).toEqual({ held: true });
    // Let go only by the gardener's act.
    stores.discard(stores.failed()[0].key);
    expect(storage.get(HELD_RECORDS_KEY)).not.toContain('top shelf');
  });

  it('sets aside, never drops, a write held past the age limit', () => {
    const storage = new Map<string, string>();
    const old = Date.now() - HELD_RECORDS_MAX_AGE_MS - 1;
    const held: HeldWrite = {
      uid: 'u1',
      collection: 'shelves',
      id: 's-1',
      set: { note: 'old words' },
      at: old,
      seq: 0,
    };
    storage.set(HELD_RECORDS_KEY, JSON.stringify({ k1: held }));
    const { db, stores, key } = recordStores({ storage: storageOver(storage) });
    stores.of(shelf);
    key.set(TEST_NOTE_KEY);
    TestBed.tick();
    expect(db.server.size).toBe(0);
    expect(stores.failed()).toEqual([
      {
        key: 'k1',
        collection: 'shelves',
        id: 's-1',
        at: old,
        failed: 'held too long to write unseen',
      },
    ]);
    expect(storage.get(HELD_RECORDS_KEY)).toContain('old words');
  });
});

describe('RecordStores.batch', () => {
  it('writes several records in one commit, all or none', () => {
    const { db, stores } = recordStores({ key: TEST_NOTE_KEY });
    const out = stores.batch('u1', [
      { def: shelf, id: 's-1', set: { names: ['salt'], updatedAt: RECORD_TIME }, create: true },
      { def: shelf, id: 's-2', set: { stock: 'out' } },
      { def: HabitDef, id: 'h1', set: { archived: true } },
    ]);
    expect(out.held).toBe(false);
    expect(db.commit).toHaveBeenCalledTimes(1);
    const batches = new Set(db.writes.map((w) => w.batch));
    expect(batches.size).toBe(1);
    expect(db.writes.map((w) => w.path)).toEqual([
      'users/u1/shelves/s-1',
      'users/u1/shelves/s-2',
      'users/u1/habits/h1',
    ]);
    expect(isSealed((db.server.get('users/u1/shelves/s-1')!['names'] as string[])[0])).toBe(true);
  });

  it('refuses the whole batch before writing any of it', () => {
    const { db, stores } = recordStores({ key: TEST_NOTE_KEY });
    expect(() =>
      stores.batch('u1', [
        { def: shelf, id: 's-1', set: { stock: 'out' } },
        { def: shelf, id: '~bad~', set: { names: ['x'], updatedAt: RECORD_TIME }, create: true },
      ]),
    ).toThrow(/not an id/);
    expect(() =>
      stores.batch('u1', [
        { def: shelf, id: 's-1', set: { stock: 'out' } },
        { def: shelf, id: 's-1', set: { stock: 'have' } },
      ]),
    ).toThrow(/each record once/);
    expect(db.writes).toEqual([]);
  });

  it('holds the whole batch for the key, and writes it as one when it comes', () => {
    const { db, key, stores } = recordStores();
    stores.of(shelf);
    const out = stores.batch('u1', [
      { def: shelf, id: 's-1', set: { note: 'top' } },
      { def: shelf, id: 's-2', set: { stock: 'out' } },
    ]);
    expect(out).toEqual({ held: true });
    expect(db.writes).toEqual([]);
    key.set(TEST_NOTE_KEY);
    TestBed.tick();
    expect(db.commit).toHaveBeenCalledTimes(1);
    expect(new Set(db.writes.map((w) => w.batch)).size).toBe(1);
    expect(isSealed(db.server.get('users/u1/shelves/s-1')?.['note'])).toBe(true);
    expect(db.server.get('users/u1/shelves/s-2')?.['stock']).toBe('out');
  });
});
