import {
  Injectable,
  type Signal,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import {
  type DataKey,
  type RecordData,
  type RecordDef,
  type RecordRead,
  type RecordValue,
  isCollectionHome,
  plainSealedPaths,
  readRecord,
  recordIdOk,
  sealRecord,
  sealedPathsIn,
} from '@mossgoblin/schema';
import { AuthService } from '../auth.service';
import { NoteKeyService } from '../notes/note-key.service';
import { LocalStore } from '../platform/local-store';
import { DB, type Data, type Db, type Query } from './db';

/**
 * The app's records (2026-12-05, Eric, #392; DESIGN.md, Records and note
 * meta, App access): one store per registered record
 * (`@mossgoblin/schema`'s RECORDS), over `DB`, through the persistent
 * cache.
 *
 * - Reads are lenient: each document is upgraded to its record's
 *   current version, parsed (a map entry that does not parse is dropped
 *   and named, not the document) and opened with the note key; a key
 *   that comes later opens what was read before.
 * - Writes are merges of the fields a writer changed and nothing else:
 *   there is no whole-document set here, and a create is a merge too, so
 *   a field written by a newer build is never dropped by an older one
 *   (an older build never sends what it does not know, and the rules
 *   refuse a `v` lowered). A write is never awaited for input.
 * - A write that holds sealed text waits for the note key on this
 *   device, as a note's save does (`goblin.pendingSaves`): kept in
 *   HELD_RECORDS_KEY, in order, by document, and written sealed once
 *   the key is here. While one waits, every later write to the same
 *   document waits behind it, so none lands out of order.
 *
 * A write's partial is plain data, so it can be kept on the device: a
 * time is a `Date` (written as a Firestore time), and fields to delete
 * are named in `remove` as dotted paths.
 */

/** A value of the sealed shape, standing in for text not sealed yet when a held record is checked. */
const SEALED_STAND_IN = '\uE000mg1.' + 'A'.repeat(38);

/** Where the writes waiting for the note key are kept on this device. */
export const HELD_RECORDS_KEY = 'goblin.heldRecords';

/** One write: the fields it sets, and the dotted paths it deletes. */
export interface RecordOp {
  set: RecordData;
  remove?: readonly string[];
}

/** Writes held for the note key, for one document, in order. */
interface HeldDoc {
  uid: string;
  collection: string;
  id: string;
  ops: RecordOp[];
}

/** What became of a write: held for the key, or sent (settling when the server has it). */
export type RecordWrite = { held: true } | { held: false; done: Promise<void> };

/** A live read of records: what was heard, opened with the key as it is now. */
export interface RecordQuery<T> {
  readonly reads: Signal<readonly RecordRead<T>[]>;
  /** The server or the cache has answered at least once. */
  readonly heard: Signal<boolean>;
  stop(): void;
}

export interface RecordDocQuery<T> {
  /** Undefined while unheard or when there is no such document. */
  readonly read: Signal<RecordRead<T> | undefined>;
  readonly heard: Signal<boolean>;
  stop(): void;
}

const isMap = (v: unknown): v is RecordData =>
  typeof v === 'object' &&
  v !== null &&
  !Array.isArray(v) &&
  !(v instanceof Date) &&
  Object.getPrototypeOf(v) === Object.prototype;

/** A partial as kept on the device: times as `{ $ms }`. */
function toKept(v: unknown): unknown {
  if (v instanceof Date) return { $ms: v.getTime() };
  if (Array.isArray(v)) return v.map(toKept);
  if (isMap(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, toKept(x)]));
  return v;
}

/** A kept partial as written: `{ $ms }` back to a time. */
function fromKept(v: unknown): unknown {
  if (isMap(v) && Object.keys(v).length === 1 && typeof v['$ms'] === 'number') {
    return new Date(v['$ms']);
  }
  if (Array.isArray(v)) return v.map(fromKept);
  if (isMap(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fromKept(x)]));
  return v;
}

/** `data` with each `Date` made a Firestore time by `db`. */
function withTimes(db: Db, v: unknown): unknown {
  if (v instanceof Date) return db.timestamp(v.getTime());
  if (Array.isArray(v)) return v.map((x) => withTimes(db, x));
  if (isMap(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, withTimes(db, x)]));
  return v;
}

/** `data` with each `Date` as the schema reads a stored time. */
function asStored(v: unknown): unknown {
  if (v instanceof Date) {
    const ms = v.getTime();
    return { seconds: Math.floor(ms / 1000), nanoseconds: (ms % 1000) * 1e6 };
  }
  if (Array.isArray(v)) return v.map(asStored);
  if (isMap(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, asStored(x)]));
  return v;
}

/** `into` with `path` (dotted) set to `value`. */
function setPath(into: Data, path: string, value: unknown): Data {
  const [head, ...rest] = path.split('.');
  if (!rest.length) return { ...into, [head]: value };
  const inner = isMap(into[head]) ? (into[head] as Data) : {};
  return { ...into, [head]: setPath(inner, rest.join('.'), value) };
}

/** One record's store; made by RecordStores.of. */
export class RecordStore<T> {
  constructor(
    readonly def: RecordDef,
    private readonly db: Db,
    private readonly key: Signal<DataKey | undefined>,
    private readonly hold: (doc: HeldDoc) => void,
    private readonly holding: (uid: string, collection: string, id: string) => boolean,
  ) {
    if (!isCollectionHome(def.home)) {
      throw new RangeError(`${def.name} is note meta: it is written with its note`);
    }
  }

  private get collection(): string {
    return (this.def.home as { collection: string }).collection;
  }

  /** The collection's path for `uid`. */
  pathOf(uid: string): string {
    return `users/${uid}/${this.collection}`;
  }

  private read(uid: string, id: string, raw: Data): RecordRead<T> {
    return readRecord<T>(this.def, raw, { key: this.key(), uid, id });
  }

  /** The records `query` finds, live; reopened whenever the key changes. */
  listen(uid: string, query: Query = {}): RecordQuery<T> {
    const raw = signal<readonly { id: string; data: Data }[]>([]);
    const heard = signal(false);
    const stop = this.db.listenDocs(
      this.pathOf(uid),
      query,
      {},
      (docs) => {
        raw.set(docs);
        heard.set(true);
      },
      (err) => console.warn(`${this.def.name} not read`, String(err)),
    );
    return {
      reads: computed(() => raw().map((d) => this.read(uid, d.id, d.data))),
      heard: heard.asReadonly(),
      stop,
    };
  }

  /** Record `id`, live. */
  listenDoc(uid: string, id: string): RecordDocQuery<T> {
    const raw = signal<Data | undefined>(undefined);
    const heard = signal(false);
    const stop = this.db.listenDoc(
      `${this.pathOf(uid)}/${id}`,
      {},
      (data) => {
        raw.set(data);
        heard.set(true);
      },
      (err) => console.warn(`${this.def.name} not read`, String(err)),
    );
    return {
      read: computed(() => {
        const data = raw();
        return data === undefined ? undefined : this.read(uid, id, data);
      }),
      heard: heard.asReadonly(),
      stop,
    };
  }

  /**
   * A new record `id`: checked whole against the schema (once sealed),
   * then written as a merge like any other write, so a record a newer
   * build made meanwhile keeps its fields. Throws on a bad id or shape.
   */
  create(uid: string, id: string, data: RecordData): RecordWrite {
    if (!recordIdOk(this.def, id, data)) {
      throw new RangeError(`${this.def.name}: ${id} is not an id it may have`);
    }
    return this.write(uid, id, data, { whole: true });
  }

  /**
   * Merges `set` into record `id`, and deletes the dotted paths in
   * `remove`. Never a whole-document write; never awaited for input.
   */
  write(
    uid: string,
    id: string,
    set: RecordData,
    opts: { remove?: readonly string[]; whole?: boolean } = {},
  ): RecordWrite {
    const op: RecordOp = { set, ...(opts.remove?.length ? { remove: opts.remove } : {}) };
    const key = this.key();
    const needsKey = plainSealedPaths(this.def, set).length > 0;
    if (this.holding(uid, this.collection, id) || (needsKey && !key)) {
      if (opts.whole) this.check(uid, id, set, key, true);
      this.hold({ uid, collection: this.collection, id, ops: [op] });
      return { held: true };
    }
    if (opts.whole) this.check(uid, id, set, key, false);
    return { held: false, done: this.send(uid, id, op, key) };
  }

  /** Throws when `data`, sealed, is not a whole record of the schema. */
  private check(
    uid: string,
    id: string,
    data: RecordData,
    key: DataKey | undefined,
    held: boolean,
  ) {
    // Held, the text is not sealed yet: stand a sealed value in for each.
    const sealed =
      key && !held
        ? sealRecord(this.def, key, uid, id, data)
        : sealedPathsIn(this.def, data).reduce<RecordData>((at, { path, value }) => {
            const stand = (v: unknown) => (typeof v === 'string' ? SEALED_STAND_IN : v);
            return setPath(at, path, Array.isArray(value) ? value.map(stand) : stand(value));
          }, data);
    const parsed = this.def.schema.safeParse(asStored(sealed));
    if (!parsed.success) {
      const at = [...new Set(parsed.error.issues.map((i) => String(i.path[0] ?? '(record)')))];
      throw new RangeError(`${this.def.name} ${id} is not whole: ${at.join(', ')}`);
    }
  }

  /** One merge write of `op`, sealed with `key`. */
  send(uid: string, id: string, op: RecordOp, key: DataKey | undefined): Promise<void> {
    let sealed: RecordData;
    try {
      sealed = key ? sealRecord(this.def, key, uid, id, op.set) : op.set;
    } catch (err) {
      return Promise.reject(err);
    }
    const plain = plainSealedPaths(this.def, sealed);
    if (plain.length) {
      // Never reached through write(); a guard for replay.
      return Promise.reject(new Error(`${this.def.name}: ${plain.join(', ')} would go plain`));
    }
    let data = withTimes(this.db, sealed) as Data;
    for (const path of op.remove ?? []) data = setPath(data, path, this.db.deleteField());
    return this.db.set(`${this.pathOf(uid)}/${id}`, data, { merge: true });
  }
}

/**
 * The stores, one per record, and the writes they hold for the note
 * key: replayed in order, sealed, when the key is on this device for
 * their gardener. Kept per gardener, so signing out loses none.
 */
@Injectable({ providedIn: 'root' })
export class RecordStores {
  private readonly db = inject(DB);
  private readonly keys = inject(NoteKeyService);
  private readonly auth = inject(AuthService);
  private readonly local = inject(LocalStore);
  private readonly stores = new Map<RecordDef, RecordStore<unknown>>();
  /** How many stores are made: a held write replays once its store is. */
  private readonly made = signal(0);
  /** Held writes by `uid/collection/id`, as kept in HELD_RECORDS_KEY. */
  private readonly held = signal<Record<string, HeldDoc>>(this.kept());
  /** Held writes that could not be written once the key came: by document, never text. */
  readonly failed = signal<readonly string[]>([]);
  /** Something waits on this device for the key. */
  readonly waitingForKey = computed(() => Object.keys(this.held()).length > 0);

  constructor() {
    effect(() => {
      const key = this.keys.key();
      const user = this.auth.user();
      const held = this.held();
      this.made();
      if (!key || !user || !Object.keys(held).length) return;
      untracked(() => this.replay(key, user.uid));
    });
  }

  /** The store of `def`. */
  of<D extends RecordDef>(def: D): RecordStore<RecordValue<D>> {
    let store = this.stores.get(def);
    if (!store) {
      store = new RecordStore<unknown>(
        def,
        this.db,
        this.keys.key,
        (doc) => this.hold(doc),
        (uid, collection, id) => `${uid}/${collection}/${id}` in this.held(),
      );
      this.stores.set(def, store);
      this.made.update((n) => n + 1);
    }
    return store as RecordStore<RecordValue<D>>;
  }

  private kept(): Record<string, HeldDoc> {
    const all = this.local.get<Record<string, HeldDoc>>(HELD_RECORDS_KEY);
    if (!all || typeof all !== 'object') return {};
    return Object.fromEntries(
      Object.entries(all).filter(
        ([, d]) => !!d && typeof d.uid === 'string' && Array.isArray(d.ops),
      ),
    );
  }

  private setHeld(next: Record<string, HeldDoc>): void {
    this.held.set(next);
    const kept = Object.fromEntries(
      Object.entries(next).map(([k, d]) => [
        k,
        { ...d, ops: d.ops.map((op) => ({ ...op, set: toKept(op.set) as RecordData })) },
      ]),
    );
    if (Object.keys(kept).length) this.local.set(HELD_RECORDS_KEY, kept);
    else this.local.remove(HELD_RECORDS_KEY);
  }

  private hold(doc: HeldDoc): void {
    const k = `${doc.uid}/${doc.collection}/${doc.id}`;
    const had = this.held()[k];
    this.setHeld({ ...this.held(), [k]: had ? { ...had, ops: [...had.ops, ...doc.ops] } : doc });
  }

  /** Every write held for `uid`, sealed and sent in order, each document's at once. */
  private replay(key: DataKey, uid: string): void {
    const held = this.held();
    const rest: Record<string, HeldDoc> = {};
    for (const [k, doc] of Object.entries(held)) {
      if (doc.uid !== uid) {
        rest[k] = doc;
        continue;
      }
      const def = [...this.stores.keys()].find(
        (d) => isCollectionHome(d.home) && d.home.collection === doc.collection,
      );
      // Its store not made yet on this load: kept until one is.
      if (!def) {
        rest[k] = doc;
        continue;
      }
      const store = this.stores.get(def)!;
      for (const op of doc.ops) {
        const set = fromKept(op.set) as RecordData;
        store.send(uid, doc.id, { ...op, set }, key).catch((err: unknown) => {
          console.warn(`${def.name} held write not written`, String(err));
          this.failed.update((list) => [...list, `${doc.collection}/${doc.id}`]);
        });
      }
    }
    // Only when something went: a new object each time would wake the
    // effect that called this again, for ever.
    if (Object.keys(rest).length !== Object.keys(held).length) this.setHeld(rest);
  }
}
