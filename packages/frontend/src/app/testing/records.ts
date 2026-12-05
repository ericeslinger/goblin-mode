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
  isCollectionHome,
  isSealed,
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
export function recordStores(opts: { key?: DataKey; uid?: string; storage?: Storage } = {}) {
  const db = new FakeDb();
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
 * writes only ever merges, a newer build's field kept, a write of
 * sealed text held without the key and sent sealed when it comes, a bad
 * map entry dropped and not the record, a newer version read.
 */
export function describeRecord(def: RecordDef): void {
  const home = def.home;
  if (!isCollectionHome(home)) throw new RangeError(`${def.name} is note meta`);
  const now = () => RECORD_TIME;

  describe(`the ${def.name} store (registered record)`, () => {
    const example = def.example(now);
    const path = `users/u1/${home.collection}/${example.id}`;
    const { data: worded, words } = withWords(def, example.data);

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

    it('sends only merges, never a whole document', () => {
      const { db, stores } = recordStores({ key: TEST_NOTE_KEY });
      const store = stores.of(def);
      store.create('u1', example.id, example.data);
      const field = otherField(example.data);
      store.write('u1', example.id, { [field]: example.data[field] });
      expect(db.writes.length).toBeGreaterThan(0);
      for (const w of db.writes) {
        expect({ op: w.op, merge: w.merge }).toEqual({ op: 'set', merge: true });
      }
      // No whole-document set to call.
      expect((store as unknown as Record<string, unknown>)['set']).toBeUndefined();
    });

    it('keeps a field a newer build wrote when this one writes', () => {
      const { db, stores } = recordStores({ key: TEST_NOTE_KEY });
      const store = stores.of(def);
      store.create('u1', example.id, example.data);
      db.put(path, {
        ...db.server.get(path),
        zzNewer: 'kept',
        ...(def.version ? { v: def.version + 1 } : {}),
      });
      const field = otherField(example.data);
      store.write('u1', example.id, { [field]: example.data[field] });
      expect(db.server.get(path)?.['zzNewer']).toBe('kept');
      const read = store.listenDoc('u1', example.id).read();
      expect(read?.value).toBeDefined();
      if (def.version) expect(read?.newer).toBe(true);
    });

    it.runIf(words.length > 0)(
      'holds sealed text without the key, and writes it sealed when it comes',
      () => {
        const { db, key, stores, local } = recordStores();
        const store = stores.of(def);
        const written = db.writes.length;
        expect(store.create('u1', example.id, worded)).toEqual({ held: true });
        // A later write to the same record waits behind it.
        const field = otherField(example.data);
        expect(store.write('u1', example.id, { [field]: example.data[field] })).toEqual({
          held: true,
        });
        expect(db.writes.length).toBe(written);
        expect(stores.waitingForKey()).toBe(true);
        expect(local.get(HELD_RECORDS_KEY)).toBeDefined();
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
      it(`drops an entry of ${field} that does not parse, not the record`, () => {
        const { db, stores } = recordStores({ key: TEST_NOTE_KEY });
        const store = stores.of(def);
        store.create('u1', example.id, example.data);
        const bad = m.keys ? 'zz-not-a-key' : 'zz-bad';
        const map = { ...((db.server.get(path)?.[field] as RecordData) ?? {}), [bad]: { zz: 1 } };
        db.put(path, { ...db.server.get(path), [field]: map });
        const read = store.listenDoc('u1', example.id).read();
        expect(read?.value).toBeDefined();
        expect(read?.dropped).toContain(`${field}.${bad}`);
      });
    }

    it('refuses an id the record may not have', () => {
      const { stores } = recordStores({ key: TEST_NOTE_KEY });
      expect(() => stores.of(def).create('u1', '~bad~', example.data)).toThrow(/not an id/);
    });
  });
}
