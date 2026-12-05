// The tools' records (2026-12-05, Eric, #392; DESIGN.md, Records and note
// meta, Server and MCP): `ctx.records(def)` for each registered record
// (`@mossgoblin/schema`'s RECORDS), the one way a tools module reads or
// writes one (note-boundary.spec.ts holds them to it). Reads are the
// app's (`readRecord`: upgraded, lenient, opened); a write is one merge
// of the fields it names, sealed by the codec, checked whole against the
// schema with what is stored, and recorded in an activity entry that
// names no sealed text, all in one transaction. An older stored version
// is written forward in the same merge; a field a newer build wrote is
// kept, as a merge never names it.
import {
  type RecordData,
  type RecordDef,
  type RecordRead,
  type RecordValue,
  isCollectionHome,
  plainSealedPaths,
  recordIdOk,
  sealedPathsIn,
  upgradeRecord,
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

/** What a tool may do with one record (`ctx.records(def)`). */
export interface RecordAccess<T> {
  /** Record `id`, read as the app reads it; undefined when there is none. */
  get(id: string, tx?: Transaction): Promise<RecordRead<T> | undefined>;
  /** The records `q` finds. */
  query(q?: RecordQuery): Promise<RecordRead<T>[]>;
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
    how: { tool: string; summary: string; remove?: readonly string[]; create?: boolean },
  ): Promise<RecordRead<T>>;
}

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
  return <D extends RecordDef>(def: D): RecordAccess<RecordValue<D>> => {
    type T = RecordValue<D>;
    if (!isCollectionHome(def.home)) {
      throw new ToolError(`${def.name} is note meta: it is read and written with its note`);
    }
    const collection = db.collection(`users/${uid}/${def.home.collection}`);
    const read = (id: string, data: RecordData) => codec.readRegistered<T>(def, id, data);

    return {
      async get(id, tx) {
        const snap = await (tx ? tx.get(collection.doc(id)) : collection.doc(id).get());
        const data = snap.data();
        return data === undefined ? undefined : read(id, data);
      },

      async query(q = {}) {
        let query: Query = collection;
        for (const [field, op, value] of q.where ?? []) query = query.where(field, op, value);
        if (q.orderBy) query = query.orderBy(q.orderBy[0], q.orderBy[1] ?? 'asc');
        if (q.limit !== undefined) query = query.limit(q.limit);
        const snap = await query.get();
        return Promise.all(snap.docs.map((d) => read(d.id, d.data())));
      },

      async update(id, set, how) {
        // The summary is stored plain: it names no text a sealed path holds.
        for (const { value } of sealedPathsIn(def, set)) {
          for (const text of [value].flat()) {
            if (typeof text === 'string' && text.trim().length >= 3 && how.summary.includes(text)) {
              throw new ToolError(`the activity summary for ${def.name} names sealed text`);
            }
          }
        }
        const sealed = withTimes(await codec.sealRegistered(def, id, set)) as RecordData;
        // Never reached: the codec seals every path or refuses.
        if (plainSealedPaths(def, sealed).length) {
          throw new ToolError(`${def.name} ${id} would hold sealed text plain`);
        }
        return db.runTransaction(async (tx) => {
          const ref = collection.doc(id);
          const stored = (await tx.get(ref)).data();
          if (stored === undefined && !how.create) {
            throw new ToolError(`there is no ${def.name} ${id}`);
          }
          // An older version written forward with the change; a newer
          // one left at its own, its fields kept.
          const up = upgradeRecord(def, stored ?? { ...(def.version ? { v: def.version } : {}) });
          if (up.from === undefined) throw new ToolError(`${def.name} ${id} has no version`);
          const forward: RecordData = {};
          if (stored !== undefined && !up.newer) {
            for (const [k, v] of Object.entries(up.data)) {
              if (JSON.stringify(stored[k]) !== JSON.stringify(v)) forward[k] = v;
            }
          }
          let after = merged(merged(up.data, forward), sealed);
          for (const path of how.remove ?? []) after = withoutPath(after, path);
          const checked = up.newer ? { ...after, v: def.version } : after;
          const parsed = def.schema.safeParse(checked);
          if (!parsed.success) {
            const at = [
              ...new Set(parsed.error.issues.map((i) => String(i.path[0] ?? '(record)'))),
            ];
            throw new ToolError(`${def.name} ${id} would not be whole: ${at.join(', ')}`);
          }
          if (!recordIdOk(def, id, after)) throw new ToolError(`${id} is not a ${def.name} id`);
          let write = merged(forward, sealed);
          for (const path of how.remove ?? []) write = setPath(write, path, FieldValue.delete());
          tx.set(ref, write, { merge: true });
          tx.set(...activity(how.tool, how.summary));
          return read(id, after);
        });
      },
    };
  };
}
