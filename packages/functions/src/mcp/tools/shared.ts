// Free helpers the tools in mcp/tools.ts and its modules under
// mcp/tools/ share (#349 pass 4, 2026-12-01), moved from tools.ts as
// they were. Nothing here reads or writes Firestore.
import { parseNote, wikiLinkTargets } from '@mossgoblin/editor/grammar';
import {
  type Touched,
  autoId,
  millisOf as millis,
  normalizeName,
  recordForm,
} from '@mossgoblin/schema';
import { FieldValue } from 'firebase-admin/firestore';
import { randomFillSync } from 'node:crypto';
import { type NoteForms, shownTitle } from '../note-text';
import { ToolError } from '../tool-error';

export const iso = (v: unknown) => {
  const ms = millis(v);
  return ms === undefined ? undefined : new Date(ms).toISOString();
};

export function parseTime(value: string, field: string): number {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw new ToolError(`${field} must be an ISO 8601 time with an offset`);
  return ms;
}

export type Data = Record<string, unknown>;

/**
 * In Trash (#217): Eric deleted it, and the sweep removes it for good
 * 30 days on. To every tool it is a note that is not there, but for
 * get_note and a write naming it, which say it is in Trash; no tool
 * deletes, or takes a note out of Trash.
 */
export const inTrash = (d: Data | undefined) => d?.['deletedAt'] !== undefined;

/** What a write naming a note in Trash (`inTrash`, tools/shared.ts) is refused with. */
export const trashError = (id: string) =>
  new ToolError(`note ${id} is in Trash: Eric deleted it, and only he can restore it`);

export const newId = () => autoId((bytes) => void randomFillSync(bytes));

/** A project's stages or item tags: trimmed, each once, none empty (2026-10-17). */
export function nameList(list: string[]): string[] {
  const out = unique(list.map((n) => n.trim()).filter(Boolean));
  if (out.length > MAX_NAMES) throw new ToolError(`at most ${MAX_NAMES} stages or tags`);
  if (out.some((n) => n.length > MAX_NAME))
    throw new ToolError(`a stage or tag is at most ${MAX_NAME} characters`);
  return out;
}

/** Drops FieldValue.delete() entries, to validate the document as it will be. */
export function withoutDeletes(d: Data): Data {
  return Object.fromEntries(Object.entries(d).filter(([, v]) => !(v instanceof FieldValue)));
}

/** The longest concept name, and the most other names or tags, create_concept takes. */
export const MAX_NAME = 120;
export const MAX_NAMES = 20;

/** Trimmed, non-empty, each once (by its normalized form). */
export function unique(values: readonly string[]): string[] {
  const seen = new Set<string>();
  return values
    .map((v) => v.trim())
    .filter((v) => {
      const key = normalizeName(v);
      if (!v || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

/** The `[[names]]` in a body, as raw targets. */
export const targetsOf = (body: string) => wikiLinkTargets(parseNote(body));

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * A note the run touched, as its activity entry names it. A sealed
 * note's title is not written out there in the clear (2026-11-12): the
 * entry says "Sealed note", and the app shows the note's own title.
 * Since 2026-11-13 a note is sealed here when any of its fields is
 * (`recordForm`), so a plain title beside a sealed body is not named.
 */
export const touched = (id: string, d: Data, forms: NoteForms): Touched => ({
  id,
  title: shownTitle(d['title'], recordForm(forms)),
});

/**
 * A note the run made, so putting the run back archives it (#211). Its
 * forms are the ones it was written in (sealed throughout, as every new
 * note is since 2026-11-15), so it is named as a sealed note.
 */
export const touchedNew = (id: string, d: Data, forms: NoteForms): Touched => ({
  ...touched(id, d, forms),
  made: true,
});

/** A note as a run's summary names it: a sealed note as "a sealed note" (`recordForm`). */
export const titleIn = (title: unknown, forms: NoteForms) =>
  shownTitle(title, recordForm(forms), 'a sealed note');

/** How many sealed notes a search or scan could not open, said beside its result. */
export function skippedNote(n: number, what: string) {
  return {
    sealedSkipped: n,
    sealed:
      `${plural(n, 'sealed note')} could not be opened here, so ${n === 1 ? 'its' : 'their'} ` +
      `text was not ${what}.`,
  };
}

/**
 * A search's hits, as before; when it met sealed notes it could not
 * open, `{ items, sealedSkipped, sealed }` instead, as search_feed_items
 * says `truncated` (#197).
 */
export function withSkipped<T>(items: T[], skipped: number, what = 'searched') {
  return skipped ? { items, ...skippedNote(skipped, what) } : items;
}
