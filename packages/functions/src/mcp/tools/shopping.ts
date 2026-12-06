// The computed grocery list's tools (#392 stage 4a, 2026-12-06; DESIGN.md,
// Kitchen, The computed list). Once Eric's list has moved (the list's
// move mark, written by migrateKitchen's list part), the week's
// list is worked out from the plan's dishes not made, their recipes and
// the ingredients (schema `weekNeeds`), and only his acts on it are
// stored, in the week's record (KitchenWeekDef): bought, not
// needed, wanted although on hand, his own items. get_shopping_list
// reads it; update_shopping_list acts on it as the Shopping screen does.
// Before the move both refuse, naming the list note, which the note
// tools read and tick as before.
import {
  KITCHEN_SETTINGS_ID,
  KitchenMoveDef,
  KitchenSettingsDef,
  KitchenWeekDef,
  LIST_MOVED,
  type ListEntryValue,
  type NeedRow,
  type RecipeMetaValue,
  RecipeMetaDef,
  type RecordData,
  type Slot,
  TO_SORT,
  type WeekList,
  boughtStock,
  defaultSectionOrder,
  doneShoppingOf,
  ingredientId,
  isIsoDate,
  kitchenConfig as configOf,
  matchKey,
  normalizeName,
  ownItemRefusal,
  ownKey,
  paths,
  planStartFor,
  planSlots,
  recipeItemKey,
  rowAct,
  shoppingWeek,
  weekDishes,
  type PlanSlot,
  type WeekDish,
  recordWeekDishes,
  weekSlots,
  weekNeeds,
} from '@mossgoblin/schema';
import { Timestamp, type Transaction } from 'firebase-admin/firestore';
import { ToolError } from '../tool-error';
import type { NoteSnap } from '../note-text';
import type { ToolsContext } from './context';
import { planMoved } from './week';
import type { RecordBatchWrite } from '../records';
import { type Ingredients, ingredientsOf, pantryMoved, stockRecordWrites } from './ingredient';
import { inTrash, webLabel } from './shared';

/** The tool names, for activity entries. */
export const GET_SHOPPING_LIST = 'get_shopping_list';
export const UPDATE_SHOPPING_LIST = 'update_shopping_list';

/** An entry of the week's list as read, his item's words opened. */
type Entry = Partial<ListEntryValue> & { text?: string; section?: string };

/**
 * Whether this gardener's grocery list is computed (in `tx`, if given):
 * the mark the list's move writes (#392 stage 4a, 2026-12-06).
 */
export async function listMoved(ctx: ToolsContext, tx?: Transaction): Promise<boolean> {
  return (await ctx.records(KitchenMoveDef).get(LIST_MOVED, tx)) !== undefined;
}

/** The pins stored on a recipe's meta, if they read. */
function pinsOf(meta: unknown): RecipeMetaValue | undefined {
  const raw =
    meta && typeof meta === 'object' ? (meta as Record<string, unknown>)['recipe'] : undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const parsed = RecipeMetaDef.schema.safeParse(raw);
  return parsed.success ? (parsed.data as RecipeMetaValue) : undefined;
}

/** The weeks planned, by first day, with their slots. */
type Plans =
  | { moved: false; weeks: { start: string; slots: Slot[] }[] }
  | { moved: true; weeks: { start: string; slots: PlanSlot[] }[] };

/**
 * The weeks planned: the weeks' records once the plan has moved (#392
 * stage 4b, 2026-12-06), every slot each holds; before, every meal plan
 * note not in Trash.
 */
async function plans(ctx: ToolsContext): Promise<Plans> {
  if (await planMoved(ctx)) {
    const records = await ctx.records(KitchenWeekDef).query({});
    return {
      moved: true,
      weeks: records.flatMap((r) => {
        const v = r.value as { start?: string; slots?: Record<string, unknown> } | undefined;
        if (!v?.start || !isIsoDate(v.start)) return [];
        return [{ start: v.start, slots: weekSlots(v.start, v.slots, []) }];
      }),
    };
  }
  return { moved: false, weeks: await planNotes(ctx) };
}

/** Every meal plan note not in Trash, by first day, with its slots. */
async function planNotes(ctx: ToolsContext): Promise<{ start: string; slots: Slot[] }[]> {
  const docs = await ctx.queryNotes(ctx.notes().where('kind', '==', 'mealplan'));
  return docs.flatMap((d) => {
    const known = d.known();
    const start = known?.['periodStart'];
    if (!known || inTrash(known) || known['archived'] === true) return [];
    if (typeof start !== 'string' || !isIsoDate(start)) return [];
    return [{ start, slots: planSlots(String(known['body'] ?? ''), start) }];
  });
}

/**
 * The week a list is for: the week holding `date` when given, else the
 * one the Shopping screen shops for, the latest planned from this week
 * on (`shoppingWeek`).
 */
export async function listWeek(ctx: ToolsContext, date?: string): Promise<string> {
  const config = configOf((await ctx.db.doc(paths.modules(ctx.uid)).get()).get('kitchen.config'));
  const all = (await plans(ctx)).weeks;
  if (date !== undefined) {
    if (!isIsoDate(date)) throw new ToolError('date must be a calendar date, YYYY-MM-DD');
    return planStartFor(
      date,
      config.weekStart,
      all.map((p) => p.start),
    );
  }
  return shoppingWeek(ctx.now(), config.weekStart, all);
}

/** A week's list, computed, with what it was computed from. */
export interface ComputedWeek {
  start: string;
  list: WeekList;
  entries: Record<string, Entry>;
  ings: Ingredients;
  /** The list again over other entries. */
  over: (entries: Record<string, Entry>) => WeekList;
  /**
   * The slots of dishes whose recipe could not be read (not found, will
   * not open, in Trash), "Mon dinner", never a name (review of #399).
   */
  missed: string[];
  /**
   * The fromWeb label for rows that hold an imported recipe's words
   * (review of #399, 2026-12-06): `webLabel` of each such recipe, as
   * get_note gives it; empty when none does.
   */
  fromWeb: (rows: readonly NeedRow[]) => { fromWeb?: string };
}

/** The week starting `start`'s list, worked out as the app works it out. */
export async function computeWeek(
  ctx: ToolsContext,
  start: string,
  ings?: Ingredients,
): Promise<ComputedWeek> {
  const ingredients = ings ?? (await ingredientsOf(ctx));
  const keyed = await ctx.codec
    .keyed('shopping', (key) => ({
      idOf: (name: string) => ingredientId(key, name),
      pinKey: (text: string) => recipeItemKey(key, text),
    }))
    .catch(() => {
      throw new ToolError('your data key is not available here yet; try again in a minute');
    });
  const all = await plans(ctx);
  const missed: string[] = [];
  const { dishes, web } = all.moved
    ? await recordDishes(
        ctx,
        all.weeks.find((p) => p.start === start),
        missed,
      )
    : await noteDishes(
        ctx,
        all.weeks.find((p) => p.start === start),
        missed,
      );
  const dishWeb = new Map(
    dishes.flatMap((d) => (web.has(d.recipe.id) ? [[d.key, web.get(d.recipe.id)!]] : [])),
  );
  const fromWeb = (rows: readonly NeedRow[]) => {
    const labels = new Set(
      rows.flatMap((r) => r.dishKeys.flatMap((k) => (dishWeb.has(k) ? [dishWeb.get(k)!] : []))),
    );
    return labels.size ? { fromWeb: [...labels].join(' ') } : {};
  };
  const week = await ctx.records(KitchenWeekDef).get(start);
  const entries = ((week?.value as { list?: Record<string, Entry> } | undefined)?.list ??
    {}) as Record<string, Entry>;
  const settings = await ctx.records(KitchenSettingsDef).get(KITCHEN_SETTINGS_ID);
  const config = configOf((await ctx.db.doc(paths.modules(ctx.uid)).get()).get('kitchen.config'));
  const order =
    (settings?.value as { sectionOrder?: string[] } | undefined)?.sectionOrder ??
    defaultSectionOrder(config.sections, ingredients.list);
  const over = (e: Record<string, Entry>) =>
    weekNeeds({
      dishes,
      ingredients: ingredients.list,
      list: e,
      sectionOrder: order,
      idOf: keyed.idOf,
      pinKey: keyed.pinKey,
    });
  return { start, list: over(entries), entries, ings: ingredients, over, missed, fromWeb };
}

/** A recipe note as the list reads it, or undefined when it cannot be read. */
function listRecipeOf(
  doc: NoteSnap | undefined,
):
  | { recipe: { id: string; body: string; pins?: RecipeMetaValue; title: string }; web?: string }
  | undefined {
  const known = doc?.exists && !doc.locked ? doc.known() : undefined;
  if (!known || known['kind'] !== 'recipe' || inTrash(known)) return undefined;
  const pins = pinsOf(known['meta']);
  return {
    recipe: {
      id: doc!.id,
      title: String(known['title'] ?? ''),
      body: String(known['body'] ?? ''),
      ...(pins ? { pins } : {}),
    },
    ...(webLabel(known).fromWeb ? { web: webLabel(known).fromWeb } : {}),
  };
}

/** A week's record's dishes (#392 stage 4b), by recipe id: a renamed recipe stays. */
async function recordDishes(
  ctx: ToolsContext,
  plan: { slots: PlanSlot[] } | undefined,
  missed: string[],
): Promise<{ dishes: WeekDish[]; web: Map<string, string> }> {
  const ids = [...new Set((plan?.slots ?? []).flatMap((s) => s.dishes.map((d) => d.recipe)))];
  const read = new Map<string, ReturnType<typeof listRecipeOf>>();
  for (const id of ids) read.set(id, listRecipeOf(await ctx.readNote(id)));
  const web = new Map<string, string>();
  for (const [id, r] of read) if (r?.web) web.set(id, r.web);
  const dishes = recordWeekDishes(plan?.slots ?? [], (id) => read.get(id)?.recipe, missed);
  return { dishes, web };
}

/** A plan note's dishes, by name, as before the plan moved. */
async function noteDishes(
  ctx: ToolsContext,
  plan: { slots: Slot[] } | undefined,
  missed: string[],
): Promise<{ dishes: WeekDish[]; web: Map<string, string> }> {
  const names = await ctx.names();
  const recipes = new Map<string, { id: string; body: string; pins?: RecipeMetaValue } | null>();
  /** An imported recipe's label, by its id. */
  const web = new Map<string, string>();
  for (const s of plan?.slots ?? []) {
    for (const d of s.dishes) {
      const name = normalizeName(d.recipe);
      if (recipes.has(name)) continue;
      const id = names.get(name);
      const doc = id === undefined ? undefined : await ctx.readNote(id);
      const known = doc?.exists && !doc.locked ? doc.known() : undefined;
      if (!known || known['kind'] !== 'recipe' || inTrash(known)) {
        recipes.set(name, null);
        continue;
      }
      const pins = pinsOf(known['meta']);
      const label = webLabel(known).fromWeb;
      if (label) web.set(doc!.id, label);
      recipes.set(name, {
        id: doc!.id,
        body: String(known['body'] ?? ''),
        ...(pins ? { pins } : {}),
      });
    }
  }
  const dishes = weekDishes(
    plan?.slots ?? [],
    (name) => recipes.get(normalizeName(name)) ?? undefined,
    missed,
  );
  return { dishes, web };
}

/** Refuses unless Kitchen is on and the list has moved; names the list note to use before. */
async function mustBeMoved(ctx: ToolsContext, doing: string): Promise<void> {
  await ctx.requireModule('kitchen', doing);
  if (!(await listMoved(ctx))) {
    throw new ToolError(
      "Eric's grocery list is still a note: find it with list_templates or get_context, read " +
        'it with get_note and tick it with check_item, as before',
    );
  }
}

/** A row as the tools give it. */
function rowView(r: NeedRow) {
  return {
    key: r.key,
    words: r.words,
    ...(r.measure ? { measure: r.measure } : {}),
    section: r.section,
    kind: r.kind,
    state: r.state,
    ...(r.wanted ? { wanted: true } : {}),
    ...(r.ingredient ? { ingredient: r.ingredient } : {}),
    ...(r.item ? { item: r.item } : {}),
    dishes: r.dishes,
    ...(r.lines.length ? { lines: r.lines } : {}),
    ...(r.reopened?.length ? { reopened: r.reopened } : {}),
    ...(r.more ? { more: true } : {}),
    ...(r.notWeekly ? { notWeekly: true } : {}),
  };
}

/** The computed week as the tools answer it. */
function weekView(w: ComputedWeek) {
  return {
    periodStart: w.start,
    sections: w.list.sections.map((s) => ({ name: s.name, rows: s.rows.map(rowView) })),
    enough: w.list.enough.map(rowView),
    toBuy: w.list.rows.filter((r) => r.state === 'open').length,
    toSort: w.list.rows.filter((r) => r.section === TO_SORT).length,
    // Dishes whose recipe could not be read: the list is short of them.
    ...(w.missed.length ? { unreadDishes: { count: w.missed.length, slots: w.missed } } : {}),
    ...w.fromWeb([...w.list.rows, ...w.list.enough]),
  };
}

/**
 * get_shopping_list: the week's computed list, by section in Eric's
 * order, To sort last; each row with its words, measure, state, the
 * dishes that want it and its key; and Check you have enough.
 */
export async function getShoppingList(ctx: ToolsContext, args: { date?: string } = {}) {
  await mustBeMoved(ctx, 'reading the grocery list');
  const start = await listWeek(ctx, args.date);
  return weekView(await computeWeek(ctx, start));
}

/** What update_shopping_list takes: rows named by key, words or an ingredient's name. */
export interface UpdateShoppingArgs {
  date?: string;
  add?: { text: string; section?: string }[];
  tick?: string[];
  untick?: string[];
  skip?: string[];
  need?: string[];
  want?: string[];
  done?: boolean;
}

/** The row `name` names: its key, its words, its item, or a name of its ingredient. */
function findRow(w: ComputedWeek, name: string, rows: readonly NeedRow[]): NeedRow {
  const n = name.trim();
  const key = matchKey(n);
  const hit =
    rows.find((r) => r.key === n) ??
    rows.find((r) => r.words.toLowerCase() === n.toLowerCase()) ??
    rows.find((r) => r.item !== undefined && matchKey(r.item) === key) ??
    rows.find((r) => {
      const ing = r.ingredient ? w.ings.list.find((i) => i.id === r.ingredient) : undefined;
      return !!ing?.names.some((x) => matchKey(x) === key);
    });
  if (!hit) throw new ToolError(`no row "${n}" on the week's list`);
  return hit;
}

/**
 * update_shopping_list: acts on the week's list as the Shopping screen
 * does, in one write: `add` his own items (words and an optional
 * section, kept as given), `tick` rows bought, `untick` them, `skip`
 * rows not needed this week, `need` them again, `want` a row of Check
 * you have enough (on the list although on hand), and `done`, Done
 * shopping: what is bought goes on hand and leaves the list with his
 * done items. Never changes a recipe, the plan or a note.
 */
export async function updateShoppingList(ctx: ToolsContext, args: UpdateShoppingArgs) {
  await mustBeMoved(ctx, 'changing the grocery list');
  const start = await listWeek(ctx, args.date);
  const w = await computeWeek(ctx, start);
  const all = [...w.list.rows, ...w.list.enough];
  const now = Timestamp.fromMillis(ctx.now());
  const list: RecordData = {};
  const remove: string[] = [];
  const said: string[] = [];
  const act = (
    names: readonly string[] | undefined,
    how: 'bought' | 'open' | 'skipped' | 'wanted',
    verb: string,
  ) => {
    if (!names?.length) return;
    for (const name of names) {
      const row = findRow(w, name, all);
      const entry = rowAct(row, how);
      const path = `list.${row.key}`;
      if (!entry) {
        remove.push(path);
        continue;
      }
      list[row.key] = { ...entry, at: now };
      for (const f of ['state', 'for', 'got', 'done'] as const) {
        if (!(f in entry) && w.entries[row.key]?.[f] !== undefined) remove.push(`${path}.${f}`);
      }
    }
    said.push(`${verb} ${names.length}`);
  };
  act(args.tick, 'bought', 'ticked');
  act(args.untick, 'open', 'unticked');
  act(args.skip, 'skipped', 'skipped');
  act(args.need, 'open', 'needed again');
  act(args.want, 'wanted', 'put on the list');
  for (const item of args.add ?? []) {
    const refused = ownItemRefusal(item.text, item.section);
    if (refused) throw new ToolError(refused);
    const text = item.text.replace(/\s+/g, ' ').trim();
    const section = item.section?.replace(/\s+/g, ' ').trim();
    list[ownKey()] = { text, ...(section ? { section } : {}), at: now };
  }
  if (args.add?.length) said.push(`added ${args.add.length}`);
  let bought: { text: string; section: string }[] = [];
  if (args.done) {
    // Done shopping over the list as these acts leave it.
    const projected = projectedDone(w, list, remove);
    bought = projected.bought;
    for (const k of projected.clear) {
      delete list[k];
      remove.push(`list.${k}`);
    }
    said.push(`done shopping, ${bought.length} bought`);
  }
  if (!Object.keys(list).length && !remove.length && !bought.length) {
    return { ...weekView(w), changed: false };
  }
  // The list's acts and what Done shopping puts on hand, in one batch,
  // all or none (review of #399, 2026-12-06): a failure never leaves
  // the list cleared and nothing on hand.
  const writes: RecordBatchWrite[] = [];
  // A removal alone needs a record to take it from.
  const stored = Object.keys(list).length > 0 || !!(await ctx.records(KitchenWeekDef).get(start));
  if (stored && (Object.keys(list).length || remove.length)) {
    writes.push({
      def: KitchenWeekDef,
      id: start,
      set: { start, list, updatedAt: now },
      remove: [...new Set(remove)],
      create: true,
    });
  }
  let onHand: string[] = [];
  if (bought.length && (await pantryMoved(ctx))) {
    const keyed = await ctx.codec.keyed(
      'shopping',
      (key) => (name: string) => ingredientId(key, name),
    );
    const plan = boughtStock(bought, w.ings.list, keyed);
    writes.push(...stockRecordWrites(ctx, plan.writes, now));
    onHand = plan.added;
    said.push(`${bought.length} on hand`);
  }
  if (writes.length) {
    await ctx.recordsBatch(writes, {
      tool: UPDATE_SHOPPING_LIST,
      summary: `Grocery list for the week of ${start}: ${said.join(', ')}`,
    });
  }
  return {
    ...weekView(await computeWeek(ctx, start)),
    changed: true,
    ...(args.done ? { onHand } : {}),
  };
}

/** Done shopping over the week as `list` and `remove` would leave it. */
function projectedDone(
  w: ComputedWeek,
  list: RecordData,
  remove: readonly string[],
): { bought: { text: string; section: string }[]; clear: string[] } {
  const entries: Record<string, Entry> = { ...w.entries };
  for (const path of remove) {
    const [, key, field] = path.split('.');
    if (!entries[key]) continue;
    if (field) {
      const { [field as keyof Entry]: _gone, ...rest } = entries[key];
      entries[key] = rest;
    } else delete entries[key];
  }
  for (const [k, v] of Object.entries(list)) entries[k] = { ...entries[k], ...(v as Entry) };
  return doneShoppingOf(w.over(entries), w.ings.list);
}
