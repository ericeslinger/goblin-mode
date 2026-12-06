// Spec-support helpers; never imported from production code.
//
// `describeRecord(def)` (2026-12-05, #392; DESIGN.md, Records and note
// meta): the cases every registered record's store must pass, over
// `FakeDb` with the test note key, so a new record gets its store specs
// by being registered. A module's spec calls it once and adds its own.
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import {
  type DataKey,
  type RecordData,
  type RecordDef,
  fieldOptional,
  isCollectionHome,
  isSealed,
  sealRecord,
  sealedPathsIn,
} from '@mossgoblin/schema';
import type { User } from 'firebase/auth';
import { AuthService } from '../auth.service';
import { HELD_RECORDS_KEY, RecordStores } from '../data/records';
import { NoteKeyService } from '../notes/note-key.service';
import { LocalStore } from '../platform/local-store';
import { STORAGE } from '../platform/platform';
import { FakeDb, provideFakeDb } from './fake-db';
import { TEST_NOTE_KEY } from './sealed';

/** A fixed moment the examples are made at. */
export const RECORD_TIME = new Date('2026-12-05T12:00:00Z');

/** A Storage in memory, so held writes never leak from one spec to the next. */
function memoryStorage(): Storage {
  const m = new Map<string, string>();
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

/** A RecordStores over a FakeDb, signed in as `uid`, with the key given or none. */
export function recordStores(
  opts: { key?: DataKey; uid?: string; storage?: Storage; db?: FakeDb } = {},
) {
  const db = opts.db ?? new FakeDb();
  const key = signal<DataKey | undefined>(opts.key);
  const user = signal<User | null | undefined>({ uid: opts.uid ?? 'u1' } as User);
  TestBed.configureTestingModule({
    providers: [
      ...provideFakeDb(db),
      { provide: NoteKeyService, useValue: { key, unconfigured: signal(false) } },
      { provide: AuthService, useValue: { user } },
      { provide: STORAGE, useValue: opts.storage ?? memoryStorage() },
    ],
  });
  const stores = TestBed.inject(RecordStores);
  TestBed.tick();
  return { db, key, user, stores, local: TestBed.inject(LocalStore) };
}

/**
 * A concrete path for each sealed pattern of `def` the example has room
 * for: `*` a key its map already holds (an entry's other fields are the
 * example's), a whole field as it is; and whether it holds a list.
 */
function concrete(def: RecordDef, example: RecordData): { path: string; list: boolean }[] {
  return def.sealed.flatMap((p) => {
    const parts = p.split('.');
    const out: string[] = [];
    for (let i = 0; i < parts.length; i++) {
      if (parts[i] !== '*') {
        out.push(parts[i]);
        continue;
      }
      const had = Object.keys((get(example, out.join('.')) as object | undefined) ?? {});
      if (!had.length) return [];
      out.push(had[0]);
    }
    return [{ path: out.join('.'), list: def.sealedLists.includes(p) }];
  });
}

/** The example with words at each sealed path, and the words. */
function withWords(def: RecordDef, example: RecordData) {
  const words = concrete(def, example).map((c, i) => ({
    ...c,
    text: c.list ? [`words ${i}`] : `words ${i}`,
  }));
  return { data: words.reduce((d, w) => at(d, w.path, w.text), example), words };
}

/** A field of the example to write again: never `v`, which a writer leaves alone. */
const otherField = (example: RecordData) => Object.keys(example).find((k) => k !== 'v')!;

/** `data` with `value` at dotted `path`. */
function at(data: RecordData, path: string, value: unknown): RecordData {
  const [head, ...rest] = path.split('.');
  if (!rest.length) return { ...data, [head]: value };
  const inner = (data[head] as RecordData | undefined) ?? {};
  return { ...data, [head]: at({ ...inner }, rest.join('.'), value) };
}

/** The value at dotted `path`. */
const get = (data: unknown, path: string): unknown =>
  path
    .split('.')
    .reduce<unknown>(
      (v, p) => (v && typeof v === 'object' ? (v as RecordData)[p] : undefined),
      data,
    );

/**
 * The standard cases for `def`'s store: a round trip with sealed text,
 * writes only ever merges carrying the version, a newer build's field
 * and version kept, an older version brought forward, a write of sealed
 * text held without the key, read through it, and sent sealed when it
 * comes, a map never wiped by an empty one, a dotted key refused, a bad
 * map entry dropped and not the record. A record whose text another
 * module seals (`sealedBy`) is refused a store instead.
 */
export function describeRecord(def: RecordDef): void {
  const home = def.home;
  if (!isCollectionHome(home)) throw new RangeError(`${def.name} is note meta`);
  const now = () => RECORD_TIME;

  if (def.sealedBy) {
    describe(`the ${def.name} store (registered record)`, () => {
      it(`is refused: its text is sealed by ${def.sealedBy}`, () => {
        const { stores } = recordStores({ key: TEST_NOTE_KEY });
        expect(() => stores.of(def)).toThrow(/sealed by/);
      });
    });
    return;
  }

  describe(`the ${def.name} store (registered record)`, () => {
    const example = def.example(now);
    const path = `users/u1/${home.collection}/${example.id}`;
    // The example is the stored form; a writer sends words where it is sealed.
    const { data: worded, words } = withWords(def, example.data);
    const versioned = def.version >= 1;

    it('writes a record and reads it back, its sealed text sealed and opened', () => {
      const { db, stores } = recordStores({ key: TEST_NOTE_KEY });
      const store = stores.of(def);
      const made = store.create('u1', example.id, worded);
      expect(made.held).toBe(false);
      const stored = db.server.get(path)!;
      for (const { value } of sealedPathsIn(def, stored)) {
        expect([value].flat().every((v) => isSealed(v))).toBe(true);
      }
      const read = store.listenDoc('u1', example.id).read();
      expect(read?.problem).toBeUndefined();
      expect(read?.value).toBeDefined();
      for (const w of words) expect(get(read!.value, w.path)).toEqual(w.text);
    });

    it('sends only merges, each carrying the version, never a whole document', () => {
      const { db, stores } = recordStores({ key: TEST_NOTE_KEY });
      const store = stores.of(def);
      // Its collection heard whole, so a document not in it is new here.
      store.listen('u1').reads();
      store.create('u1', example.id, worded);
      const field = otherField(example.data);
      store.write('u1', example.id, { [field]: worded[field] });
      expect(db.writes.length).toBeGreaterThan(0);
      for (const w of db.writes) {
        expect({ op: w.op, merge: w.merge }).toEqual({ op: 'set', merge: true });
        if (versioned) expect(w.data?.['v']).toBe(def.version);
        else expect(w.data).not.toHaveProperty('v');
      }
      // No whole-document set to call.
      expect((store as unknown as Record<string, unknown>)['set']).toBeUndefined();
    });

    it('keeps a field and the version a newer build wrote when this one writes', () => {
      const { db, stores } = recordStores({ key: TEST_NOTE_KEY });
      const store = stores.of(def);
      store.listen('u1').reads();
      store.create('u1', example.id, worded);
      db.put(path, {
        ...db.server.get(path),
        zzNewer: 'kept',
        ...(versioned ? { v: def.version + 1 } : {}),
      });
      const read = store.listenDoc('u1', example.id).read();
      expect(read?.value).toBeDefined();
      if (versioned) expect(read?.newer).toBe(true);
      const field = otherField(example.data);
      store.write('u1', example.id, { [field]: worded[field] });
      expect(db.server.get(path)?.['zzNewer']).toBe('kept');
      // Heard at a newer version, its v is left as stored: never lowered.
      if (versioned) {
        expect(db.writes[db.writes.length - 1].data).not.toHaveProperty('v');
        expect(db.server.get(path)?.['v']).toBe(def.version + 1);
      }
    });

    it.runIf(versioned)('brings a document heard at an older version forward', () => {
      const { db, stores } = recordStores({ key: TEST_NOTE_KEY });
      const store = stores.of(def);
      const older = sealRecord(def, TEST_NOTE_KEY, 'u1', example.id, worded);
      db.put(path, { ...(asTimes(db, older) as RecordData), v: def.version - 1 });
      store.listenDoc('u1', example.id).read();
      const field = otherField(example.data);
      store.write('u1', example.id, { [field]: worded[field] });
      expect(db.server.get(path)?.['v']).toBe(def.version);
      expect(store.listenDoc('u1', example.id).read()?.storedVersion).toBe(def.version);
    });

    it.runIf(versioned)(
      'writes a document it never heard without v, then stamps it once read from the cache',
      async () => {
        const { db, stores } = recordStores({ key: TEST_NOTE_KEY });
        const store = stores.of(def);
        // As a writer gives it: the store, not the writer, says the version.
        const { v: _v, ...given } = worded;
        const made = store.create('u1', example.id, given);
        // At once, so nothing waits; a merge without v never lowers one.
        expect(db.writes[0].data).not.toHaveProperty('v');
        expect(made.held).toBe(false);
        await settle();
        expect(db.getDoc).toHaveBeenCalledWith(path, { cache: true });
        expect(db.writes[db.writes.length - 1].data?.['v']).toBe(def.version);
        expect(db.server.get(path)?.['v']).toBe(def.version);
      },
    );

    it.runIf(versioned)('never stamps its own v over a newer one it had not heard', async () => {
      const { db, stores } = recordStores({ key: TEST_NOTE_KEY });
      const store = stores.of(def);
      const newer = sealRecord(def, TEST_NOTE_KEY, 'u1', example.id, worded);
      db.put(path, { ...(asTimes(db, newer) as RecordData), v: def.version + 1 });
      const field = otherField(example.data);
      store.write('u1', example.id, { [field]: worded[field] });
      await settle();
      for (const w of db.writes) expect(w.data).not.toHaveProperty('v');
      expect(db.server.get(path)?.['v']).toBe(def.version + 1);
    });

    it.runIf(words.length > 0)(
      'holds sealed text without the key, reads through it, and writes it sealed when it comes',
      () => {
        const { db, key, stores, local } = recordStores();
        const store = stores.of(def);
        const written = db.writes.length;
        expect(store.create('u1', example.id, worded)).toEqual({ held: true });
        // A later write to the same record waits behind it.
        const field = otherField(example.data);
        expect(store.write('u1', example.id, { [field]: worded[field] })).toEqual({
          held: true,
        });
        expect(db.writes.length).toBe(written);
        expect(stores.waitingForKey()).toBe(true);
        expect(local.get(HELD_RECORDS_KEY)).toBeDefined();
        // Read while held: the words as written.
        const held = store.listenDoc('u1', example.id).read();
        expect(held?.held).toBe(true);
        for (const w of words) expect(get(held!.value, w.path)).toEqual(w.text);
        key.set(TEST_NOTE_KEY);
        TestBed.tick();
        expect(stores.waitingForKey()).toBe(false);
        expect(local.get(HELD_RECORDS_KEY)).toBeUndefined();
        const stored = db.server.get(path)!;
        for (const w of words) expect([get(stored, w.path)].flat().every(isSealed)).toBe(true);
        expect(db.writes.every((w) => w.merge)).toBe(true);
      },
    );

    for (const [field, m] of Object.entries(def.maps)) {
      it(`never wipes ${field} with an empty map`, () => {
        const { db, stores } = recordStores({ key: TEST_NOTE_KEY });
        const store = stores.of(def);
        store.create('u1', example.id, worded);
        const had = Object.keys((db.server.get(path)?.[field] as RecordData | undefined) ?? {});
        store.write('u1', example.id, { [field]: {} });
        expect(Object.keys((db.server.get(path)?.[field] as RecordData | undefined) ?? {})).toEqual(
          had,
        );
        for (const w of db.writes) expect(w.data?.[field]).not.toEqual({});
        if (!fieldOptional(def, field)) {
          expect(() => store.create('u1', example.id, { ...worded, [field]: {} })).toThrow(
            /first entry/,
          );
        }
      });

      it(`drops an entry of ${field} that does not parse, not the record`, () => {
        const { db, stores } = recordStores({ key: TEST_NOTE_KEY });
        const store = stores.of(def);
        store.create('u1', example.id, worded);
        const bad = m.keys ? 'zz-not-a-key' : 'zz-bad';
        const map = { ...((db.server.get(path)?.[field] as RecordData) ?? {}), [bad]: { zz: 1 } };
        db.put(path, { ...db.server.get(path), [field]: map });
        const read = store.listenDoc('u1', example.id).read();
        expect(read?.value).toBeDefined();
        expect(read?.dropped).toContain(`${field}.${bad}`);
      });

      it(`refuses a key of ${field} holding a dot`, () => {
        const { db, stores } = recordStores({ key: TEST_NOTE_KEY });
        const store = stores.of(def);
        expect(() => store.write('u1', example.id, { [field]: { 'a.b': {} } })).toThrow(
          /cannot hold a dot/,
        );
        expect(db.writes).toEqual([]);
      });
    }

    it('refuses an id the record may not have', () => {
      const { stores } = recordStores({ key: TEST_NOTE_KEY });
      expect(() => stores.of(def).create('u1', '~bad~', worded)).toThrow(/not an id/);
    });
  });
}

/** Lets the promises a write started settle: the cache read before a stamp. */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

/** `data` with every `Date` a stored time of `db`'s, as the server keeps it. */
function asTimes(db: FakeDb, v: unknown): unknown {
  if (v instanceof Date) return db.timestamp(v.getTime());
  if (Array.isArray(v)) return v.map((x) => asTimes(db, x));
  if (v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype) {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, asTimes(db, x)]));
  }
  return v;
}
