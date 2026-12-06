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
//
// Since #392 stage 3 (2026-12-06) a gardener's pantry moves, once, to
// Kitchen's ingredients: each item becomes its ingredient's `stock`
// (always, have, out) and `amount`, and the note is archived. The note
// rules above stay for a gardener whose pantry has not moved; the stock
// rules below are the truth once `kitchenMoves/pantry` is there
// (KitchenMove, ingredients.ts).
import {
  INGREDIENT_AMOUNT_MAX,
  INGREDIENT_NAME_MAX,
  INGREDIENT_SECTION_MAX,
  type IngredientNames,
  type ItemKey,
  type NamesIndex,
  type RecipePins,
  type Stock,
  ingredientKeys,
  itemKeyer,
  namesIndex,
  resolveItem,
} from './ingredients';
import { checklist } from './checklist';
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

// ---------------------------------------------------------------------
// On hand as ingredients' stock (#392 stage 3, 2026-12-06; DESIGN.md,
// Kitchen, On hand as stock). Pure, so the app and the tools decide
// alike. Every match here is sure (an ingredient's first name or
// another of its names) or pinned: a name two ingredients claim, or a
// near one ("probably"), never leaves a line off the list, never marks
// one out, and never takes what was bought into the wrong ingredient.

/** An ingredient as the stock rules read it: its names and its stock. */
export interface StockIngredient extends IngredientNames {
  section?: string;
  stock?: Stock;
  amount?: string;
  never?: boolean;
}

/** Whether a stock is on hand: had, or always there. */
export const isOnHand = (stock: Stock | undefined) => stock === 'have' || stock === 'always';

/** The keys of the ingredients `pick` takes, as the list keys lines (`itemKeyer`). */
function keysOf(
  list: readonly StockIngredient[],
  pick: (i: StockIngredient) => boolean,
  index: NamesIndex = namesIndex(list),
): Set<string> {
  const out = new Set<string>();
  for (const ing of list) if (pick(ing)) for (const k of ingredientKeys(index, ing)) out.add(k);
  return out;
}

/** What is on hand, by key, from stock (have or always), for the list and suggestions. */
export function stockOnHand(
  list: readonly StockIngredient[],
  index: NamesIndex = namesIndex(list),
): Set<string> {
  return keysOf(list, (i) => isOnHand(i.stock), index);
}

/** What is never bought (water), by key: never put on the list. */
export function neverBought(
  list: readonly StockIngredient[],
  index: NamesIndex = namesIndex(list),
): Set<string> {
  return keysOf(list, (i) => i.never === true, index);
}

/** A change to one ingredient's stock: made first when `create` says. */
export interface StockWrite {
  id: string;
  /** Make it, so named, filed so: no ingredient has the id. */
  create?: { names: string[]; section?: string };
  stock?: Stock;
  /** What is left, in his words; null takes it off. */
  amount?: string | null;
  /** Its section, set only where it has none (or when made). */
  section?: string;
}

/** A section a list or pantry heading gives an ingredient: none for its catch-alls. */
function sectionFrom(heading: string): string | undefined {
  const h = heading.replace(/\s+/g, ' ').trim();
  return !h || /^(from recipes|got it|other)$/i.test(h) ? undefined : h;
}

/**
 * The writes so far, by id, and the index over the ingredients as they
 * will be: a made one is known to the next line, so two lines for one
 * new item make it once.
 */
class StockPlan {
  readonly writes = new Map<string, StockWrite>();
  private readonly known: StockIngredient[];
  index: NamesIndex;

  constructor(list: readonly StockIngredient[]) {
    this.known = [...list];
    this.index = namesIndex(this.known);
  }

  find(id: string): StockIngredient | undefined {
    return this.known.find((i) => i.id === id);
  }

  /** The ingredient a name is surely (first or another name), never a claimed or near one. */
  sure(name: string): StockIngredient | undefined {
    const r = resolveItem(name, this.index);
    if (r.how !== 'exact' && r.how !== 'other name') return undefined;
    return this.find(r.ingredient!);
  }

  /** Whether `name` is claimed by two ingredients. */
  claimed(name: string): boolean {
    return this.index.clashes.has(matchKey(name));
  }

  /**
   * A new ingredient called `name`, at the id it derives; undefined when
   * an ingredient already holds that id (it does not name `name`, or it
   * would have matched): never merged into it.
   */
  make(name: string, id: string, section?: string): StockIngredient | undefined {
    if (this.index.canonical.has(id) || this.find(id)) return undefined;
    const ing: StockIngredient = { id, names: [name], ...(section ? { section } : {}) };
    this.known.push(ing);
    this.index = namesIndex(this.known);
    this.writes.set(id, { id, create: { names: [name], ...(section ? { section } : {}) } });
    return ing;
  }

  /** `change` merged into the write for `id`, and into what the plan knows of it. */
  set(id: string, change: Omit<StockWrite, 'id' | 'create'>): void {
    const had = this.writes.get(id) ?? { id };
    this.writes.set(id, { ...had, ...change });
    const ing = this.find(id);
    if (!ing) return;
    if (change.stock !== undefined) ing.stock = change.stock;
    if (change.amount === null) delete ing.amount;
    else if (change.amount !== undefined) ing.amount = change.amount;
    if (change.section !== undefined) ing.section = change.section;
  }

  list(): StockWrite[] {
    return [...this.writes.values()];
  }
}

/**
 * Done shopping on stock (#392 stage 3): each ticked line's item, read
 * as Done shopping always read it (`boughtName`: the item, never the
 * line's recipe wording), goes to `have`: its ingredient's when one
 * surely has the name, else a new ingredient, named so and filed under
 * the list's section, at the id `idOf` derives. An `always` one is left
 * so. A name two ingredients claim, or one whose id another ingredient
 * holds, is left (`left`), never put into the wrong one. `added` names
 * what went on hand.
 */
export function boughtStock(
  bought: readonly { text: string; section: string }[],
  list: readonly StockIngredient[],
  idOf: (name: string) => string,
): { writes: StockWrite[]; added: string[]; left: string[] } {
  const plan = new StockPlan(list.map((i) => ({ ...i })));
  const added: string[] = [];
  const left: string[] = [];
  for (const { text, section } of bought) {
    const name = boughtName(text).replace(/\s+/g, ' ').trim();
    if (!name || !matchKey(name)) continue;
    // Longer than an ingredient's name may be: left (review of #398).
    if (name.length > INGREDIENT_NAME_MAX) {
      left.push(name);
      continue;
    }
    let ing = plan.sure(name);
    if (!ing) {
      if (plan.claimed(name)) {
        left.push(name);
        continue;
      }
      // A heading longer than a section may be files it under none.
      const sec = section.trim().length > INGREDIENT_SECTION_MAX ? '' : section;
      ing = plan.make(name, idOf(name), sectionFrom(sec));
      if (!ing) {
        left.push(name);
        continue;
      }
    }
    if (isOnHand(ing.stock)) continue;
    plan.set(ing.id, { stock: 'have', ...(ing.amount !== undefined ? { amount: null } : {}) });
    added.push(ing.names[0]);
  }
  return { writes: plan.list(), added, left };
}

/** A recipe a made dinner used: its text, its pins, and how its lines key in its pins. */
export interface UsedRecipe {
  body: string;
  pins?: RecipePins;
  pinKey?: (text: string) => string;
}

/**
 * A dinner made, on stock (#392 stage 3; design 5.4, #391 question 4):
 * each ingredient a recipe surely uses (pinned, tied while its names
 * say it, its first name or another) that is `have` goes `out`. An
 * `always` one stays, and a line only probably an ingredient, or a name
 * two claim, marks nothing. Gives the ids and their first names.
 */
export function usedStock(
  recipes: readonly UsedRecipe[],
  list: readonly StockIngredient[],
): { ids: string[]; names: string[] } {
  const index = namesIndex(list);
  const ids: string[] = [];
  for (const r of recipes) {
    for (const line of ingredients(r.body)) {
      const res = resolveItem(line.text, index, r.pins, r.pinKey?.(line.text));
      if (!res.ingredient || res.how === 'probably' || ids.includes(res.ingredient)) continue;
      const ing = list.find((i) => i.id === res.ingredient);
      if (ing?.stock === 'have') ids.push(ing.id);
    }
  }
  return { ids, names: ids.map((id) => list.find((i) => i.id === id)!.names[0]) };
}

/** One item on hand as get_pantry and On hand show it, from stock. */
export interface StockItem {
  id: string;
  item: string;
  amount?: string;
  always: boolean;
  /** Its section, '' when it has none. */
  section: string;
  stock: Stock;
  /** Its other names. */
  also: string[];
}

/** What is on hand, from stock: have and always, by section (none last), then name. */
export function stockItems(list: readonly StockIngredient[]): StockItem[] {
  return list
    .filter((i) => isOnHand(i.stock))
    .map((i) => ({
      id: i.id,
      item: i.names[0],
      ...(i.amount && i.stock !== 'always' ? { amount: i.amount } : {}),
      always: i.stock === 'always',
      section: i.section?.trim() ?? '',
      stock: i.stock!,
      also: i.names.slice(1),
    }))
    .sort(
      (a, b) =>
        (a.section ? 0 : 1) - (b.section ? 0 : 1) ||
        a.section.localeCompare(b.section) ||
        a.item.localeCompare(b.item),
    );
}

/**
 * update_pantry on stock (#392 stage 3): items added (an amount, or
 * always, and a section), removed (out), or marked always, each by any
 * of its ingredient's names. An item no ingredient has is made, at the
 * id `idOf` derives; one claimed by two, or whose id another holds, is
 * refused by name, as nothing is written then. Removing or marking an
 * item none has does nothing, as on the note.
 */
export function editStock(
  change: {
    add?: readonly { item: string; amount?: string; always?: boolean; section?: string }[];
    remove?: readonly string[];
    always?: readonly string[];
  },
  list: readonly StockIngredient[],
  idOf: (name: string) => string,
): { writes: StockWrite[] } | { refused: string } {
  const plan = new StockPlan(list.map((i) => ({ ...i })));
  for (const a of change.add ?? []) {
    const name = a.item.replace(/:/g, ' ').replace(/\s+/g, ' ').trim();
    if (!name || !matchKey(name)) continue;
    const section = a.section?.replace(/\s+/g, ' ').trim() || undefined;
    // What an ingredient holds (review of #398): refused in words, never
    // a write that fails whole.
    if (name.length > INGREDIENT_NAME_MAX) {
      return { refused: `A name is at most ${INGREDIENT_NAME_MAX} characters.` };
    }
    if ((a.amount?.trim().length ?? 0) > INGREDIENT_AMOUNT_MAX) {
      return { refused: `An amount is at most ${INGREDIENT_AMOUNT_MAX} characters.` };
    }
    if ((section?.length ?? 0) > INGREDIENT_SECTION_MAX) {
      return { refused: `A section is at most ${INGREDIENT_SECTION_MAX} characters.` };
    }
    let ing = plan.sure(name);
    if (!ing) {
      if (plan.claimed(name)) return { refused: `${name} names two ingredients; merge them first` };
      ing = plan.make(name, idOf(name), sectionFrom(section ?? ''));
      if (!ing)
        return {
          refused: `${name} cannot be told from another ingredient; name it as that one is named`,
        };
    }
    const amount = a.amount?.trim();
    plan.set(ing.id, {
      stock: a.always || ing.stock === 'always' ? 'always' : 'have',
      ...(a.always ? (ing.amount !== undefined ? { amount: null } : {}) : amount ? { amount } : {}),
      ...(section && !ing.section && !plan.writes.get(ing.id)?.create ? { section } : {}),
    });
  }
  for (const name of change.remove ?? []) {
    const ing = plan.sure(name);
    if (!ing || ing.stock === 'out' || ing.stock === undefined) continue;
    plan.set(ing.id, { stock: 'out', ...(ing.amount !== undefined ? { amount: null } : {}) });
  }
  for (const name of change.always ?? []) {
    const ing = plan.sure(name);
    if (!ing || ing.stock === 'always') continue;
    plan.set(ing.id, { stock: 'always', ...(ing.amount !== undefined ? { amount: null } : {}) });
  }
  return { writes: plan.list() };
}

/**
 * On hand written out as a pantry's lines (Settings, Kitchen, "Write On
 * hand out as a note", #392 stage 3): each section a heading, each item
 * on hand a line as the pantry wrote it ("rice: half a bag", "salt:
 * always"), those with no section under Other. Out items are not on
 * hand and are left out. A colon in a name is a space, as `editPantry`
 * writes it, so the lines read back as the same items.
 */
export function stockBody(list: readonly StockIngredient[]): string {
  const bySection = new Map<string, string[]>();
  for (const i of stockItems(list)) {
    const name = i.item.replace(/:/g, ' ').replace(/\s+/g, ' ').trim();
    const tail = i.always ? ': always' : i.amount ? `: ${i.amount}` : '';
    const where = i.section || OTHER;
    bySection.set(where, [...(bySection.get(where) ?? []), `- ${name}${tail}`]);
  }
  return [...bySection]
    .map(([section, lines]) => `## ${section}\n\n${lines.join('\n')}\n`)
    .join('\n');
}

/** How a pantry note's lines read, for the move: items, and the rest by kind. */
export interface PantryLines {
  items: PantryItem[];
  /** Headings with no item under them. */
  headings: number;
  /** Checkbox lines (`- [ ] x`), which are not items. */
  checkboxes: number;
  /** Any other line with words: prose, a quote, a table. */
  other: number;
}

const CHECKBOX = /^\s*[-*+]\s+\[[ xX]\]/;

/** A pantry's lines, sorted: its items, and the lines that are not, counted by kind. */
export function pantryLines(body: string): PantryLines {
  const items = pantryItems(body);
  const lines = body.split('\n');
  const itemLines = new Set(items.map((p) => p.line));
  let headings = 0;
  let checkboxes = 0;
  let other = 0;
  lines.forEach((l, i) => {
    if (!l.trim() || itemLines.has(i)) return;
    if (HEADING.test(l)) {
      // A heading counts when nothing under it, before the next, is an item.
      let j = i + 1;
      while (j < lines.length && !HEADING.test(lines[j]) && !itemLines.has(j)) j++;
      if (j >= lines.length || HEADING.test(lines[j])) headings++;
    } else if (CHECKBOX.test(l)) checkboxes++;
    else other++;
  });
  return { items, headings, checkboxes, other };
}

/** An ingredient on hand that a planned dinner wants (Check you have enough). */
export interface CheckEnoughRow {
  id: string;
  /** Its first name. */
  name: string;
  section?: string;
  /** What each dish wants of it, as its recipe writes it: "2 cups buttermilk (Waffles)". */
  wants: string[];
}

/**
 * Check you have enough (#392 stage 3, 2026-12-06, Eric, after shopping
 * on 2026-12-05: the waffles' buttermilk vanished from the list because
 * the pantry had a Buttermilk line). The ingredients `have` (never
 * `always`, never one never bought) that this week's dishes surely want
 * (by a name, as the list keys lines), each with what each dish wants of
 * it; one the list holds already, ticked or not, is left out. Computed,
 * never stored: the list goes on leaving them off, and this says so.
 */
export function checkEnough(
  dishes: readonly { recipe: string; body: string; ratio?: number }[],
  list: readonly StockIngredient[],
  listBody: string,
): CheckEnoughRow[] {
  const index = namesIndex(list);
  const key = itemKeyer(index);
  const byKey = new Map<string, StockIngredient>();
  for (const ing of list) {
    if (ing.stock !== 'have' || ing.never) continue;
    for (const k of ingredientKeys(index, ing)) byKey.set(k, ing);
  }
  const listed = new Set(checklist(listBody).flatMap((s) => s.items.map((i) => key(i.text))));
  const rows = new Map<string, CheckEnoughRow>();
  for (const d of dishes) {
    for (const line of ingredients(d.body)) {
      const k = key(line.text);
      const ing = byKey.get(k);
      if (!ing || listed.has(k)) continue;
      const ratio = d.ratio !== undefined && d.ratio !== 1 ? ` ×${d.ratio}` : '';
      const row = rows.get(ing.id) ?? {
        id: ing.id,
        name: ing.names[0],
        ...(ing.section?.trim() ? { section: ing.section.trim() } : {}),
        wants: [],
      };
      row.wants.push(`${line.text}${ratio} (${d.recipe})`);
      rows.set(ing.id, row);
    }
  }
  return [...rows.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * `list` as it will be once `writes` land (2026-12-06, review of #398):
 * made ones added, stock, amount and section changed, so a second act
 * held on a device is planned over what the first wrote, not over a
 * read that has not heard it yet.
 */
export function stockAfter<T extends StockIngredient>(
  list: readonly T[],
  writes: readonly StockWrite[],
): T[] {
  let next = [...list];
  for (const w of writes) {
    if (w.create && !next.some((i) => i.id === w.id)) {
      next.push({
        id: w.id,
        names: [...w.create.names],
        ...(w.create.section ? { section: w.create.section } : {}),
      } as unknown as T);
    }
    next = next.map((i) => {
      if (i.id !== w.id) return i;
      const out: T = { ...i };
      if (w.stock) out.stock = w.stock;
      if (w.amount === null) delete out.amount;
      else if (w.amount !== undefined) out.amount = w.amount;
      if (w.section && !i.section) out.section = w.section;
      return out;
    });
  }
  return next;
}
