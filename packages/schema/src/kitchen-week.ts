// Kitchen's shopping list, computed (#392 stage 4a, Eric, 2026-12-05 and
// 2026-12-06; DESIGN.md, Kitchen, The shopping list, computed). Eric
// shopped from the list of Dec 5 and said what was wrong: water on it,
// "3 eggs" where a dozen was meant, every line in recipe wording, no
// order by section, and what he has at home on it. He agreed a split:
// the facts are on the ingredient (section, how it is sold, what it is
// bought as, never bought, always on hand), deciding them is the
// assistant's, and gathering, dropping, summing, rounding up to the pack
// and ordering by section is this file, pure, deterministic and offline,
// shared by the app and the tools. No conversion tables and no food
// database: amounts sum only in the same unit as the parser names it.
//
// The week's acts on the list (bought, not needed, wanted although on
// hand) and Eric's own items live on a record, `KitchenWeek` at
// `users/{uid}/kitchenWeeks/{start}`, one merged key per item, so two
// devices tick offline and merge item by item. Since stage 4b
// (2026-12-06) it holds the plan's slots too, once a gardener's plan has
// moved (`kitchenMoves/plan`; week-plan.ts): one merged key per slot.
import { z } from 'zod';
import { normalizeName } from './concepts';
import {
  INGREDIENT_NAME_MAX,
  INGREDIENT_SECTION_MAX,
  INGREDIENT_TEXT_STORED_MAX,
  type IngredientValue,
  type RecipePins,
  namesIndex,
  heldIngredient,
  resolveItem,
} from './ingredients';
import { checklist } from './checklist';
import { matchItem, matchKey } from './match';
import {
  FISH_ID,
  FISH_NAME,
  type Slot,
  WEEKDAYS,
  isIsoDate,
  localDate,
  planStartFor,
  type Weekday,
} from './mealplan';
import { Author, Timestamp } from './model';
import {
  type Ingredient,
  ingredients as recipeLines,
  isRange,
  parseIngredient,
  quantityHigh,
} from './recipes';
import { RecordMapKey, sealedText } from './records/def';

/** The id of the mark the list's move writes (`kitchenMoves/list`). */
export const LIST_MOVED = 'list';

/** At most this many entries a week's list holds (acts and his own items). */
export const WEEK_LIST_MAX = 250;
/** The longest own item Eric may add, in characters. */
export const LIST_TEXT_MAX = 120;
/** The longest a sealed own item or its section may be as stored. */
export const LIST_TEXT_STORED_MAX = 600;
/** At most this many dishes an act records it was for. */
export const LIST_FOR_MAX = 40;
/** The longest dish key (`dishKeyOf`). */
export const DISH_KEY_MAX = 40;
/** At most this many sections Eric's order holds. */
export const SECTION_ORDER_MAX = 60;
/** The id of the Kitchen settings record. */
export const KITCHEN_SETTINGS_ID = 'kitchen';

/** Where a row with no section and nothing said of how it is sold goes, last. */
export const TO_SORT = 'To sort';
/** The section of his own item given none, and of an ingredient sold so but filed nowhere. */
export const OTHER_SECTION = 'Other';

/**
 * The meals a slot of the week may be, in the order a day draws them:
 * the plan's, and made ahead (`prep`, #389 step 5).
 */
export const SLOT_MEALS = ['breakfast', 'lunch', 'dinner', 'prep'] as const;
export type SlotMeal = (typeof SLOT_MEALS)[number];
/** Every slot key a week may hold (design 5.3): 7 days, 4 meals. */
export const SLOT_KEYS: readonly string[] = WEEKDAYS.flatMap((d) =>
  SLOT_MEALS.map((m) => `${d}-${m}`),
);

/** The longest one of a slot's notes may be, in characters (2026-12-06). */
export const WEEK_TEXT_MAX = 200;
/**
 * The longest a sealed note of a slot may be as stored: 200 characters
 * of any script, sealed, stay under it.
 */
export const WEEK_TEXT_STORED_MAX = 1400;
/**
 * The longest a slot's words may be, in characters (review of #400,
 * 2026-12-06): raised from 200, so a plan line a dish's words follow
 * ("[[Dal]] with extra chili, rice on the side") moves whole. 500 was
 * asked for; with every slot full and the list at its cap the week then
 * passes a document's 1 MiB, and 300 keeps it under (DESIGN.md, The
 * week as a record).
 */
export const WEEK_WORDS_MAX = 300;
/** The longest a slot's sealed words may be as stored, as WEEK_TEXT_STORED_MAX is for a note. */
export const WEEK_WORDS_STORED_MAX = 2100;
/** At most this many dishes a slot holds. */
export const WEEK_DISHES_MAX = 8;
/**
 * At most this many notes a slot holds (how it went): with every slot
 * full and the list at its cap, the week stays under a document's 1 MiB.
 */
export const WEEK_NOTES_MAX = 3;
/** The longest recipe note id a dish holds. */
export const WEEK_RECIPE_ID_MAX = 128;

/** One recipe in a slot, by its note's id (design 5.3). */
export const WeekDishSchema = z.object({
  recipe: z.string().min(1).max(WEEK_RECIPE_ID_MAX),
  ratio: z.number().positive().max(100).optional(),
});

/**
 * A slot of the week (design 5.3), written since #392 stage 4b
 * (2026-12-06) once the plan has moved (week-plan.ts): its dishes by
 * recipe id, each with its own ratio; words that are no recipe
 * (leftovers, delivery, Thai); how it began; made; how it went.
 */
export const WeekSlot = z.object({
  /**
   * Optional since the review of #400 (2026-12-06): a merge never
   * writes `dishes: []` for a slot merely read as empty, which would
   * wipe another device's dishes; a slot without them plans none.
   */
  dishes: z.array(WeekDishSchema).max(WEEK_DISHES_MAX).optional(),
  /** Words: leftovers, delivery, Thai, or what follows a dish; sealed. */
  words: sealedText(WEEK_WORDS_STORED_MAX).optional(),
  kind: z.enum(['recipe', 'delivery', 'out', 'other']).optional(),
  made: z.boolean().optional(),
  /** A meal added to a day (Add a meal), planning nothing yet (review of #400). */
  shown: z.literal(true).optional(),
  /** How it went, his lines in order; sealed element by element. */
  notes: z.array(sealedText(WEEK_TEXT_STORED_MAX)).max(WEEK_NOTES_MAX).optional(),
});

/**
 * One entry of the week's list (design 5.3), keyed by an ingredient's id
 * (an act on it: bought, not needed, wanted although on hand), by the id
 * a line no ingredient surely is would make (`i-` too), or by `o-` and a
 * generated id (one of Eric's own items, its words and section sealed).
 */
export const ListEntry = z.object({
  state: z.enum(['bought', 'skipped', 'wanted']).optional(),
  /** The dishes it was bought for: a dish planned later reopens it. */
  for: z.array(z.string().min(1).max(DISH_KEY_MAX)).max(LIST_FOR_MAX).optional(),
  /**
   * What it was ticked at (review of #399, 2026-12-06): how much the
   * row's words covered, a plain number and a parser unit, never a
   * name. A need grown past it, or one no longer in that unit, reopens
   * the row.
   */
  got: z
    .object({
      n: z.number().nonnegative().max(1_000_000),
      unit: z.string().max(20).optional(),
    })
    .optional(),
  /**
   * His own item that was a ★ staple Kitchen could not tell for sure as
   * one ingredient at the move (review of #399): shown as not every
   * week yet, so it is never dropped without a word.
   */
  staple: z.literal(true).optional(),
  /** His own item's words; sealed. */
  text: sealedText(LIST_TEXT_STORED_MAX).optional(),
  /** His own item's section; sealed. */
  section: sealedText(LIST_TEXT_STORED_MAX).optional(),
  /** His own item, bought. */
  done: z.boolean().optional(),
  at: Timestamp,
});
export type ListEntryValue = z.infer<typeof ListEntry>;

/** A week's record (design 5.3), at `kitchenWeeks/{start}`. */
export const KitchenWeek = z.object({
  v: z.literal(1),
  /** The week's first day, YYYY-MM-DD: its id. */
  start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  /**
   * The plan's slots, by `Mon-dinner` (SLOT_KEYS), once the plan has
   * moved (#392 stage 4b, 2026-12-06).
   */
  slots: z.record(z.string(), WeekSlot).optional(),
  /**
   * The list's acts and his own items. Optional since stage 4b
   * (2026-12-06): a week planned before anything is ticked holds slots
   * alone, and a merge never sends an empty map.
   */
  list: z.record(RecordMapKey, ListEntry).optional(),
  createdAt: Timestamp.optional(),
  updatedAt: Timestamp,
});
export type KitchenWeekValue = z.infer<typeof KitchenWeek>;

/**
 * Kitchen's settings as a record (2026-12-06, #392 stage 4a), at
 * `kitchenSettings/kitchen`: the order Eric keeps his store's sections
 * in, sealed, as section names are on ingredients. Kitchen's plain
 * configuration stays in `settings/modules`.
 */
export const KitchenSettings = z.object({
  v: z.literal(1),
  sectionOrder: z.array(sealedText(INGREDIENT_TEXT_STORED_MAX)).max(SECTION_ORDER_MAX).optional(),
  updatedAt: Timestamp,
  updatedBy: Author.optional(),
});
export type KitchenSettingsValue = z.infer<typeof KitchenSettings>;

/** Whether a list key is one of Eric's own items. */
export const isOwnKey = (key: string) => key.startsWith('o-');

/** A new key for one of his own items: `o-` and 16 random characters. */
export function ownKey(random: () => number = Math.random): string {
  const abc = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let out = 'o-';
  for (let i = 0; i < 16; i++) out += abc[Math.floor(random() * abc.length)];
  return out;
}

/** A short, stable hash of a recipe's id, for a dish key (not note text). */
function idHash(id: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36);
}

/** A dish's key in an act's `for`: its slot and its recipe's id, hashed ("Mon-dinner-1x2y3z"). */
export function dishKeyOf(day: string, meal: string, recipeId: string): string {
  return `${day}-${meal}-${idHash(recipeId)}`.slice(0, DISH_KEY_MAX);
}

/** A recipe as the list reads it: its id, text and pins. */
export interface ListRecipe {
  id: string;
  body: string;
  pins?: RecipePins;
}

/** One dish to shop for: a recipe in a slot not made, with its own ratio. */
export interface WeekDish {
  /** `dishKeyOf`. */
  key: string;
  /** "Shakshuka (Mon)", "Dal (Tue lunch)". */
  label: string;
  recipe: ListRecipe;
  ratio?: number;
}

/**
 * The dishes a week's plan shops for (design 5.4 step 1): each dish of
 * each slot not made whose recipe is found (`recipeOf`, by its name as
 * the slot links it), with its own ratio. A made dinner feeds nothing.
 * A dish whose recipe is not found, will not open or is in Trash adds
 * its slot ("Mon dinner", never the dish's name) to `missed`, so the
 * list can say it is short (review of #399, 2026-12-06).
 */
export function weekDishes(
  slots: readonly Slot[],
  recipeOf: (name: string) => ListRecipe | undefined,
  missed?: string[],
): WeekDish[] {
  const out: WeekDish[] = [];
  for (const s of slots) {
    if (s.made) continue;
    for (const d of s.dishes) {
      const recipe = recipeOf(d.recipe);
      if (!recipe) {
        missed?.push(`${s.day} ${s.meal}`);
        continue;
      }
      const when = s.meal === 'dinner' ? s.day : `${s.day} ${s.meal}`;
      out.push({
        key: dishKeyOf(s.day, s.meal, recipe.id),
        label: `${d.recipe} (${when})`,
        recipe,
        ...(d.ratio !== undefined ? { ratio: d.ratio } : {}),
      });
    }
  }
  return out;
}

/**
 * Whether a dish is one Eric planned: not the fish placeholder, by its
 * name as a plan note links it (in any case) or by its id.
 */
function isPlanned(dish: unknown): boolean {
  const recipe = (dish as { recipe?: unknown } | null)?.recipe;
  if (typeof recipe !== 'string') return true;
  return recipe !== FISH_ID && normalizeName(recipe) !== normalizeName(FISH_NAME);
}

/**
 * The week the Shopping screen shops for: the latest week, from this
 * week on, whose plan has a dish not yet made, else this week's, as the
 * list followed the newest week planned before (#207). The fish
 * placeholder a new plan starts with is not a dish planned (2026-12-06):
 * next week's note, made with only it, took Shopping to an empty list
 * while this week's was still to buy.
 */
export function shoppingWeek(
  today: number,
  weekStart: Weekday,
  plans: readonly {
    start: string;
    slots: readonly { made: boolean; dishes: readonly unknown[] }[];
  }[],
): string {
  const starts = plans.map((p) => p.start).filter(isIsoDate);
  const now = planStartFor(localDate(today), weekStart, starts);
  const planned = plans
    .filter((p) => p.start >= now && p.slots.some((s) => !s.made && s.dishes.some(isPlanned)))
    .map((p) => p.start)
    .sort();
  return planned.at(-1) ?? now;
}

/** An ingredient as the list reads it. */
export type ListIngredient = Pick<
  IngredientValue,
  'names' | 'section' | 'stock' | 'weekly' | 'never' | 'sold' | 'from' | 'was'
> & { id: string };

/** One amount a line wants, as read: `n` undefined when it cannot be read. */
interface Want {
  n?: number;
  unit?: string;
}

/** A row's state from the week's acts. */
export type RowState = 'open' | 'bought' | 'skipped';

/** One row of the computed list. */
export interface NeedRow {
  /** Its key in the week's `list`: an ingredient id, a line's would-be id, or his item's. */
  key: string;
  /** What the list says: "2 onions", "quart buttermilk", his own words. */
  words: string;
  /** A measure shown small beside the words: "1 1/2 cups", "2 cups + 270 g". */
  measure?: string;
  /** Its section; TO_SORT when its ingredient has neither section nor how it is sold. */
  section: string;
  /** The ingredient, when it is one (for To sort, its link to fill in). */
  ingredient?: string;
  /** For a line no ingredient surely is: its item, which Done shopping names one by. */
  item?: string;
  /** need (a dish wants it), weekly (a staple), own (his item). */
  kind: 'need' | 'weekly' | 'own';
  /** Which dishes want it, as labels. */
  dishes: string[];
  dishKeys: string[];
  /** Each dish's line as its recipe words it (no prep words), with the dish. */
  lines: string[];
  state: RowState;
  /** Put on the list although on hand (`wanted`). */
  wanted?: boolean;
  /** Dishes planned since it was bought: it is open again for them. */
  reopened?: string[];
  /** The ingredient is on hand (`have`): a row of Check you have enough. */
  have?: boolean;
  /** How much its words cover, in one unit, when they say: what a tick records (`got`). */
  cover?: Amount;
  /** Bought, and the week now wants more than it was ticked at (review of #399). */
  more?: boolean;
  /** His own item from a ★ staple Kitchen could not tell for sure: not every week yet. */
  notWeekly?: boolean;
}

/** An amount in one unit, plain: a number and a parser unit, none for a count. */
export interface Amount {
  n: number;
  unit?: string;
}

/** The list for a week, by section in Eric's order, To sort last. */
export interface WeekList {
  sections: { name: string; rows: NeedRow[] }[];
  /** Ingredients on hand that the week wants: Check you have enough. */
  enough: NeedRow[];
  /** Every row on the list, in order. */
  rows: NeedRow[];
}

/** What `weekNeeds` reads. */
export interface WeekNeedsInput {
  dishes: readonly WeekDish[];
  ingredients: readonly ListIngredient[];
  list: Readonly<Record<string, Partial<ListEntryValue> & { text?: string; section?: string }>>;
  /** Eric's order of sections; the default is `defaultSectionOrder`'s. */
  sectionOrder?: readonly string[];
  /** The id a new ingredient of a name gets, for a line no ingredient surely is. */
  idOf: (name: string) => string;
  /** How a recipe's line keys in its pins (`recipeItemKey`), when the key is here. */
  pinKey?: (text: string) => string;
}

const COMPOUND = /^(?:plus|and|\+)\s+(?=[\d¼½¾⅓⅔⅛.])/i;

/** A number as a shopping list says it: whole, or with a common fraction. */
export function amountWords(n: number): string {
  const whole = Math.floor(n + 1e-9);
  const frac = n - whole;
  const fractions: [number, string][] = [
    [0, ''],
    [1 / 8, '1/8'],
    [1 / 4, '1/4'],
    [1 / 3, '1/3'],
    [1 / 2, '1/2'],
    [2 / 3, '2/3'],
    [3 / 4, '3/4'],
    [1, ''],
  ];
  for (const [f, words] of fractions) {
    if (Math.abs(frac - f) < 0.01) {
      const w = f === 1 ? whole + 1 : whole;
      if (!words) return String(w);
      return w ? `${w} ${words}` : words;
    }
  }
  return String(Math.round(n * 100) / 100);
}

/** A unit as said after an amount: "cup", "cups", "g". */
function unitWords(unit: string, n: number): string {
  const plural: Record<string, string> = {
    cup: 'cups',
    clove: 'cloves',
    can: 'cans',
    pinch: 'pinches',
    handful: 'handfuls',
    bunch: 'bunches',
    slice: 'slices',
    sprig: 'sprigs',
    stick: 'sticks',
    piece: 'pieces',
  };
  return n > 1 && plural[unit] ? plural[unit] : unit;
}

/** An amount and its unit, said: "1 1/2 cups", "270 g", "3". */
function measureWords(w: Want): string {
  if (w.n === undefined) return '';
  return w.unit ? `${amountWords(w.n)} ${unitWords(w.unit, w.n)}` : amountWords(w.n);
}

/**
 * A line as the list says it in its recipe's words: what is before its
 * first comma, so prep words ("divided", "to serve") never reach the
 * list, its single amount scaled by the dish's ratio, else the ratio
 * after it.
 */
export function lineWording(ing: Ingredient, ratio = 1): string {
  const text = ing.text.trim();
  const comma = text.indexOf(',');
  const base = (comma === -1 ? text : text.slice(0, comma)).trim();
  if (ratio === 1) return base;
  const single = ing.quantity !== undefined && !isRange(ing.quantity);
  if (ing.amount !== undefined && single && base.startsWith(ing.quantity!)) {
    return `${amountWords(ing.amount * ratio)}${base.slice(ing.quantity!.length)}`;
  }
  return `${base} ×${amountWords(ratio)}`;
}

/**
 * What one line wants, and the text to resolve it by. A range is its
 * larger end; "an onion" is one; "1/3 cup plus 2 tablespoons lemon
 * juice" is two amounts, summed only when their units agree, else not
 * read (never a wrong number), and resolved by what follows the "plus".
 */
function lineWant(ing: Ingredient, ratio: number): { want: Want; text: string; unread?: boolean } {
  let want: Want = {};
  if (ing.quantity !== undefined) {
    const n = quantityHigh(ing.quantity) ?? ing.amount;
    if (n !== undefined) want = { n: n * ratio, ...(ing.unit ? { unit: ing.unit } : {}) };
  } else if (/^an?\s/i.test(ing.text.trim())) {
    want = { n: ratio, ...(ing.unit ? { unit: ing.unit } : {}) };
  }
  const further = furtherAmount(ing);
  if (further === 'unread') return { want, text: ing.text, unread: true };
  if (further && want.n !== undefined) {
    want = { n: want.n + further.n * ratio, ...(want.unit ? { unit: want.unit } : {}) };
  }
  if (COMPOUND.test(ing.item)) {
    const rest = ing.item.replace(COMPOUND, '');
    const more = parseIngredient(rest);
    const m = more.quantity !== undefined ? quantityHigh(more.quantity) : undefined;
    want =
      want.n !== undefined && m !== undefined && more.unit === want.unit
        ? { n: want.n + m * ratio, ...(want.unit ? { unit: want.unit } : {}) }
        : {};
    return { want, text: rest };
  }
  return { want, text: ing.text };
}

/**
 * A further amount after the first comma (review of #399, 2026-12-06):
 * "1 onion, plus 1 onion for garnish" wants two. Its remainder's first
 * number counts when "plus", "and" or "+" comes just before it, or a
 * unit or the line's own item after it ("cut into 8 wedges" does not).
 * It is added when it is plainly the same item in the same unit; any
 * other further amount is 'unread', so the row shows its amounts as
 * written and never a smaller sum. Undefined when there is none.
 */
function furtherAmount(ing: Ingredient): Amount | 'unread' | undefined {
  const rest = ing.note ?? '';
  const at = rest.search(/[\d¼½¾⅓⅔⅛]/);
  if (at === -1) return undefined;
  const joined = /(?:^|\s)(?:plus|and|\+)\s*$/i.test(rest.slice(0, at));
  const more = parseIngredient(rest.slice(at));
  const item = more.item.replace(/(?:^|\s+)(?:for|to)\b.*$/i, '').trim();
  const same = !!item && matchKey(item) === matchKey(ing.item);
  if (!joined && more.unit === undefined && !same) return undefined;
  const n = more.quantity !== undefined ? quantityHigh(more.quantity) : undefined;
  if (n === undefined || (more.unit ?? undefined) !== (ing.unit ?? undefined)) return 'unread';
  if (!same && item) return 'unread';
  return { n, ...(more.unit ? { unit: more.unit } : {}) };
}

/** A gathered row before its words. */
interface Gathered {
  key: string;
  ingredient?: ListIngredient;
  kind: 'need' | 'weekly';
  wants: Want[];
  /** A line's amount was not read, or was turned into its source's without one. */
  unread: boolean;
  wordings: string[];
  lines: string[];
  dishes: string[];
  dishKeys: string[];
  /** For a line no ingredient surely is: its item, to name one by. */
  item?: string;
}

/** Words that take no plural on a list ("2 dozen eggs", "2 garlic"). */
const UNCOUNTED = new Set([
  'dozen',
  'garlic',
  'rice',
  'flour',
  'salt',
  'sugar',
  'butter',
  'milk',
  'water',
  'cilantro',
  'parsley',
  'basil',
  'bread',
  'cheese',
  'fish',
  'yogurt',
  'oil',
]);
/** Plurals no rule below makes. */
const IRREGULAR: Record<string, string> = {
  leaf: 'leaves',
  loaf: 'loaves',
  half: 'halves',
  knife: 'knives',
  tomato: 'tomatoes',
  potato: 'potatoes',
  mango: 'mangoes',
  mouse: 'mice',
};
const SINGULAR = Object.fromEntries(Object.entries(IRREGULAR).map(([a, b]) => [b, a]));

/** A word made plural, plainly; left as it is when it may be plural already or unsure. */
function pluralWord(w: string): string {
  const low = w.toLowerCase();
  if (UNCOUNTED.has(low) || SINGULAR[low]) return w;
  if (IRREGULAR[low]) return IRREGULAR[low];
  if (/s$/i.test(w) || !/^[a-z]+$/i.test(w)) return w;
  if (/(x|z|ch|sh)$/i.test(w)) return `${w}es`;
  if (/[^aeiou]y$/i.test(w)) return `${w.slice(0, -1)}ies`;
  return `${w}s`;
}

/** A word made singular, plainly; left as it is when unsure. */
function singularWord(w: string): string {
  const low = w.toLowerCase();
  if (UNCOUNTED.has(low) || IRREGULAR[low]) return w;
  if (SINGULAR[low]) return SINGULAR[low];
  if (!/^[a-z]+$/i.test(w)) return w;
  if (/[^aeiou]ies$/i.test(w)) return `${w.slice(0, -3)}y`;
  if (/(x|z|ch|sh)es$/i.test(w)) return w.slice(0, -2);
  if (/(ss|us|is)$/i.test(w)) return w;
  if (/s$/i.test(w)) return w.slice(0, -1);
  return w;
}

/**
 * A name or word said for a count (review of #399, 2026-12-06): its
 * last word only, singular for one and plural for more, by a few plain
 * rules ("1 onion", "2 cans"); a word it is unsure of is left as stored.
 */
export function countWords(name: string, n: number): string {
  const m = /^(.*?)([^\s]+)$/.exec(name);
  if (!m) return name;
  return `${m[1]}${n === 1 ? singularWord(m[2]) : pluralWord(m[2])}`;
}

/** The raw sum of a gathered row in one unit, when every line was read in it. */
function totalOf(g: Gathered): Amount | undefined {
  const units = new Set(g.wants.map((w) => w.unit ?? ''));
  const read = g.wants.length > 0 && !g.unread && g.wants.every((w) => w.n !== undefined);
  if (!read || units.size !== 1) return undefined;
  const unit = g.wants[0].unit;
  return { n: g.wants.reduce((t, w) => t + w.n!, 0), ...(unit ? { unit } : {}) };
}

/**
 * A row's words (design 11.2 step 5): the sum rounded up to whole packs
 * then the count, the word it is sold by and its first name ("dozen
 * eggs", "2 dozen eggs", "2 quarts buttermilk"); a word with no size is
 * only how the count is said, the count as is ("3 cans tomatoes"); with
 * no `sold` and a count, the count and the name ("1 onion", "2
 * onions"); with a measure and no `sold`, the name with the measure
 * beside it. Amounts sum only in one unit, every line read; otherwise
 * each amount as written is shown, and no number is made up. `cover`
 * is how much the words promise, in the recipe's unit, for a tick to
 * record (review of #399, 2026-12-06).
 */
function rowWords(
  g: Gathered,
  ing: ListIngredient,
): { words: string; measure?: string; cover?: Amount } {
  const name = ing.names[0];
  const sold = ing.sold;
  const word = sold?.word?.trim();
  const total = totalOf(g);
  if (total) {
    const { n, unit } = total;
    const u = unit ? { unit } : {};
    if (sold && (sold.unit ?? undefined) === unit && word && sold.size === undefined) {
      return { words: `${amountWords(n)} ${countWords(word, n)} ${name}`, cover: { n, ...u } };
    }
    if (sold && (sold.unit ?? undefined) === unit && (word || sold.size !== undefined)) {
      const size = sold.size ?? 1;
      const packs = Math.max(1, Math.ceil(n / size - 1e-9));
      const cover = { n: packs * size, ...u };
      if (word) {
        return {
          words: packs === 1 ? `${word} ${name}` : `${packs} ${countWords(word, packs)} ${name}`,
          cover,
        };
      }
      return { words: `${packs} ${countWords(name, packs)}`, cover };
    }
    if (unit === undefined) {
      const count = Math.max(1, Math.ceil(n - 1e-9));
      return { words: `${count} ${countWords(name, count)}`, cover: { n: count } };
    }
    return { words: name, measure: measureWords({ n, unit }), cover: { n, unit } };
  }
  const known = g.wants.filter((w) => w.n !== undefined).map(measureWords);
  const words = word ? `${word} ${name}` : name;
  if (!known.length) return { words };
  const more = g.unread || known.length < g.wants.length ? ' + more' : '';
  return { words, measure: [...new Set(known)].join(' + ') + more };
}

/** Section names compared as Eric reads them: case and spacing aside. */
const sectionKey = (s: string) => normalizeName(s);

/**
 * The order sections are drawn in: Eric's `order` first, as kept; then
 * every other section, A to Z; To sort last.
 */
export function orderSections(names: readonly string[], order: readonly string[]): string[] {
  const rank = new Map<string, number>();
  order.forEach((s, i) => {
    const k = sectionKey(s);
    if (!rank.has(k)) rank.set(k, i);
  });
  const unique = [...new Map(names.map((n) => [sectionKey(n), n])).values()];
  return unique.sort((a, b) => {
    if (a === TO_SORT) return 1;
    if (b === TO_SORT) return -1;
    const ra = rank.get(sectionKey(a));
    const rb = rank.get(sectionKey(b));
    if (ra !== undefined && rb !== undefined) return ra - rb;
    if (ra !== undefined) return -1;
    if (rb !== undefined) return 1;
    return a.localeCompare(b);
  });
}

/**
 * The default order of sections (2026-12-06): the headings Kitchen
 * learned from Eric's lists (`kitchen.config.sections`), in the order it
 * holds them, catch-alls left out; then whatever ingredients name, A to Z.
 */
export function defaultSectionOrder(
  learned: Readonly<Record<string, string>>,
  ingredients: readonly { section?: string }[] = [],
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (s: string | undefined) => {
    const t = s?.replace(/\s+/g, ' ').trim();
    if (!t || /^(from recipes|got it|meal plan)$/i.test(t) || seen.has(sectionKey(t))) return;
    seen.add(sectionKey(t));
    out.push(t);
  };
  for (const s of Object.values(learned)) add(s);
  for (const s of ingredients.map((i) => i.section).sort()) add(s);
  return out.slice(0, SECTION_ORDER_MAX);
}

/** The key a line no ingredient surely is goes under: the id it would make, unless one holds it. */
function unsureKey(item: string, idOf: (name: string) => string, held: Set<string>): string {
  const id = idOf(item);
  return held.has(id) ? `x-${id.slice(2)}` : id;
}

/**
 * The week's shopping list, computed (design 5.4 and 11.2; #392 stage
 * 4a, 2026-12-06):
 *
 * - each dish's lines, scaled by its ratio, each to an ingredient by
 *   `resolveItem` (a pin, a tie the names still say, a name); a
 *   "probably" or a name two claim is not that ingredient: it stays a
 *   row of its own, in its recipe's words, under To sort;
 * - an ingredient bought as another (`from`) counts as that one, its
 *   amount turned by `per` when the units agree, else that one with no
 *   amount;
 * - never bought or always on hand: off the list; on hand (`have`):
 *   under Check you have enough with the week's total, unless Eric put
 *   it on the list (`wanted`); out or none: on the list;
 * - amounts summed per ingredient in one unit, rounded up to whole
 *   packs, worded "2 onions", "dozen eggs", "quart buttermilk";
 * - weekly staples join; his own items join under their sections;
 * - by section in Eric's order, To sort last (an ingredient with
 *   neither section nor how it is sold, or a line no ingredient surely
 *   is), each row with the dishes that want it and its state from the
 *   week's acts.
 */
export function weekNeeds(input: WeekNeedsInput): WeekList {
  const index = namesIndex(input.ingredients);
  const byId = new Map(input.ingredients.map((i) => [i.id, i]));
  const held = new Set(input.ingredients.map((i) => i.id));
  const groups = new Map<string, Gathered>();
  const group = (key: string, ingredient: ListIngredient | undefined, kind: Gathered['kind']) => {
    let g = groups.get(key);
    if (!g) {
      g = {
        key,
        ingredient,
        kind,
        wants: [],
        unread: false,
        wordings: [],
        lines: [],
        dishes: [],
        dishKeys: [],
      };
      groups.set(key, g);
    }
    return g;
  };

  for (const dish of input.dishes) {
    const ratio = dish.ratio ?? 1;
    for (const line of recipeLines(dish.recipe.body)) {
      if (!line.item.trim() && !line.quantity) continue;
      const { want, text, unread: further } = lineWant(line, ratio);
      const res = resolveItem(text, index, dish.recipe.pins, input.pinKey?.(line.text));
      const sureId =
        res.ingredient !== undefined && res.how !== 'probably'
          ? heldIngredient(index, res.ingredient)
          : undefined;
      let ing = sureId === undefined ? undefined : byId.get(sureId);
      let amount = want;
      let unread = !!further;
      if (ing?.from) {
        const source = heldIngredient(index, ing.from.id);
        const to = source === undefined ? undefined : byId.get(source);
        if (to && to.id !== ing.id) {
          const per = ing.from.per;
          if (want.n !== undefined && per && (ing.from.unit ?? undefined) === want.unit) {
            amount = { n: want.n / per };
          } else {
            amount = {};
            unread = true;
          }
          ing = to;
        }
      }
      if (ing && (ing.never || ing.stock === 'always')) continue;
      const wording = lineWording(line, ratio);
      const key = ing
        ? ing.id
        : unsureKey(matchItem(text) || res.item || line.item, input.idOf, held);
      const g = group(key, ing, 'need');
      g.wants.push(amount);
      if (unread) g.unread = true;
      if (!ing && !g.item) g.item = matchItem(text) || res.item || line.item;
      g.wordings.push(wording);
      g.lines.push(`${wording} (${dish.label})`);
      if (!g.dishKeys.includes(dish.key)) {
        g.dishKeys.push(dish.key);
        g.dishes.push(dish.label);
      }
    }
  }
  for (const ing of input.ingredients) {
    if (!ing.weekly || ing.never || ing.stock === 'always') continue;
    const source = ing.from ? heldIngredient(index, ing.from.id) : undefined;
    const to = source !== undefined && source !== ing.id ? byId.get(source) : undefined;
    const target = to ?? ing;
    if (target.never || target.stock === 'always') continue;
    if (!groups.has(target.id)) group(target.id, target, 'weekly');
  }

  const rows: NeedRow[] = [];
  const enough: NeedRow[] = [];
  for (const g of groups.values()) {
    const entry = input.list[g.key];
    const ing = g.ingredient;
    const sorted = !ing || (!ing.section?.trim() && !ing.sold);
    let words: string;
    let measure: string | undefined;
    let cover: Amount | undefined;
    if (sorted) {
      words = g.wordings.length ? [...new Set(g.wordings)].join('; ') : (ing?.names[0] ?? g.key);
      cover = totalOf(g);
    } else {
      ({ words, measure, cover } = rowWords(g, ing!));
    }
    const section = sorted ? TO_SORT : ing!.section?.replace(/\s+/g, ' ').trim() || OTHER_SECTION;
    let state: RowState = 'open';
    let reopened: string[] | undefined;
    let more = false;
    if (entry?.state === 'skipped') state = 'skipped';
    else if (entry?.state === 'bought') {
      const missing = g.dishKeys.filter((k) => !(entry.for ?? []).includes(k));
      more = short(entry.got, totalOf(g));
      if (!missing.length && !more) state = 'bought';
      else if (missing.length) reopened = missing.map((k) => g.dishes[g.dishKeys.indexOf(k)]);
    }
    const have = ing?.stock === 'have';
    const wanted = entry?.state === 'wanted' || (have && entry?.state === 'bought');
    const row: NeedRow = {
      key: g.key,
      words,
      ...(measure ? { measure } : {}),
      section,
      ...(ing ? { ingredient: ing.id } : {}),
      ...(g.item ? { item: g.item } : {}),
      kind: g.kind,
      dishes: g.dishes,
      dishKeys: g.dishKeys,
      lines: g.lines,
      state,
      ...(wanted ? { wanted: true } : {}),
      ...(reopened ? { reopened } : {}),
      ...(more ? { more: true } : {}),
      ...(have ? { have: true } : {}),
      ...(cover ? { cover } : {}),
    };
    if (have && !wanted) enough.push(row);
    else rows.push(row);
  }
  for (const [key, entry] of Object.entries(input.list)) {
    if (!isOwnKey(key)) continue;
    const text = entry.text?.replace(/\s+/g, ' ').trim();
    rows.push({
      key,
      words: text || 'An item of yours that does not open here',
      section: entry.section?.replace(/\s+/g, ' ').trim() || OTHER_SECTION,
      kind: 'own',
      dishes: [],
      dishKeys: [],
      lines: [],
      state: entry.done ? 'bought' : entry.state === 'skipped' ? 'skipped' : 'open',
      ...(entry.staple ? { notWeekly: true } : {}),
    });
  }

  const order = input.sectionOrder ?? [];
  const names = orderSections(
    rows.map((r) => r.section),
    order,
  );
  const sections = names.map((name) => ({
    name,
    rows: rows
      .filter((r) => sectionKey(r.section) === sectionKey(name))
      .sort((a, b) => a.words.localeCompare(b.words)),
  }));
  return {
    sections,
    enough: enough.sort((a, b) => a.words.localeCompare(b.words)),
    rows: sections.flatMap((s) => s.rows),
  };
}

/**
 * Whether a row ticked at `got` is short of what the week now wants
 * (review of #399, 2026-12-06): more in the same unit, or a need no
 * longer in that unit. A tick that recorded nothing is never short.
 */
function short(got: Amount | undefined, now: Amount | undefined): boolean {
  if (!got) return false;
  if (!now || (now.unit ?? '') !== (got.unit ?? '')) return true;
  return now.n > got.n + 1e-9;
}

/** What a list act writes: the entry for `row` as ticked, skipped or wanted, or undefined to take it off. */
export function rowAct(
  row: Pick<NeedRow, 'kind' | 'dishKeys' | 'have' | 'cover'>,
  act: 'bought' | 'open' | 'skipped' | 'wanted',
):
  | { state?: 'bought' | 'skipped' | 'wanted'; for?: string[]; got?: Amount; done?: boolean }
  | undefined {
  if (row.kind === 'own') {
    if (act === 'bought') return { done: true };
    if (act === 'skipped') return { state: 'skipped' };
    return {};
  }
  if (act === 'bought') {
    return {
      state: 'bought',
      for: row.dishKeys.slice(0, LIST_FOR_MAX),
      ...(row.cover ? { got: { ...row.cover } } : {}),
    };
  }
  if (act === 'skipped') return { state: 'skipped' };
  if (act === 'wanted' || (act === 'open' && row.have)) return { state: 'wanted' };
  return undefined;
}

/** Whether an own item's words and section may be kept: why not, or undefined. */
export function ownItemRefusal(text: string, section?: string): string | undefined {
  const t = text.replace(/\s+/g, ' ').trim();
  if (!t) return 'Say what to add.';
  if (t.length > LIST_TEXT_MAX) return `An item is at most ${LIST_TEXT_MAX} characters.`;
  const s = section?.replace(/\s+/g, ' ').trim() ?? '';
  if (s.length > INGREDIENT_SECTION_MAX) {
    return `A section is at most ${INGREDIENT_SECTION_MAX} characters.`;
  }
  return undefined;
}

/**
 * What Done shopping buys from a week's list (2026-12-06): each bought
 * row, named as its ingredient's first name or, for a line no ingredient
 * surely is, its item, with its section (none for To sort), as the
 * stock rules take them (`boughtStock`); and the list keys it clears,
 * the bought acts and his done items.
 */
export function doneShoppingOf(
  list: WeekList,
  ingredients: readonly ListIngredient[],
): { bought: { text: string; section: string }[]; clear: string[] } {
  const byId = new Map(ingredients.map((i) => [i.id, i]));
  const bought: { text: string; section: string }[] = [];
  const clear: string[] = [];
  for (const r of list.rows) {
    if (r.state !== 'bought') continue;
    clear.push(r.key);
    const ing = r.ingredient === undefined ? undefined : byId.get(r.ingredient);
    const section = r.section === TO_SORT || r.section === OTHER_SECTION ? '' : r.section;
    if (ing) bought.push({ text: ing.names[0], section });
    else if (r.kind === 'own') bought.push({ text: r.words, section });
    else bought.push({ text: r.item ?? r.words, section });
  }
  return { bought, clear };
}

/** What the list's move found in the list note: counts only, never a line. */
export interface ListMoveCounts {
  /** Checklist lines in the note. */
  lines: number;
  /** Ticked lines that surely are an ingredient: bought on the week's list. */
  bought: number;
  /** Unticked lines Eric wrote: his own items. */
  own: number;
  /** Unticked lines the plan wrote: left to the computed list. */
  planned: number;
  /**
   * Lines left as they are in the note and not moved: ticked ones no
   * ingredient surely is, his own too long for an item, or past the
   * week's cap.
   */
  left: number;
  /**
   * ★ staples made every week: their ingredient marked `weekly`, made
   * when none has the name (review of #399, 2026-12-06).
   */
  staples: number;
  /**
   * ★ staples Kitchen could not tell for sure as one ingredient: kept
   * as his own items this week, said not to be every week yet.
   */
  staplesUnsure: number;
}

/** No lines yet. */
export const noListCounts = (): ListMoveCounts => ({
  lines: 0,
  bought: 0,
  own: 0,
  planned: 0,
  left: 0,
  staples: 0,
  staplesUnsure: 0,
});

/** An entry the list's move writes, before its stamp. */
export type MovedEntry = {
  state?: 'bought';
  for?: string[];
  got?: Amount;
  text?: string;
  section?: string;
  done?: boolean;
  staple?: true;
};

/** An ingredient the list's move marks every week, made first when `create` says. */
export interface WeeklyWrite {
  id: string;
  create?: { names: string[] };
}

/** Headings a list files under that are no section of the store. */
const CATCH_ALL = /^(from recipes|got it|meal plan)$/i;

/**
 * The grocery list note's move to the computed list (#392 stage 4a,
 * 2026-12-06; DESIGN.md, Kitchen, Moving Kitchen to its new data), as
 * the week's list entries, the note itself never changed:
 *
 * - a ticked line that surely is an ingredient (a name only it has, its
 *   own or another) is bought for the dishes that want it this week
 *   (`forOf`), at what the week wants of it (`gotOf`); one bought as
 *   another (`from`) is an act on that one, as its row is (review of
 *   #399); one no ingredient surely is stays in the note, ticked;
 * - a ★ staple (review of #399, 2026-12-06) is its ingredient marked
 *   every week (`weekly`), made, named from the item without the star,
 *   when no ingredient has a name like it (`idOf`, `nameOf`); one
 *   Kitchen cannot tell for sure (a "probably", or a name two claim) is
 *   his own item this week, without the star, marked so the list says
 *   it is not every week yet; the star never reaches an item's words;
 * - an unticked line Eric wrote (not one the plan wrote, `wrote`) is
 *   his own item, its words as written and the heading it is under as
 *   its section (none under a catch-all heading);
 * - an unticked line the plan wrote is left to the computed list.
 *
 * `room` is how many entries the week's record can still take.
 */
export function planListMove(
  body: string,
  ingredients: readonly Pick<ListIngredient, 'id' | 'names' | 'from'>[],
  wrote: Readonly<Record<string, readonly string[]>>,
  opts: {
    forOf?: (id: string) => string[];
    gotOf?: (id: string) => Amount | undefined;
    room?: number;
    key?: () => string;
    idOf?: (name: string) => string;
    nameOf?: (item: string) => string;
  } = {},
): { entries: Record<string, MovedEntry>; weekly: WeeklyWrite[]; counts: ListMoveCounts } {
  const index = namesIndex(ingredients);
  const byId = new Map(ingredients.map((i) => [i.id, i]));
  const planned = new Set(
    Object.values(wrote)
      .flat()
      .map((l) => l.replace(/^\s*[-*+]\s+\[[ xX]\]\s+/, '').trim()),
  );
  const counts = noListCounts();
  const entries: Record<string, MovedEntry> = {};
  const weekly = new Map<string, WeeklyWrite>();
  /** Ingredients this move makes, by the key of their name. */
  const made = new Map<string, string>();
  let room = opts.room ?? WEEK_LIST_MAX;
  const key = opts.key ?? (() => ownKey());
  const nameOf = opts.nameOf ?? ((item: string) => item);
  /** The ingredient a line surely is, else undefined. */
  const sureOf = (text: string) => {
    const res = resolveItem(text, index);
    const id =
      res.ingredient !== undefined && res.how !== 'probably'
        ? heldIngredient(index, res.ingredient)
        : undefined;
    return { res, id: id ?? made.get(matchKey(text)) };
  };
  /** The ingredient a ★ line is made every week as: found, made, or undefined when unsure. */
  const stapleOf = (text: string): string | undefined => {
    const { res, id } = sureOf(text);
    if (id !== undefined) return id;
    if (res.ingredient !== undefined || index.clashes.has(res.key) || !opts.idOf) return undefined;
    const name = nameOf(matchItem(text) || res.item || text)
      .replace(/\s+/g, ' ')
      .trim();
    if (!name || name.length > INGREDIENT_NAME_MAX) return undefined;
    const id2 = opts.idOf(name);
    if (byId.has(id2)) return undefined;
    made.set(matchKey(text), id2);
    made.set(matchKey(name), id2);
    weekly.set(id2, { id: id2, create: { names: [name] } });
    return id2;
  };
  /** The key an act on `id` goes under: its source's when bought as another. */
  const actKey = (id: string) => {
    const from = byId.get(id)?.from;
    const source = from ? heldIngredient(index, from.id) : undefined;
    return source !== undefined && source !== id ? source : id;
  };
  /** His own item, when the week has room: false when not. */
  const own = (text: string, heading: string, more: Partial<MovedEntry> = {}) => {
    if (!text || text.length > LIST_TEXT_MAX || room <= 0) return false;
    const h = heading.replace(/\s+/g, ' ').trim();
    const where = h && !CATCH_ALL.test(h) && h.length <= INGREDIENT_SECTION_MAX ? h : '';
    entries[key()] = { text, ...(where ? { section: where } : {}), ...more };
    room--;
    counts.own++;
    return true;
  };
  for (const section of checklist(body)) {
    for (const item of section.items) {
      counts.lines++;
      const raw = item.text.trim();
      const text = item.staple
        ? raw
            .replace(/\s*★\s*/g, ' ')
            .replace(/\s+/g, ' ')
            .trim()
        : raw;
      let staple: string | undefined;
      if (item.staple) {
        staple = stapleOf(text);
        if (staple !== undefined) {
          if (!weekly.has(staple)) weekly.set(staple, { id: staple });
          counts.staples++;
        } else {
          // Unsure: his own item this week, ticked as it was, not weekly yet.
          counts.staplesUnsure++;
          const kept = own(text, section.heading, {
            staple: true,
            ...(item.done ? { done: true } : {}),
          });
          if (!kept) counts.left++;
          continue;
        }
      }
      if (item.done) {
        const sure = staple ?? sureOf(text).id;
        if (sure === undefined) {
          counts.left++;
          continue;
        }
        const id = actKey(sure);
        if (!entries[id] && room <= 0) {
          counts.left++;
          continue;
        }
        if (!entries[id]) room--;
        const dishes = (opts.forOf?.(id) ?? []).slice(0, LIST_FOR_MAX);
        const got = opts.gotOf?.(id);
        entries[id] = {
          state: 'bought',
          ...(dishes.length ? { for: dishes } : {}),
          ...(got ? { got } : {}),
        };
        counts.bought++;
        continue;
      }
      // An unticked staple is its weekly row from now on.
      if (staple !== undefined) continue;
      if (planned.has(text)) {
        counts.planned++;
        continue;
      }
      if (!own(text, section.heading)) counts.left++;
    }
  }
  return { entries, weekly: [...weekly.values()], counts };
}
