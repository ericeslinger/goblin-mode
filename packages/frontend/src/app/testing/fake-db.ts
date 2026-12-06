import type { Provider } from '@angular/core';
import { millisOf } from '@mossgoblin/schema';
import {
  DB,
  type Data,
  type Db,
  type DocData,
  type DocsMeta,
  type Query,
  type ReadOptions,
  type SnapMeta,
  type Stop,
  type Write,
  normalPath,
  refusal,
} from '../data/db';

/**
 * The shared stand-in for `Db` (#349, 2026-12-01): an in-memory
 * Firestore with listeners, pending writes, cache-first snapshots and
 * refused writes, close enough to the SDK that a spec reads what the
 * app would. Every method is a `vi.fn` spy whose default is the store,
 * so a spec can still assert on calls or override one. `emit` hands
 * listeners a canned snapshot, bypassing the store, for specs that
 * work that way.
 *
 * By default the server answers at once: a listener hears its first
 * snapshot synchronously, and a write is seen pending and then
 * acknowledged before its call returns. `offline()` holds writes
 * pending until `online()`. `cacheFirst` answers a listener from the
 * cache first and from the server on `serve()`; `held` answers it
 * nothing until `serve()` or an `emit`. Paths are read as Firestore
 * reads them (`normalPath`), and ordering follows Firestore's order
 * across types as far as null, booleans, numbers, times and strings;
 * it throws on anything else rather than guess.
 *
 * A trap in that first answer (2026-12-01, #349): it arrives inside
 * `listenDoc` or `listenDocs`, before the call returns, which the SDK
 * never does. A listener that checks its own registration before
 * taking an answer (the Reader's shelves) drops it here. Such a spec
 * uses `held` and `serve()`. Answering in a microtask instead broke 21
 * specs in five files (11 outside fake-db.spec.ts) that read a
 * listener's first answer synchronously, so it was not changed.
 */

/** What `timestamp(ms)` returns, and a stored time. */
export class FakeStamp {
  readonly seconds: number;
  readonly nanoseconds: number;
  constructor(readonly ms: number) {
    this.seconds = Math.floor(ms / 1000);
    this.nanoseconds = (ms % 1000) * 1e6;
  }
  toMillis(): number {
    return this.ms;
  }
}
/** A stored time, as `timestamp(ms)` makes it; not `testing/fakes.ts`'s `stamp`. */
export const fakeStamp = (ms: number) => new FakeStamp(ms);

/** What `serverTime()` returns: a fresh object each call, as the SDK's sentinel. */
class ServerTime {}
export const isServerTime = (v: unknown): boolean => v instanceof ServerTime;
/** What `deleteField()` returns. */
export const DELETED: unique symbol = Symbol('deleteField');

/** An error with a Firestore code, as the SDK rejects. */
export class FakeDbError extends Error {
  constructor(
    readonly code: string,
    message = code,
  ) {
    super(message);
  }
}

export interface FakeWrite {
  op: 'set' | 'update' | 'delete' | 'setIf';
  path: string;
  data?: Data;
  merge?: boolean;
  /** Part of a commit: its index among this fake's commits. */
  batch?: number;
}

type Op =
  | { op: 'set'; path: string; data: Data; merge: boolean }
  | { op: 'update'; path: string; data: Data }
  | { op: 'delete'; path: string };

interface Pending {
  ops: Op[];
  resolve: () => void;
  reject: (err: unknown) => void;
}

interface Listener {
  path: string;
  /** A collection query; absent for a doc listener. */
  query?: Query;
  opts: ReadOptions;
  docs?: (docs: DocData[], meta: DocsMeta) => void;
  doc?: (data: Data | undefined, meta: SnapMeta) => void;
  error: (err: unknown) => void;
  stopped: boolean;
  failed: boolean;
  /** Heard a first snapshot (from the store or an emit). */
  heard: boolean;
  /** Heard the server's answer, so snapshots are no longer fromCache. */
  served: boolean;
  /** What it last heard, per doc id, and its metadata. */
  last?: { docs: Map<string, string>; meta: string };
  /** The data of the last `emit` it heard, until the store answers it again. */
  emitted?: string;
}

const isMap = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' &&
  v !== null &&
  !Array.isArray(v) &&
  !(v instanceof FakeStamp) &&
  !(v instanceof ServerTime) &&
  Object.getPrototypeOf(v) === Object.prototype;

/** A stable text of a stored value, times by their millis. */
const key = (v: unknown): string =>
  JSON.stringify(v, (_k, x: unknown) => {
    if (x instanceof ServerTime) return { $serverTime: true };
    const ms = millisOf(x);
    return ms !== undefined ? { $ms: ms } : x;
  });

function copy<T>(v: T): T {
  if (Array.isArray(v)) return v.map(copy) as T;
  if (isMap(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, copy(x)])) as T;
  return v;
}

/**
 * The SDK refuses undefined anywhere, and deleteField() in a set
 * without merge, in an array, or (in an update) anywhere but at the
 * top level, where a dotted key may name a nested field.
 */
function check(data: Data, kind: 'set' | 'merge' | 'update', at = ''): void {
  for (const [k, v] of Object.entries(data)) {
    if (v === undefined) throw new FakeDbError('invalid-argument', `undefined at ${at}${k}`);
    if (v === DELETED && kind === 'set')
      throw new FakeDbError('invalid-argument', `deleteField() at ${at}${k} outside a merge`);
    if (v === DELETED && kind === 'update' && at)
      throw new FakeDbError(
        'invalid-argument',
        `deleteField() at ${at}${k}: it can only appear at the top level of update data`,
      );
    if (isMap(v)) check(v, kind, `${at}${k}.`);
    if (Array.isArray(v) && v.some((x) => x === undefined || x === DELETED))
      throw new FakeDbError('invalid-argument', `undefined or deleteField() in ${at}${k}`);
  }
}

function merge(into: Data, data: Data): Data {
  const out: Data = { ...into };
  for (const [k, v] of Object.entries(data)) {
    if (v === DELETED) delete out[k];
    else if (isMap(v)) out[k] = merge(isMap(out[k]) ? out[k] : {}, v);
    else out[k] = copy(v);
  }
  return out;
}

/** updateDoc: dotted keys are field paths; a map value replaces the field. */
function update(into: Data, data: Data): Data {
  const out = copy(into);
  for (const [k, v] of Object.entries(data)) {
    const parts = k.split('.');
    let at: Data = out;
    for (const p of parts.slice(0, -1)) {
      if (!isMap(at[p])) at[p] = {};
      at = at[p] as Data;
    }
    const last = parts[parts.length - 1];
    if (v === DELETED) delete at[last];
    else at[last] = copy(v);
  }
  return out;
}

/** Server times in a stored value, as a read sees them. */
function read(v: unknown, time: () => unknown): unknown {
  if (v instanceof ServerTime) return time();
  if (Array.isArray(v)) return v.map((x) => read(x, time));
  if (isMap(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, read(x, time)]));
  return v;
}

/** Server times written, made the server's: the time of acknowledgement. */
const acknowledged = (v: Data, ms: number) => read(v, () => fakeStamp(ms)) as Data;

const field = (data: Data, path: string): unknown =>
  path.split('.').reduce<unknown>((at, p) => (isMap(at) ? at[p] : undefined), data);

/**
 * Firestore's order across types, as far as the fake goes: null,
 * booleans, numbers (NaN first), times, a pending server time (after
 * every time), strings. Anything else throws, rather than be ordered
 * in a way Firestore would not.
 */
function rank(v: unknown): number {
  if (v === null) return 0;
  if (typeof v === 'boolean') return 1;
  if (typeof v === 'number') return 2;
  if (millisOf(v) !== undefined) return 3;
  if (v instanceof ServerTime) return 4;
  if (typeof v === 'string') return 5;
  throw new FakeDbError('unimplemented', `FakeDb cannot order or compare ${key(v)}`);
}

/**
 * A stored map or array; not a time, though a spec's stand-in time is
 * a map to `isMap`.
 */
const isMapOrArray = (v: unknown): boolean =>
  Array.isArray(v) || (isMap(v) && millisOf(v) === undefined);

function compare(a: unknown, b: unknown): number {
  const [ra, rb] = [rank(a), rank(b)];
  if (ra !== rb) return ra - rb;
  if (ra === 1) return Number(a) - Number(b);
  if (ra === 2) {
    const [x, y] = [a as number, b as number];
    return Number.isNaN(x) ? (Number.isNaN(y) ? 0 : -1) : Number.isNaN(y) ? 1 : x - y;
  }
  if (ra === 3) return millisOf(a)! - millisOf(b)!;
  if (ra === 5) {
    // By code point, as UTF-8 bytes order, not UTF-16 units.
    const [x, y] = [[...(a as string)], [...(b as string)]];
    for (let i = 0; i < Math.min(x.length, y.length); i++) {
      const d = x[i].codePointAt(0)! - y[i].codePointAt(0)!;
      if (d) return d;
    }
    return x.length - y.length;
  }
  return 0;
}

const same = (a: unknown, b: unknown) => key(a) === key(b);

/** The docs of `collection` in `store` that `q` holds, in its order. */
function run(store: Map<string, Data>, collection: string, q: Query): DocData[] {
  let docs: DocData[] = [];
  for (const [path, data] of store) {
    const rest = path.startsWith(`${collection}/`) ? path.slice(collection.length + 1) : '';
    if (rest && !rest.includes('/')) docs.push({ id: rest, data });
  }
  for (const [f, op, value] of q.where ?? []) {
    docs = docs.filter((d) => {
      const v = field(d.data, f);
      if (v === undefined) return false;
      if (op === '==') return same(v, value);
      if (op === 'in') return (value as unknown[]).some((x) => same(v, x));
      // A range filter holds only values of the operand's type; a
      // stored map or array is never one here, and does not match
      // (review of #352: it threw, where Firestore passes it over). An
      // operand the fake cannot order still throws (review of #353).
      if (isMapOrArray(v)) return false;
      if (rank(v) !== rank(value)) return false;
      return op === '>=' ? compare(v, value) >= 0 : compare(v, value) <= 0;
    });
  }
  if (q.orderBy) {
    const [f, dir] = q.orderBy;
    const sign = dir === 'desc' ? -1 : 1;
    // Firestore leaves out docs without the field, and breaks ties by id.
    docs = docs
      .filter((d) => field(d.data, f) !== undefined)
      .sort((a, b) => sign * (compare(field(a.data, f), field(b.data, f)) || compare(a.id, b.id)));
  } else {
    docs.sort((a, b) => compare(a.id, b.id));
  }
  return q.limit !== undefined ? docs.slice(0, q.limit) : docs;
}

function apply(store: Map<string, Data>, op: Op, ms?: number): void {
  const at = (d: Data) => (ms === undefined ? d : acknowledged(d, ms));
  const current = store.get(op.path);
  if (op.op === 'delete') store.delete(op.path);
  else if (op.op === 'update') {
    if (current) store.set(op.path, at(update(current, op.data)));
  } else store.set(op.path, at(op.merge ? merge(current ?? {}, op.data) : merge({}, op.data)));
}

export class FakeDb implements Db {
  /** What the server holds, by full doc path. */
  readonly server = new Map<string, Data>();
  /** Every write in order. */
  readonly writes: FakeWrite[] = [];

  private readonly now: () => number;
  private readonly cacheFirst: boolean;
  private readonly held: boolean;
  private connected: boolean;
  private readonly pending: Pending[] = [];
  private readonly all: Listener[] = [];
  private readonly refusals: { match: (w: Op) => boolean; code: string }[] = [];
  private commits = 0;
  private readonly failures: { path: string; query?: Query; err: unknown }[] = [];

  constructor(
    opts: { now?: () => number; online?: boolean; cacheFirst?: boolean; held?: boolean } = {},
  ) {
    this.now = opts.now ?? (() => Date.now());
    this.connected = opts.online ?? true;
    this.cacheFirst = !!opts.cacheFirst;
    this.held = !!opts.held;
  }

  // The Db, every method a spy over the store.

  readonly listenDocs = vi.fn<Db['listenDocs']>((path, query, opts, next, error) =>
    this.attach({ path: norm(path), query, opts, docs: next, error }),
  );
  readonly listenDoc = vi.fn<Db['listenDoc']>((path, opts, next, error) =>
    this.attach({ path: norm(path), opts, doc: next, error }),
  );
  readonly getDocs = vi.fn<Db['getDocs']>(async (path, query, opts) =>
    this.docsOf(norm(path), query, opts ?? {}),
  );
  readonly getDoc = vi.fn<Db['getDoc']>(async (path, opts) => this.docOf(norm(path), opts ?? {}));
  readonly set = vi.fn<Db['set']>((path, data, opts) =>
    this.write([{ op: 'set', path: norm(path), data, merge: !!opts?.merge }]),
  );
  readonly update = vi.fn<Db['update']>((path, data) =>
    this.write([{ op: 'update', path: norm(path), data }]),
  );
  readonly delete = vi.fn<Db['delete']>((path) => this.write([{ op: 'delete', path: norm(path) }]));
  readonly commit = vi.fn<Db['commit']>((writes) =>
    this.write(
      writes.map((w) =>
        'delete' in w
          ? { op: 'delete', path: norm(w.path) }
          : { op: 'set', path: norm(w.path), data: w.data, merge: !!w.merge },
      ),
      true,
    ),
  );
  readonly setIf = vi.fn<Db['setIf']>(async (given, when, data, opts) => {
    const path = norm(given);
    const why = refusal(path);
    if (why) throw new Error(why);
    check(data, opts?.merge ? 'merge' : 'set');
    // A transaction reads the server: offline it fails.
    if (!this.connected) throw new FakeDbError('unavailable', 'offline');
    if (!when(copy(this.server.get(path)))) return false;
    this.writes.push({ op: 'setIf', path, data, merge: !!opts?.merge });
    const op: Op = { op: 'set', path, data, merge: !!opts?.merge };
    const refused = this.refusals.find((r) => r.match(op));
    if (refused) throw new FakeDbError(refused.code);
    apply(this.server, op, this.now());
    this.notify();
    return true;
  });
  readonly synced = vi.fn<Db['synced']>(() => {
    const last = this.pending[this.pending.length - 1];
    if (!last) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const [res, rej] = [last.resolve, last.reject];
      last.resolve = () => (res(), resolve());
      last.reject = (err) => (rej(err), resolve());
    });
  });
  readonly serverTime = vi.fn<Db['serverTime']>(() => new ServerTime());
  readonly deleteField = vi.fn<Db['deleteField']>(() => DELETED);
  readonly timestamp = vi.fn<Db['timestamp']>((ms) => fakeStamp(ms));

  // Seeding and driving.

  /** Another device's write, acknowledged: `undefined` deletes. */
  put(given: string, data: Data | undefined): void {
    const path = norm(given);
    if (data === undefined) this.server.delete(path);
    else this.server.set(path, copy(data));
    this.notify();
  }

  /** Replaces a collection's docs on the server. */
  load(given: string, docs: DocData[]): void {
    const collection = norm(given);
    for (const path of [...this.server.keys()])
      if (path.startsWith(`${collection}/`) && !path.slice(collection.length + 1).includes('/'))
        this.server.delete(path);
    for (const d of docs) this.server.set(`${collection}/${d.id}`, copy(d.data));
    this.notify();
  }

  /**
   * A canned snapshot to the live listeners on `path` (only those with
   * `at.query`, when given), bypassing the store: docs for a query, a
   * doc's data otherwise. Once what the store holds for one of them
   * changes, the store answers it again.
   *
   * As the SDK (2026-12-03, review of #384): a listener without
   * `metadata` does not hear a snapshot whose data is the same as the
   * last one emitted to it, whatever its `fromCache` or `pending` say;
   * the SDK raises a change of only those with includeMetadataChanges
   * (QueryListener.shouldRaiseEvent).
   */
  emit(
    path: string,
    payload: DocData[] | Data | undefined,
    at: { query?: Query; fromCache?: boolean; pending?: boolean; changes?: number } = {},
  ): void {
    const list = Array.isArray(payload);
    // A doc not there is `undefined`, which JSON writes as nothing.
    const data = String(key(payload));
    for (const l of this.live(norm(path), at.query)) {
      if (!!l.query !== list) continue;
      if (!l.opts.metadata && l.emitted === data) continue;
      l.emitted = data;
      const meta = { fromCache: !!at.fromCache, pending: !!at.pending };
      // Answered from the store again only once what the store holds for it changes.
      l.last ??= this.view(l).seen;
      l.heard = true;
      if (list) {
        const docs = payload as DocData[];
        l.docs!(docs, { ...meta, changes: at.changes ?? docs.length });
      } else l.doc!(payload as Data | undefined, meta);
    }
  }

  /**
   * A listener's error, to the live listeners on `path` (only those
   * with `at.query`, when given), which then hear nothing more; and to
   * every one started there afterwards, as a path the rules deny
   * refuses each new listener, until `unfail(path)`.
   */
  fail(given: string, err: unknown, at: { query?: Query } = {}): void {
    const path = norm(given);
    this.failures.push({ path, query: at.query, err });
    for (const l of this.live(path, at.query)) {
      l.failed = true;
      l.error(err);
    }
  }

  /** Listeners started on `path` from now on are answered again. */
  unfail(given: string): void {
    const path = norm(given);
    for (let i = this.failures.length - 1; i >= 0; i--)
      if (this.failures[i].path === path) this.failures.splice(i, 1);
  }

  /**
   * The rules refuse matching writes: such a write lands in the cache,
   * then on acknowledgement rolls back and rejects with `code`.
   */
  refuse(match: string | RegExp | ((w: Write) => boolean), code = 'permission-denied'): void {
    const test =
      typeof match === 'string'
        ? (o: Op) => o.path === norm(match)
        : match instanceof RegExp
          ? (o: Op) => match.test(o.path)
          : (o: Op) => match(o.op === 'delete' ? { path: o.path, delete: true } : o);
    this.refusals.push({ match: test, code });
  }

  /** Writes stay pending, in the cache, until `online()`; setIf rejects. */
  offline(): void {
    this.connected = false;
  }

  /** Acknowledges the pending writes in order. */
  online(): void {
    this.connected = true;
    while (this.pending.length) this.acknowledge();
  }

  /**
   * Each listener's server answer (only those on `path`, and with
   * `at.query`, when given), after its cache one (cacheFirst) or none
   * (held). One query of several on a collection can be answered alone,
   * as `emit` and `fail` can (#349, sixth change).
   */
  serve(path?: string, at: { query?: Query } = {}): void {
    const on = path === undefined ? undefined : norm(path);
    for (const l of this.all) {
      if (l.stopped || l.failed || l.served || (on !== undefined && l.path !== on)) continue;
      if (at.query !== undefined && key(l.query) !== key(at.query)) continue;
      l.served = true;
      this.deliver(l, true);
    }
  }

  /** The listeners started, on `path` when given. */
  listeners(
    path?: string,
  ): { path: string; query?: Query; opts: ReadOptions; stopped: boolean; failed: boolean }[] {
    return this.all
      .filter((l) => path === undefined || l.path === norm(path))
      .map(({ path, query, opts, stopped, failed }) => ({ path, query, opts, stopped, failed }));
  }

  // The store.

  /** What this device sees: the server, with its pending writes over it. */
  private cache(): Map<string, Data> {
    const store = new Map(this.server);
    for (const p of this.pending) for (const op of p.ops) apply(store, op);
    return store;
  }

  private carries(path: string): boolean {
    return this.pending.some((p) => p.ops.some((o) => o.path === path));
  }

  private shown(data: Data, opts: ReadOptions): Data {
    return read(data, () => (opts.estimate ? fakeStamp(this.now()) : null)) as Data;
  }

  private docsOf(path: string, query: Query, opts: ReadOptions): DocData[] {
    return run(this.cache(), path, query).map((d) => ({
      id: d.id,
      data: this.shown(copy(d.data), opts),
    }));
  }

  private docOf(path: string, opts: ReadOptions): Data | undefined {
    const data = this.cache().get(path);
    return data && this.shown(copy(data), opts);
  }

  /** A write made: checked, then logged (a refused or invalid one is not), then pending. */
  private write(ops: Op[], batched = false): Promise<void> {
    for (const o of ops) {
      const why = refusal(o.path);
      if (why) return Promise.reject(new Error(why));
      if (o.op !== 'delete')
        check(o.data, o.op === 'update' ? 'update' : o.merge ? 'merge' : 'set');
    }
    const batch = batched ? this.commits++ : undefined;
    for (const o of ops) this.writes.push(batch === undefined ? { ...o } : { ...o, batch });
    const entry = { ops } as Pending;
    const done = new Promise<void>((resolve, reject) => {
      entry.resolve = resolve;
      entry.reject = reject;
    });
    this.pending.push(entry);
    this.forget(ops);
    this.notify();
    if (this.connected) this.acknowledge();
    return done;
  }

  /** The oldest pending write reaches the server: it lands, or rolls back and rejects. */
  private acknowledge(): void {
    const entry = this.pending.shift();
    if (!entry) return;
    const refused = entry.ops
      .map((o) => this.refusals.find((r) => r.match(o)))
      .find((r) => r !== undefined);
    const missing = entry.ops.find((o) => o.op === 'update' && !this.server.has(o.path));
    this.forget(entry.ops);
    if (refused || missing) {
      this.notify();
      entry.reject(
        refused
          ? new FakeDbError(refused.code)
          : new FakeDbError('not-found', `No document to update: ${missing!.path}`),
      );
      return;
    }
    const ms = this.now();
    for (const op of entry.ops) apply(this.server, op, ms);
    this.notify();
    entry.resolve();
  }

  /**
   * A write under a listener, made or answered, changes what the SDK
   * last raised to it (its snapshot with this device's writes laid
   * over), which a canned snapshot does not model: one emitted after
   * it is news even when it repeats the last one emitted.
   */
  private forget(ops: readonly Op[]): void {
    for (const l of this.all) {
      if (ops.some((o) => (l.query ? parentOf(o.path) === l.path : o.path === l.path))) {
        l.emitted = undefined;
      }
    }
  }

  private live(path: string, query?: Query): Listener[] {
    return this.all.filter(
      (l) =>
        !l.stopped &&
        !l.failed &&
        l.path === path &&
        (query === undefined || key(l.query) === key(query)),
    );
  }

  private attach(l: Omit<Listener, 'stopped' | 'failed' | 'heard' | 'served' | 'last'>): Stop {
    const listener: Listener = { ...l, stopped: false, failed: false, heard: false, served: false };
    this.all.push(listener);
    const failure = this.failures.find(
      (f) => f.path === l.path && (f.query === undefined || key(f.query) === key(l.query)),
    );
    if (failure) {
      listener.failed = true;
      listener.error(failure.err);
    } else if (!this.held) {
      listener.served = !this.cacheFirst;
      this.deliver(listener, true);
    }
    return () => {
      listener.stopped = true;
    };
  }

  /** Tells every listener that has heard what changed for it. */
  private notify(): void {
    for (const l of this.all) if (!l.stopped && !l.failed && l.heard) this.deliver(l, false);
  }

  /** What the store holds for a listener now. */
  private view(l: Listener) {
    const cache = this.cache();
    const raw: DocData[] = l.query
      ? run(cache, l.path, l.query)
      : [{ id: '', data: cache.get(l.path) as Data }];
    const pending = l.query
      ? raw.some((d) => this.carries(`${l.path}/${d.id}`))
      : this.carries(l.path);
    const meta = { fromCache: !l.served, pending };
    const seen = { docs: new Map(raw.map((d) => [d.id, key(d.data)])), meta: key(meta) };
    return { raw, meta, seen };
  }

  private deliver(l: Listener, always: boolean): void {
    const { raw, meta, seen } = this.view(l);
    const before = l.last?.docs;
    const changes =
      before === undefined
        ? raw.length
        : [...seen.docs].filter(([id, k]) => before.get(id) !== k).length +
          [...before.keys()].filter((id) => !seen.docs.has(id)).length;
    const metaChanged = l.last?.meta !== seen.meta;
    if (!always && changes === 0 && !(metaChanged && l.opts.metadata)) return;
    l.heard = true;
    l.last = seen;
    l.emitted = undefined;
    if (l.query) {
      l.docs!(
        raw.map((d) => ({ id: d.id, data: this.shown(copy(d.data), l.opts) })),
        { ...meta, changes },
      );
    } else {
      const data = raw[0].data;
      l.doc!(data && this.shown(copy(data), l.opts), meta);
    }
  }
}

/** The collection a doc path is in. */
const parentOf = (path: string) => path.slice(0, path.lastIndexOf('/'));

/** A path as Firestore reads it; the fake throws its own error on `//`. */
function norm(path: string): string {
  try {
    return normalPath(path);
  } catch (err) {
    throw new FakeDbError('invalid-argument', (err as Error).message);
  }
}

/** Provides `DB` from one FakeDb. */
export function provideFakeDb(db = new FakeDb()): Provider[] {
  return [{ provide: DB, useValue: db }];
}
