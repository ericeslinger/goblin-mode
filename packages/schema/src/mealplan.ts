// The meal plan (#129, Eric 2026-10-18; epic #125, Kitchen module): one
// note of kind `mealplan` per week, its id derived from the week's first
// day so a phone offline makes the same note Claude would. One line per
// meal slot, a box that means made:
//
//   - [ ] Mon dinner: [[Shakshuka]] (half recipe)
//   - [ ] Tue dinner: delivery, Thai
//     - the dandan noodles were really good
//   - [ ] Sun dinner: [[Chili, Texan-ish]] + [[Cornbread]] (half recipe)
//
// Since 2026-12-05 (#389) a slot holds several recipes, its dishes:
// parts joined by " + ", each part that starts with a link a dish with
// its own ratio (`slotParts`).
//
// The text is the source of truth; these helpers read and write its
// lines, the way the shopping list reads its checkboxes.
import { z } from 'zod';
import { normalizeName } from './concepts';

export const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] as const;
export type Weekday = (typeof WEEKDAYS)[number];
export const MEALS = ['breakfast', 'lunch', 'dinner'] as const;
export type Meal = (typeof MEALS)[number];

/**
 * Kitchen's configuration, in `settings/modules` (kitchen.config), with
 * today's ask as the default: a week from Monday, dinners only, and the
 * weekly fish on Thursday. The period is always a week for now.
 */
export const KitchenConfig = z.object({
  weekStart: z.enum(WEEKDAYS).catch('Mon').default('Mon'),
  meals: z.array(z.enum(MEALS)).min(1).catch(['dinner']).default(['dinner']),
  /** Which dinner starts as "Fish of the week" in a new plan, or none. */
  fishDay: z.enum(['Thu', 'Fri', 'none']).catch('Thu').default('Thu'),
  /** The grocery list the plan feeds (#130): the living Shopping list's id. */
  groceryList: z.string().optional().catch(undefined),
  /** Where each item was last filed on the list, by item (#130). */
  sections: z.record(z.string(), z.string()).catch({}).default({}),
  /**
   * The lines each planned dinner put on the grocery list (#207), exactly
   * as written: unplanning takes off only these, so a line Eric wrote
   * himself never goes. By dish since 2026-12-05 (#389,
   * "2026-10-19/Sun/dinner#cornbread", `dishKey`); a key with no `#`,
   * by slot (`slotKey`) as before, is the slot's first dish's.
   */
  wrote: z.record(z.string(), z.array(z.string())).catch({}).default({}),
});
export type KitchenConfig = z.infer<typeof KitchenConfig>;

/** Kitchen's configuration from whatever is stored, defaults filling gaps. */
export function kitchenConfig(raw: unknown): KitchenConfig {
  const parsed = KitchenConfig.safeParse(raw && typeof raw === 'object' ? raw : {});
  return parsed.success ? parsed.data : KitchenConfig.parse({});
}

/** The placeholder recipe a new plan's fish dinner links to, and its id. */
export const FISH_NAME = 'Fish of the week';
export const FISH_ID = 'recipe-fish-of-the-week';
/** The placeholder's text: what it is for, in its Notes. */
export const FISH_BODY =
  '## Ingredients\n\n## Method\n\n## Notes\n\n' +
  'The weekly fish. When you know what it is, put its recipe on the plan in place of this.\n';

/** A plan's id, from its first day: meals-2026-10-19. */
export function planId(start: string): string {
  return `meals-${start}`;
}

const ISO = /^\d{4}-\d{2}-\d{2}$/;

/** Whether a string is a calendar date, YYYY-MM-DD. */
export function isIsoDate(value: string): boolean {
  if (!ISO.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

/** A local date as YYYY-MM-DD (the device's own calendar day). */
export function localDate(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** `iso` moved by `days`, as a calendar date (no time zone in it). */
export function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** The weekday of a calendar date. */
export function weekdayOf(iso: string): Weekday {
  // getUTCDay: Sunday 0; WEEKDAYS starts on Monday.
  return WEEKDAYS[(new Date(`${iso}T00:00:00Z`).getUTCDay() + 6) % 7];
}

/** The first day of the week holding `iso`, weeks starting on `weekStart`. */
export function periodStartFor(iso: string, weekStart: Weekday = 'Mon'): string {
  const back = (WEEKDAYS.indexOf(weekdayOf(iso)) - WEEKDAYS.indexOf(weekStart) + 7) % 7;
  return addDays(iso, -back);
}

/**
 * The first day of the plan to open for `iso`: an existing plan's whose
 * week holds it, so changing the week's first day never makes a second
 * plan over the same days (review on #137); else the configured week's.
 */
export function planStartFor(iso: string, weekStart: Weekday, existing: readonly string[]): string {
  const holding = existing
    .filter((start) => isIsoDate(start) && start <= iso && iso < addDays(start, 7))
    .sort();
  return holding[holding.length - 1] ?? periodStartFor(iso, weekStart);
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "Oct 19", for a calendar date. */
export function shortDate(iso: string): string {
  const [, m, d] = iso.split('-').map(Number);
  return `${MONTHS[m - 1]} ${d}`;
}

/** A plan's name: "Meals, week of Oct 19". */
export function planTitle(start: string): string {
  return `Meals, week of ${shortDate(start)}`;
}

/** A new plan's text: a line per day and meal, the fish on its day. */
export function planBody(start: string, config: KitchenConfig): string {
  const lines = [`## Week of ${shortDate(start)}`, ''];
  for (let i = 0; i < 7; i++) {
    const day = weekdayOf(addDays(start, i));
    for (const meal of MEALS) {
      if (!config.meals.includes(meal)) continue;
      const fish = meal === 'dinner' && day === config.fishDay;
      lines.push(`- [ ] ${day} ${meal}:${fish ? ` [[${FISH_NAME}]]` : ''}`);
    }
  }
  return lines.join('\n') + '\n';
}

/** One meal slot on a plan, as read from its line. */
export interface Slot {
  /** Which line of the body (0-based). */
  line: number;
  day: Weekday;
  /** Its calendar date. */
  date: string;
  meal: Meal;
  /** Its box is ticked: the meal was made (or eaten). */
  made: boolean;
  /** What follows the colon, as written. */
  text: string;
  /** By how the text starts: a link first is `recipe`. */
  kind: 'recipe' | 'delivery' | 'out' | 'empty' | 'other';
  /**
   * The recipe the text starts with, a `[[link]]`: the first dish, set
   * only when the text starts with it (so `leftovers + [[Cornbread]]`
   * has none here, but Cornbread in `dishes`).
   */
  recipe?: string;
  /**
   * The first part's ratio ("half recipe" 0.5, "x2" 2): for a `recipe`
   * slot, the first dish's own (2026-12-05, #389), never one written
   * after a " + " or inside a link's name.
   */
  ratio?: number;
  /**
   * Every recipe the slot plans, in order (2026-12-05, #389): each part
   * that starts with a link, with its own ratio. Empty when none.
   */
  dishes: Dish[];
  /** The lines under it, indented: how it went, what the delivery was. */
  notes: string[];
}

/** One recipe planned in a slot (#389), as its link names it, and its own ratio. */
export interface Dish {
  recipe: string;
  ratio?: number;
}

/**
 * One part of a slot's text, between " + " (#389): a dish when it
 * starts with a `[[link]]` (`recipe` set), else words such as
 * leftovers. `ratio` is read from the part's own words, links' names
 * left out.
 */
export interface SlotPart {
  /** The part as written. */
  text: string;
  recipe?: string;
  ratio?: number;
}

const SLOT = new RegExp(
  String.raw`^\s*[-*+]\s+\[([ xX])\]\s+(${WEEKDAYS.join('|')})\s+(${MEALS.join('|')})\s*:\s*(.*?)\s*$`,
  'i',
);
const NOTE_LINE = /^\s{2,}[-*+]\s+(.*\S)\s*$/;
const WORD_RATIOS: Record<string, number> = { quarter: 0.25, half: 0.5, double: 2, triple: 3 };

/** A ratio called out on a slot's line, if any. */
export function ratioOf(text: string): number | undefined {
  const word = /\b(quarter|half|double|triple)\b/i.exec(text)?.[1];
  if (word) return WORD_RATIOS[word.toLowerCase()];
  const times = /(?:^|\s|\()(?:x\s*(\d+(?:\.\d+)?)|(\d+(?:\.\d+)?)\s*x)(?=$|\s|\))/i.exec(text);
  const n = Number(times?.[1] ?? times?.[2]);
  if (times && n > 0) return n;
  const frac = /\b(\d+)\/(\d+)\s+recipe\b/i.exec(text);
  if (frac && Number(frac[2]) > 0) return Number(frac[1]) / Number(frac[2]);
  return undefined;
}

const canonical = <T extends string>(all: readonly T[], word: string): T =>
  all.find((x) => x.toLowerCase() === word.toLowerCase())!;

/** A `[[link]]` at the start of a text: its name, then any `|label`. */
const LEADING_LINK = /^\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/;
/** Every `[[link]]` in a text. */
const ANY_LINK = /\[\[[^\]]*\]\]/g;
/**
 * What joins a slot's parts (#389): a plus with space before it. Since
 * 2026-12-05 (review of #390) a run of pluses, spaced or not, is one
 * joiner, and the space after it may be missing, so "[[A]] + + [[B]]",
 * "[[A]] ++ [[B]]" and "[[A]] +[[B]]" are two dishes, where B was
 * silently no dish. A plus with no space before it is a word's
 * ("[[Dal]]+[[Rice]]", "C++").
 * Never a comma, which recipe names hold ("Chili, Texan-ish") and
 * "delivery, Thai" has always meant one meal.
 */
const JOIN = /\s+\+(?:\s*\+)*\s*/g;

/** A ratio in words, links' names left out ("[[Half-moon pies]]" is no half). */
const ratioIn = (words: string) => ratioOf(words.replace(ANY_LINK, ' '));

/**
 * A slot's text, after its colon, in its parts (#389): split at each
 * " + " outside a `[[link]]`. A part that starts with a link is a
 * dish, its ratio read from its own words after the link; any other
 * part is words, kept as written.
 */
export function slotParts(text: string): SlotPart[] {
  return partSpans(text).map(({ from: _, to: __, ...part }) => part);
}

/** A part and where it is in the slot's text, `from` to `to`, trimmed. */
interface PartSpan extends SlotPart {
  from: number;
  to: number;
}

function partSpans(text: string): PartSpan[] {
  const links = [...text.matchAll(ANY_LINK)].map((m) => [m.index, m.index + m[0].length]);
  const inLink = (at: number) => links.some(([from, to]) => at > from && at < to);
  const parts: PartSpan[] = [];
  let from = 0;
  const take = (to: number) => {
    const raw = text.slice(from, to);
    const part = raw.trim();
    if (!part) return;
    const at = from + raw.length - raw.trimStart().length;
    const link = LEADING_LINK.exec(part);
    const ratio = ratioIn(link ? part.slice(link[0].length) : part);
    parts.push({
      text: part,
      ...(link ? { recipe: link[1].trim() } : {}),
      ...(ratio !== undefined ? { ratio } : {}),
      from: at,
      to: at + part.length,
    });
  };
  for (const m of text.matchAll(JOIN)) {
    if (inLink(m.index)) continue;
    take(m.index);
    from = m.index + m[0].length;
  }
  take(text.length);
  return parts;
}

/**
 * The recipes a slot's text plans, in order (#389). The same recipe
 * twice is one dish, at the ratios added ("[[Dal]] + [[Dal]]" is Dal
 * twice over), named as it first was.
 */
export function slotDishes(text: string): Dish[] {
  const out: Dish[] = [];
  for (const part of slotParts(text)) {
    if (!part.recipe) continue;
    const same = out.find((d) => normalizeName(d.recipe) === normalizeName(part.recipe!));
    if (!same) {
      out.push({ recipe: part.recipe, ...(part.ratio !== undefined ? { ratio: part.ratio } : {}) });
      continue;
    }
    const ratio = (same.ratio ?? 1) + (part.ratio ?? 1);
    if (ratio === 1) delete same.ratio;
    else same.ratio = ratio;
  }
  return out;
}

/** A plan's slots, in order, each with its date from the plan's start. */
export function planSlots(body: string, start: string): Slot[] {
  const lines = body.split('\n');
  const out: Slot[] = [];
  const days = new Map(
    Array.from({ length: 7 }, (_, i) => [weekdayOf(addDays(start, i)), addDays(start, i)]),
  );
  for (let i = 0; i < lines.length; i++) {
    const m = SLOT.exec(lines[i]);
    if (m) {
      const day = canonical(WEEKDAYS, m[2]);
      const text = m[4];
      const link = LEADING_LINK.exec(text);
      const kind = !text
        ? 'empty'
        : link
          ? 'recipe'
          : /^deliver(y|ed)\b/i.test(text)
            ? 'delivery'
            : /^out\b/i.test(text)
              ? 'out'
              : 'other';
      const slot: Slot = {
        line: i,
        day,
        date: days.get(day)!,
        meal: canonical(MEALS, m[3]),
        made: m[1] !== ' ',
        text,
        kind,
        dishes: slotDishes(text),
        notes: [],
      };
      if (link) slot.recipe = link[1].trim();
      // The first dish's own ratio (#389); else the first part's words'.
      const ratio = slot.recipe ? slot.dishes[0]?.ratio : slotParts(text)[0]?.ratio;
      if (ratio !== undefined && kind !== 'empty') slot.ratio = ratio;
      out.push(slot);
      continue;
    }
    const note = NOTE_LINE.exec(lines[i]);
    const last = out[out.length - 1];
    if (note && last && last.line + 1 + last.notes.length === i) last.notes.push(note[1]);
  }
  return out;
}

const sameSlot = (s: Slot, day: Weekday, meal: Meal) => s.day === day && s.meal === meal;

/**
 * The plan with one slot's text replaced. A change unticks it (a new
 * dinner is not made yet); its notes stay, being someone's words. A
 * slot the plan lacks is added at the end.
 */
export function setSlot(
  body: string,
  start: string,
  day: Weekday,
  meal: Meal,
  text: string,
): string {
  const value = text.trim();
  const slot = planSlots(body, start).find((s) => sameSlot(s, day, meal));
  const line = (made: boolean) =>
    `- [${made ? 'x' : ' '}] ${day} ${meal}:${value ? ` ${value}` : ''}`;
  const lines = body.split('\n');
  if (!slot) {
    const end = lines.length && lines[lines.length - 1] === '' ? lines.length - 1 : lines.length;
    lines.splice(end, 0, line(false));
    return lines.join('\n');
  }
  lines[slot.line] = line(slot.made && slot.text === value);
  return lines.join('\n');
}

/** The plan with one slot ticked made, or unticked. */
export function setMade(
  body: string,
  start: string,
  day: Weekday,
  meal: Meal,
  made: boolean,
): string {
  const slot = planSlots(body, start).find((s) => sameSlot(s, day, meal));
  if (!slot) return body;
  const lines = body.split('\n');
  lines[slot.line] = lines[slot.line].replace(/\[[ xX]\]/, made ? '[x]' : '[ ]');
  return lines.join('\n');
}

/** The plan with a note under a slot: how it went, what the delivery was. */
export function addSlotNote(
  body: string,
  start: string,
  day: Weekday,
  meal: Meal,
  text: string,
): string {
  const slot = planSlots(body, start).find((s) => sameSlot(s, day, meal));
  const note = text.trim().replace(/\s*\n\s*/g, ' ');
  if (!slot || !note) return body;
  const lines = body.split('\n');
  lines.splice(slot.line + 1 + slot.notes.length, 0, `  - ${note}`);
  return lines.join('\n');
}

/**
 * What adding or removing one dish did (#389, 2026-12-05): the plan's
 * new text, or why nothing changed. `not-a-dish`: what was given is not
 * one part starting with a `[[link]]`. `already`: the slot has that
 * recipe. `missing`: the slot has no such dish. `no-slot`: the plan has
 * no line for the day and meal.
 */
export type DishChange =
  { body: string } | { refused: 'not-a-dish' | 'already' | 'missing' | 'no-slot' };

/** A slot's line, its prefix up to the colon, then its text and what is around it. */
const SLOT_LINE = new RegExp(
  String.raw`^(\s*[-*+]\s+\[[ xX]\]\s+(?:${WEEKDAYS.join('|')})\s+(?:${MEALS.join('|')})\s*:)(\s*)(.*?)(\s*)$`,
  'i',
);

/**
 * A slot's line with only its text after the colon changed: the bullet,
 * box, day and meal as typed, the space around the text and a CRLF
 * line's return kept. No text leaves the colon last.
 */
function withText(line: string, text: string): string {
  const cr = line.endsWith('\r') ? '\r' : '';
  const [, head, lead, old, trail] = SLOT_LINE.exec(cr ? line.slice(0, -1) : line)!;
  if (!text) return head + cr;
  return old ? `${head}${lead}${text}${trail}${cr}` : `${head} ${text}${cr}`;
}

/** A recipe's name as given (#389): brackets and a `|label` are not part of it. */
export function dishName(name: string): string {
  const m = /^\s*\[\[([^\]|]*)(?:\|[^\]]*)?\]\]\s*$/.exec(name);
  return (m ? m[1] : name).trim();
}

/**
 * The plan with one dish added to a slot (#389, 2026-12-05): `dish` is
 * one part, a `[[link]]` with any words after it ("[[Cornbread]] (half
 * recipe)"), put after what the slot holds with " + " (with a space
 * only, after a " +" left dangling at its end), or as the whole text of
 * an empty slot. Only that line changes, and in it only the text after
 * the colon: what was there stays as written, ratios, labels and words
 * included, and so do its box and the notes under it. A slot the plan
 * lacks is added, as `setSlot` adds one. A recipe already in the slot
 * is refused, never added twice nor its ratio changed: the parser would
 * read it as the same dish twice over.
 */
export function addDish(
  body: string,
  start: string,
  day: Weekday,
  meal: Meal,
  dish: string,
): DishChange {
  const value = dish.trim().replace(/\s*\n\s*/g, ' ');
  const parts = slotParts(value);
  const recipe = parts.length === 1 ? parts[0].recipe : undefined;
  if (!recipe) return { refused: 'not-a-dish' };
  const slot = planSlots(body, start).find((s) => sameSlot(s, day, meal));
  if (!slot) return { body: setSlot(body, start, day, meal, value) };
  if (slot.dishes.some((d) => normalizeName(d.recipe) === normalizeName(recipe))) {
    return { refused: 'already' };
  }
  const joined = !slot.text
    ? value
    : `${slot.text}${/\s\+(?:\s*\+)*$/.test(slot.text) ? ' ' : ' + '}${value}`;
  const lines = body.split('\n');
  lines[slot.line] = withText(lines[slot.line], joined);
  return { body: lines.join('\n') };
}

/**
 * The plan with one dish taken out of a slot (#389, 2026-12-05): every
 * part that starts with a link to `recipe` (by name, any case;
 * brackets and a label optional), with the " + " before it, or after it
 * for the first part. The other parts and their joiners stay as
 * written, words such as leftovers included, so "leftovers +
 * [[Cornbread]]" leaves "leftovers". Taking out the last part leaves
 * the slot empty. Only that line's text changes: its box (made or not)
 * and the notes under it stay.
 */
export function removeDish(
  body: string,
  start: string,
  day: Weekday,
  meal: Meal,
  recipe: string,
): DishChange {
  const name = normalizeName(dishName(recipe));
  const slot = planSlots(body, start).find((s) => sameSlot(s, day, meal));
  if (!slot) return { refused: 'no-slot' };
  const spans = partSpans(slot.text);
  const gone = (p: PartSpan) => !!p.recipe && normalizeName(p.recipe) === name;
  if (!name || !spans.some(gone)) return { refused: 'missing' };
  let text = '';
  for (const [i, p] of spans.entries()) {
    if (gone(p)) continue;
    // The joiner before a part is its own, as typed.
    if (text) text += slot.text.slice(spans[i - 1].to, p.from);
    text += p.text;
  }
  const lines = body.split('\n');
  lines[slot.line] = withText(lines[slot.line], text);
  return { body: lines.join('\n') };
}

/**
 * When each recipe was made, from every plan's ticked slots: recipe name
 * (normalized) to its dates, oldest first. A slot's every dish counts
 * (#389): its one box says the meal was made.
 */
export function madeHistory(
  plans: readonly { body: string; periodStart?: string }[],
): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const plan of plans) {
    if (!plan.periodStart || !isIsoDate(plan.periodStart)) continue;
    for (const s of planSlots(plan.body, plan.periodStart)) {
      if (!s.made) continue;
      for (const dish of s.dishes) {
        const key = normalizeName(dish.recipe);
        out.set(key, [...(out.get(key) ?? []), s.date]);
      }
    }
  }
  // Plans that overlap (the week's first day changed in between) count
  // a day once.
  for (const [key, dates] of out) out.set(key, [...new Set(dates)].sort());
  return out;
}

/** "Made 4 times, last Oct 2", or nothing for a recipe never made. */
export function madeLine(dates: readonly string[] | undefined): string {
  if (!dates?.length) return '';
  const times = dates.length === 1 ? 'once' : `${dates.length} times`;
  return `Made ${times}, last ${shortDate(dates[dates.length - 1])}`;
}
