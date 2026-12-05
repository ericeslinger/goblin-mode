// The grocery list fed by the meal plan (#130, epic #125): planning a
// recipe adds its ingredients to the living Shopping list, scaled by the
// dinner's ratio. Since #207 (Eric, 2026-11-08) a line is only the item,
// `- [ ] 2 onions`; which dinner wants it is said on the list's back,
// worked out from the week's plan (`listSources`). A line goes under the
// section its item was filed in last time, else under From recipes.
// Unplanning takes away the lines that dinner put on (recorded in
// Kitchen's `wrote`, #207) that are still unticked and as written; a
// line Eric ticked, edited or wrote himself stays. Every change touches
// only the lines it is about, so it merges with typing and Claude's line
// edits (#37). Each week has its own list (#207): the first dinner
// planned into a newer week starts one and the old one is archived.
import { STAPLE } from './checklist';
import { normalizeName } from './concepts';
import type { ItemKey } from './ingredients';
import { matchKey } from './match';
import { shortDate } from './mealplan';
import { type Ingredient, ingredients, isRange } from './recipes';
import { insertUnder } from './sections';
import { templateParts } from './templates';

/** Where a planned dinner's line goes when its item has no section yet. */
export const FROM_RECIPES = 'From recipes';

const HEADING = /^(#{1,6})[ \t]+(.*?)[ \t]*#*[ \t]*$/;
const TASK = /^\s*[-*+]\s+\[([ xX])\]\s+(.*\S)\s*$/;

/** An amount, as short as it reads: 1, 1.5, 0.25. */
function amountText(n: number): string {
  return String(Math.round(n * 100) / 100);
}

/**
 * One ingredient as a list line's text, its amount scaled by `ratio`.
 * An amount that is a range, or none, is kept as written with the
 * ratio after it ("salt ×0.5"), so nothing is guessed.
 */
export function scaledText(ing: Ingredient, ratio = 1): string {
  const text = ing.text.trim();
  if (ratio === 1) return text;
  // A mixed number "1-1/2" is one amount, not a range (#391, 2026-12-05).
  const single = ing.quantity !== undefined && !isRange(ing.quantity);
  if (ing.amount !== undefined && single && text.startsWith(ing.quantity!)) {
    return `${amountText(ing.amount * ratio)}${text.slice(ing.quantity!.length)}`;
  }
  return `${text} ×${amountText(ratio)}`;
}

/**
 * The lines a planned dinner adds: its recipe's ingredients, scaled.
 * Only the item (#207): the dinner is named on the list's back. Each
 * keyed by `key`: `matchKey`, or since #392 stage 2b (2026-12-05) the
 * names index's `itemKeyer`, so an ingredient's other names meet.
 */
export function dinnerLines(
  recipeBody: string,
  ratio = 1,
  key: ItemKey = matchKey,
): { key: string; line: string }[] {
  return ingredients(recipeBody).map((ing) => ({
    key: key(ing.text),
    line: `- [ ] ${scaledText(ing, ratio)}`,
  }));
}

/** Item to section, from where the list files things now. */
export function listSections(body: string, key: ItemKey = matchKey): Record<string, string> {
  const out: Record<string, string> = {};
  let heading = '';
  for (const l of body.split('\n')) {
    const h = HEADING.exec(l);
    if (h) {
      heading = h[2];
      continue;
    }
    const task = TASK.exec(l);
    if (task && heading && heading !== FROM_RECIPES && !/^meal plan$/i.test(heading)) {
      out[key(task[2])] = heading;
    }
  }
  return out;
}

/** The unticked items on the list, by key. */
function openItems(body: string, key: ItemKey): Set<string> {
  const out = new Set<string>();
  for (const l of body.split('\n')) {
    const task = TASK.exec(l);
    if (task && task[1] === ' ') out.add(key(task[2]));
  }
  return out;
}

/**
 * The list with a planned dinner's lines added: each under the section
 * its item was filed in (the list's own sections first, then
 * `remembered`), else under From recipes. An item already on the list
 * unticked is skipped, and so is one in `skip` (what is on hand, #131).
 * `lines` are the ones put on, for the record of what a dinner wrote.
 */
export function addDinner(
  listBody: string,
  add: readonly { key: string; line: string }[],
  remembered: Readonly<Record<string, string>> = {},
  skip: ReadonlySet<string> = new Set(),
  key: ItemKey = matchKey,
): { body: string; added: number; lines: string[] } {
  const open = openItems(listBody, key);
  const sections = { ...remembered, ...listSections(listBody, key) };
  const bySection = new Map<string, string[]>();
  for (const { key: k, line } of add) {
    if (open.has(k) || skip.has(k)) continue;
    open.add(k);
    const section = sections[k] ?? FROM_RECIPES;
    bySection.set(section, [...(bySection.get(section) ?? []), line]);
  }
  const lines = listBody.split('\n');
  const put: string[] = [];
  for (const [section, items] of bySection) {
    insertUnder(lines, section, items);
    put.push(...items);
  }
  return { body: put.length ? lines.join('\n') : listBody, added: put.length, lines: put };
}

/**
 * The list without the lines a dinner wrote (`wrote`, as recorded when
 * they went on) that are still unticked and still read exactly as
 * written; a line ticked or edited stays, and so does any line the
 * dinner did not write, Eric's own `- [ ] limes` among them (#207). Each
 * recorded line takes off one line at most.
 */
export function removeDinner(
  listBody: string,
  wrote: readonly { key: string; line: string }[],
): { body: string; removed: number; keys: Set<string> } {
  const ours = new Map<string, { key: string; left: number }>();
  for (const w of wrote) {
    const had = ours.get(w.line);
    ours.set(w.line, { key: w.key, left: (had?.left ?? 0) + 1 });
  }
  const keys = new Set<string>();
  const lines = listBody.split('\n');
  const kept = lines.filter((l) => {
    const mine = ours.get(l.trimEnd());
    if (!mine?.left) return true;
    mine.left--;
    keys.add(mine.key);
    return false;
  });
  return { body: kept.join('\n'), removed: lines.length - kept.length, keys };
}

/**
 * A planned dinner, as the grocery list needs it: one dish of a slot
 * (#389), a slot holding one for each recipe it plans.
 */
export interface PlannedDinner {
  /** The recipe's name, as the slot links it. */
  recipe: string;
  recipeBody: string;
  day: string;
  /** This dish's own ratio. */
  ratio?: number;
  /** Its slot's key (`slotKey`, #207); the record is by dish within it (`dishKey`). */
  slot?: string;
  /**
   * The slot's first dish, the one its line starts with (#389): what a
   * slot recorded before 2026-12-05, under the slot's own key, is its.
   */
  first?: boolean;
  /**
   * Its slot is ticked made (2026-12-05): a dinner cooked needs no
   * shopping, so a dish of it is never fed, nor put back.
   */
  made?: boolean;
}

/**
 * A slot's key in Kitchen's record of the lines each dinner put on the
 * list (`wrote`, #207): its plan's first day, day and meal,
 * "2026-10-19/Mon/dinner".
 */
export function slotKey(start: string, day: string, meal: string): string {
  return `${start}/${day}/${meal}`;
}

/**
 * A dish's key in the record (#389, 2026-12-05): its slot's, then its
 * recipe's name, normalized: "2026-10-19/Sun/dinner#cornbread". A key
 * with no `#`, written before, is the slot's first dish's.
 */
export function dishKey(slot: string, recipe: string): string {
  return `${slot}#${normalizeName(recipe)}`;
}

/**
 * The record without the slots of weeks older than the list's (#207),
 * so it stays small; a list with no week keeps it all. An empty entry
 * is kept (2026-12-05, #389): it says the dish was fed and put nothing
 * on, everything being listed or on hand.
 */
export function pruneWrote(
  wrote: Readonly<Record<string, string[]>>,
  listStart: string | undefined,
): Record<string, string[]> {
  return Object.fromEntries(
    Object.entries(wrote).filter(([key]) => !listStart || key.split('/')[0] >= listStart),
  );
}

/**
 * The list after one slot changed from the dishes `before` to the
 * dishes `after` (#389; either may be none: planned onto an empty
 * slot, or cleared). A dish on both sides, the same recipe at the same
 * ratio, is left alone, so adding a side never puts the main's lines
 * on again nor takes off the ones Eric ticked. A dish gone or changed
 * has the lines `wrote` records for it taken off (#207), only those
 * still unticked and as written; a dish with none recorded (planned
 * before the record was kept) takes nothing off. A dish new or
 * changed has its lines put on. The record is by dish (`dishKey`); a
 * slot's record from before 2026-12-05, under the slot's own key, is
 * its first dish's, which was the only one that fed. The record comes
 * back with the gone dishes' lines out and the new ones in.
 *
 * A dish fed has a record, empty when it put nothing on (2026-12-05).
 * So a dish left as it was with no record at all was never fed: typed
 * by hand in Edit as text (2026-10-18), or planned before the list or
 * the record was there. The slot changing feeds it too, as a new one
 * (2026-12-05, #389), so a typed main that gets a side is shopped for.
 * A dish with a record is left alone whatever became of its lines:
 * ticked, deleted, or cleared by Done shopping, which keeps the record.
 *
 * A dish of a slot ticked made (`made`, 2026-12-05) is not fed, new or
 * never fed, and nothing is put back for it: a side added to a dinner
 * already cooked is not shopped for. Nothing is recorded for it, so it
 * reads as never fed and is fed at the slot's next change once the
 * slot is unticked. A dish taken out of a made slot still has its own
 * untouched lines taken off.
 */
export function replanGrocery(
  listBody: string,
  before: readonly PlannedDinner[],
  after: readonly PlannedDinner[],
  remembered: Readonly<Record<string, string>> = {},
  skip: ReadonlySet<string> = new Set(),
  /** The plan's other dinners: one that needs an item taken off gets its own line. */
  others: readonly PlannedDinner[] = [],
  wrote: Readonly<Record<string, string[]>> = {},
  /** How lines key (#392 stage 2b): `matchKey`, or the names index's `itemKeyer`. */
  itemKey: ItemKey = matchKey,
): { body: string; added: number; removed: number; wrote: Record<string, string[]> } {
  const lines = (d: PlannedDinner) => dinnerLines(d.recipeBody, d.ratio ?? 1, itemKey);
  const record: Record<string, string[]> = { ...wrote };
  const key = (d: PlannedDinner) => (d.slot ? dishKey(d.slot, d.recipe) : undefined);
  // The slot's record from before #389 goes to its first dish's own key.
  for (const d of before) {
    const own = key(d);
    if (!d.first || !d.slot || !own || !record[d.slot]) continue;
    record[own] = [...(record[own] ?? []), ...record[d.slot]];
    delete record[d.slot];
  }
  const same = (a: PlannedDinner, b: PlannedDinner) =>
    normalizeName(a.recipe) === normalizeName(b.recipe) &&
    a.day === b.day &&
    (a.ratio ?? 1) === (b.ratio ?? 1);
  const gone = before.filter((b) => !after.some((a) => same(a, b)));
  const kept = after.filter((a) => before.some((b) => same(a, b)));
  // A dish kept that was never fed is fed now, as a new one (2026-12-05).
  const unfed = kept.filter((d) => {
    const own = key(d);
    return own !== undefined && record[own] === undefined;
  });
  // In the slot's order, so an item two dishes need is the first's, as when planned at once.
  const fresh = after.filter(
    (a) => !a.made && (unfed.includes(a) || !before.some((b) => same(a, b))),
  );
  if (!gone.length && !fresh.length) return { body: listBody, added: 0, removed: 0, wrote: record };
  let body = listBody;
  let removed = 0;
  const keys = new Set<string>();
  for (const d of gone) {
    const own = key(d);
    if (!own) continue;
    const keyOf = new Map(lines(d).map((l) => [l.line, l.key]));
    const recorded = (record[own] ?? []).map((line) => ({
      line,
      key: keyOf.get(line) ?? itemKey(line.replace(/^\s*[-*+]\s+\[[ xX]\]\s+/, '')),
    }));
    const out = removeDinner(body, recorded);
    body = out.body;
    removed += out.removed;
    for (const k of out.keys) keys.add(k);
    delete record[own];
  }
  const note = (d: PlannedDinner, put: string[], fed = false) => {
    const own = key(d);
    if (own && (put.length || fed)) record[own] = [...(record[own] ?? []), ...put];
  };
  let added = 0;
  for (const d of fresh) {
    const next = addDinner(body, lines(d), remembered, skip, itemKey);
    body = next.body;
    added += next.added;
    // Recorded even when nothing went on: fed, so never fed again.
    note(d, next.lines, true);
  }
  // An item a gone dish's line stood for that another dinner on the
  // plan still needs (the same recipe twice in a week, or a dish left
  // in the same slot, #389) goes back on, as that dinner writes it and
  // recorded as its own (review on #139). Only those: a line Eric
  // deleted himself is not brought back.
  for (const other of [...kept, ...others]) {
    if (!keys.size) break;
    if (other.made) continue;
    const wanted = lines(other).filter((l) => keys.has(l.key));
    const next = addDinner(body, wanted, remembered, skip, itemKey);
    body = next.body;
    added += next.added;
    note(other, next.lines);
  }
  return { body, added, removed, wrote: record };
}

/** How the list's back names a meal: "Mon" for a dinner, "Mon lunch" otherwise. */
export function mealLabel(day: string, meal: string): string {
  return meal === 'dinner' ? day : `${day} ${meal}`;
}

/** The template whose living note is the grocery list, until Kitchen names one. */
export const SHOPPING_LIST_NAME = 'Shopping list';

/**
 * A week's list's id (#207), from the week's first day, as a plan's is:
 * shopping-2026-10-19, so the phone offline and Claude start the same
 * note.
 */
export function shoppingListId(start: string): string {
  return `shopping-${start}`;
}

/** A week's list's name: "Shopping list, week of Oct 19". */
export function shoppingListTitle(start: string): string {
  return `Shopping list, week of ${shortDate(start)}`;
}

/**
 * Whether a dinner planned into the week starting `start` wants a new
 * list (#207): the list's week is older. A list with no week (made
 * before #207) is not older: it is taken as that week's list instead.
 */
export function listIsOlder(listStart: string | undefined, start: string): boolean {
  return !!listStart && listStart < start;
}

/**
 * Whether a dinner planned into the week starting `start` feeds the list
 * at all (#207, 2026-11-09): not when the list is for a newer week. That
 * week's list is archived, and a dinner planned into the past is a
 * record of what was eaten, not a thing to shop for: nothing goes on,
 * nothing is recorded, nothing comes off. A list with no week (made
 * before #207) is taken as the planned week's first, so it feeds.
 */
export function feedsList(listStart: string | undefined, start: string): boolean {
  return !listStart || start >= listStart;
}

const MEAL_PLAN_HEADING = /^(#{1,6})[ \t]+Meal plan[ \t]*#*[ \t]*$/im;

/**
 * What a new list starts as, from the Shopping list template: its text
 * without the Instructions for Claude, and without the Meal plan section
 * a template from before #130 still has (the plan is its own note).
 * Given the list it follows (#207), that list's staples (★) come along,
 * unticked, under the sections they were in, since they stay from week
 * to week; nothing else does.
 */
export function shoppingListBody(
  templateBody: string,
  instructions?: string,
  previous?: string,
): string {
  let body = templateParts(templateBody, instructions).skeleton;
  const m = MEAL_PLAN_HEADING.exec(body);
  if (m) {
    const after = m.index + m[0].length;
    const next = new RegExp(`^#{1,${m[1].length}}[ \\t]+\\S`, 'm').exec(body.slice(after));
    const end = next ? after + next.index : body.length;
    body = `${body.slice(0, m.index).trimEnd()}\n\n${body.slice(end).trimStart()}`.trim();
  }
  if (!previous) return body;
  const staples: { key: string; line: string }[] = [];
  const filed: Record<string, string> = {};
  let heading = '';
  for (const l of previous.split('\n')) {
    const h = HEADING.exec(l);
    if (h) heading = h[2];
    const task = TASK.exec(l);
    if (!task || !task[2].includes(STAPLE)) continue;
    const key = matchKey(task[2]);
    staples.push({ key, line: `- [ ] ${task[2]}` });
    if (heading) filed[key] = heading;
  }
  return addDinner(body, staples, filed).body;
}

/** One open item on a list and the planned dinners that need it (#207). */
export interface ItemSource {
  /** The item as the list has it. */
  item: string;
  /** "Shakshuka (Mon)", one per dinner. */
  dinners: string[];
}

/**
 * Which of the week's dinners need each open item on the list (#207),
 * worked out each time from the plan and the recipes, never stored: an
 * item matches an ingredient as the list matches it (`matchKey`). An item
 * no dinner needs is left out. `dinners` name their meal in `day`
 * ("Mon", "Mon lunch").
 */
export function listSources(
  listBody: string,
  dinners: readonly PlannedDinner[],
  key: ItemKey = matchKey,
): ItemSource[] {
  const needs = dinners.map((d) => ({
    label: `${d.recipe} (${d.day})`,
    keys: new Set(ingredients(d.recipeBody).map((i) => key(i.text))),
  }));
  const out: ItemSource[] = [];
  for (const l of listBody.split('\n')) {
    const task = TASK.exec(l);
    if (!task || task[1] !== ' ') continue;
    const k = key(task[2]);
    const by = [...new Set(needs.filter((n) => n.keys.has(k)).map((n) => n.label))];
    if (by.length) out.push({ item: task[2], dinners: by });
  }
  return out;
}
