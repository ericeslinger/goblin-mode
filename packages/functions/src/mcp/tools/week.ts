// The meal plan's tools once the plan has moved (#392 stage 4b,
// 2026-12-06; DESIGN.md, Kitchen, The week as a record). With the plan's
// mark (PLAN_MOVED), written by migrateKitchen's plan part, a week's
// slots are on its `KitchenWeek` record, dishes by recipe id;
// get_meal_plan, plan_meal and log_meal read and write them here, their
// contracts kept: exactly one of `slot`, `add` or `remove` (and since
// this change `made`), `replaced`, `dishes` with `recipeId`, log_meal's
// `recipe`. Before the mark, tools/kitchen.ts works on the plan note as
// it did. A slot is one merged key (`slots.Mon-dinner`), so a tool and
// the phone offline merge slot by slot. No activity summary names a
// recipe: titles are sealed text.
import {
  KitchenMoveDef,
  KitchenWeekDef,
  PLAN_MOVED,
  SLOT_MEALS,
  WEEK_TEXT_MAX,
  WEEK_WORDS_MAX,
  type PlanSlot,
  type SlotChange,
  type SlotMeal,
  addDishTo,
  addNoteTo,
  addRecipeNote,
  dishName,
  isIsoDate,
  markMade,
  normalizeName,
  ratioOk,
  readSlotText,
  recipeIdOfNames,
  removeDishFrom,
  replaceSlot,
  shortDate,
  slotKeyOf,
  slotMerge,
  slotParts,
  slotText,
  weekdayOf,
  weekMadeHistory,
  weekSlots,
} from '@mossgoblin/schema';
import { Timestamp, type Transaction } from 'firebase-admin/firestore';
import { ToolError } from '../tool-error';
import type { ToolsContext } from './context';
import { type Data, inTrash, webLabel } from './shared';

/**
 * Whether this gardener's plan is on the weeks' records (in `tx`, if
 * given): the mark the plan's move writes.
 */
export async function planMoved(ctx: ToolsContext, tx?: Transaction): Promise<boolean> {
  return (await ctx.records(KitchenMoveDef).get(PLAN_MOVED, tx)) !== undefined;
}

/** The recipes, by id, opened, and a recipe's name to its id. */
export interface RecipeBook {
  byId: Map<string, Data>;
  idOf: (name: string) => string | undefined;
  titleOf: (id: string) => string | undefined;
}

/** Every recipe not in Trash, and how a name finds one. */
export async function recipeBook(ctx: ToolsContext): Promise<RecipeBook> {
  const docs = await ctx.queryNotes(ctx.notes().where('kind', '==', 'recipe'));
  const byId = new Map<string, Data>();
  for (const d of docs) {
    const known = d.exists ? d.known() : undefined;
    if (!known || inTrash(known)) continue;
    byId.set(d.id, { ...known, ...(d.locked ? { locked: true } : {}) });
  }
  const names = await ctx.names();
  const titleOf = (id: string) => {
    const t = byId.get(id)?.['title'];
    return typeof t === 'string' && t ? t : undefined;
  };
  return { byId, idOf: recipeIdOfNames(names, (id) => byId.has(id)), titleOf };
}

/** A week's record's slots, as read (opened), and whether it is there. */
export async function weekRecord(
  ctx: ToolsContext,
  start: string,
): Promise<{ exists: boolean; slots?: Record<string, unknown> }> {
  const read = await ctx.records(KitchenWeekDef).get(start);
  const slots = (read?.value as { slots?: Record<string, unknown> } | undefined)?.slots;
  return { exists: !!read, ...(slots ? { slots } : {}) };
}

/** Every week's slots, for made history: by recipe id, dates oldest first. */
export async function madeFromWeeks(ctx: ToolsContext): Promise<Map<string, string[]>> {
  const weeks = await ctx.records(KitchenWeekDef).query({});
  return weekMadeHistory(
    weeks.flatMap((w) => {
      const v = w.value as { start?: string; slots?: Record<string, unknown> } | undefined;
      return v?.start && isIsoDate(v.start) ? [{ start: v.start, slots: v.slots }] : [];
    }),
  );
}

/** A slot as the tools give it, in get_meal_plan's shape of #129 and #389. */
function slotView(s: PlanSlot, book: RecipeBook) {
  const dishes = s.dishes.map((d) => ({
    recipe: book.titleOf(d.recipe) ?? null,
    recipeId: book.byId.has(d.recipe) ? d.recipe : null,
    ...(d.ratio !== undefined ? { ratio: d.ratio } : {}),
  }));
  const text = slotText(s, book.titleOf);
  const first = s.kind === 'recipe' ? dishes[0] : undefined;
  return {
    day: s.day,
    date: s.date,
    meal: s.meal,
    made: s.made,
    text,
    kind: s.kind ?? (text ? 'other' : 'empty'),
    ...(first
      ? {
          recipe: first.recipe,
          recipeId: first.recipeId,
          ...(first.ratio !== undefined ? { ratio: first.ratio } : {}),
        }
      : {}),
    dishes,
    notes: s.notes,
  };
}

/**
 * The fromWeb label of the slots' recipes imported from a page: their
 * titles are a page's words (2026-10-18), so the result says so.
 */
function webOf(slots: readonly PlanSlot[], book: RecipeBook): { fromWeb?: string } {
  const labels = new Set(
    slots.flatMap((s) =>
      s.dishes.flatMap((d) => {
        const known = book.byId.get(d.recipe);
        const label = known ? webLabel(known).fromWeb : undefined;
        return label ? [label] : [];
      }),
    ),
  );
  return labels.size ? { fromWeb: [...labels].join(' ') } : {};
}

/**
 * get_meal_plan once moved: the week's slots in day then meal order,
 * each meal of Kitchen's settings on every day and every slot planned
 * (breakfast, lunch, made ahead), each with its dishes by `recipeId`.
 * `id` is null: the week is a record, by its first day.
 */
export async function getMealPlanMoved(
  ctx: ToolsContext,
  start: string,
  meals: readonly SlotMeal[],
) {
  const [book, week] = await Promise.all([recipeBook(ctx), weekRecord(ctx, start)]);
  const slots = weekSlots(start, week.slots, meals);
  return {
    id: null,
    periodStart: start,
    exists: week.exists && !!week.slots,
    slots: slots.map((s) => slotView(s, book)),
    ...webOf(slots, book),
  };
}

/** "Chili and Cornbread", or "no recipe". */
function dishesSaid(slot: PlanSlot | undefined, book: RecipeBook): string {
  const names = (slot?.dishes ?? []).map((d) => book.titleOf(d.recipe) ?? 'a recipe not found');
  if (!names.length) return 'no recipe';
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0];
}

/** Why a ratio is refused: a slot holds one more than none, at most 100 (review of #400). */
const RATIO_REFUSED =
  'a recipe’s ratio is more than none and at most 100 (x100), the same recipe twice too';

/** The slot's meal, checked: any of the week's (breakfast, lunch, dinner, prep). */
export function slotMeal(meal: string | undefined): SlotMeal {
  const m = meal ?? 'dinner';
  if (!(SLOT_MEALS as readonly string[]).includes(m)) {
    throw new ToolError(`meal must be one of ${SLOT_MEALS.join(', ')}`);
  }
  return m as SlotMeal;
}

/** What plan_meal takes once moved. */
export interface PlanMealMovedArgs {
  date: string;
  meal?: string;
  slot?: string;
  add?: string;
  remove?: string;
  made?: boolean;
}

/**
 * plan_meal once moved: one of `slot` (the whole slot, replacing it,
 * in the plan grammar; every [[link]] must name a recipe), `add` (one
 * recipe added, refused if there), `remove` (one taken out, by name)
 * or `made` (the slot's one box: every dish made, what they used marked
 * out on hand). One merge of the slot's key. Says what the slot holds
 * after, and with `slot`, what it replaced.
 */
export async function planMealMoved<R, G>(
  ctx: ToolsContext,
  args: PlanMealMovedArgs,
  start: string,
  grocery: {
    rows: (start: string) => Promise<R>;
    change: (before: R, after: R, start: string) => G;
    useUp: (ids: string[]) => Promise<string[]>;
  },
) {
  const meal = slotMeal(args.meal);
  const day = weekdayOf(args.date);
  const key = slotKeyOf(day, meal);
  const when = `${day} ${meal} (${shortDate(args.date)})`;
  const book = await recipeBook(ctx);
  const week = await weekRecord(ctx, start);
  const prev = weekSlots(start, week.slots, []).find((s) => s.key === key);
  const oneLine = (value: string) => value.trim().replace(/\s*\n\s*/g, ' ');
  const mustBe = (name: string) => {
    const id = book.idOf(name);
    if (id === undefined) {
      throw new ToolError(`no recipe named ${name}; make it with create_recipe or import_recipe`);
    }
    return id;
  };
  let change: SlotChange;
  let summary: string;
  if (args.slot !== undefined) {
    const read = readSlotText(oneLine(args.slot), book.idOf);
    // Every dish, not only the first (#389): a misspelt side is refused.
    if (read.unresolved.length) mustBe(read.unresolved[0]);
    // A ratio a slot cannot hold is refused, never kept as words here
    // (review of #400, 2026-12-06): Claude can say it again.
    if (read.ratios) throw new ToolError(RATIO_REFUSED);
    if (!prev?.stored && !read.dishes.length && !read.words) {
      change = { set: {}, remove: [], changed: false };
    } else {
      change = replaceSlot(prev, read);
    }
    summary = read.dishes.length || read.words ? `Planned ${when}` : `Cleared ${when}`;
  } else if (args.add !== undefined) {
    const value = oneLine(args.add);
    const dish = !value || value.includes('[[') ? value : `[[${value}]]`;
    const parts = slotParts(dish);
    if (parts.length !== 1 || !parts[0].recipe) {
      throw new ToolError(
        'add takes one recipe, as "[[Cornbread]]" or "[[Cornbread]] (half recipe)"; to ' +
          'plan several at once, give the whole slot as slot',
      );
    }
    const id = mustBe(parts[0].recipe);
    // Words after the recipe would be lost here (review of #400): they
    // go in the whole slot.
    if (readSlotText(dish, book.idOf).words && ratioOk(parts[0].ratio)) {
      throw new ToolError(
        'add takes one recipe and its ratio only; to plan words with it, give the whole slot ' +
          'as slot',
      );
    }
    change = addDishTo(prev, { recipe: id, ...(parts[0].ratio ? { ratio: parts[0].ratio } : {}) });
    if ('refused' in change && change.refused === 'already') {
      throw new ToolError(
        `${book.titleOf(id) ?? parts[0].recipe} is in ${when} already; to change its ratio, ` +
          'remove it and add it again',
      );
    }
    summary = `Added a recipe to ${when}`;
  } else if (args.remove !== undefined) {
    const gone = dishName(args.remove);
    if (!gone) throw new ToolError('remove names one recipe the slot holds');
    if (!prev?.stored)
      throw new ToolError(`nothing is planned for ${when}, so no ${gone} to remove`);
    const id =
      prev.dishes.find((d) => normalizeName(book.titleOf(d.recipe) ?? '') === normalizeName(gone))
        ?.recipe ?? book.idOf(gone);
    change = id === undefined ? { refused: 'missing' } : removeDishFrom(prev, id);
    if ('refused' in change) {
      throw new ToolError(`${when} has no ${gone}: it holds ${dishesSaid(prev, book)}`);
    }
    summary = `Took a recipe out of ${when}`;
  } else {
    if (!prev?.stored) throw new ToolError(`nothing is planned for ${when} to mark made`);
    change = markMade(prev, args.made === true);
    summary = args.made ? `Marked ${when} made` : `Marked ${when} not made`;
  }
  if ('refused' in change) {
    throw new ToolError(
      change.refused === 'full'
        ? `${when} holds as many dishes as a slot takes`
        : change.refused === 'too-long'
          ? `the words of a slot are at most ${WEEK_WORDS_MAX} characters`
          : change.refused === 'ratio'
            ? RATIO_REFUSED
            : `${when} could not be changed`,
    );
  }
  const merge = slotMerge(key, prev, change);
  const before = await grocery.rows(start);
  if (merge) {
    await ctx.records(KitchenWeekDef).update(
      start,
      {
        start,
        slots: { [key]: merge.slot },
        updatedAt: Timestamp.fromMillis(ctx.now()),
      },
      { tool: 'plan_meal', summary, remove: merge.remove, create: true },
    );
  }
  const now = weekSlots(start, (await weekRecord(ctx, start)).slots, []).find((s) => s.key === key);
  const rowsAfter = merge ? await grocery.rows(start) : before;
  // A dinner ticked made uses up what is on hand (#131), every dish's.
  const usedUp =
    args.made === true && merge && prev
      ? await grocery.useUp(prev.dishes.map((d) => d.recipe))
      : [];
  const held = (s: PlanSlot | undefined) => (s?.dishes ?? []).map((d) => d.recipe);
  const wiped =
    args.slot !== undefined && !!merge && held(prev).some((d) => !held(now).includes(d));
  return {
    id: null,
    periodStart: start,
    day,
    meal,
    slot: now ? slotText(now, book.titleOf) : '',
    dishes: (now?.dishes ?? []).map((d) => ({
      recipe: book.titleOf(d.recipe) ?? null,
      ...(d.ratio !== undefined ? { ratio: d.ratio } : {}),
      recipeId: book.byId.has(d.recipe) ? d.recipe : null,
    })),
    ...(wiped ? { replaced: slotText(prev!, book.titleOf) } : {}),
    ...(args.made !== undefined ? { made: !!now?.made } : {}),
    changed: !!merge,
    grocery: grocery.change(before, rowsAfter, start),
    ...(usedUp.length ? { usedUp } : {}),
    ...webOf([...(prev ? [prev] : []), ...(now ? [now] : [])], book),
  };
}

/**
 * log_meal once moved: Eric's words on how it went as a note under the
 * slot on its week, and a dated line under each dish's recipe Notes, or
 * only the one `recipe` names, which must be a dish of the slot.
 */
export async function logMealMoved(
  ctx: ToolsContext,
  args: { date: string; meal?: string; note: string; recipe?: string },
  start: string,
) {
  const meal = slotMeal(args.meal);
  const note = args.note.trim();
  if (!note) throw new ToolError('note must have some text');
  const day = weekdayOf(args.date);
  const key = slotKeyOf(day, meal);
  const when = `${day} ${meal} (${shortDate(args.date)})`;
  const book = await recipeBook(ctx);
  const week = await weekRecord(ctx, start);
  const slot = weekSlots(start, week.slots, []).find((s) => s.key === key);
  if (!slot?.stored) throw new ToolError(`no ${meal} on ${args.date} in the plan`);
  let dishes = slot.dishes;
  if (args.recipe !== undefined) {
    const wanted = dishName(args.recipe);
    if (!wanted) throw new ToolError('recipe names one recipe of the slot');
    const dish = slot.dishes.find(
      (d) => normalizeName(book.titleOf(d.recipe) ?? '') === normalizeName(wanted),
    );
    if (!dish) throw new ToolError(`${when} has no ${wanted}: it holds ${dishesSaid(slot, book)}`);
    dishes = [dish];
  }
  const change = addNoteTo(slot, note);
  if ('refused' in change) {
    throw new ToolError(
      change.refused === 'full'
        ? `${when} holds as many notes as a slot takes; add to the recipe's Notes with add_lines`
        : `a note on a slot is at most ${WEEK_TEXT_MAX} characters`,
    );
  }
  const merge = slotMerge(key, slot, change)!;
  await ctx
    .records(KitchenWeekDef)
    .update(
      start,
      { start, slots: { [key]: merge.slot }, updatedAt: Timestamp.fromMillis(ctx.now()) },
      { tool: 'log_meal', summary: `Noted ${when} on the plan`, remove: merge.remove },
    );
  const recipeIds: string[] = [];
  for (const dish of dishes) {
    const id = dish.recipe;
    if (recipeIds.includes(id) || !book.byId.has(id)) continue;
    await ctx.editBody(id, 'log_meal', (body, title) => ({
      body: addRecipeNote(body, `- ${shortDate(args.date)}: ${note}`),
      summary: `Noted how ${title} went`,
    }));
    recipeIds.push(id);
  }
  return { id: null, periodStart: start, day, meal, recipeId: recipeIds[0] ?? null, recipeIds };
}

/**
 * Why a note may not change, when it is an old meal plan note once the
 * plan has moved: nothing reads a plan note then, so a change would be
 * lost. Every plan note, of any week: an earlier week's made boxes are
 * carried as its made history, so a box ticked there later would count
 * nowhere (the rules shut them all alike). Reads the mark in `tx`.
 */
export async function movedPlanRefusal(
  ctx: ToolsContext,
  id: string,
  note: Data,
  tx?: Transaction,
): Promise<string | undefined> {
  if (note['kind'] !== 'mealplan') return undefined;
  if (!(await planMoved(ctx, tx))) return undefined;
  return (
    `${id} is an old meal plan note, kept as it was: the plan is now on Kitchen's weeks and ` +
    'this note is no longer read, so a change here would be lost. Use get_meal_plan to read ' +
    'the week, plan_meal to plan a meal or mark it made, and log_meal to note how it went; ' +
    'archive_note may still archive it'
  );
}
