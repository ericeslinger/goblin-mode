import {
  type DataKey,
  type SealedField,
  type SealedRecordCollection,
  type SealedRecordField,
  SealError,
  aadFor,
  openText,
  recordAadFor,
} from '@mossgoblin/schema';

// Opening sealed text with the gardener's key (note encryption step
// 3a), moved out of notes.service.ts unchanged (#349, 2026-12-02).
// History, runs and proposals import the openers from here; NotesService
// re-exports `FieldOpener` and `OpenedTexts`.

/**
 * Opens one sealed field of note `id`: its text, or undefined when this
 * device cannot open it. Only called with sealed values.
 */
export type FieldOpener = (id: string, field: SealedField, value: string) => string | undefined;

/**
 * The text of a sealed `value` in field `field` of note `noteId`, or
 * undefined when `key` is missing or does not open it. A history
 * version opens with its note's own id (DESIGN.md, Note encryption).
 */
export function openField(
  key: DataKey | undefined,
  uid: string,
  noteId: string,
  field: SealedField,
  value: string,
): string | undefined {
  if (!key) return undefined;
  try {
    return openText(key, aadFor(uid, noteId, field), value);
  } catch (err) {
    if (err instanceof SealError) return undefined;
    throw err;
  }
}

/**
 * The text of a sealed `value` in field `field` of record `docId` in
 * `collection` (a suggestion or a run, step 3e, 2026-11-13), or
 * undefined when `key` is missing or does not open it. Bound to the
 * record, never to a note (`recordAadFor`), so a value moved from a
 * note or another record does not open.
 */
export function openRecordField<C extends SealedRecordCollection>(
  key: DataKey | undefined,
  uid: string,
  collection: C,
  docId: string,
  field: SealedRecordField<C>,
  value: string,
): string | undefined {
  if (!key) return undefined;
  try {
    return openText(key, recordAadFor(uid, collection, docId, field), value);
  } catch (err) {
    if (err instanceof SealError) return undefined;
    throw err;
  }
}

/**
 * Opened note text (step 3a), so a new snapshot opens only what changed:
 * keyed by note, field and the sealed value itself, so a changed value
 * is a new entry and never reads as the old text. Each pass keeps only
 * the entries that pass used, so the cache holds at most the sealed
 * fields of the latest snapshot and cannot grow without limit. A failed
 * open is kept too, so a wrong key costs one try per value, not one per
 * snapshot. A different key or gardener drops it all.
 */
export class OpenedTexts {
  private key?: DataKey;
  private uid?: string;
  private kept = new Map<string, string | null>();
  /** How many values were actually opened (tried), for specs. */
  tries = 0;

  /**
   * A pass over one snapshot: the opener for it. `key` is read only on
   * the first sealed value, so with only plain notes nothing depends on
   * the key and its arrival recomputes nothing.
   */
  pass(key: () => DataKey | undefined, uid: string): FieldOpener {
    const prev = this.kept;
    const next = new Map<string, string | null>();
    let started = false;
    let held: DataKey | undefined;
    this.kept = next;
    return (id, field, value) => {
      if (!started) {
        started = true;
        held = key();
        if (held !== this.key || uid !== this.uid) {
          this.key = held;
          this.uid = uid;
          prev.clear();
        }
      }
      if (!held) return undefined;
      const at = `${id}\u0000${field}\u0000${value}`;
      let text = next.has(at) ? next.get(at) : prev.get(at);
      if (text === undefined) {
        this.tries++;
        text = openField(held, uid, id, field, value) ?? null;
      }
      next.set(at, text);
      return text ?? undefined;
    };
  }

  /** Forgets everything opened: signed out. */
  clear(): void {
    this.kept = new Map();
    this.key = this.uid = undefined;
  }
}
