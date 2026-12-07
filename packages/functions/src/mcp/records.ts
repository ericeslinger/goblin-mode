// The tools' records (2026-12-05, Eric, #392; DESIGN.md, Records and note
// meta, Server and MCP): `ctx.records(def)` for each registered record
// (`@mossgoblin/schema`'s RECORDS), the one way a tools module reads or
// writes one (note-boundary.spec.ts holds them to it), and
// `ctx.recordsBatch` for several at once (and, since 2026-12-07, records
// removed in the same commit). Reads are the app's
// (`readRecord`: opened, upgraded, lenient); a write is one merge of the
// fields it names, stamped with this build's version, sealed by the
// codec, checked whole against the schema with what is stored, and
// recorded in an activity entry that names no sealed text, all in one
// transaction. An older stored version is written forward in the same
// merge, its upgrade steps run on its opened text; a newer one keeps its
// `v` and every field it wrote, as a merge never names them.
import {
  type RecordData,
  type RecordDef,
  type RecordRead,
  type RecordValue,
  dottedKeys,
  forwardOf,
  isCollectionHome,
  plainSealedPaths,
  recordIdOk,
  recordVersion,
  requiredMaps,
  sealedPathsIn,
  withoutEmptyMaps,
} from '@mossgoblin/schema';
import {
  type DocumentReference,
  FieldValue,
  type Firestore,
  type Query,
  Timestamp,
  type Transaction,
} from 'firebase-admin/firestore';
import type { NoteCodec } from './note-text';
import { ToolError } from './tool-error';

/** A query as plain data, over one record's collection. */
export interface RecordQuery {
  where?: readonly (readonly [field: string, op: '==' | 'in' | '<=' | '>=', value: unknown])[];
  orderBy?: readonly [field: string, dir?: 'asc' | 'desc'];
  limit?: number;
}

/** How a write is made: deletes, and whether it may make the record. */
export interface RecordWriteOpts {
  remove?: readonly string[];
  create?: boolean;
  /**
   * Make the record only when there is none: one already there is left
   * exactly as it is and the write skipped (the migration's new
   * ingredients, #392 stage 2c, whose derived id another writer may
   * have made meanwhile). Implies `create`.
   */
  absent?: boolean;
}

/** What a tool may do with one record (`ctx.records(def)`). */
export interface RecordAccess<T> {
  /** Record `id`, read as the app reads it; undefined when there is none. */
  get(id: string, tx?: Transaction): Promise<RecordRead<T> | undefined>;
  /** The records `q` finds; in `tx`, read as the transaction's (#392 stage 3). */
  query(q?: RecordQuery, tx?: Transaction): Promise<RecordRead<T>[]>;
  /**
   * Merges `set` into record `id` and deletes the dotted paths in
   * `remove`, sealed, checked whole, in one transaction with an activity
   * entry (`tool`, `summary`, which must name no sealed text). A record
   * that is not there is refused unless `create`. Answers the record as
   * written, opened.
   */
  update(
    id: string,
    set: RecordData,
    how: { tool: string; summary: string } & RecordWriteOpts,
  ): Promise<RecordRead<T>>;
}

/** One write of a batch across records (`ctx.recordsBatch`). */
export interface RecordBatchWrite extends RecordWriteOpts {
  def: RecordDef;
  id: string;
  set: RecordData;
}

/** One record a batch removes (`deletes`, 2026-12-07, merge_ingredients). */
export interface RecordDelete {
  def: RecordDef;
  id: string;
}

/**
 * Writes across records, all or none, with one activity entry; `deletes`
 * removes records in the same commit (2026-12-07, as the app's
 * `RecordStores.batch` takes them, for merge_ingredients).
 */
export type RecordsBatch = (
  writes: readonly RecordBatchWrite[],
  how: { tool: string; summary: string },
  deletes?: readonly RecordDelete[],
) => Promise<RecordRead<unknown>[]>;

/**
 * Writes across records inside a caller's transaction (#392 stage 2c,
 * 2026-12-05), each made as `RecordsBatch` makes it, for a caller that
 * writes a note in the same commit (the migration ties a recipe and
 * makes its ingredients together). Reads every record now, as a
 * transaction wants its reads first, and answers the commit, which the
 * caller calls after its own reads: it sets the merges and nothing else,
 * so the caller records the activity entry, whose summary must name no
 * sealed text (`summary` is checked here). `deletes` are removed in the
 * same commit (2026-12-07). Answers how many it writes, deletes aside.
 */
export type RecordsInTransaction = (
  tx: Transaction,
  writes: readonly RecordBatchWrite[],
  summary: string,
  deletes?: readonly RecordDelete[],
) => Promise<{ commit: () => void; writes: number }>;

const isMap = (v: unknown): v is RecordData =>
  typeof v === 'object' && v !== null && Object.getPrototypeOf(v) === Object.prototype;

/** `base` with `data` merged in, map by map, as a merged set stores it. */
function merged(base: RecordData, data: RecordData): RecordData {
  const out: RecordData = { ...base };
  for (const [k, v] of Object.entries(data)) {
    out[k] = isMap(v) && Object.keys(v).length ? merged(isMap(out[k]) ? out[k] : {}, v) : v;
  }
  return out;
}

/** `data` with dotted `path` set to `value` (built map by map). */
function setPath(data: RecordData, path: string, value: unknown): RecordData {
  const [head, ...rest] = path.split('.');
  if (!rest.length) return { ...data, [head]: value };
  return { ...data, [head]: setPath(isMap(data[head]) ? data[head] : {}, rest.join('.'), value) };
}

/** `data` without dotted `path`. */
function withoutPath(data: RecordData, path: string): RecordData {
  const [head, ...rest] = path.split('.');
  if (!rest.length) {
    const { [head]: _gone, ...left } = data;
    return left;
  }
  return isMap(data[head]) ? { ...data, [head]: withoutPath(data[head], rest.join('.')) } : data;
}

/** A `Date` as a stored time; anything else as it is. */
function withTimes(v: unknown): unknown {
  if (v instanceof Date) return Timestamp.fromDate(v);
  if (Array.isArray(v)) return v.map(withTimes);
  if (isMap(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, withTimes(x)]));
  return v;
}

/** A write made ready in a transaction: its merge, and the record after it. */
interface Prepared {
  ref: DocumentReference;
  write: RecordData;
  def: RecordDef;
  id: string;
  after: RecordData;
}

/** Throws unless `def` is a collection record the generic codec seals. */
function refuseUnless(def: RecordDef): void {
  if (!isCollectionHome(def.home)) {
    throw new ToolError(`${def.name} is note meta: it is read and written with its note`);
  }
  if (def.sealedBy) {
    throw new ToolError(`${def.name}'s sealed text is written by ${def.sealedBy}, not here`);
  }
}

/** Throws when `summary`, stored plain, names text a sealed path of `set` holds. */
function refuseSealedSummary(def: RecordDef, set: RecordData, summary: string): void {
  for (const { value } of sealedPathsIn(def, set)) {
    for (const text of [value].flat()) {
      if (typeof text === 'string' && text.trim().length >= 3 && summary.includes(text)) {
        throw new ToolError(`the activity summary for ${def.name} names sealed text`);
      }
    }
  }
}

/**
 * The records of gardener `uid`, through `codec`; `activity` makes the
 * run's entry as NotesTools does. Handed `db` by tools.ts alone.
 */
export function recordsOf(
  db: Firestore,
  uid: string,
  codec: NoteCodec,
  activity: (tool: string, summary: string) => [DocumentReference, RecordData],
) {
  const collectionOf = (def: RecordDef) =>
    db.collection(`users/${uid}/${(def.home as { collection: string }).collection}`);
  const read = <T>(def: RecordDef, id: string, data: RecordData) =>
    codec.readRegistered<T>(def, id, data);

  /**
   * One write, read and checked in `tx` (every read before any write, as
   * a transaction wants). The merge carries this build's `v` unless the
   * record is newer, and an older record's upgrade, made from its opened
   * text; empty maps are left out unless a new record needs them.
   */
  async function prepare(tx: Transaction, w: RecordBatchWrite): Promise<Prepared | undefined> {
    const { def, id } = w;
    const dotted = dottedKeys(w.set);
    if (dotted.length)
      throw new ToolError(`${def.name} keys cannot hold a dot: ${dotted.join(', ')}`);
    const ref = collectionOf(def).doc(id);
    const stored = (await tx.get(ref)).data();
    if (stored !== undefined && w.absent) return undefined;
    if (stored === undefined && !w.create && !w.absent)
      throw new ToolError(`there is no ${def.name} ${id}`);
    const from = stored === undefined ? def.version : recordVersion(stored);
    if (from === undefined) throw new ToolError(`${def.name} ${id} has no version`);
    const newer = from > def.version;
    let plain = w.set;
    if (stored !== undefined && from < def.version) {
      // Written forward from its opened text; the caller's fields win.
      plain = { ...forwardOf(def, await codec.openRegistered(def, id, stored)), ...plain };
    }
    if (def.version >= 1 && !newer) plain = { ...plain, v: def.version };
    const sealed = withTimes(await codec.sealRegistered(def, id, plain)) as RecordData;
    // Never reached: the codec seals every path or refuses.
    if (plainSealedPaths(def, sealed).length) {
      throw new ToolError(`${def.name} ${id} would hold sealed text plain`);
    }
    let write = withoutEmptyMaps(sealed, stored === undefined ? requiredMaps(def) : []);
    let after = merged(stored ?? {}, write);
    for (const path of w.remove ?? []) {
      after = withoutPath(after, path);
      write = setPath(write, path, FieldValue.delete());
    }
    const checked = newer ? { ...after, v: def.version } : after;
    const parsed = def.schema.safeParse(checked);
    if (!parsed.success) {
      const at = [...new Set(parsed.error.issues.map((i) => String(i.path[0] ?? '(record)')))];
      throw new ToolError(`${def.name} ${id} would not be whole: ${at.join(', ')}`);
    }
    if (!recordIdOk(def, id, after)) throw new ToolError(`${id} is not a ${def.name} id`);
    return { ref, write, def, id, after };
  }

  /** The prepared merges, the deletes and one activity entry, in `tx`. */
  function commit(
    tx: Transaction,
    ready: readonly Prepared[],
    deletes: readonly RecordDelete[],
    tool: string,
    summary: string,
  ) {
    for (const p of ready) tx.set(p.ref, p.write, { merge: true });
    for (const d of deletes) tx.delete(collectionOf(d.def).doc(d.id));
    tx.set(...activity(tool, summary));
  }

  /**
   * Throws unless `writes` and `deletes` name each record once, each one
   * this seam writes, `summary` naming no sealed text.
   */
  function refuseBad(
    writes: readonly RecordBatchWrite[],
    summary: string,
    deletes: readonly RecordDelete[],
  ): void {
    const docs = [...writes, ...deletes].map(
      (w) => `${(w.def.home as { collection: string }).collection}/${w.id}`,
    );
    if (new Set(docs).size !== docs.length) {
      throw new ToolError('a batch names each record once: merge its writes into one');
    }
    for (const d of deletes) refuseUnless(d.def);
    for (const w of writes) {
      refuseUnless(w.def);
      refuseSealedSummary(w.def, w.set, summary);
    }
  }

  /** Each of `writes` made ready in `tx`; one skipped (`absent`, already there) left out. */
  async function prepareAll(tx: Transaction, writes: readonly RecordBatchWrite[]) {
    const ready: Prepared[] = [];
    for (const w of writes) {
      const p = await prepare(tx, w);
      if (p) ready.push(p);
    }
    return ready;
  }

  const batch: RecordsBatch = async (writes, how, deletes = []) => {
    if (!writes.length && !deletes.length) return [];
    refuseBad(writes, how.summary, deletes);
    return db.runTransaction(async (tx) => {
      const ready = await prepareAll(tx, writes);
      commit(tx, ready, deletes, how.tool, how.summary);
      return Promise.all(ready.map((p) => read(p.def, p.id, p.after)));
    });
  };

  const inTransaction: RecordsInTransaction = async (tx, writes, summary, deletes = []) => {
    refuseBad(writes, summary, deletes);
    const ready = await prepareAll(tx, writes);
    return {
      commit: () => {
        for (const p of ready) tx.set(p.ref, p.write, { merge: true });
        for (const d of deletes) tx.delete(collectionOf(d.def).doc(d.id));
      },
      writes: ready.length,
    };
  };

  const of = <D extends RecordDef>(def: D): RecordAccess<RecordValue<D>> => {
    type T = RecordValue<D>;
    refuseUnless(def);
    const collection = collectionOf(def);
    return {
      async get(id, tx) {
        const snap = await (tx ? tx.get(collection.doc(id)) : collection.doc(id).get());
        const data = snap.data();
        return data === undefined ? undefined : read<T>(def, id, data);
      },

      async query(q = {}, tx) {
        let query: Query = collection;
        for (const [field, op, value] of q.where ?? []) query = query.where(field, op, value);
        if (q.orderBy) query = query.orderBy(q.orderBy[0], q.orderBy[1] ?? 'asc');
        if (q.limit !== undefined) query = query.limit(q.limit);
        const snap = await (tx ? tx.get(query) : query.get());
        return Promise.all(snap.docs.map((d) => read<T>(def, d.id, d.data())));
      },

      async update(id, set, how) {
        const [one] = await batch([{ def, id, set, remove: how.remove, create: how.create }], how);
        return one as RecordRead<T>;
      },
    };
  };

  return { of, batch, inTransaction };
}
