// What is stored plain, document by document (#349 pass 2, 2026-12-02;
// DESIGN.md, Note encryption, Cleanup pass 2): the census
// `scripts/count-plain.mjs` takes of a garden before the server's seal
// of a plain write, and the plain-id lookups, can be judged. Pure: given
// a stored document's data and what kind of document it is, it says how
// each field that holds note text, or a hash or label of it, is stored.
// It answers field names and forms, never a value, so nothing it returns
// holds a word or a hash of the garden.
//
// Every test is the schema's own: `isSealed` (sealed.ts) for a sealed
// value, `fieldValue` (sealed-note.ts) for where a note's sealed field
// sits, `SEALED_FIELDS` and `SEALED_RECORD_FIELDS` for which fields are
// sealed, and `isKeyedHash` (text-hash.ts) for a keyed hash. Not
// exported from index.ts: no app or function imports it, and the script
// bundles this file by path (unused.mjs counts it as an entry).
import { RunStatus } from './runs';
import { SEALED_FIELDS, SEALED_RECORD_FIELDS, type SealedField, isSealed } from './sealed';
import { fieldValue } from './sealed-note';
import { isKeyedHash } from './text-hash';

type Data = Record<string, unknown>;

/**
 * The documents the census reads, all under `users/{uid}`: `note`
 * (`notes`, archived and in Trash too), `version` (`notes/{id}/history`),
 * `replaced` (`notes/{id}/replaced`), `proposal` (`proposals`), `run`
 * (`runs`), `activity` and `habitLog` (`habitLogs`). Shares,
 * attachments, reminders, the Reader, habits and settings are plain on
 * purpose (DESIGN.md, Always sealed) and not counted.
 */
export const CENSUS_KINDS = [
  'note',
  'version',
  'replaced',
  'proposal',
  'run',
  'activity',
  'habitLog',
] as const;
export type CensusKind = (typeof CENSUS_KINDS)[number];

/**
 * How one field is stored:
 * - `sealed`: sealed text (`isSealed`; a list, every text element);
 * - `keyed`: a keyed hash (`isKeyedHash`);
 * - `labelled`: a title or outcome that names a note only as a sealed
 *   one ("Sealed note"), or says fixed words;
 * - `plain`: words, a plain hash, or a title, in the clear;
 * - `empty`: '' stored plain (writers seal '' too, so it is counted as
 *   plain, apart, so an odd one is seen);
 * - `absent`: missing, null, an empty list, or '' where '' means "not
 *   known" (a hash);
 * - `other`: present but not text (a number, a map): not plain text,
 *   reported so it is seen.
 */
export type StoredForm = 'sealed' | 'keyed' | 'labelled' | 'plain' | 'empty' | 'absent' | 'other';

/** The forms that count as stored plain. */
export const STORED_PLAIN: readonly StoredForm[] = ['plain', 'empty'];

/** What the census found in one document: names and forms, never values. */
export interface DocCensus {
  kind: CensusKind;
  /** Every field looked at, by name, and how it is stored. */
  fields: Readonly<Record<string, StoredForm>>;
  /** The fields stored plain (`plain` or `empty`), in the order of `fields`. */
  plain: readonly string[];
  /** Whether any field holds sealed text or a keyed hash, or names a note only as sealed. */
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
/** How a summary or a suggestion's outcome names one ("Merged into a sealed note"). */
const SEALED_NOTE_IN_LINE = 'a sealed note';

const isLabel = (t: unknown) => t === SEALED_NOTE_LABEL || t === SEALED_NOTE_IN_LINE;

/** The form of a value read as text: a string, or a list of strings. */
function textForm(value: unknown): StoredForm {
  if (value === undefined || value === null) return 'absent';
  if (typeof value === 'string')
    return isSealed(value) ? 'sealed' : value === '' ? 'empty' : 'plain';
  if (Array.isArray(value)) {
    const texts = value.filter((v): v is string => typeof v === 'string');
    if (texts.length === 0) return value.length === 0 ? 'absent' : 'other';
    const forms = texts.map(textForm);
    return forms.includes('plain') ? 'plain' : forms.includes('empty') ? 'empty' : 'sealed';
  }
  return 'other';
}

/** The stored value of a note's sealed field, raw, so a value that is not text is seen. */
function rawField(data: Data, field: SealedField): unknown {
  if (field !== 'source.text') return data[field];
  const source = data['source'];
  if (source && typeof source === 'object' && !Array.isArray(source)) {
    return (source as Data)['text'];
  }
  return data['source.text'];
}

/**
 * A note's sealed field: read where the schema reads it (`fieldValue`),
 * its form from that; `other` when something is stored there that the
 * schema does not read as text (a number, a map, a single string in a
 * list field), and a list's elements that are not text are left out,
 * as `fieldValue` leaves them.
 */
function noteField(data: Data, field: SealedField): StoredForm {
  const value = fieldValue(data, field);
  if (value !== undefined) return textForm(value);
  const raw = rawField(data, field);
  return raw === undefined || raw === null ? 'absent' : 'other';
}

/** A stored hash of text: keyed, plain, or absent ('' is "not known", null none). */
function hashForm(value: unknown): StoredForm {
  if (value === undefined || value === null || value === '') return 'absent';
  if (typeof value !== 'string') return 'other';
  return isKeyedHash(value) ? 'keyed' : 'plain';
}

/** A title a record names a note by: labelled as sealed, or in the clear. */
function labelForm(value: unknown): StoredForm {
  if (value === undefined || value === null) return 'absent';
  if (typeof value !== 'string') return 'other';
  return isLabel(value) ? 'labelled' : value === '' ? 'empty' : 'plain';
}

/** The worst of several forms of the same field, as the census counts it. */
function worst(forms: readonly StoredForm[]): StoredForm {
  const order: StoredForm[] = ['plain', 'empty', 'other', 'sealed', 'keyed', 'labelled'];
  return order.find((f) => forms.includes(f)) ?? 'absent';
}

/** The `notes` of a record, each a map; anything else is none. */
function touchedOf(data: Data): Data[] {
  const notes = data['notes'];
  return Array.isArray(notes)
    ? notes.filter((n): n is Data => !!n && typeof n === 'object' && !Array.isArray(n))
    : [];
}

const SEALED_ELSEWHERE = SEALED_FIELDS.filter((f) => f !== 'body');

/** What a refile suggestion's key says of its names: `refile:{id}:{type}:{names}`. */
function refileKeyForm(key: unknown): StoredForm {
  if (typeof key !== 'string') return key === undefined || key === null ? 'absent' : 'other';
  const m = /^refile:[^:]*:[^:]*:([\s\S]*)$/.exec(key);
  if (!m) return 'absent';
  const names = m[1];
  if (names === '') return 'absent';
  return isKeyedHash(names) ? 'keyed' : 'plain';
}

/**
 * A suggestion's outcome, as `organize/apply.ts` writes it: the notes
 * it names are named as recorded ("Linked Sealed note", "Merged into
 * Sealed note"), or fixed words; a refile's refused names ("... X
 * already names another note") are said as they are. `plain` when it
 * names a note or a name in the clear, else `labelled`.
 */
function outcomeForm(outcome: unknown): StoredForm {
  if (outcome === undefined || outcome === null) return 'absent';
  if (typeof outcome !== 'string') return 'other';
  if (/ already names? another note$/.test(outcome)) return 'plain';
  const merged = /^Merged into ([\s\S]*)$/.exec(outcome);
  if (merged) return isLabel(merged[1]) ? 'labelled' : 'plain';
  const linked = /^Linked ([\s\S]*)$/.exec(outcome);
  if (linked) return linked[1].split(', ').every(isLabel) ? 'labelled' : 'plain';
  return 'labelled';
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
  return at > 'item'.length ? id.slice(at + 1) : undefined;
}

function fieldsOf(kind: CensusKind, id: string, data: Data): Record<string, StoredForm> {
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
        'notes.title': worst(touchedOf(data).map((n) => labelForm(n['title']))),
        key: refileKeyForm(data['key']),
        outcome: outcomeForm(data['outcome']),
      };
    case 'run': {
      const hash = itemRunHash(id);
      return {
        ...recordFields(data, 'runs'),
        ...(hash === undefined && data['kind'] !== 'item' ? {} : { id: hashForm(hash) }),
      };
    }
    case 'activity': {
      const notes = touchedOf(data);
      const befores = notes
        .map((n) => n['before'])
        .filter((b): b is Data => !!b && typeof b === 'object' && !Array.isArray(b));
      return {
        'notes.title': worst(notes.map((n) => labelForm(n['title']))),
        // A body is kept as the hash of the text before (`Touched.before`).
        'notes.before.body': worst(befores.map((b) => hashForm(b['body']))),
        ...Object.fromEntries(
          SEALED_ELSEWHERE.map(
            (f) => [`notes.before.${f}`, worst(befores.map((b) => noteField(b, f)))] as const,
          ),
        ),
      };
    }
    case 'habitLog': {
      const days = data['days'];
      const entries =
        days && typeof days === 'object' && !Array.isArray(days) ? Object.values(days) : [];
      return {
        'days.answer': worst(
          entries.map((e) =>
            e && typeof e === 'object' && !Array.isArray(e)
              ? textForm((e as Data)['answer'])
              : 'absent',
          ),
        ),
      };
    }
  }
}

/**
 * How the fields of document `id` of kind `kind`, stored as `data`, are
 * stored: names and forms, never values. Data that is not a map (a
 * missing document) has every field absent.
 */
export function censusOf(kind: CensusKind, id: string, data: unknown): DocCensus {
  const d: Data = data && typeof data === 'object' && !Array.isArray(data) ? (data as Data) : {};
  const fields = fieldsOf(kind, id, d);
  const plain = Object.keys(fields).filter((f) => STORED_PLAIN.includes(fields[f]));
  const sealed = Object.values(fields).some(
    (f) => f === 'sealed' || f === 'keyed' || f === 'labelled',
  );
  const out: DocCensus = { kind, fields, plain, sealed };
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
 * derived and printed as it is.
 */
export function shownId(kind: CensusKind, id: string): string {
  if (kind === 'replaced') return '(hash)';
  if (kind === 'run') {
    const hash = itemRunHash(id);
    if (hash !== undefined) return `${id.slice(0, id.length - hash.length)}(hash)`;
  }
  return id;
}
