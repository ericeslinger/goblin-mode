// What a record is (2026-12-05, Eric, #392; DESIGN.md, Records and note
// meta). Structure the app joins on, counts, schedules or changes on its
// own, declared once: its zod schema, where it lives, how its id is
// made, its version and the steps that read an older one, which of its
// fields hold sealed text, and the shallow caps the rules put on its
// maps. The rules (`rules-gen`), the rules tests, the census, the app's
// RecordStore and the tools' `ctx.records` are made from a definition,
// so a new record gets each by being registered (registry.ts).
import type { z } from 'zod';
import type { NoteKind } from '../model';
import type { ModuleId } from '../modules';

export type RecordData = Record<string, unknown>;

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
   * step `n` takes a version-`n` document to version `n + 1`. Pure; the
   * census says when no document of a version is left, and then its
   * step goes. A step only adds optional fields; a change of meaning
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
  /** The map fields, by name, with their caps. */
  readonly maps: Readonly<Record<string, RecordMapDef>>;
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
   * until then.
   */
  readonly fences: readonly NoteKind[];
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
  'upgrade' | 'sealed' | 'sealedLists' | 'maps' | 'rules' | 'fences'
> &
  Partial<Pick<RecordDef<S>, 'upgrade' | 'sealed' | 'sealedLists' | 'maps' | 'rules' | 'fences'>>;

/** A definition, its lists and maps defaulted to none. */
export function defineRecord<S extends z.ZodObject>(input: RecordDefInput<S>): RecordDef<S> {
  return {
    upgrade: {},
    sealed: [],
    sealedLists: [],
    maps: {},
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

type AnyDef = { type: string; innerType?: z.ZodType; valueType?: z.ZodType; shape?: unknown };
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

/**
 * What is wrong with `def`, or nothing: each a sentence. The registry
 * spec and `rules-gen` refuse a definition with any, so a mistake is
 * caught before it shapes the rules.
 */
export function recordDefProblems(def: RecordDef): string[] {
  const out: string[] = [];
  const shape = def.schema.shape as Record<string, z.ZodType>;
  const say = (what: string) => out.push(`${def.name}: ${what}`);
  if (!/^[A-Z][A-Za-z0-9]*$/.test(def.name)) say('a name is one word in PascalCase');
  if (!Number.isInteger(def.version) || def.version < 0) say('a version is a whole number');
  if (def.version >= 1 && !('v' in shape)) say(`version ${def.version} needs a 'v' field`);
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
  for (const [field, m] of Object.entries(def.maps)) {
    const s = shape[field];
    const t = s ? defOf(unwrapped(s)).type : undefined;
    if (t !== 'record' && t !== 'object') say(`map ${field} is not a map field`);
    if (m.keys === undefined && m.maxKeys === undefined) say(`map ${field} has no cap`);
    if (m.keys && m.keys.some((k) => !/^[A-Za-z0-9_-]+$/.test(k))) {
      say(`map ${field}'s keys must be plain words`);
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
  }
  return out;
}
