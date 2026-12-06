// The week's plan as a record (#392 stage 4b, 2026-12-06; DESIGN.md,
// Kitchen, The week as a record). Once a gardener's plan has moved (the
// mark `kitchenMoves/plan`, written by migrateKitchen's plan part), each
// week's slots live on its `KitchenWeek` record at
// `users/{uid}/kitchenWeeks/{start}`, keyed `Mon-dinner`, one merged key
// per slot, so two devices plan offline and merge slot by slot. A slot's
// dishes are recipes by note id, each with its own ratio, so a recipe
// renamed, edited or written after planning is still the dish (design
// 2.2, J1 to J3); words that name no recipe (leftovers, delivery, Thai)
// are its `words`, sealed; its notes, how it went, sealed one by one.
//
// The plan note's grammar (#389: `slotParts`, `slotDishes`, `ratioOf`)
// survives as an input syntax: the move reads old plans with it, and
// plan_meal's `slot` is read by it. Everything here is pure, shared by
// the app and the tools.
import { normalizeName } from './concepts';
import {
  SLOT_MEALS,
  type SlotMeal,
  WEEK_DISHES_MAX,
  WEEK_NOTES_MAX,
  WEEK_TEXT_MAX,
  WEEK_WORDS_MAX,
  type ListRecipe,
  type WeekDish,
  dishKeyOf,
} from './kitchen-week';
import {
  WEEKDAYS,
  type Weekday,
  addDays,
  isIsoDate,
  planSlots,
  ratioOf,
  shortDate,
  type Slot,
  slotParts,
  weekdayOf,
} from './mealplan';

/** The id of the mark the plan's move writes (`kitchenMoves/plan`). */
export const PLAN_MOVED = 'plan';

/** What a slot began as: a recipe first, a delivery, out, or other words. */
export type SlotKind = 'recipe' | 'delivery' | 'out' | 'other';

/** One recipe in a slot: its note's id, and its own ratio. */
export interface PlanDish {
  recipe: string;
  ratio?: number;
}

/** A slot as read, its words and notes opened. */
export interface WeekSlotValue {
  dishes: PlanDish[];
  words?: string;
  kind?: SlotKind;
  made?: boolean;
  notes?: string[];
  /** A meal added to a day, planning nothing yet (Add a meal). */
  shown?: true;
}

/** A slot as the week draws it. */
export interface PlanSlot {
  /** `Mon-dinner`. */
  key: string;
  day: Weekday;
  meal: SlotMeal;
  /** Its calendar date, from the week's first day. */
  date: string;
  dishes: PlanDish[];
  words?: string;
  kind?: SlotKind;
  made: boolean;
  notes: string[];
  /** The record holds it; else it is a meal the week offers, empty. */
  stored: boolean;
}

/** A slot's key: `Mon-dinner`. */
export const slotKeyOf = (day: Weekday, meal: SlotMeal) => `${day}-${meal}`;

/** A slot key read back, or undefined when it is not one. */
export function parseSlotKey(key: string): { day: Weekday; meal: SlotMeal } | undefined {
  const [day, meal] = key.split('-');
  if (!(WEEKDAYS as readonly string[]).includes(day)) return undefined;
  if (!(SLOT_MEALS as readonly string[]).includes(meal)) return undefined;
  return { day: day as Weekday, meal: meal as SlotMeal };
}

/** The calendar date of `day` in the week starting `start`. */
export function dateIn(start: string, day: Weekday): string {
  for (let i = 0; i < 7; i++) {
    const d = addDays(start, i);
    if (weekdayOf(d) === day) return d;
  }
  return start;
}

/** A slot as stored, read leniently: what is not a slot's shape is left out. */
function slotValue(raw: unknown): WeekSlotValue | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const dishes = Array.isArray(r['dishes'])
    ? (r['dishes'] as unknown[]).flatMap((d) => {
        const x = d as { recipe?: unknown; ratio?: unknown } | null;
        if (!x || typeof x.recipe !== 'string' || !x.recipe) return [];
        return [{ recipe: x.recipe, ...(typeof x.ratio === 'number' ? { ratio: x.ratio } : {}) }];
      })
    : [];
  const kind = r['kind'];
  return {
    dishes,
    ...(typeof r['words'] === 'string' ? { words: r['words'] } : {}),
    ...(kind === 'recipe' || kind === 'delivery' || kind === 'out' || kind === 'other'
      ? { kind }
      : {}),
    ...(r['made'] === true ? { made: true } : {}),
    ...(r['shown'] === true ? { shown: true as const } : {}),
    ...(Array.isArray(r['notes'])
      ? { notes: (r['notes'] as unknown[]).filter((n): n is string => typeof n === 'string') }
      : {}),
  };
}

/**
 * A week's slots in day then meal order (design 8, #389 steps 4 and 5):
 * every stored slot, and each meal of `meals` (Kitchen's settings) on
 * every day, empty when not stored, so a day draws its dinner before
 * anything is planned. Breakfast, lunch and prep show once a slot holds
 * them (Add a meal writes one); no insertion rules.
 */
export function weekSlots(
  start: string,
  slots: Readonly<Record<string, unknown>> | undefined,
  meals: readonly SlotMeal[] = ['dinner'],
): PlanSlot[] {
  const out: PlanSlot[] = [];
  for (let i = 0; i < 7; i++) {
    const date = addDays(start, i);
    const day = weekdayOf(date);
    for (const meal of SLOT_MEALS) {
      const key = slotKeyOf(day, meal);
      const stored = slots?.[key] === undefined ? undefined : slotValue(slots[key]);
      if (!stored && !meals.includes(meal)) continue;
      out.push({
        key,
        day,
        meal,
        date,
        dishes: stored?.dishes ?? [],
        ...(stored?.words !== undefined ? { words: stored.words } : {}),
        ...(stored?.kind ? { kind: stored.kind } : {}),
        made: !!stored?.made,
        notes: stored?.notes ?? [],
        stored: !!stored,
      });
    }
  }
  return out;
}

/** Whether a slot plans nothing: no dish, no words, not made, no notes. */
export const slotEmpty = (s: Pick<PlanSlot, 'dishes' | 'words' | 'made' | 'notes'>) =>
  !s.dishes.length && !s.words && !s.made && !s.notes.length;

/** A ratio as the plan's words say it: "(half recipe)", "(double)", "(x1.5)". */
export function ratioWords(ratio: number | undefined): string {
  if (ratio === undefined || ratio === 1) return '';
  const named: Record<number, string> = {
    0.25: '(quarter recipe)',
    0.5: '(half recipe)',
    2: '(double)',
    3: '(triple)',
  };
  return named[ratio] ?? `(x${Math.round(ratio * 100) / 100})`;
}

/**
 * A slot said as the plan note's grammar writes it (`[[Dal]] (half
 * recipe) + leftovers`): each dish as a link to its recipe's title, by
 * `titleOf`, with its ratio; then the words. A recipe that is not found
 * reads "a recipe not found". For the tools' `slot`, Write the week out,
 * and the week's own words.
 */
export function slotText(
  s: Pick<PlanSlot, 'dishes' | 'words'>,
  titleOf: (id: string) => string | undefined,
): string {
  const parts = s.dishes.map((d) => {
    const title = titleOf(d.recipe);
    const name = title ? `[[${title}]]` : 'a recipe not found';
    const r = ratioWords(d.ratio);
    return r ? `${name} ${r}` : name;
  });
  if (s.words?.trim()) parts.push(s.words.trim());
  return parts.join(' + ');
}

/** A link's name out of its brackets: `[[Dal|lentils]]` reads Dal. */
const unlinked = (text: string) => text.replace(/\[\[([^\]|]*)(?:\|[^\]]*)?\]\]/g, '$1').trim();

/** A `[[link]]` at the start of a part. */
const LEADING = /^\[\[[^\]]*\]\]/;

/**
 * A ratio said right after a dish's link, as the plan grammar writes
 * one: "(half recipe)", "(double)", "(x1.5)", "x2", "half recipe".
 */
const RATIO_LEAD =
  /^\s*(?:\(\s*(?:(?:a\s+)?(?:quarter|half|double|triple)(?:\s+(?:recipe|batch))?|x\s*\d+(?:\.\d+)?|\d+(?:\.\d+)?\s*x|\d+\/\d+\s+recipe)\s*\)|(?:quarter|half|double|triple)(?:\s+recipe)?\b|x\s*\d+(?:\.\d+)?(?=$|[\s,;)])|\d+(?:\.\d+)?\s*x(?=$|[\s,;)])|\d+\/\d+\s+recipe\b)/i;

/** A ratio a slot may hold: more than none, at most 100 (WeekDishSchema). */
export const ratioOk = (ratio: number | undefined) =>
  ratio === undefined || (Number.isFinite(ratio) && ratio > 0 && ratio <= 100);

/**
 * What follows a dish's link in its part, as written (review of #400,
 * 2026-12-06): "with extra chili" of `[[Dal]] with extra chili`. A ratio
 * said first, the one the dish holds, is the dish's and not said again;
 * the comma or spaces after it go with it. A label on the link comes
 * first: "lentils with extra chili" of `[[Dal|lentils]] with extra
 * chili`. Empty when nothing follows and there is no label.
 */
function dishRest(text: string, ratio: number | undefined): string {
  let rest = text.replace(LEADING, '');
  const lead = RATIO_LEAD.exec(rest);
  if (lead && ratio !== undefined && ratioOf(lead[0]) === ratio) rest = rest.slice(lead[0].length);
  rest = rest.replace(/^[\s,;:]+/, '').trim();
  const label = labelOf(text);
  return label ? [label, rest].filter(Boolean).join(' ') : rest;
}

/**
 * A dish link's label, as written (review of #400, 2026-12-06):
 * "lentils" of `[[Dal|lentils]]`, so the words he chose stay the slot's
 * words beside the dish. None when there is no label, or it only says
 * the recipe's name again.
 */
function labelOf(text: string): string | undefined {
  const m = /^\[\[([^\]|]*)\|([^\]]*)\]\]/.exec(text);
  const label = m?.[2].trim();
  if (!label || normalizeName(label) === normalizeName(m![1])) return undefined;
  return label;
}

/** How a slot's text begins, as the plan note read it. */
function kindOf(text: string): SlotKind | undefined {
  if (!text.trim()) return undefined;
  if (/^\[\[/.test(text.trim())) return 'recipe';
  if (/^deliver(y|ed)\b/i.test(text.trim())) return 'delivery';
  if (/^out\b/i.test(text.trim())) return 'out';
  return 'other';
}

/** A slot's text read as the record holds it. */
export interface ReadSlot {
  dishes: PlanDish[];
  words?: string;
  kind?: SlotKind;
  /** Links that name no recipe: kept as words, named for a refusal. */
  unresolved: string[];
  /**
   * Dishes whose ratio a slot cannot hold (more than 100, or the same
   * recipe twice past it): kept as words, as written (review of #400).
   */
  ratios: number;
}

/**
 * A slot's text (the plan note's grammar, #389) as the record holds it:
 * each part starting with a link that `recipeIdOf` finds is a dish, by
 * id, with its own ratio (the same recipe twice is one dish at the
 * ratios added, as `slotDishes` reads it), and the words after its link
 * (review of #400, 2026-12-06: "[[Dal]] with extra chili") are the
 * slot's words, as is its link's label ("lentils" of `[[Dal|lentils]]`,
 * 2026-12-06); a link that names no recipe, a ratio a slot cannot hold,
 * and every other part, is words, as written but for the brackets. So
 * nothing written is dropped: what is not a dish, by id and ratio, is
 * in `words`, in order, joined by " + ". Past WEEK_DISHES_MAX dishes,
 * the rest are words.
 */
export function readSlotText(
  text: string,
  recipeIdOf: (name: string) => string | undefined,
): ReadSlot {
  const dishes: PlanDish[] = [];
  const words: string[] = [];
  const unresolved: string[] = [];
  let ratios = 0;
  for (const part of slotParts(text.trim().replace(/\s*\n\s*/g, ' '))) {
    const id = part.recipe ? recipeIdOf(part.recipe) : undefined;
    if (part.recipe && id === undefined) unresolved.push(part.recipe);
    if (id === undefined) {
      words.push(unlinked(part.text));
      continue;
    }
    const same = dishes.find((d) => d.recipe === id);
    const ratio = same ? (same.ratio ?? 1) + (part.ratio ?? 1) : part.ratio;
    if (!ratioOk(ratio) || (!same && dishes.length >= WEEK_DISHES_MAX)) {
      if (!ratioOk(ratio)) ratios++;
      words.push(unlinked(part.text));
      continue;
    }
    if (same) {
      if (ratio === 1) delete same.ratio;
      else same.ratio = ratio;
    } else {
      dishes.push({ recipe: id, ...(ratio !== undefined ? { ratio } : {}) });
    }
    const rest = dishRest(part.text, part.ratio);
    if (rest) words.push(rest);
  }
  const said = words.filter(Boolean).join(' + ');
  const kind = kindOf(text);
  return {
    dishes,
    ...(said ? { words: said } : {}),
    ...(kind ? { kind } : {}),
    unresolved,
    ratios,
  };
}

/**
 * A change to one slot, as a merge of `slots.<key>`: the fields to set,
 * and the fields to take off. Or why not.
 */
export type SlotChange =
  | { set: Partial<WeekSlotValue>; remove: (keyof WeekSlotValue)[]; changed: boolean }
  | { refused: 'already' | 'missing' | 'full' | 'too-long' | 'empty' | 'ratio' };

const sameDishes = (a: readonly PlanDish[], b: readonly PlanDish[]) =>
  a.length === b.length &&
  a.every((d, i) => d.recipe === b[i].recipe && (d.ratio ?? 1) === (b[i].ratio ?? 1));

/**
 * The slot replaced (plan_meal's `slot`, Plan it, Delivery, Out, Clear):
 * its dishes, words and kind as given, what is not given taken off. A
 * change unticks it, as `setSlot` did (a new dinner is not made yet);
 * the same again changes nothing. Its notes stay, being someone's words.
 * Dishes are written only when given or taken off what was read (review
 * of #400, 2026-12-06): a slot read as empty never gets `dishes: []`,
 * which would wipe another device's; an empty slot cleared changes
 * nothing.
 */
export function replaceSlot(
  prev: Pick<PlanSlot, 'dishes' | 'words' | 'kind' | 'made'> | undefined,
  next: { dishes: PlanDish[]; words?: string; kind?: SlotKind },
): SlotChange {
  const words = next.words?.replace(/\s+/g, ' ').trim() || undefined;
  if (words && words.length > WEEK_WORDS_MAX) return { refused: 'too-long' };
  if (next.dishes.length > WEEK_DISHES_MAX) return { refused: 'full' };
  if (!next.dishes.every((d) => ratioOk(d.ratio))) return { refused: 'ratio' };
  const had = prev?.dishes ?? [];
  const same =
    sameDishes(had, next.dishes) &&
    (prev?.words ?? undefined) === words &&
    (prev?.kind ?? undefined) === (next.kind ?? undefined);
  if (same) return { set: {}, remove: [], changed: false };
  const remove: (keyof WeekSlotValue)[] = [];
  if (!words && prev?.words !== undefined) remove.push('words');
  if (!next.kind && prev?.kind !== undefined) remove.push('kind');
  if (prev?.made) remove.push('made');
  return {
    set: {
      ...(next.dishes.length || had.length ? { dishes: next.dishes.map((d) => ({ ...d })) } : {}),
      ...(words ? { words } : {}),
      ...(next.kind ? { kind: next.kind } : {}),
    },
    remove,
    changed: true,
  };
}

/**
 * One dish more in a slot (#389, plan_meal's `add`, the week's Add):
 * after what it holds, which stays; a recipe already there is refused,
 * never added twice nor its ratio changed. An empty slot becomes a
 * recipe slot; its made box stays as it was.
 */
export function addDishTo(
  prev: Pick<PlanSlot, 'dishes' | 'words' | 'kind'> | undefined,
  dish: PlanDish,
): SlotChange {
  const dishes = prev?.dishes ?? [];
  if (dishes.some((d) => d.recipe === dish.recipe)) return { refused: 'already' };
  if (dishes.length >= WEEK_DISHES_MAX) return { refused: 'full' };
  if (!ratioOk(dish.ratio)) return { refused: 'ratio' };
  const kind = prev?.kind ?? 'recipe';
  return {
    set: {
      dishes: [...dishes.map((d) => ({ ...d })), { ...dish }],
      ...(prev?.kind ? {} : { kind }),
    },
    remove: [],
    changed: true,
  };
}

/**
 * One dish out of a slot (#389, plan_meal's `remove`, the week's
 * Remove): the rest stays, words included; the last dish out of a slot
 * with no words leaves it planning nothing. Its made box and notes stay.
 */
export function removeDishFrom(
  prev: Pick<PlanSlot, 'dishes' | 'words' | 'kind'> | undefined,
  recipe: string,
): SlotChange {
  const dishes = prev?.dishes ?? [];
  if (!dishes.some((d) => d.recipe === recipe)) return { refused: 'missing' };
  const left = dishes.filter((d) => d.recipe !== recipe).map((d) => ({ ...d }));
  const remove: (keyof WeekSlotValue)[] =
    !left.length && !prev?.words && prev?.kind !== undefined ? ['kind'] : [];
  return { set: { dishes: left }, remove, changed: true };
}

/** Made, or not: one box per slot, every dish made (#389). */
export function markMade(prev: Pick<PlanSlot, 'made'> | undefined, made: boolean): SlotChange {
  if (!!prev?.made === made) return { set: {}, remove: [], changed: false };
  return made
    ? { set: { made: true }, remove: [], changed: true }
    : { set: {}, remove: ['made'], changed: true };
}

/** A note under a slot (How did it go, log_meal): after those there, as one line. */
export function addNoteTo(prev: Pick<PlanSlot, 'notes'> | undefined, text: string): SlotChange {
  const note = text.replace(/\s+/g, ' ').trim();
  if (!note) return { refused: 'empty' };
  if (note.length > WEEK_TEXT_MAX) return { refused: 'too-long' };
  const notes = prev?.notes ?? [];
  if (notes.length >= WEEK_NOTES_MAX) return { refused: 'full' };
  return { set: { notes: [...notes, note] }, remove: [], changed: true };
}

/**
 * A slot change as a merge of the week's record: `slots.<key>` with the
 * fields set, and the dotted paths taken off. Only the fields changed
 * are written, so another device's change to another field of the slot
 * stays; a slot the record does not hold yet is made of them alone,
 * never with `dishes: []` (review of #400, 2026-12-06). `dishes` and
 * `notes` are whole arrays in it: within one of them the last write
 * wins (DESIGN.md, The week as a record). Undefined when nothing
 * changes.
 */
export function slotMerge(
  key: string,
  prev: Pick<PlanSlot, 'stored'> | undefined,
  change: SlotChange,
): { slot: Record<string, unknown>; remove: string[] } | undefined {
  if ('refused' in change || !change.changed) return undefined;
  const remove = prev?.stored ? change.remove.map((f) => `slots.${key}.${f}`) : [];
  if (!Object.keys(change.set).length && !remove.length) return undefined;
  return { slot: { ...change.set }, remove };
}

/** When each recipe was made, by its note's id, from the weeks' made slots: dates oldest first. */
export function weekMadeHistory(
  weeks: readonly { start: string; slots?: Readonly<Record<string, unknown>> }[],
): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const w of weeks) {
    if (!isIsoDate(w.start)) continue;
    for (const s of weekSlots(w.start, w.slots, [])) {
      if (!s.made) continue;
      for (const d of s.dishes) out.set(d.recipe, [...(out.get(d.recipe) ?? []), s.date]);
    }
  }
  for (const [k, dates] of out) out.set(k, [...new Set(dates)].sort());
  return out;
}

/** A recipe as the week's list reads it: its id, text, pins and title. */
export type TitledRecipe = ListRecipe & { title: string };

/**
 * The dishes a moved week shops for (design 5.4 step 1): each dish of
 * each slot not made whose recipe `recipeOf` finds by id, with its own
 * ratio, keyed as `weekDishes` keys them (`dishKeyOf`), so an act's
 * `for` holds across the move. A dish whose recipe is not found, will
 * not open or is in Trash adds its slot ("Mon dinner") to `missed`.
 */
export function recordWeekDishes(
  slots: readonly PlanSlot[],
  recipeOf: (id: string) => TitledRecipe | undefined,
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
        label: `${recipe.title} (${when})`,
        recipe: { id: recipe.id, body: recipe.body, ...(recipe.pins ? { pins: recipe.pins } : {}) },
        ...(d.ratio !== undefined ? { ratio: d.ratio } : {}),
      });
    }
  }
  return out;
}

/**
 * A week written out as a plan note's text (the back-out, as Write On
 * hand out as a note is): its heading, then a line per slot that plans
 * something, in day then meal order, made boxes ticked, each note
 * indented under its slot. Made ahead reads `prep`. A copy, Eric's own.
 */
export function weekOutBody(
  start: string,
  slots: readonly PlanSlot[],
  titleOf: (id: string) => string | undefined,
): string {
  const lines = [`## Week of ${shortDate(start)}`, ''];
  for (const s of slots) {
    if (slotEmpty(s)) continue;
    const text = slotText(s, titleOf);
    lines.push(`- [${s.made ? 'x' : ' '}] ${s.day} ${s.meal}:${text ? ` ${text}` : ''}`);
    for (const n of s.notes) lines.push(`  - ${n}`);
  }
  return lines.join('\n') + '\n';
}

/** What the plan's move found in the old plans: counts only, never a name. */
export interface PlanMoveCounts {
  /** Plan notes from last week on, carried whole. */
  weeks: number;
  /** Their slots that plan something. */
  slots: number;
  /** Dishes found as recipes, carried by id. */
  dishes: number;
  /** Links that name no recipe, kept as the slot's words. */
  words: number;
  /**
   * Dishes whose ratio a slot cannot hold (more than 100), kept as the
   * slot's words, as written (review of #400, 2026-12-06).
   */
  ratios: number;
  /** Notes under slots carried. */
  notes: number;
  /**
   * Slots whose words are longer than a slot holds (WEEK_WORDS_MAX):
   * carried cut short, ending "…", whole only in the old note (review of
   * #400).
   */
  wordsCut: number;
  /** Notes under a slot longer than a note holds: only in the old note. */
  notesLong: number;
  /** Notes under a slot past the third: only in the old note. */
  notesPast: number;
  /**
   * Lines of a carried plan note that are neither a slot nor a note
   * under one (a heading of his, a remark): only in the old note.
   */
  lines: number;
  /** Plan notes of earlier weeks, carried as what was made. */
  earlier: number;
  /** Made dishes of earlier weeks carried, for made history. */
  made: number;
  /** Made dishes of earlier weeks whose recipe is not found: not carried. */
  madeDropped: number;
}

/** No plans yet. */
export const noPlanCounts = (): PlanMoveCounts => ({
  weeks: 0,
  slots: 0,
  dishes: 0,
  words: 0,
  ratios: 0,
  notes: 0,
  wordsCut: 0,
  notesLong: 0,
  notesPast: 0,
  lines: 0,
  earlier: 0,
  made: 0,
  madeDropped: 0,
});

/** A slot the move writes, plain (sealed by the writer). */
export type MovedSlot = WeekSlotValue;

/**
 * One old plan note as its week's slots (#392 stage 4b, 2026-12-06;
 * design 7.3): each line read by the plan note's grammar
 * (`planSlots`, `readSlotText`), dishes by recipe id, and everything
 * else of the slot's line (a link that names no recipe, the words after
 * a dish, a ratio a slot cannot hold, other words) kept as its `words`;
 * its kind, made box and notes. Nothing of a slot's line is dropped
 * uncounted (review of #400, 2026-12-06): words longer than a slot
 * holds are carried cut short, ending "…", so the slot never reads as
 * nothing planned (`wordsCut`); a note too long (`notesLong`) or past
 * the third (`notesPast`) stays only in the old note; and the note's
 * other lines, neither a slot nor a note under one, its own heading and
 * blank lines aside, are counted (`lines`). `madeOnly` (an earlier week,
 * decision 6): only made slots, only their dishes found as recipes, so
 * "Made 4 times", Made lately and suggestions keep their history;
 * nothing else of the week is carried. The note itself is never changed.
 */
export function planWeekMove(
  body: string,
  start: string,
  recipeIdOf: (name: string) => string | undefined,
  opts: { madeOnly?: boolean } = {},
): { slots: Record<string, MovedSlot>; counts: PlanMoveCounts } {
  const counts = noPlanCounts();
  const slots: Record<string, MovedSlot> = {};
  const read = planSlots(body, start);
  if (!opts.madeOnly) counts.lines = otherLines(body, start, read);
  for (const s of read) {
    const key = slotKeyOf(s.day, s.meal);
    const said = readSlotText(s.text, recipeIdOf);
    if (opts.madeOnly) {
      if (!s.made) continue;
      counts.madeDropped += said.unresolved.length;
      if (!said.dishes.length) continue;
      slots[key] = { dishes: said.dishes, made: true };
      counts.made += said.dishes.length;
      continue;
    }
    if (!s.text.trim() && !s.made && !s.notes.length) continue;
    let words = said.words;
    if (words && words.length > WEEK_WORDS_MAX) {
      words = cutShort(words, WEEK_WORDS_MAX);
      counts.wordsCut++;
    }
    const notes: string[] = [];
    for (const n of s.notes) {
      const line = n.replace(/\s+/g, ' ').trim();
      if (!line) continue;
      if (line.length > WEEK_TEXT_MAX) counts.notesLong++;
      else if (notes.length >= WEEK_NOTES_MAX) counts.notesPast++;
      else notes.push(line);
    }
    slots[key] = {
      dishes: said.dishes,
      ...(words ? { words } : {}),
      ...(said.kind ? { kind: said.kind } : {}),
      ...(s.made ? { made: true } : {}),
      ...(notes.length ? { notes } : {}),
    };
    counts.slots++;
    counts.dishes += said.dishes.length;
    counts.words += said.unresolved.length;
    counts.ratios += said.ratios;
    counts.notes += notes.length;
  }
  return { slots, counts };
}

/**
 * Words cut short to at most `max` UTF-16 units, ending "…" (review of
 * #400, 2026-12-06): cut between characters, never inside a surrogate
 * pair (an emoji, a rarer letter) nor between a letter and the marks on
 * it. Whole when they fit.
 */
export function cutShort(words: string, max: number): string {
  if (words.length <= max) return words;
  let end = max - 1;
  const low = (i: number) => {
    const c = words.charCodeAt(i);
    return c >= 0xdc00 && c <= 0xdfff;
  };
  while (end > 0 && (low(end) || /^\p{M}/u.test(words.slice(end)))) end--;
  return `${words.slice(0, end).trimEnd()}…`;
}

/**
 * The lines of a plan note that are neither a slot nor a note under one
 * (review of #400): not blank, and not the heading the plan wrote
 * (`## Week of Oct 19`).
 */
function otherLines(body: string, start: string, slots: readonly Slot[]): number {
  const taken = new Set<number>();
  for (const s of slots) {
    taken.add(s.line);
    s.notes.forEach((_, i) => taken.add(s.line + 1 + i));
  }
  const heading = `## Week of ${shortDate(start)}`;
  return body
    .split('\n')
    .filter((line, i) => !taken.has(i) && line.trim() && line.trim() !== heading).length;
}

/** "1 note", "2 notes". */
const counted = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * What the plan's move keeps only in the old notes, or keeps in another
 * form, said plainly and never naming a recipe or his words (review of
 * #400, 2026-12-06): for the dry run, the run's words and the activity's
 * summary alike. Empty when it carries everything as it is.
 */
export function planLeftWords(c: PlanMoveCounts): string[] {
  return [
    ...(c.wordsCut
      ? [
          `the words of ${counted(c.wordsCut, 'meal')}, longer than a meal holds, ` +
            'carried cut short, whole in the old note',
        ]
      : []),
    ...(c.ratios ? [`${counted(c.ratios, 'recipe')} at more than x100, carried as words`] : []),
    ...(c.notesLong
      ? [`${counted(c.notesLong, 'note')} under a meal too long to carry, left in the old note`]
      : []),
    ...(c.notesPast
      ? [`${counted(c.notesPast, 'note')} past a meal’s third, left in the old note`]
      : []),
    ...(c.lines
      ? [
          `${counted(c.lines, 'other line')}, neither a meal nor a note under one, ` +
            'left in the old notes',
        ]
      : []),
  ];
}

/** Counts added into `into`. */
export function addPlanCounts(into: PlanMoveCounts, more: PlanMoveCounts): void {
  for (const k of Object.keys(into) as (keyof PlanMoveCounts)[]) into[k] += more[k];
}

/** A recipe's name to its note's id, among recipes only, by its normalized name. */
export function recipeIdOfNames(
  names: ReadonlyMap<string, string>,
  isRecipe: (id: string) => boolean,
): (name: string) => string | undefined {
  return (name) => {
    const id = names.get(normalizeName(name));
    return id !== undefined && isRecipe(id) ? id : undefined;
  };
}

/** A dish's ratio from the words given with it ("(half recipe)"), as the plan note read it. */
export const dishRatio = (words: string) => ratioOf(words);
