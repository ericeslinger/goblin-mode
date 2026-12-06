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
  SEALED_STAND_IN,
  dottedKeys,
  forwardOf,
  isCollectionHome,
  openRecord,
  plainSealedPaths,
  readRecord,
  recordIdOk,
  recordVersion,
  refuseOwnSealing,
  requiredMaps,
  sealRecord,
  sealedPathsIn,
  withoutEmptyMaps,
} from '@mossgoblin/schema';
import { AuthService } from '../auth.service';
import { NoteKeyService } from '../notes/note-key.service';
import { LocalStore } from '../platform/local-store';
import { DB, type Data, type Db, type Query, type Write } from './db';

/**
 * The app's records (2026-12-05, Eric, #392; DESIGN.md, Records and note
 * meta, The app): one store per registered record
 * (`@mossgoblin/schema`'s RECORDS), over `DB`, through the persistent
 * cache.
 *
 * - Reads are lenient: each document is opened with the note key,
 *   upgraded to its record's current version, and parsed (a map entry
 *   that does not parse is dropped and named, not the document); a key
 *   that comes later opens what was read before. A write held on this
 *   device lies over what was read, so a held record reads as written.
 * - Writes are merges of the fields a writer changed and nothing else:
 *   there is no whole-document set here, and a create is a merge too, so
 *   a field written by a newer build is never dropped by an older one.
 *   Each carries this build's `v`, unless the document was heard at a
 *   newer one; a document heard at an older one is brought forward in
 *   the same merge, from its opened text (review of #395). A document
 *   this store has not heard this session, in a collection it has not
 *   listened to whole, is written without `v`, which a merge leaves as
 *   stored, and stamped once read from the persistent cache (2026-12-05,
 *   #392 stage 2b, carried from the review of #395): `v` is never
 *   stamped as this build's over a newer one unread. An empty map
 *   is never sent, so a merge never wipes entries another device wrote;
 *   a required map is made with its first entry. A write is never
 *   awaited for input.
 * - A write that holds sealed text waits for the note key on this
 *   device, as a note's save does (`goblin.pendingSaves`), kept in
 *   HELD_RECORDS_KEY, each write under its own key, and written sealed,
 *   in order, once the key is here. While one waits every later write
 *   to the same document waits behind it, so none lands out of order.
 *   One the server refuses, or one held past HELD_RECORDS_MAX_AGE_MS, is
 *   kept with its text and named in `failed`, for a module's notice to
 *   show; only `discard` lets it go.
 *
 * A write's partial is plain data, so it can be kept on the device: a
 * time is a `Date` (written as a Firestore time), and fields to delete
 * are named in `remove` as dotted paths.
 */

/** Where the writes waiting for the note key are kept on this device. */
export const HELD_RECORDS_KEY = 'goblin.heldRecords';

/**
 * How long a held write may wait and still be written unseen (30 days):
 * older, it might land over a month of other devices' changes, so it is
 * set aside in `failed`, its text kept, for its gardener to look at.
 */
export const HELD_RECORDS_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/** Firestore's most writes in one batch. */
const BATCH_MAX = 500;

/** One write: the fields it sets, and the dotted paths it deletes. */
export interface RecordOp {
  set: RecordData;
  remove?: readonly string[];
}

/** One write held on this device for the key, as kept. */
export interface HeldWrite extends RecordOp {
  uid: string;
  collection: string;
  id: string;
  /** When it was held, ms; with `seq`, its order. */
  at: number;
  seq: number;
  /** The batch it belongs to: written with its others, all or none. */
  batch?: string;
  /** Why it was not written (the server refused it, or it waited too long); never text. */
  failed?: string;
}

/** A held write a notice may name: never its text. */
export interface HeldNotice {
  key: string;
  collection: string;
  id: string;
  at: number;
  failed: string;
}

/** What became of a write: held for the key, or sent (settling when the server has it). */
export type RecordWrite = { held: true } | { held: false; done: Promise<void> };

/** One write of a batch across records (`RecordStores.batch`). */
export interface RecordBatchWrite {
  def: RecordDef;
  id: string;
  set: RecordData;
  remove?: readonly string[];
  /** Checked whole, as `create` checks. */
  create?: boolean;
}

/** A live read of records: what was heard, opened with the key as it is now. */
export interface RecordQuery<T> {
  readonly reads: Signal<readonly RecordRead<T>[]>;
  /** The server or the cache has answered at least once. */
  readonly heard: Signal<boolean>;
  stop(): void;
}

export interface RecordDocQuery<T> {
  /** Undefined while unheard or when there is no such document nor a held write. */
  readonly read: Signal<RecordRead<T> | undefined>;
  readonly heard: Signal<boolean>;
  stop(): void;
}

/** A write made ready (`RecordStore.prepare`). */
export interface PreparedWrite {
  op: RecordOp;
  /** Held for the key, or behind a held write to the same document. */
  hold: boolean;
  /** Written without `v`: the document was never heard; stamp it once read. */
  unheard: boolean;
}

/** What a store asks of RecordStores: the writes held for the key. */
interface HeldHost {
  hold(writes: readonly Omit<HeldWrite, 'at' | 'seq'>[]): void;
  /** A write to this document is held (or set aside): later ones wait behind it. */
  holding(uid: string, collection: string, id: string): boolean;
  /** The held writes to lay over this collection's reads, in order; tracked. */
  heldIn(uid: string, collection: string): readonly HeldWrite[];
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

/** `data` without dotted `path`. */
function withoutPath(data: Data, path: string): Data {
  const [head, ...rest] = path.split('.');
  if (!(head in data)) return data;
  if (!rest.length) {
    const { [head]: _gone, ...left } = data;
    return left;
  }
  return isMap(data[head]) ? { ...data, [head]: withoutPath(data[head], rest.join('.')) } : data;
}

/** `base` with `data` merged in, as a merged set stores it (no empty map in `data`). */
function mergedInto(base: Data, data: Data): Data {
  const out: Data = { ...base };
  for (const [k, v] of Object.entries(data)) {
    out[k] = isMap(v) ? mergedInto(isMap(out[k]) ? out[k] : {}, v) : v;
  }
  return out;
}

/** `data` with a sealed stand-in for each text at a sealed path, to check its stored form. */
function standingIn(def: RecordDef, data: RecordData): RecordData {
  return sealedPathsIn(def, data).reduce<RecordData>((at, { path, value }) => {
    const stand = (v: unknown) => (typeof v === 'string' ? SEALED_STAND_IN : v);
    return setPath(at, path, Array.isArray(value) ? value.map(stand) : stand(value));
  }, data);
}

let heldCount = 0;

/** One record's store; made by RecordStores.of. */
export class RecordStore<T> {
  /** The documents as last heard, by `uid/id`: their version decides `v`. */
  private readonly seen = new Map<string, Data>();
  /**
   * The gardeners whose whole collection a listener has heard from the
   * server, not the cache alone (#392 stage 2c, 2026-12-05, carried from
   * the review of #396): a document not among what the server sent was
   * not there when it sent it, so one written since is new. A snapshot
   * from the cache proves nothing of the kind: a document a newer build
   * wrote may be on the server and not yet here.
   */
  private readonly listed = new Set<string>();
  /** Documents being read from the cache to stamp their `v`, by `uid/id`. */
  private readonly stamping = new Set<string>();

  constructor(
    readonly def: RecordDef,
    private readonly db: Db,
    private readonly key: Signal<DataKey | undefined>,
    private readonly host: HeldHost,
  ) {
    if (!isCollectionHome(def.home)) {
      throw new RangeError(`${def.name} is note meta: it is written with its note`);
    }
    refuseOwnSealing(def);
  }

  get collection(): string {
    return (this.def.home as { collection: string }).collection;
  }

  /** The collection's path for `uid`. */
  pathOf(uid: string): string {
    return `users/${uid}/${this.collection}`;
  }

  private read(uid: string, id: string, raw: Data): RecordRead<T> {
    return readRecord<T>(this.def, raw, { key: this.key(), uid, id });
  }

  /**
   * `read` with the writes held for its document laid over it, as the
   * cache will hold them once written; a record only held reads too,
   * once the held writes make it whole.
   */
  private overlaid(
    id: string,
    read: RecordRead<T> | undefined,
    writes: readonly HeldWrite[],
  ): RecordRead<T> | undefined {
    const mine = writes.filter((w) => w.id === id);
    if (!mine.length) return read;
    let value: Data = read?.value ? { ...(read.value as Data) } : {};
    for (const w of mine) {
      value = mergedInto(value, withoutEmptyMaps(asStored(fromKept(w.set)) as Data));
      for (const path of w.remove ?? []) value = withoutPath(value, path);
    }
    const blank = { id, dropped: [], locked: [], plain: [], newer: false };
    if (this.def.schema.safeParse(standingIn(this.def, value)).success) {
      return { ...(read ?? blank), value: value as T, held: true };
    }
    return read
      ? { ...read, held: true }
      : { ...blank, held: true, problem: 'held on this device, not whole yet' };
  }

  private heard(uid: string, id: string, data: Data | undefined): void {
    if (data === undefined) this.seen.delete(`${uid}/${id}`);
    else this.seen.set(`${uid}/${id}`, data);
  }

  /**
   * The records `query` finds, live; reopened whenever the key changes.
   * A record only held shows in a read of the whole collection, or, with
   * `held`, in a filtered one when its id passes it (review of #400: a
   * week planned offline before the key, by its first day).
   */
  listen(
    uid: string,
    query: Query = {},
    opts: { held?: (id: string) => boolean } = {},
  ): RecordQuery<T> {
    const raw = signal<readonly { id: string; data: Data }[]>([]);
    const heard = signal(false);
    const whole = !query.where?.length && query.limit === undefined;
    const stop = this.db.listenDocs(
      this.pathOf(uid),
      query,
      // Metadata too, so the server's answer is heard even when it changes
      // nothing the cache had said.
      { metadata: true },
      (docs, meta) => {
        // Heard whole from the server: a document not here was not there.
        if (whole && !meta.fromCache) this.listed.add(uid);
        // Only the metadata changed: nothing to read again.
        if (heard() && meta.changes === 0) return;
        for (const d of docs) this.heard(uid, d.id, d.data);
        raw.set(docs);
        heard.set(true);
      },
      (err) => console.warn(`${this.def.name} not read`, String(err)),
    );
    return {
      reads: computed(() => {
        const writes = this.host.heldIn(uid, this.collection);
        const docs = raw();
        const reads = docs.map((d) => this.overlaid(d.id, this.read(uid, d.id, d.data), writes)!);
        // A record only held shows in a read of the whole collection.
        if (query.where?.length && !opts.held) return reads;
        const ids = new Set(docs.map((d) => d.id));
        const only = [...new Set(writes.map((w) => w.id))].filter(
          (id) => !ids.has(id) && (!query.where?.length || opts.held!(id)),
        );
        return [...reads, ...only.flatMap((id) => this.overlaid(id, undefined, writes) ?? [])];
      }),
      heard: heard.asReadonly(),
      stop,
    };
  }

  /**
   * The records `query` finds, read once through the cache (review of
   * #400, 2026-12-06: the weeks older than the live ones, for made
   * history), held writes laid over them. Never waited on for input.
   */
  async readOnce(uid: string, query: Query = {}): Promise<RecordRead<T>[]> {
    const docs = await this.db.getDocs(this.pathOf(uid), query);
    const writes = this.host.heldIn(uid, this.collection);
    return docs.map((d) => {
      this.heard(uid, d.id, d.data);
      return this.overlaid(d.id, this.read(uid, d.id, d.data), writes)!;
    });
  }

  /** Record `id`, live. */
  listenDoc(uid: string, id: string): RecordDocQuery<T> {
    const raw = signal<Data | undefined>(undefined);
    const heard = signal(false);
    const stop = this.db.listenDoc(
      `${this.pathOf(uid)}/${id}`,
      {},
      (data) => {
        this.heard(uid, id, data);
        raw.set(data);
        heard.set(true);
      },
      (err) => console.warn(`${this.def.name} not read`, String(err)),
    );
    return {
      read: computed(() => {
        const writes = this.host.heldIn(uid, this.collection);
        const data = raw();
        return this.overlaid(id, data === undefined ? undefined : this.read(uid, id, data), writes);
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
    const { op, hold, unheard } = this.prepare(uid, id, set, opts);
    if (hold) {
      this.host.hold([{ uid, collection: this.collection, id, ...op }]);
      return { held: true };
    }
    const done = this.send(uid, id, op, this.key());
    if (unheard) this.stampOnceRead(uid, id, done);
    return { held: false, done };
  }

  /**
   * `set` made ready to write to record `id`: checked, carrying `v`,
   * and whether it must be held for the key. Throws on a key holding a
   * dot, and, `whole`, on a bad id or a record that is not whole.
   */
  prepare(
    uid: string,
    id: string,
    set: RecordData,
    opts: { remove?: readonly string[]; whole?: boolean } = {},
  ): PreparedWrite {
    if (opts.whole && !recordIdOk(this.def, id, set)) {
      throw new RangeError(`${this.def.name}: ${id} is not an id it may have`);
    }
    const dotted = dottedKeys(set);
    if (dotted.length) {
      throw new RangeError(`${this.def.name}: keys cannot hold a dot: ${dotted.join(', ')}`);
    }
    if (opts.whole) {
      // Sent empty, a required map would wipe the entries of a record
      // another device made meanwhile (review of #395).
      for (const field of requiredMaps(this.def)) {
        const map = set[field];
        if (isMap(map) && !Object.keys(map).length) {
          throw new RangeError(
            `${this.def.name}: ${field} is made with its first entry, never empty, so a merge never wipes another device's`,
          );
        }
      }
    }
    const key = this.key();
    const unheard = this.unheard(uid, id);
    const stamped = unheard ? set : this.versioned(uid, id, set, key);
    const op: RecordOp = { set: stamped, ...(opts.remove?.length ? { remove: opts.remove } : {}) };
    const needsKey = plainSealedPaths(this.def, stamped).length > 0;
    const hold = this.host.holding(uid, this.collection, id) || (needsKey && !key);
    // Whole at this version, as it will be once stamped.
    const whole = unheard ? { ...stamped, v: this.def.version } : stamped;
    if (opts.whole) this.check(uid, id, whole, key, hold);
    // Written at this version now: not brought forward again.
    const was = this.seen.get(`${uid}/${id}`);
    if (was && 'v' in stamped) this.seen.set(`${uid}/${id}`, { ...was, v: stamped['v'] });
    return { op, hold, unheard };
  }

  /**
   * Whether a write to record `id` must not carry `v` yet (2026-12-05,
   * #392 stage 2b, carried from the review of #395): a versioned record
   * this store has not heard this session, in a collection no listener
   * of it has heard whole. It may be a newer build's, at a higher `v`
   * this build would lower, so `v` waits for a read of the cache.
   */
  private unheard(uid: string, id: string): boolean {
    return this.def.version >= 1 && !this.seen.has(`${uid}/${id}`) && !this.listed.has(uid);
  }

  /**
   * Once `written` lands in the cache, record `id` read from the
   * persistent cache (never the network, so offline too) and, when it is
   * older than this build's version or has none, its `v` stamped in a
   * merge of its own, with what its upgrade adds from its opened text.
   * A newer one is left as stored. Nothing is lost meanwhile: the write
   * itself went out at once, without `v`, which a merge never lowers.
   */
  stampOnceRead(uid: string, id: string, written: Promise<void> = Promise.resolve()): void {
    const at = `${uid}/${id}`;
    if (this.def.version < 1 || this.stamping.has(at)) return;
    this.stamping.add(at);
    // The write is in the cache at once; its server answer is not waited for.
    void written.catch(() => undefined);
    void Promise.resolve()
      .then(() => this.db.getDoc(`${this.pathOf(uid)}/${id}`, { cache: true }))
      .then((data) => {
        if (data === undefined) return;
        if (!this.seen.has(at)) this.heard(uid, id, data);
        const from = recordVersion(data);
        if (from === undefined || from >= this.def.version) return;
        const key = this.key();
        const opened = openRecord(this.def, key, uid, id, data);
        if (opened.locked.length) return;
        const set = { ...forwardOf(this.def, opened.data), v: this.def.version };
        if (plainSealedPaths(this.def, set).length && !key) return;
        this.seen.set(at, { ...data, v: this.def.version });
        return this.send(uid, id, { set }, key);
      })
      .catch((err: unknown) => console.warn(`${this.def.name} not stamped`, String(err)))
      .finally(() => this.stamping.delete(at));
  }

  /**
   * `set` with this build's `v` (review of #395), unless the document
   * was heard at a newer version, whose `v` a merge leaves as stored;
   * heard at an older one, with what its upgrade adds, made from its
   * opened text (left for a later write while any of it is shut). A
   * document never heard is taken to be this build's or new.
   */
  private versioned(uid: string, id: string, set: RecordData, key: DataKey | undefined) {
    const version = this.def.version;
    if (version === 0) return set;
    const raw = this.seen.get(`${uid}/${id}`);
    const from = raw === undefined ? version : recordVersion(raw);
    if (from !== undefined && from > version) return set;
    if (raw === undefined || from === undefined || from === version) return { ...set, v: version };
    const opened = openRecord(this.def, key, uid, id, raw);
    if (opened.locked.length) return set;
    return { ...forwardOf(this.def, opened.data), ...set, v: version };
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
      key && !held ? sealRecord(this.def, key, uid, id, data) : standingIn(this.def, data);
    const parsed = this.def.schema.safeParse(asStored(sealed));
    if (!parsed.success) {
      const at = [...new Set(parsed.error.issues.map((i) => String(i.path[0] ?? '(record)')))];
      throw new RangeError(`${this.def.name} ${id} is not whole: ${at.join(', ')}`);
    }
  }

  /**
   * `op` as one merge write to record `id`, sealed with `key`. Throws
   * when it cannot be sealed, or would put sealed text in the clear.
   */
  toWrite(uid: string, id: string, op: RecordOp, key: DataKey | undefined): Write {
    const sealed = key ? sealRecord(this.def, key, uid, id, op.set) : op.set;
    const plain = plainSealedPaths(this.def, sealed);
    if (plain.length) {
      // Never reached through write(); a guard for replay.
      throw new Error(`${this.def.name}: ${plain.join(', ')} would go plain`);
    }
    let data = withTimes(this.db, withoutEmptyMaps(sealed)) as Data;
    for (const path of op.remove ?? []) data = setPath(data, path, this.db.deleteField());
    return { path: `${this.pathOf(uid)}/${id}`, data, merge: true };
  }

  /** One merge write of `op`, sealed with `key`. */
  send(uid: string, id: string, op: RecordOp, key: DataKey | undefined): Promise<void> {
    let write: Write;
    try {
      write = this.toWrite(uid, id, op, key);
    } catch (err) {
      return Promise.reject(err);
    }
    return this.db.set(write.path, (write as { data: Data }).data, { merge: true });
  }
}

/**
 * The stores, one per record, and the writes they hold for the note
 * key: replayed in order, sealed, when the key is on this device for
 * their gardener. Kept per gardener, so signing out loses none.
 */
@Injectable({ providedIn: 'root' })
export class RecordStores implements HeldHost {
  private readonly db = inject(DB);
  private readonly keys = inject(NoteKeyService);
  private readonly auth = inject(AuthService);
  private readonly local = inject(LocalStore);
  private readonly stores = new Map<RecordDef, RecordStore<unknown>>();
  /** How many stores are made: a held write replays once its store is. */
  private readonly made = signal(0);
  /** Held writes by their own key, as kept in HELD_RECORDS_KEY. */
  private readonly held = signal<Record<string, HeldWrite>>(this.kept());
  /** Something waits on this device for the key. */
  readonly waitingForKey = computed(() => Object.values(this.held()).some((w) => !w.failed));
  /** The oldest write still waiting for the key, ms; undefined when none. */
  readonly waitingSince = computed(() => {
    const at = Object.values(this.held()).flatMap((w) => (w.failed ? [] : [w.at]));
    return at.length ? Math.min(...at) : undefined;
  });
  /**
   * Held writes set aside, the server having refused one or it having
   * waited too long, each with why, never its text. Kept until
   * `discard`, and every later write to its document waits behind it.
   */
  readonly failed = computed<readonly HeldNotice[]>(() =>
    Object.entries(this.held()).flatMap(([key, w]) =>
      w.failed ? [{ key, collection: w.collection, id: w.id, at: w.at, failed: w.failed }] : [],
    ),
  );

  constructor() {
    effect(() => {
      const key = this.keys.key();
      const user = this.auth.user();
      const held = this.held();
      this.made();
      if (!key || !user || !Object.values(held).some((w) => !w.failed)) return;
      untracked(() => this.replay(key, user.uid));
    });
  }

  /** The store of `def`. */
  of<D extends RecordDef>(def: D): RecordStore<RecordValue<D>> {
    let store = this.stores.get(def);
    if (!store) {
      store = new RecordStore<unknown>(def, this.db, this.keys.key, this);
      this.stores.set(def, store);
      // Called from a template or a computed too: the count is not read here.
      untracked(() => this.made.update((n) => n + 1));
    }
    return store as RecordStore<RecordValue<D>>;
  }

  /**
   * Writes across records (review of #395), all or none: one batch
   * through the persistent cache. Held whole for the key when any of it
   * must be, and replayed as one batch. Throws, writing nothing, when
   * any write would throw alone, or a document is named twice.
   *
   * `deletes` removes records in the same batch (#392 stage 2c,
   * 2026-12-05: Kitchen's Merge of two ingredients claiming one name).
   * A batch that deletes is never held: it throws, writing nothing, when
   * any of its writes would wait for the key or a deleted record has a
   * write waiting on this device, so a held write never lands on a
   * record deleted after it, nor a delete waits unseen.
   */
  batch(
    uid: string,
    writes: readonly RecordBatchWrite[],
    deletes: readonly { def: RecordDef; id: string }[] = [],
  ): RecordWrite {
    if (writes.length + deletes.length > BATCH_MAX) {
      throw new RangeError(`a batch is at most ${BATCH_MAX} writes`);
    }
    const docs = [...writes, ...deletes].map(
      (w) => `${(w.def.home as { collection?: string }).collection}/${w.id}`,
    );
    if (new Set(docs).size !== docs.length) {
      throw new RangeError('a batch names each record once: merge its writes into one');
    }
    const gone = deletes.map((d) => ({ store: this.of(d.def), id: d.id }));
    if (gone.some((d) => this.holding(uid, d.store.collection, d.id))) {
      throw new RangeError('a record with a write waiting on this device is not deleted');
    }
    const ready = writes.map((w) => {
      const store = this.of(w.def);
      const { op, hold, unheard } = store.prepare(uid, w.id, w.set, {
        remove: w.remove,
        whole: w.create,
      });
      return { store, id: w.id, op, hold, unheard };
    });
    if (ready.some((r) => r.hold)) {
      if (gone.length) throw new RangeError('a batch that deletes is never held for the key');
      const batch = `b${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
      this.hold(
        ready.map((r) => ({ uid, collection: r.store.collection, id: r.id, ...r.op, batch })),
      );
      return { held: true };
    }
    const key = this.keys.key();
    let sent: Write[];
    try {
      sent = [
        ...ready.map((r) => r.store.toWrite(uid, r.id, r.op, key)),
        ...gone.map((d): Write => ({ path: `${d.store.pathOf(uid)}/${d.id}`, delete: true })),
      ];
    } catch (err) {
      return { held: false, done: Promise.reject(err) };
    }
    const done = this.db.commit(sent);
    for (const r of ready) if (r.unheard) r.store.stampOnceRead(uid, r.id, done);
    return { held: false, done };
  }

  /** Lets a set-aside write go, its text with it: the gardener's act, after a notice. */
  discard(key: string): void {
    this.mutate((all) => {
      const { [key]: _gone, ...rest } = all;
      return rest;
    });
  }

  /** Tries a set-aside write again, now: the gardener's act, after a notice. */
  retry(key: string): void {
    this.mutate((all) => {
      const w = all[key];
      if (!w) return all;
      const { failed: _why, ...again } = w;
      return { ...all, [key]: { ...again, at: Date.now() } };
    });
  }

  hold(writes: readonly Omit<HeldWrite, 'at' | 'seq'>[]): void {
    const at = Date.now();
    this.mutate((all) => {
      const next = { ...all };
      for (const w of writes) {
        const seq = heldCount++;
        const kept: HeldWrite = { ...w, set: toKept(w.set) as RecordData, at, seq };
        next[`${at}-${seq}-${Math.random().toString(36).slice(2, 8)}`] = kept;
      }
      return next;
    });
  }

  holding(uid: string, collection: string, id: string): boolean {
    return Object.values(this.held()).some(
      (w) => w.uid === uid && w.collection === collection && w.id === id,
    );
  }

  heldIn(uid: string, collection: string): readonly HeldWrite[] {
    return order(
      Object.values(this.held()).filter(
        (w) => w.uid === uid && w.collection === collection && !w.failed,
      ),
    );
  }

  /** What HELD_RECORDS_KEY holds now: another tab's writes too. */
  private kept(): Record<string, HeldWrite> {
    const all = this.local.get<Record<string, HeldWrite>>(HELD_RECORDS_KEY);
    if (!all || typeof all !== 'object') return {};
    return Object.fromEntries(
      Object.entries(all).filter(
        ([, w]) =>
          !!w &&
          typeof w.uid === 'string' &&
          typeof w.collection === 'string' &&
          typeof w.id === 'string' &&
          isMap(w.set) &&
          typeof w.at === 'number',
      ),
    );
  }

  /**
   * Changes the held writes as `change` says, on what storage holds now,
   * so two tabs holding at once keep each other's (merge on write).
   */
  private mutate(change: (all: Record<string, HeldWrite>) => Record<string, HeldWrite>): void {
    const next = change(this.kept());
    if (Object.keys(next).length) this.local.set(HELD_RECORDS_KEY, next);
    else this.local.remove(HELD_RECORDS_KEY);
    // Only when something changed: a new object each time would wake the
    // effect that replays, for ever.
    if (JSON.stringify(next) !== JSON.stringify(this.held())) this.held.set(next);
  }

  /** The store kept in `collection`, if made on this load. */
  private storeOf(collection: string): RecordStore<unknown> | undefined {
    return [...this.stores.values()].find((s) => s.collection === collection);
  }

  /**
   * Every write held for `uid`, sealed and sent in order: a batch's
   * together, all or none. A document with a write set aside, or whose
   * store is not made on this load, keeps all of its writes waiting.
   */
  private replay(key: DataKey, uid: string): void {
    const all = this.kept();
    const now = Date.now();
    const sent: string[] = [];
    const setAside: Record<string, string> = {};
    const blocked = new Set<string>();
    const docOf = (w: HeldWrite) => `${w.collection}/${w.id}`;
    const mine = order(
      Object.entries(all).filter(([, w]) => w.uid === uid),
      ([, w]) => w,
    );
    const done = new Set<string>();
    for (const [k, w] of mine) {
      if (done.has(k)) continue;
      const group = w.batch ? mine.filter(([, x]) => x.batch === w.batch) : [[k, w] as const];
      for (const [gk] of group) done.add(gk);
      const docs = group.map(([, x]) => docOf(x));
      const block = () => docs.forEach((d) => blocked.add(d));
      if (group.some(([, x]) => x.failed) || docs.some((d) => blocked.has(d))) {
        block();
        continue;
      }
      if (group.some(([, x]) => now - x.at > HELD_RECORDS_MAX_AGE_MS)) {
        for (const [gk] of group) setAside[gk] = 'held too long to write unseen';
        block();
        continue;
      }
      const stores = group.map(([, x]) => this.storeOf(x.collection));
      if (stores.some((s) => !s)) {
        block();
        continue;
      }
      let writes: Write[];
      try {
        writes = group.map(([, x], i) =>
          stores[i]!.toWrite(
            uid,
            x.id,
            { set: fromKept(x.set) as RecordData, remove: x.remove },
            key,
          ),
        );
      } catch (err) {
        for (const [gk] of group) setAside[gk] = `not sealed: ${(err as Error).name}`;
        block();
        continue;
      }
      const write = writes[0] as { path: string; data: Data };
      const landed = w.batch
        ? this.db.commit(writes)
        : this.db.set(write.path, write.data, { merge: true });
      sent.push(...group.map(([gk]) => gk));
      // Held while never heard, so written without `v`: stamped once read.
      group.forEach(([, x], i) => {
        if (!('v' in x.set)) stores[i]!.stampOnceRead(uid, x.id, landed);
      });
      landed.catch((err: unknown) => {
        console.warn(`held record write not written`, String(err));
        // Back in the kept writes, its text with it, set aside.
        this.mutate((now) => ({
          ...now,
          ...Object.fromEntries(group.map(([gk, x]) => [gk, { ...x, failed: 'refused' }])),
        }));
      });
    }
    if (!sent.length && !Object.keys(setAside).length) return;
    this.mutate((now) => {
      const next = { ...now };
      for (const k of sent) delete next[k];
      for (const [k, why] of Object.entries(setAside))
        if (next[k]) next[k] = { ...next[k], failed: why };
      return next;
    });
  }
}

/** `list` in the order its writes were held. */
function order<X>(list: readonly X[], of: (x: X) => HeldWrite = (x) => x as HeldWrite): X[] {
  return [...list].sort((a, b) => of(a).at - of(b).at || of(a).seq - of(b).seq);
}
