// What a record is (2026-12-05, Eric, #392; DESIGN.md, Records and note
// meta). Structure the app joins on, counts, schedules or changes on its
// own, declared once: its zod schema, where it lives, how its id is
// made, its version and the steps that read an older one, which of its
// fields hold sealed text, and the shallow caps the rules put on its
// maps. The rules (`rules-gen`), the rules tests, the census, the app's
// RecordStore and the tools' `ctx.records` are made from a definition,
// so a new record gets each by being registered (registry.ts).
import { z } from 'zod';
import type { NoteKind } from '../model';
import type { ModuleId } from '../modules';
import { isSealed } from '../sealed';

export type RecordData = Record<string, unknown>;

/**
 * A value of the sealed shape (`isSealed`), standing in for text that is
 * not sealed yet or was opened, where a schema of the stored form is
 * read: a held write's check, a record read after an upgrade step made
 * new text.
 */
export const SEALED_STAND_IN = '\uE000mg1.' + 'A'.repeat(38);

/**
 * The stored form of text at a sealed path (2026-12-05, review of #395):
 * a string of the sealed shape, at most `max` long as stored. A record's
 * schema uses it at every sealed path, so plain text there is refused by
 * every writer and dropped by every reader (`recordDefProblems` checks).
 */
export const sealedText = (max = 4000) =>
  z
    .string()
    .max(max)
    .refine((v) => isSealed(v), 'stored sealed');

/**
 * A key of a map without a fixed key list (2026-12-05, review of #395):
 * plain words, never a dot, since a sealed path and a merge's field path
 * read a dot as a step down (`recordDefProblems` checks).
 */
export const RecordMapKey = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/);

/**
 * A map field of a record (top level only), checked shallowly by the
 * rules and deeply by zod in every writer (DESIGN.md, Records and note
 * meta, What the rules check).
 */
export interface RecordMapDef {
  /**
   * The keys it may have, a fixed list: the rules hold it to them
   * (`keys().hasOnly`), one expression whatever the list's length.
   */
  readonly keys?: readonly string[];
  /** At most this many keys (`size() <=`); implied by a fixed list. */
  readonly maxKeys?: number;
  /**
   * Each entry's shape, given a generated validator of its own
   * (`isValid<name>`). With a fixed key list the rules check each entry
   * a write adds or changes, key by key, with `rules` (a hand-written
   * function of the entry) or else the validator alone.
   */
  readonly entry?: { readonly name: string; readonly schema: z.ZodObject; readonly rules?: string };
  /**
   * At most this many entries added, changed or removed in one write,
   * so the entry checks stay far under the 1,000 expressions a request
   * may evaluate. Needed with `entry`.
   */
  readonly maxChanged?: number;
}

/** A module's own collection of small records, under `users/{uid}`. */
export interface CollectionHome {
  /** The collection's name under `users/{uid}`, as `paths` names it. */
  readonly collection: string;
  readonly id: {
    /**
     * The document id, a regular expression without anchors that both
     * the rules (`id.matches`, which matches whole) and JavaScript
     * (`recordIdOk`) read; keep to what RE2 and JavaScript agree on.
     */
    readonly pattern: string;
    /**
     * A derived id: the rules expression over `data` it must equal,
     * and the same in JavaScript, so two devices offline write one
     * document.
     */
    readonly derive?: { readonly rules: string; readonly of: (data: RecordData) => string };
  };
}

/** A typed, versioned entry on a note: `Note.meta.<kind>`. */
export interface MetaHome {
  readonly metaOf: NoteKind;
}

export type RecordHome = CollectionHome | MetaHome;

/**
 * A fenced note kind (DESIGN.md, The cutover fence): fenced for every
 * gardener, or, with `once`, only for one whose document at `once`
 * (`<collection>/<id>` under `users/{uid}`) exists, the mark a move
 * writes when it has moved that gardener's notes (2026-12-06, #392
 * stage 3: the pantry, once `kitchenMoves/pantry` is there).
 */
export type NoteFence =
  | NoteKind
  | {
      readonly kind: NoteKind;
      readonly once: string;
      /**
       * Every note of the kind shut too once the mark exists (2026-12-06,
       * #392 stage 4b: the old meal plans, which carry no meta to shut by):
       * no client change but to the note fields named here (archiving,
       * Trash, restore), as `RecordDef.shut` does for a note's meta.
       */
      readonly shut?: readonly string[];
    };

/** The kind a fence names. */
export const fenceKind = (f: NoteFence): NoteKind => (typeof f === 'string' ? f : f.kind);

/** The document a fence waits for, if it waits for one. */
export const fenceOnce = (f: NoteFence): string | undefined =>
  typeof f === 'string' ? undefined : f.once;

/** The note fields a fence leaves open on the kind's notes it shuts, if it shuts them. */
export const fenceShut = (f: NoteFence): readonly string[] | undefined =>
  typeof f === 'string' ? undefined : f.shut;

/**
 * The bound of a top-level string or list field (2026-12-05, review of
 * #395): its size at least `min` and at most `max`, generated into the
 * rules, or `by` the hand-written check (one of `rules.checks`) that
 * bounds it. Every string and list field has one, so none is forgotten.
 */
export type RecordBound = { readonly min?: number; readonly max: number } | { readonly by: string };

export const isCollectionHome = (home: RecordHome): home is CollectionHome => 'collection' in home;

/**
 * One record (DESIGN.md, Records and note meta, The registry). The
 * schema is the stored shape at `version`; reading is lenient and
 * upgrades, writing is merges of the fields a writer changed.
 */
export interface RecordDef<S extends z.ZodObject = z.ZodObject> {
  /** isValid<name> in the rules; the census and the specs say it. */
  readonly name: string;
  /** The module it belongs to (`requireModule`), or `core`. */
  readonly module: ModuleId | 'core';
  readonly home: RecordHome;
  readonly schema: S;
  /**
   * The current version, stored as `v`. 0 is a record declared before
   * versions, which stores none (habits): absent `v` reads as 0, and a
   * record that later takes a version adds `v` as a new field.
   */
  readonly version: number;
  /**
   * Read old, write new (DESIGN.md, Versions and forward migration):
   * step `n` takes a version-`n` record to version `n + 1`. It is given
   * the record opened, its sealed text as text (a value that did not
   * open left out), and `upgradeRecord` stamps `v` after it. Pure; the
   * census says when no document of a version is left, and then its
   * step goes. A step only adds optional fields, so the rules' required
   * fields hold at every version and an older build's merge into an
   * older document still passes them; a rename or a change of meaning
   * takes a new home instead.
   */
  readonly upgrade: Readonly<Record<number, (old: RecordData) => RecordData>>;
  /**
   * Field paths holding sealed text, dotted; `*` stands for any one key
   * of a map (`days.*.answer`). Each is sealed under the record field
   * aad of its concrete path (`recordFieldAad`), so a value cannot move
   * to another key, field, record or user and open.
   */
  readonly sealed: readonly string[];
  /** The sealed paths that hold a list, each element sealed on its own. */
  readonly sealedLists: readonly string[];
  /**
   * Who seals the text at `sealed` when it is not the generic codec: a
   * habit answer is padded first (habit-answer.ts), which the codec does
   * not do, so `sealRecord`, `openRecord`, the app's RecordStores and
   * the tools' `ctx.records` refuse a record that names one.
   */
  readonly sealedBy?: string;
  /** The map fields, by name, with their caps: every map or object field. */
  readonly maps: Readonly<Record<string, RecordMapDef>>;
  /** The bound of every top-level string and list field, by name. */
  readonly bounds: Readonly<Record<string, RecordBound>>;
  /**
   * Hand-written rules functions of `(data)` the generated block calls
   * as well: the bounds and pairings the generator cannot express
   * (lengths, regexes, one field going with another). `rules-gen`
   * fails if one is not defined in firestore.rules.
   */
  readonly rules: { readonly checks: readonly string[] };
  /**
   * The cutover fence (DESIGN.md, The cutover fence): note kinds this
   * record replaces, which the rules no longer let be made as notes.
   * Set in the deploy that moves a thing from notes to records; empty
   * until then. A kind alone is fenced for every gardener from that
   * deploy on; a kind with `once` (2026-12-06, #392 stage 3) only for a
   * gardener whose own document `once` names exists (a path under
   * `users/{uid}`, `<collection>/<id>`, of a registered record), so a
   * gardener whose move has not run keeps making the note as before.
   */
  readonly fences: readonly NoteFence[];
  /**
   * Written only by the server (2026-12-06, review of #398): the owner
   * reads it, and no client creates, changes or deletes it; the Admin
   * SDK passes the rules. For a mark a move writes, so deleting it
   * cannot reopen what the move closed. A collection record only.
   */
  readonly serverOnly?: true;
  /**
   * For note meta (2026-12-06, review of #398): a note carrying this
   * meta takes no client update once the gardener's document `once`
   * (`<collection>/<id>`, a registered record) exists, except one that
   * changes only the note fields in `open` (archiving, Trash, restore:
   * what the app does to an archived note). So a stale or offline
   * device's edit of a moved note is refused, set aside and named,
   * rather than landing where nothing reads it.
   */
  readonly shut?: { readonly once: string; readonly open: readonly string[] };
  /**
   * A valid document, for the rules tests and the specs; `now` gives a
   * stored time in whatever SDK the test runs.
   */
  readonly example: (now: () => unknown) => { id: string; data: RecordData };
  /**
   * The heaviest writes the app makes, in order, each a merge: every
   * map at its cap, every bounded string at its bound. The rules tests
   * send them, so a field that tips a write past 1,000 expressions fails
   * there first.
   */
  readonly worstCase: (now: () => unknown) => { id: string; writes: readonly RecordData[] };
}

/** The value a record's reader gets: its schema's output, sealed text opened. */
export type RecordValue<D> = D extends RecordDef<infer S> ? z.infer<S> : never;

/** A record as `defineRecord` takes it: the lists and maps may be left out. */
export type RecordDefInput<S extends z.ZodObject> = Omit<
  RecordDef<S>,
  'upgrade' | 'sealed' | 'sealedLists' | 'maps' | 'bounds' | 'rules' | 'fences'
> &
  Partial<
    Pick<
      RecordDef<S>,
      'upgrade' | 'sealed' | 'sealedLists' | 'maps' | 'bounds' | 'rules' | 'fences'
    >
  >;

/** A definition, its lists and maps defaulted to none. */
export function defineRecord<S extends z.ZodObject>(input: RecordDefInput<S>): RecordDef<S> {
  return {
    upgrade: {},
    sealed: [],
    sealedLists: [],
    maps: {},
    bounds: {},
    rules: { checks: [] },
    fences: [],
    ...input,
  };
}

/** The id pattern as JavaScript reads it: whole, as the rules' `matches`. */
export function recordIdPattern(def: RecordDef): RegExp | undefined {
  return isCollectionHome(def.home) ? new RegExp(`^(?:${def.home.id.pattern})$`) : undefined;
}

/** Whether `id` is an id `def` may be stored at (with `data`, a derived one). */
export function recordIdOk(def: RecordDef, id: string, data?: RecordData): boolean {
  if (!isCollectionHome(def.home)) return false;
  if (!recordIdPattern(def)!.test(id)) return false;
  const derive = def.home.id.derive;
  return !derive || data === undefined || derive.of(data) === id;
}

/** Whether `path` (concrete, dotted) is one of `patterns` (`*` any one key). */
export function pathMatches(patterns: readonly string[], path: string): string | undefined {
  const parts = path.split('.');
  return patterns.find((p) => {
    const want = p.split('.');
    return want.length === parts.length && want.every((w, i) => w === '*' || w === parts[i]);
  });
}

type AnyDef = {
  type: string;
  innerType?: z.ZodType;
  keyType?: z.ZodType;
  valueType?: z.ZodType;
  element?: z.ZodType;
  values?: unknown[];
  shape?: unknown;
};
const defOf = (s: z.ZodType) => (s as unknown as { _zod: { def: AnyDef } })._zod.def;

/** `schema` without optional, nullable or default wrappers. */
export function unwrapped(schema: z.ZodType): z.ZodType {
  let s = schema;
  for (let d = defOf(s); ['optional', 'nullable', 'default'].includes(d.type); d = defOf(s)) {
    s = d.innerType!;
  }
  return s;
}

/** Whether field `field` of `def` may be left out. */
export function fieldOptional(def: RecordDef, field: string): boolean {
  const s = (def.schema.shape as Record<string, z.ZodType | undefined>)[field];
  return !!s && defOf(s).type === 'optional';
}

/** The schema of one entry of map field `field`, from its def or the record schema. */
export function mapEntrySchema(def: RecordDef, field: string): z.ZodType | undefined {
  const declared = def.maps[field]?.entry?.schema;
  if (declared) return declared;
  const s = (def.schema.shape as Record<string, z.ZodType | undefined>)[field];
  if (!s) return undefined;
  const inner = defOf(unwrapped(s));
  return inner.type === 'record' ? inner.valueType : undefined;
}

/** A stored time any schema here takes, for checking an example. */
const EXAMPLE_TIME = () => ({ seconds: 1_790_000_000, nanoseconds: 0 });

/** The value at dotted `path`, undefined when a step is missing. */
function valueAt(data: unknown, path: string): unknown {
  let at = data;
  for (const p of path.split('.')) {
    if (!at || typeof at !== 'object') return undefined;
    at = (at as RecordData)[p];
  }
  return at;
}

/** `data` with dotted `path` set to `value`, copied along the way. */
function setAt(data: RecordData, path: string, value: unknown): RecordData {
  const [head, ...rest] = path.split('.');
  if (!rest.length) return { ...data, [head]: value };
  const inner = (data[head] && typeof data[head] === 'object' ? data[head] : {}) as RecordData;
  return { ...data, [head]: setAt(inner, rest.join('.'), value) };
}

/** A concrete path for sealed `pattern` in `data`: `*` its first key; undefined when none. */
function concretePath(data: RecordData, pattern: string): string | undefined {
  const out: string[] = [];
  for (const part of pattern.split('.')) {
    if (part !== '*') {
      out.push(part);
      continue;
    }
    const map = valueAt(data, out.join('.'));
    const first = map && typeof map === 'object' ? Object.keys(map)[0] : undefined;
    if (first === undefined) return undefined;
    out.push(first);
  }
  return out.join('.');
}

/**
 * What is wrong with `def`, or nothing: each a sentence. The registry
 * spec and `rules-gen` refuse a definition with any, so a mistake is
 * caught before it shapes the rules (review of #395, 2026-12-05: every
 * map and object field declared with a cap, every string and list
 * bounded, a literal `v`, the example whole, and plain text refused at
 * each sealed path).
 */
export function recordDefProblems(def: RecordDef): string[] {
  const out: string[] = [];
  const shape = def.schema.shape as Record<string, z.ZodType>;
  const say = (what: string) => out.push(`${def.name}: ${what}`);
  const typeOf = (field: string) => (shape[field] ? defOf(unwrapped(shape[field])) : undefined);
  if (!/^[A-Z][A-Za-z0-9]*$/.test(def.name)) say('a name is one word in PascalCase');
  if (!Number.isInteger(def.version) || def.version < 0) say('a version is a whole number');
  if (def.version >= 1) {
    const v = typeOf('v');
    if (!v) say(`version ${def.version} needs a 'v' field`);
    else if (v.type !== 'literal' || v.values?.length !== 1 || v.values[0] !== def.version) {
      say(`'v' must be z.literal(${def.version}), the version it is stored at`);
    }
  }
  if (def.version === 0 && 'v' in shape) say("an unversioned record stores no 'v'");
  for (const k of Object.keys(def.upgrade)) {
    const n = Number(k);
    if (!Number.isInteger(n) || n < 0 || n >= def.version) say(`no version ${k} to upgrade from`);
  }
  for (const p of [...def.sealed, ...def.sealedLists]) {
    const head = p.split('.')[0];
    if (head === '*' || !(head in shape)) say(`sealed path ${p} names no field`);
    if (p.split('.').some((s) => s === '')) say(`sealed path ${p} has an empty part`);
  }
  for (const p of def.sealedLists)
    if (!def.sealed.includes(p)) say(`${p} is a list but not sealed`);
  for (const field of Object.keys(shape)) {
    const t = typeOf(field)!.type;
    if ((t === 'record' || t === 'object') && !(field in def.maps)) {
      say(`map ${field} is not declared in maps, so the rules would not cap it`);
    }
    if ((t === 'string' || t === 'array') && !(field in def.bounds)) {
      say(`${field} has no bound: give it { min, max } or the check that bounds it`);
    }
  }
  for (const [field, b] of Object.entries(def.bounds)) {
    const t = typeOf(field)?.type;
    if (t !== 'string' && t !== 'array') say(`bound ${field} is not a string or list field`);
    if ('by' in b) {
      if (!def.rules.checks.includes(b.by))
        say(`bound ${field} is by ${b.by}, not one of its checks`);
    } else if (
      !Number.isInteger(b.max) ||
      b.max < 0 ||
      (b.min !== undefined && (!Number.isInteger(b.min) || b.min < 0 || b.min > b.max))
    ) {
      say(`bound ${field} is not whole numbers, min to max`);
    }
  }
  for (const [field, m] of Object.entries(def.maps)) {
    const t = typeOf(field)?.type;
    if (t !== 'record' && t !== 'object') say(`map ${field} is not a map field`);
    if (m.keys === undefined && m.maxKeys === undefined) say(`map ${field} has no cap`);
    if (m.keys && m.keys.some((k) => !/^[A-Za-z0-9_-]+$/.test(k))) {
      say(`map ${field}'s keys must be plain words`);
    }
    const keyType = typeOf(field)?.keyType;
    if (!m.keys && t === 'record' && keyType && keyType.safeParse('a.b').success) {
      say(`map ${field}'s keys must refuse a dot (RecordMapKey)`);
    }
    if (m.entry && (!m.keys || m.maxChanged === undefined)) {
      say(`map ${field}'s entries are checked by key, so it needs fixed keys and maxChanged`);
    }
    if (m.entry && fieldOptional(def, field)) say(`map ${field} with checked entries is required`);
  }
  if (isCollectionHome(def.home)) {
    if (!/^[a-z][A-Za-z0-9]*$/.test(def.home.collection)) say('a collection is one camelCase word');
    try {
      new RegExp(`^(?:${def.home.id.pattern})$`);
    } catch {
      say('the id pattern does not compile');
    }
    if (def.home.id.pattern.includes("'")) say('the id pattern holds a quote');
  } else {
    if (def.version < 1) say('note meta is always versioned');
    // Note meta's sealed paths would join SEALED_FIELDS under the note's
    // own aad (sealed-note.ts); not built until a meta kind needs one.
    if (def.sealed.length) say('note meta holds no sealed text yet');
    if (def.fences.length) say('a fence belongs to a collection record');
    if (def.serverOnly) say('only a collection record is server only');
  }
  if (def.shut && isCollectionHome(def.home)) say('only note meta shuts a note');
  if (def.shut && !/^[a-z][A-Za-z0-9]*\/[A-Za-z0-9_-]+$/.test(def.shut.once)) {
    say(`shut waits for ${def.shut.once}, which is not <collection>/<id>`);
  }
  if (def.shut && def.shut.open.some((f) => !/^[A-Za-z]+$/.test(f))) {
    say('shut opens note fields by name only');
  }
  for (const f of def.fences) {
    const once = fenceOnce(f);
    if (once !== undefined && !/^[a-z][A-Za-z0-9]*\/[A-Za-z0-9_-]+$/.test(once)) {
      say(`fence ${fenceKind(f)} waits for ${once}, which is not <collection>/<id>`);
    }
    if (fenceShut(f)?.some((field) => !/^[A-Za-z]+$/.test(field))) {
      say(`fence ${fenceKind(f)} shuts opening note fields by name only`);
    }
  }
  if (out.length) return out;
  // The example: whole, at an id it may have, and with room for each
  // sealed path, where sealed text parses and plain text does not.
  const example = def.example(EXAMPLE_TIME);
  const whole = def.schema.safeParse(example.data);
  if (!whole.success) {
    const at = [...new Set(whole.error.issues.map((i) => String(i.path[0] ?? '(record)')))];
    say(`the example does not parse at ${at.join(', ')}`);
    return out;
  }
  if (isCollectionHome(def.home) && !recordIdOk(def, example.id, example.data)) {
    say(`the example's id ${example.id} is not one it may have`);
  }
  for (const pattern of def.sealed) {
    const path = concretePath(example.data, pattern);
    if (path === undefined) {
      say(`the example has no ${pattern}, so its sealing cannot be checked`);
      continue;
    }
    const list = def.sealedLists.includes(pattern);
    const put = (text: string) => setAt(example.data, path, list ? [text] : text);
    if (!def.schema.safeParse(put(SEALED_STAND_IN)).success) {
      say(`${pattern} refuses sealed text where the example has room for it`);
    } else if (def.schema.safeParse(put('plain words')).success) {
      say(`${pattern} takes plain text: its schema must refuse it (sealedText)`);
    }
  }
  return out;
}
