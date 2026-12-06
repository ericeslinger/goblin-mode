// A note's meta (`Note.meta.<kind>`, 2026-12-05, #392; review of #395;
// DESIGN.md, Records and note meta, Note meta). Written with its note,
// through the note's own write path, never by a RecordStore or
// `ctx.records`: this is the step both writers share, pure, as the
// record codec is. It makes the merge a change to one kind's meta adds
// to the note's write, stamped with the version and brought forward as
// a record's is, and checks the kind's meta whole after it. Note meta
// holds no sealed text yet (`recordDefProblems`), so nothing is sealed
// here; the note's own fields are sealed by its writer as ever.
import { dottedKeys, forwardOf, recordVersion, requiredMaps, withoutEmptyMaps } from './codec';
import { type RecordData, type RecordDef, isCollectionHome } from './def';

const isMap = (v: unknown): v is RecordData =>
  typeof v === 'object' && v !== null && Object.getPrototypeOf(v) === Object.prototype;

/** `base` with `data` merged in, as a merged set stores it. */
function merged(base: RecordData, data: RecordData): RecordData {
  const out: RecordData = { ...base };
  for (const [k, v] of Object.entries(data)) {
    out[k] = isMap(v) && Object.keys(v).length ? merged(isMap(out[k]) ? out[k] : {}, v) : v;
  }
  return out;
}

/** `data` without dotted `path`. */
function withoutPath(data: RecordData, path: string): RecordData {
  const [head, ...rest] = path.split('.');
  if (!(head in data)) return data;
  if (!rest.length) {
    const { [head]: _gone, ...left } = data;
    return left;
  }
  return isMap(data[head]) ? { ...data, [head]: withoutPath(data[head], rest.join('.')) } : data;
}

/** What a note's write adds for one kind's meta. */
export interface NoteMetaWrite {
  /** Merged into the note's own merge: `{ meta: { <kind>: ... } }`. */
  set: { meta: Record<string, RecordData> };
  /** Dotted paths from the note's root (`meta.<kind>.items.k1`) the writer deletes. */
  remove: string[];
  /** The kind's meta as the note will hold it. */
  after: RecordData;
}

/**
 * The part of a note's merged write that changes its `def` meta: `set`
 * merged into what `stored` (the note's `meta.<kind>` as the writer's
 * cache holds it, or undefined) has, `remove` (dotted, from the meta's
 * root) deleted. Carries `v` unless `stored` is newer, and an older
 * one's upgrade; names no empty map, so a merge never wipes another
 * device's entries, and so makes a required map with its first entry.
 * Throws a RangeError, naming fields and never values, when the meta
 * would not be whole or a key holds a dot.
 *
 * `empty` names maps made empty when the stored meta has none
 * (2026-12-06, review of #397): a required map a meta must hold with
 * nothing in it (a recipe marked done with no ingredient lines). Only a
 * writer inside a transaction that read the note may name one, so the
 * empty map can wipe no other device's entries. A map `stored` holds
 * is kept as it is, never emptied; and (2026-12-06, #392 stage 3,
 * carried from the review of #397) naming a field `stored` holds as
 * something other than a map, one `set` gives entries, or one that is
 * not a map the meta must hold throws, rather than send `{}` over it.
 */
export function noteMetaWrite(
  def: RecordDef,
  stored: RecordData | undefined,
  set: RecordData,
  remove: readonly string[] = [],
  empty: readonly string[] = [],
): NoteMetaWrite {
  if (isCollectionHome(def.home)) throw new RangeError(`${def.name} is not note meta`);
  const kind = def.home.metaOf;
  for (const field of empty) {
    const given = set[field];
    const had = stored?.[field];
    if ((had !== undefined && !isMap(had)) || (isMap(given) && Object.keys(given).length)) {
      throw new RangeError(`${def.name}: ${field} is there, so it is never written empty`);
    }
    if (!requiredMaps(def).includes(field)) {
      throw new RangeError(`${def.name}: ${field} is not a map it must hold`);
    }
  }
  const dotted = dottedKeys(set);
  if (dotted.length)
    throw new RangeError(`${def.name}: keys cannot hold a dot: ${dotted.join(', ')}`);
  if (stored === undefined) {
    for (const field of requiredMaps(def)) {
      const map = set[field];
      if (isMap(map) && !Object.keys(map).length) {
        throw new RangeError(`${def.name}: ${field} is made with its first entry, never empty`);
      }
    }
  }
  const from = stored === undefined ? def.version : recordVersion(stored);
  if (from === undefined) throw new RangeError(`${def.name}: v is not a version`);
  const newer = from > def.version;
  let write: RecordData = set;
  if (stored !== undefined && from < def.version) write = { ...forwardOf(def, stored), ...write };
  if (!newer) write = { ...write, v: def.version };
  write = withoutEmptyMaps(write);
  for (const field of empty) {
    if (!isMap(stored?.[field]) && !(field in write)) write = { ...write, [field]: {} };
  }
  let after = merged(stored ?? {}, write);
  for (const path of remove) after = withoutPath(after, path);
  const parsed = def.schema.safeParse(newer ? { ...after, v: def.version } : after);
  if (!parsed.success) {
    const at = [...new Set(parsed.error.issues.map((i) => String(i.path[0] ?? '(meta)')))];
    throw new RangeError(`${def.name} would not be whole: ${at.join(', ')}`);
  }
  return {
    set: { meta: { [kind]: write } },
    remove: remove.map((p) => `meta.${kind}.${p}`),
    after,
  };
}
