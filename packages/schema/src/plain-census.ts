// What is stored plain, document by document (#349 pass 2, 2026-12-02;
// DESIGN.md, Note encryption, Cleanup pass 2): the census
// `scripts/count-plain.mjs` takes of a garden before the server's seal
// of a plain write, and the plain-id lookups, can be judged. Pure: given
// a stored document's data and what kind of document it is, it says how
// each field that holds note text, or a hash or label of it, is stored.
// It answers field names and forms, never a value, so nothing it returns
// holds a word or a hash of the garden.
//
// Its tests are the schema's own: `isSealed` (sealed.ts) for a sealed
// value, `SEALED_FIELDS` and `SEALED_RECORD_FIELDS` for which fields are
// sealed, `isKeyedHash` (text-hash.ts) for a keyed hash, the `Note`
// shape for which other fields a note has. "Sealed" is the shape test:
// the census holds no key and opens nothing.
//
// Unknown is never fine (review of #376): a stored string that is not
// sealed, not a keyed hash and not exactly a known label or fixed
// wording counts as plain, and a value of a type it does not expect is
// `other`, which the script reports as not understood.
//
// Since 2026-12-05 (#392) the registered records (records/registry.ts)
// are counted from their definitions: each record with sealed paths is
// a kind, its paths its fields (a `*` key counted under the path without
// it, `days.answer`), and every record is counted by its stored version
// (`recordVersionOf`), so the script can say when no document of an old
// version is left and its upgrade step can go.
//
// Not exported from index.ts: no app or function imports it, and the
// script bundles this file by path (unused.mjs counts it as an entry).
import { ConceptType, Note } from './model';
import { type RecordDef, isCollectionHome } from './records/def';
import { recordVersion } from './records/codec';
import { RECORDS } from './records/registry';
import { RunStatus } from './runs';
import { SEALED_FIELDS, SEALED_RECORD_FIELDS, type SealedField, isSealed } from './sealed';
import { isKeyedHash } from './text-hash';

type Data = Record<string, unknown>;

/** A registered record's census kind: its name, camelCase. */
const recordKind = (d: RecordDef) => d.name[0].toLowerCase() + d.name.slice(1);

/**
 * The registered records the census reads (2026-12-05), in the order
 * the report gives them: each by its kind (the name, camelCase), its
 * collection under `users/{uid}`, how the report names it, whether it
 * holds sealed text (so is also a kind of `censusOf`) and its current
 * version. Note meta is counted with its notes, not here.
 */
export const RECORD_CENSUS: readonly {
  kind: string;
  collection: string;
  label: string;
  sealed: boolean;
  version: number;
}[] = RECORDS.filter((d) => isCollectionHome(d.home)).map((d) => ({
  kind: recordKind(d),
  collection: (d.home as { collection: string }).collection,
  // Kitchen settings is a name already plural (#392 stage 4a).
  label: `${d.name.replace(/(?<=[a-z0-9])([A-Z])/g, ' $1').toLowerCase()}${/s$/.test(d.name) ? '' : 's'}`,
  sealed: d.sealed.length > 0,
  version: d.version,
}));

/**
 * The documents the census reads, all under `users/{uid}`: `note`
 * (`notes`, archived and in Trash too), `version` (`notes/{id}/history`),
 * `replaced` (`notes/{id}/replaced`), `proposal` (`proposals`), `run`
 * (`runs`), `activity`, and each registered record holding sealed text
 * (`habitLog`, `habitLogs`, since 2026-12-05 from the registry). The
 * rest is plain on purpose or holds no note text (README, Checks, What
 * is stored plain).
 */
export const CENSUS_KINDS: readonly string[] = [
  'note',
  'version',
  'replaced',
  'proposal',
  'run',
  'activity',
  ...RECORD_CENSUS.filter((r) => r.sealed).map((r) => r.kind),
];
/** One of CENSUS_KINDS. */
export type CensusKind = string;

/**
 * How one field is stored:
 * - `sealed`: the sealed shape (`isSealed`; a list, every element);
 * - `keyed`: a keyed hash (`isKeyedHash`);
 * - `labelled`: exactly the label a record names a sealed note by, or
 *   exactly one of the fixed wordings its writers use (`outcomeForm`);
 * - `plain`: any other stored text, in the clear;
 * - `empty`: '' stored where text is sealed (writers seal '' too), so
 *   counted as plain, apart;
 * - `absent`: missing or null, an empty list, or '' where '' means "not
 *   known" (a hash);
 * - `other`: a value of a type the census does not expect there (a
 *   number, a map): not understood, which the script reports and exits 1 on;
 * - `unchecked`: free text the census does not read, named so the
 *   report can say how much (an activity summary naming no note).
 */
export type StoredForm =
  'sealed' | 'keyed' | 'labelled' | 'plain' | 'empty' | 'absent' | 'other' | 'unchecked';

/** The forms that count as stored plain. */
export const STORED_PLAIN: readonly StoredForm[] = ['plain', 'empty'];

/** What the census found in one document: names and forms, never values. */
export interface DocCensus {
  kind: CensusKind;
  /** Every field looked at, by name, and how it is stored. */
  fields: Readonly<Record<string, StoredForm>>;
  /** The fields stored plain (`plain` or `empty`), in the order of `fields`. */
  plain: readonly string[];
  /** The fields holding a value of a type not expected there (`other`). */
  odd: readonly string[];
  /** The fields not read (`unchecked`). */
  unchecked: readonly string[];
  /** Whether any field is sealed, keyed or labelled. */
  sealed: boolean;
  /**
   * Only for an item run under a plain id: its status, so a plain-id
   * run still going can be told from a finished one; `other` when the
   * stored status is not one of `RunStatus`.
   */
  status?: RunStatus | 'other';
}

/**
 * How an activity entry or a suggestion names a sealed note (step 3e,
 * 2026-11-13). The same words as `SEALED_TITLE` in the functions'
 * `mcp/note-text.ts` and the app's `notes/note-record.ts`; the census
 * spec checks that all three agree.
 */
export const SEALED_NOTE_LABEL = 'Sealed note';

const isMap = (v: unknown): v is Data => !!v && typeof v === 'object' && !Array.isArray(v);

/** The form of a stored value where sealed text belongs. */
function textForm(value: unknown): StoredForm {
  if (value === undefined || value === null) return 'absent';
  if (typeof value === 'string')
    return isSealed(value) ? 'sealed' : value === '' ? 'empty' : 'plain';
  if (Array.isArray(value)) {
    if (value.length === 0) return 'absent';
    return worst(value.map((v) => (typeof v === 'string' ? textForm(v) : 'other')));
  }
  return 'other';
}

/**
 * A note's sealed field, raw, where `fieldValue` (sealed-note.ts) reads
 * it: `source.text` from the `source` map or a dotted key. Raw, so a
 * value of the wrong type is seen rather than read as absent; a
 * `source` that is not a map is taken as what holds its text.
 */
function rawField(data: Data, field: SealedField): unknown {
  if (field !== 'source.text') return data[field];
  const source = data['source'];
  if (isMap(source)) return source['text'];
  if (source !== undefined && source !== null) return source;
  return data['source.text'];
}

const noteField = (data: Data, field: SealedField) => textForm(rawField(data, field));

/** A stored hash of text: keyed, plain, or absent ('' is "not known"). */
function hashForm(value: unknown): StoredForm {
  if (value === undefined || value === null || value === '') return 'absent';
  if (typeof value !== 'string') return 'other';
  return isKeyedHash(value) ? 'keyed' : 'plain';
}

/** A title a record names a note by: exactly the label, or in the clear. */
function labelForm(value: unknown): StoredForm {
  if (value === undefined || value === null) return 'absent';
  if (typeof value !== 'string') return 'other';
  if (value === SEALED_NOTE_LABEL) return 'labelled';
  return isSealed(value) ? 'sealed' : value === '' ? 'empty' : 'plain';
}

/** The worst of several forms of the same field, as the census counts it. */
function worst(forms: readonly StoredForm[]): StoredForm {
  const order: StoredForm[] = [
    'plain',
    'empty',
    'other',
    'unchecked',
    'sealed',
    'keyed',
    'labelled',
  ];
  return order.find((f) => forms.includes(f)) ?? 'absent';
}

const SEALED_HEADS: ReadonlySet<string> = new Set(SEALED_FIELDS.map((f) => f.split('.')[0]));
/** A note's fields the schema leaves plain (tags, ids, project fields, dates, ...). */
const NOTE_PLAIN_FIELDS: ReadonlySet<string> = new Set(
  Object.keys(Note.shape).filter((k) => !SEALED_HEADS.has(k) && k !== 'baseHash'),
);

/**
 * A record's `before` (`Touched.before`): what a run changed, as
 * stored. `body` is the hash of the text before; a sealed field's value
 * must be sealed; a note field the schema leaves plain is not counted;
 * any other key is read as text, under one name, since its key is not
 * one the census knows.
 */
function beforeForms(befores: readonly unknown[]): Record<string, StoredForm> {
  const forms: Record<string, StoredForm[]> = {};
  const add = (name: string, form: StoredForm) => (forms[name] ??= []).push(form);
  for (const b of befores) {
    if (b === undefined || b === null) continue;
    if (!isMap(b)) {
      add('notes.before', textForm(b));
      continue;
    }
    add('notes.before.body', hashForm(b['body']));
    for (const f of SEALED_FIELDS) if (f !== 'body') add(`notes.before.${f}`, noteField(b, f));
    for (const [k, v] of Object.entries(b)) {
      if (k === 'body' || SEALED_HEADS.has(k) || k === 'source.text' || NOTE_PLAIN_FIELDS.has(k)) {
        continue;
      }
      add('notes.before.(unknown field)', textForm(v));
    }
  }
  const out: Record<string, StoredForm> = {
    'notes.before.body': 'absent',
    ...Object.fromEntries(
      SEALED_FIELDS.filter((f) => f !== 'body').map((f) => [`notes.before.${f}`, 'absent']),
    ),
  };
  for (const [name, list] of Object.entries(forms)) out[name] = worst(list);
  return out;
}

/**
 * The notes a record names (`Touched[]`): each title exactly the label,
 * and their `before` values. A list that is not one, or an element
 * that is not a map, is read as what it holds.
 */
function touchedForms(notes: unknown): Record<string, StoredForm> {
  if (notes === undefined || notes === null) {
    return { 'notes.title': 'absent', ...beforeForms([]) };
  }
  if (!Array.isArray(notes)) return { 'notes.title': textForm(notes), ...beforeForms([]) };
  const titles = notes.map((n) =>
    isMap(n) ? labelForm(n['title']) : n === null ? 'absent' : textForm(n),
  );
  return {
    'notes.title': worst(titles),
    ...beforeForms(notes.filter(isMap).map((n) => n['before'])),
  };
}

/** Whether every note a record names is named exactly by the label. */
function allLabelled(notes: unknown): boolean {
  return (
    Array.isArray(notes) &&
    notes.length > 0 &&
    notes.every((n) => isMap(n) && n['title'] === SEALED_NOTE_LABEL)
  );
}

/** What a suggestion's key says of its names: only a refile's holds them. */
function keyForm(key: unknown): StoredForm {
  if (key === undefined || key === null) return 'absent';
  if (typeof key !== 'string') return 'other';
  // `keyOf` (organize/proposals.ts): link and merge keys hold note ids only.
  if (/^link:[^:]*>[^:]*$/.test(key) || /^merge:[^:]*$/.test(key)) return 'absent';
  const refile = /^refile:[^:]*:[^:]*:([\s\S]*)$/.exec(key);
  if (!refile) return key === '' ? 'empty' : 'plain';
  const names = refile[1];
  if (names === '') return 'absent';
  return isKeyedHash(names) ? 'keyed' : 'plain';
}

/**
 * Every whole outcome a suggestion's writers store that names nothing
 * in the clear. Written now: `organize/apply.ts` (Already linked,
 * Nothing left to change, Something went wrong; try again, Merged into
 * the label) and `organize/store.ts` (Stopped partway). Written by the
 * 2026-11-15 migration's relabel (`relabelOutcome`, notes/seal-all.ts,
 * removed that day): the rest.
 */
const FIXED_OUTCOMES: ReadonlySet<string> = new Set([
  'Already linked',
  'Nothing left to change',
  'Something went wrong; try again',
  'Stopped partway; check the changes below',
  `Merged into ${SEALED_NOTE_LABEL}`,
  'Merged into a sealed note',
  'Linked a sealed note',
  'Changed a sealed note',
  'Could not be done; it was about a sealed note',
]);

/**
 * The parts of an applied refile's outcome, `changed.join('; ')`, as
 * `refile` (mcp/tools/organize.ts) words them for a sealed concept and
 * a suggestion's arguments (its type and names only): `filed as a
 * <type>`, `added the project sections`, `added another name`, `added
 * N other names`. A part naming names (`added other names: ...`, for a
 * concept not sealed) or a refused name is not among them.
 */
const REFILE_PARTS: ReadonlySet<string> = new Set([
  ...ConceptType.options.map((t) => `filed as ${t === 'other' ? 'a concept' : `a ${t}`}`),
  'added the project sections',
  'added another name',
]);
const isRefilePart = (p: string) => REFILE_PARTS.has(p) || /^added [0-9]+ other names$/.test(p);

/**
 * A suggestion's outcome: `labelled` only when it is exactly a fixed
 * wording, `Linked` then notes each named exactly by the label
 * (apply.ts, titles as recorded), `Linked N sealed notes` (the
 * relabel), or an applied refile's fixed parts. Anything else, a failed
 * suggestion's error message and any wording not listed here included,
 * is `plain`.
 */
function outcomeForm(outcome: unknown): StoredForm {
  if (outcome === undefined || outcome === null) return 'absent';
  if (typeof outcome !== 'string') return 'other';
  if (outcome === '') return 'empty';
  if (FIXED_OUTCOMES.has(outcome)) return 'labelled';
  if (/^Linked [0-9]+ sealed notes$/.test(outcome)) return 'labelled';
  const linked = /^Linked ([\s\S]+)$/.exec(outcome);
  if (linked && linked[1].split(', ').every((t) => t === SEALED_NOTE_LABEL)) return 'labelled';
  if (outcome.split('; ').every(isRefilePart)) return 'labelled';
  return isSealed(outcome) ? 'sealed' : 'plain';
}

/**
 * An activity entry's summary. Not read: it is free text. Every writer
 * names a note through `titleIn`/`shownTitle`, which since 2026-11-15
 * says "a sealed note", and the migration's relabel (`relabelEntry`,
 * same day) rewrote the summary of every entry naming a note other than
 * by the label. So a summary is taken as `labelled` when its entry
 * names notes only by the label, `plain` when it names any in the clear
 * (it may quote it), and `unchecked` when it names no note (an entry
 * about reminders, whose text is plain on purpose).
 */
function summaryForm(summary: unknown, notes: unknown): StoredForm {
  if (summary === undefined || summary === null || summary === '') return 'absent';
  if (typeof summary !== 'string') return 'other';
  if (!Array.isArray(notes) || notes.length === 0) return 'unchecked';
  return allLabelled(notes) ? 'labelled' : 'plain';
}

/** A record's sealed fields (`SEALED_RECORD_FIELDS`). */
function recordFields(data: Data, collection: keyof typeof SEALED_RECORD_FIELDS) {
  return Object.fromEntries(
    SEALED_RECORD_FIELDS[collection].map((f) => [f, textForm(data[f])] as const),
  );
}

/**
 * The hash part of an item run's id, `item-{noteId}-{hash}`
 * (`itemRunId`, functions agent/items.ts): after the last dash, since
 * neither a plain hash (hex) nor a keyed one (`k1.` and hex) holds one.
 */
function itemRunHash(id: string): string | undefined {
  if (!id.startsWith('item-')) return undefined;
  const at = id.lastIndexOf('-');
  return at > 'item'.length && at < id.length - 1 ? id.slice(at + 1) : undefined;
}

/**
 * The form of what a record holds at a sealed path (`parts`, `*` any
 * one key), the worst of every value it reaches: a value that is not a
 * map where the path goes on is read as what it holds, and not
 * understood unless it is absent.
 */
function pathForm(value: unknown, parts: readonly string[]): StoredForm {
  if (parts.length === 0) return textForm(value);
  if (value === undefined || value === null) return 'absent';
  if (!isMap(value)) {
    return textForm(value) === 'absent' ? 'absent' : worst([textForm(value), 'other']);
  }
  const [head, ...rest] = parts;
  if (head !== '*') return pathForm(value[head], rest);
  return worst(Object.values(value).map((v) => pathForm(v, rest)));
}

/** A sealed path as the census names it: without its `*` keys. */
export const censusField = (path: string) =>
  path
    .split('.')
    .filter((p) => p !== '*')
    .join('.');

/** A registered record's sealed paths, each counted under its census name. */
function registeredFields(def: RecordDef, data: Data): Record<string, StoredForm> {
  return Object.fromEntries(def.sealed.map((p) => [censusField(p), pathForm(data, p.split('.'))]));
}

function fieldsOf(kind: CensusKind, id: string, data: Data): Record<string, StoredForm> {
  const record = RECORDS.find((d) => d.sealed.length > 0 && recordKind(d) === kind);
  if (record) return registeredFields(record, data);
  switch (kind) {
    case 'note':
      return {
        ...Object.fromEntries(SEALED_FIELDS.map((f) => [f, noteField(data, f)] as const)),
        baseHash: hashForm(data['baseHash']),
        titleHash: hashForm(data['titleHash']),
      };
    case 'version':
      return { body: textForm(data['body']), title: textForm(data['title']) };
    case 'replaced':
      // Its id is the hash of the text it keeps (`rememberReplaced`).
      return { body: textForm(data['body']), id: hashForm(id) };
    case 'proposal':
      return {
        ...recordFields(data, 'proposals'),
        ...touchedForms(data['notes']),
        key: keyForm(data['key']),
        outcome: outcomeForm(data['outcome']),
      };
    case 'run': {
      const item = data['kind'] === 'item' || id.startsWith('item-');
      const hash = itemRunHash(id);
      return {
        ...recordFields(data, 'runs'),
        ...(item ? { id: hash === undefined ? 'other' : hashForm(hash) } : {}),
      };
    }
    case 'activity':
      return {
        ...touchedForms(data['notes']),
        summary: summaryForm(data['summary'], data['notes']),
      };
  }
  throw new RangeError(`not a kind the census reads: ${kind}`);
}

/**
 * How the fields of document `id` of kind `kind`, stored as `data`, are
 * stored: names and forms, never values. Data that is not a map (a
 * missing document) has every field absent.
 */
export function censusOf(kind: CensusKind, id: string, data: unknown): DocCensus {
  const d: Data = isMap(data) ? data : {};
  const fields = fieldsOf(kind, id, d);
  const named = (forms: readonly StoredForm[]) =>
    Object.keys(fields).filter((f) => forms.includes(fields[f]));
  const out: DocCensus = {
    kind,
    fields,
    plain: named(STORED_PLAIN),
    odd: named(['other']),
    unchecked: named(['unchecked']),
    sealed: named(['sealed', 'keyed', 'labelled']).length > 0,
  };
  if (kind === 'run' && fields['id'] === 'plain') {
    const status = RunStatus.safeParse(d['status']);
    out.status = status.success ? status.data : 'other';
  }
  return out;
}

/**
 * Document `id` as the census may print it with `--ids`: a replaced
 * text's id and an item run's hash are hashes of the garden's words,
 * so they are shown only as `(hash)`. Every other id is generated or
 * derived and printed as it is; a concept's id spells its name
 * (`c-<slug>`), which the script's `--ids` header says.
 */
export function shownId(kind: CensusKind, id: string): string {
  if (kind === 'replaced') return '(hash)';
  if (kind === 'run') {
    const hash = itemRunHash(id);
    if (hash !== undefined) return `${id.slice(0, id.length - hash.length)}(hash)`;
  }
  return id;
}

/**
 * The version record document `data` of kind `kind` is stored at, as
 * the registry reads it (absent: 0), and how it stands: `current`,
 * `old` (an upgrade step still reads it), `newer` (written by a build
 * newer than this census) or `other` (not a whole number: not
 * understood). Never a value but `v`.
 */
export function recordVersionOf(
  kind: string,
  data: unknown,
): { v: number | 'other'; state: 'current' | 'old' | 'newer' | 'other' } {
  const rec = RECORD_CENSUS.find((r) => r.kind === kind);
  if (!rec) throw new RangeError(`not a registered record: ${kind}`);
  const v = recordVersion(isMap(data) ? data : {});
  if (v === undefined) return { v: 'other', state: 'other' };
  return { v, state: v === rec.version ? 'current' : v < rec.version ? 'old' : 'newer' };
}
