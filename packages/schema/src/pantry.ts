// What is on hand (#131, epic #125, Kitchen module), presence only: one
// note, id `pantry`, a line per item under the store's sections:
//
//   ## Produce
//   - onions: 3
//   - lemons
//   ## Dry goods
//   - olive oil: always
//
// Eric edits it like any note. Done shopping adds what was ticked; a
// dinner ticked made takes off what its recipe used, except what is
// marked `always`; a planned dinner skips what is here. Only the lines
// named change, so it merges with typing and Claude's edits (#37).
// Amounts are kept as written and not counted yet (#133).
import type { ItemKey } from './ingredients';
import { matchItem, matchKey } from './match';
import { ingredients } from './recipes';
import { insertUnder } from './sections';

export const PANTRY_ID = 'pantry';
/** Where an item with no store section goes. */
export const OTHER = 'Other';
export const PANTRY_TITLE = 'On hand';
/** The pantry's text when first made: its name and the store's sections. */
export const PANTRY_BODY = '## Produce\n\n## Butcher\n\n## Dry goods\n';

const HEADING = /^(#{1,6})[ \t]+(.*?)[ \t]*#*[ \t]*$/;
/** An item line: a bullet, never a checkbox. */
const ITEM = /^\s*[-*+]\s+(?!\[[ xX]\])(.*?\S)\s*$/;
const ALWAYS = /^always$/i;

export interface PantryItem {
  /** Which line of the body (0-based). */
  line: number;
  /** The item as written, before any colon. */
  item: string;
  /** What it is for matching: normalized, its amount and unit off. */
  key: string;
  /** What follows the colon, as written ("3", "half a bag"). */
  amount?: string;
  /** Marked `always`: never taken off. */
  always: boolean;
  /** The section it is under, '' before any. */
  section: string;
}

/**
 * An item line's words as the pantry reads them: the name before the
 * last colon, what follows it the amount, `always` marking a staple.
 * The app's Add to splits what is typed by the same rule (#288,
 * 2026-11-16), so what it writes reads back as the same item.
 */
export function itemText(text: string): { item: string; amount: string; always: boolean } {
  const colon = text.lastIndexOf(':');
  const item = (colon > 0 ? text.slice(0, colon) : text).trim();
  const amount = colon > 0 ? text.slice(colon + 1).trim() : '';
  return { item, amount, always: ALWAYS.test(amount) };
}

/**
 * The pantry's items, in order, each keyed by `key`: `matchKey`, or
 * since #392 stage 2b (2026-12-05) the names index's `itemKeyer`.
 */
export function pantryItems(body: string, key: ItemKey = matchKey): PantryItem[] {
  const out: PantryItem[] = [];
  let section = '';
  body.split('\n').forEach((l, line) => {
    const h = HEADING.exec(l);
    if (h) {
      section = h[2];
      return;
    }
    const m = ITEM.exec(l);
    if (!m) return;
    const { item, amount, always } = itemText(m[1]);
    out.push({
      line,
      item,
      key: key(item),
      ...(amount && !always ? { amount } : {}),
      always,
      section,
    });
  });
  return out;
}

/** What is on hand, by key, for the grocery list to skip (#130). */
export function onHand(body: string, key: ItemKey = matchKey): Set<string> {
  return new Set(pantryItems(body, key).map((p) => p.key));
}

/** The item a list line bought, as the pantry writes it: no amount, no dinner. */
function boughtName(text: string): string {
  const bare = text
    .replace(/\s+\(([^()]+), (Mon|Tue|Wed|Thu|Fri|Sat|Sun)(?: (breakfast|lunch))?\)$/, '')
    .replace(/\s+×\s*[\d.]+$/, '')
    .replace(/\s*★\s*/g, ' ')
    .trim();
  // The item as the list keyed it, so the pantry line keys the same (2026-12-05).
  return matchItem(bare);
}

/**
 * The pantry with what was bought added (Done shopping): each item not
 * here yet goes under the section it was in on the list, or a new one.
 */
export function addBought(
  body: string,
  bought: readonly { text: string; section: string }[],
  itemKey: ItemKey = matchKey,
): { body: string; added: string[] } {
  const have = onHand(body, itemKey);
  const lines = body.split('\n');
  const added: string[] = [];
  const bySection = new Map<string, string[]>();
  for (const { text, section } of bought) {
    const name = boughtName(text);
    const key = itemKey(name);
    if (!name || have.has(key)) continue;
    have.add(key);
    added.push(name);
    // Not under a store section on the list: under Other, so it never
    // reads as part of the pantry's last section.
    const where = !section || /^(from recipes|got it)$/i.test(section) ? OTHER : section;
    bySection.set(where, [...(bySection.get(where) ?? []), `- ${name}`]);
  }
  for (const [section, items] of bySection) insertUnder(lines, section, items);
  return { body: added.length ? lines.join('\n') : body, added };
}

/** The pantry without the lines named by `keys`, except items marked always. */
export function useUp(
  body: string,
  keys: ReadonlySet<string>,
  key: ItemKey = matchKey,
): { body: string; used: string[] } {
  const gone = new Map(
    pantryItems(body, key)
      .filter((p) => keys.has(p.key) && !p.always)
      .map((p) => [p.line, p.item]),
  );
  if (!gone.size) return { body, used: [] };
  return {
    body: body
      .split('\n')
      .filter((_, i) => !gone.has(i))
      .join('\n'),
    used: [...gone.values()],
  };
}

/** What a recipe uses, by key, for a dinner made. */
export function recipeKeys(recipeBody: string, key: ItemKey = matchKey): Set<string> {
  return new Set(ingredients(recipeBody).map((i) => key(i.text)));
}

/**
 * The pantry with lines changed as Claude asks (#131): items added (to
 * a section, with an amount or `always`), removed, or marked always.
 * Only the lines named change; Eric's other lines stay as written.
 */
export function editPantry(
  body: string,
  change: {
    add?: readonly { item: string; amount?: string; always?: boolean; section?: string }[];
    remove?: readonly string[];
    always?: readonly string[];
  },
  key: ItemKey = matchKey,
): string {
  const items = pantryItems(body, key);
  const lines = body.split('\n');
  const byKey = new Map(items.map((p) => [p.key, p]));
  for (const name of change.always ?? []) {
    const p = byKey.get(key(name));
    if (p && !p.always) lines[p.line] = lines[p.line].replace(/(:\s*[^:]*)?\s*$/, ': always');
  }
  const remove = new Set((change.remove ?? []).map((n) => key(n)));
  const removeLines = new Set(items.filter((p) => remove.has(p.key)).map((p) => p.line));
  const kept = lines.filter((_, i) => !removeLines.has(i));
  const have = new Set(items.filter((p) => !remove.has(p.key)).map((p) => p.key));
  const bySection = new Map<string, string[]>();
  for (const a of change.add ?? []) {
    const name = a.item.trim().replace(/:/g, ' ');
    const k = key(name);
    if (!name || have.has(k)) continue;
    have.add(k);
    const tail = a.always ? ': always' : a.amount?.trim() ? `: ${a.amount.trim()}` : '';
    const section = a.section?.trim() || OTHER;
    bySection.set(section, [...(bySection.get(section) ?? []), `- ${name}${tail}`]);
  }
  for (const [section, add] of bySection) insertUnder(kept, section, add);
  return kept.join('\n');
}
