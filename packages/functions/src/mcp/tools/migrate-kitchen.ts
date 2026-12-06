// Kitchen's move to its new data, the recipes part (#392 stage 2c, Eric,
// 2026-12-05; DESIGN.md, Kitchen, Moving Kitchen to its new data). Not
// an MCP tool: Eric starts it from Settings, through the `migrateKitchen`
// callable (kitchen/callables.ts), which hands this the context of the
// signed-in gardener, so it reaches nothing but his own data. Starting it
// is his act in the app; no tool starts it.
//
// A dry run (the default) reads every recipe and counts, never a name or
// a line. A run does, recipe by recipe, what KitchenMigrationPlanner
// (schema, kitchen-migration.ts) decides: each recipe in a transaction of
// its own, so a stopped run resumes from the recipes not yet done. In it,
// the ingredients made for that recipe through the records seam
// (`ctx.recordsIn`, made only where none is there: ids are derived), and
// its meta through `noteMetaWrite` and `writeNote`, as update_note writes
// pins: its pins as they are, the ties the names make now and no other
// (a stale one removed), and the run's mark. A recipe's body, title and
// source are never in a write. A pin is never overwritten, nor a
// "probably" tied. The run ends with one activity entry, its counts and
// its id, agent `migration` (review of #397, 2026-12-06).
//
// The pantry part (#392 stage 3, 2026-12-06) follows the recipes, once
// every recipe is done or refused, in one transaction of its own: the
// pantry note read, its items planned (`planPantryMove`) against the
// ingredients as read in that transaction, each item's ingredient given
// its `stock`, `amount` and section (made where none has the item),
// the mark (`KitchenMoveDef`) written, and the note archived with
// `meta.pantry.migrated`, its text never in the write. All or none, so
// the app and the tools read the note before it and stock after it,
// never both and never neither. A second run finds the mark and skips.
//
// The list part (#392 stage 4a, 2026-12-06) follows the pantry, once its
// mark is there, in one transaction of its own: the grocery list note
// read, never written, and planned (`planListMove`): a ticked line that
// surely is an ingredient is a bought act on its week's list, an
// unticked line Eric wrote his own item, words as written, and a line
// the plan wrote is left to the computed list; a ★ staple's ingredient
// is marked every week (made when none has its name), and one Kitchen
// cannot tell for sure is his own item this week, said not to be every
// week yet (review of #399, 2026-12-06); all on the week the Shopping
// screen shows, with the list's mark in the same commit. No note is changed, and none
// fenced: the list notes have no kind of their own to fence by (they
// are kind text, made from the Shopping list template), so the app and
// the tools tell by the mark alone.
//
// The plan part (#392 stage 4b, 2026-12-06) follows the list, once its
// mark is there, in one transaction of its own: every meal plan note
// not archived and not in Trash read, never written, and planned
// (`planWeekMove`): a week from the one before this on (a week of
// slack for the server's UTC day, review of #400) becomes its record's
// slots whole, dishes by recipe id, everything else of a slot's line
// kept as its words; an earlier week becomes only its made slots'
// recipes, for made history (decision 6). The weeks, the plan's
// mark, Kitchen's section order (carried from the learned sections when
// the settings record has none) and the deletes of the old
// configuration's `wrote`, `sections` and `groceryList` go in the same
// commit. The rules then fence new meal plan notes and shut the old
// ones (KitchenWeekDef's fence), so nothing is written where nothing
// reads.
import {
  IngredientDef,
  KitchenMigrationPlanner,
  KitchenMove,
  KitchenMoveDef,
  KitchenWeekDef,
  LIST_MOVED,
  type ListMoveCounts,
  type NeedRow,
  noListCounts,
  type MigrationItemCounts,
  Note,
  PANTRY_ID,
  PANTRY_MOVED,
  type PantryMoveCounts,
  PantryMetaDef,
  RECIPE_ITEMS_MAX,
  RecipeMetaDef,
  type RecipeMetaValue,
  type RecordData,
  type StockIngredient,
  addCounts,
  ingredientId,
  kitchenConfig,
  noItems,
  noPantry,
  noteMetaWrite,
  paths,
  planPantryMove,
  planListMove,
  recipeItemKey,
  WEEK_LIST_MAX,
  KITCHEN_SETTINGS_ID,
  KitchenSettingsDef,
  PLAN_MOVED,
  type PlanMoveCounts,
  type MovedSlot,
  addDays,
  addPlanCounts,
  defaultSectionOrder,
  isIsoDate,
  localDate,
  noPlanCounts,
  planStartFor,
  planLeftWords,
  planWeekMove,
  recipeIdOfNames,
} from '@mossgoblin/schema';
import { plainText } from '@mossgoblin/editor/grammar';
import { FieldValue, Timestamp, type Transaction } from 'firebase-admin/firestore';
import { ToolError } from '../tool-error';
import type { ToolsContext } from './context';
import { ingredientsOf, pantryMoved, stockRecordWrites } from './ingredient';
import { groceryList } from './kitchen';
import { computeWeek, listMoved, listWeek } from './shopping';
import { planMoved } from './week';
import { type Data, inTrash, newId, plural, withoutDeletes } from './shared';

/** The tool name the run's activity entry carries. */
export const MIGRATE_TOOL = 'migrate_kitchen';

/** The agent the run writes as. */
export const MIGRATION_AGENT = 'migration';

/**
 * How many recipes a run moves between reads of Kitchen's ingredients
 * (review of #397, 2026-12-06): an ingredient another tab makes or
 * renames meanwhile is seen within this many, at one read of the
 * collection each time.
 */
export const MIGRATE_REFRESH_EVERY = 10;

/** What Eric asked for. */
export interface MigrateArgs {
  /** Write; without it, count only (the dry run). */
  run?: boolean;
  /** Tie again a recipe already done (its pins kept, stale ties removed). */
  force?: boolean;
  /** Whether to stop before the next recipe (the callable's time budget). */
  stop?: () => boolean;
  /** Recipes between reads of the ingredients; MIGRATE_REFRESH_EVERY unless a spec says. */
  refreshEvery?: number;
}

/** What a dry run or a run answers: counts and ids only, never a name or a line. */
export interface MigrateResult {
  dryRun: boolean;
  /** The run's id, which its activity entry and each recipe it did carry. */
  runId?: string;
  /** Recipes found, not in Trash. */
  recipes: number;
  /** Recipes done before (skipped unless forced). */
  done: number;
  /** Recipes this run did (written) or would do. */
  todo: number;
  /** Lines of the recipes it did or would do, by how they resolved. */
  items: MigrationItemCounts;
  /** Ingredients it made or would make. */
  created: number;
  /** Recipes it could not open or read: written nothing, named by id. */
  refused: { count: number; ids: string[] };
  /** Recipes still to do when it stopped for time: press again to go on. */
  left: number;
  /** The pantry part (#392 stage 3): what it did or would do. */
  pantry: PantryMoveResult;
  /** The list part (#392 stage 4a): what it did or would do. */
  list: ListMoveResult;
  /** The plan part (#392 stage 4b): what it did or would do. */
  plan: PlanMoveResult;
}

/**
 * The plan's move, as answered, as the list's is: `moved` before,
 * `todo` (a dry run), `now`, `waiting` (the list has not moved yet, or
 * the run stopped for time), or `refused`, with why, never a name or a
 * slot's words. With no plan notes, a move still writes the mark.
 */
export interface PlanMoveResult {
  state: 'moved' | 'todo' | 'now' | 'waiting' | 'refused';
  counts: PlanMoveCounts;
  refused?: string;
}

/** The most weeks the plan's transaction writes: Firestore takes 500 writes. */
export const PLAN_WEEKS_MAX = 450;

/**
 * The list's move, as answered, as the pantry's is: `moved` before,
 * `todo` (a dry run), `now`, `waiting` (the pantry has not moved yet), or
 * `refused`, with why, never a line. With no list note, a move still
 * writes the mark, so the list is computed from then on.
 */
export interface ListMoveResult {
  state: 'moved' | 'todo' | 'now' | 'waiting' | 'refused';
  /** Whether there is a list note to read (not archived, not in Trash). */
  note: boolean;
  counts: ListMoveCounts;
  refused?: string;
}

/** No lines yet. */
const noList = noListCounts;

/**
 * The pantry's move, as answered: `moved` before (the mark is there),
 * `todo` (a dry run that would move it), `now` (this run moved it),
 * `waiting` (recipes are left to do first, or the run stopped for
 * time), or `refused`, with why, never a name. With no pantry note, a
 * move still writes the mark, so On hand is stock from then on.
 */
export interface PantryMoveResult {
  state: 'moved' | 'todo' | 'now' | 'waiting' | 'refused';
  /** Whether there is a pantry note to move (not in Trash). */
  note: boolean;
  counts: PantryMoveCounts;
  /** Why it was refused: the note or an ingredient, by id; never text. */
  refused?: string;
}

/** The most writes the pantry's transaction makes: Firestore takes 500. */
export const PANTRY_WRITES_MAX = 450;

/** A recipe's meta as stored, if it is a map. */
function storedMeta(meta: unknown): RecordData | undefined {
  const raw =
    meta && typeof meta === 'object' ? (meta as Record<string, unknown>)['recipe'] : undefined;
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as RecordData) : undefined;
}

/**
 * `data` as dotted update paths under `prefix`, a map's entries one by
 * one; an empty map, which noteMetaWrite names only when asked, as itself.
 */
function dotted(data: RecordData, prefix: string): Data {
  const out: Data = {};
  for (const [k, v] of Object.entries(data)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Timestamp)) {
      if (Object.keys(v).length) Object.assign(out, dotted(v as RecordData, `${prefix}${k}.`));
      else out[`${prefix}${k}`] = {};
    } else out[`${prefix}${k}`] = v;
  }
  return out;
}

/** Why a recipe is refused, if it is: it will not open, or does not read as a note or its meta. */
function refusal(known: Data | undefined, locked: boolean): string | undefined {
  if (locked) return 'will not open';
  if (!known || !Note.safeParse(withoutDeletes(known)).success) return 'not a whole note';
  const meta = storedMeta(known['meta']);
  if (meta !== undefined && !RecipeMetaDef.schema.safeParse(meta).success) {
    return 'its meta does not read';
  }
  return undefined;
}

/** Lines tied: by a name Kitchen knew, or to an ingredient made for them. */
const tied = (i: MigrationItemCounts) => i.exact + i.otherName + i.none;

/**
 * The dry run or the run (`args.run`). Refuses without Kitchen or
 * without the key (every recipe is sealed with it).
 */
export async function migrateKitchen(
  ctx: ToolsContext,
  args: MigrateArgs = {},
): Promise<MigrateResult> {
  await ctx.requireModule('kitchen', 'moving Kitchen to its new data');
  const keys = await ctx.codec
    .keyed('migration', (key) => ({
      lineKey: (text: string) => recipeItemKey(key, text),
      ingredientId: (name: string) => ingredientId(key, name),
    }))
    .catch(() => {
      throw new ToolError('your data key is not available here yet; try again in a minute');
    });
  const ings = await ingredientsOf(ctx);
  const settings = await ctx.db.doc(paths.modules(ctx.uid)).get();
  const sections = kitchenConfig(settings.get('kitchen.config')).sections;
  const planner = new KitchenMigrationPlanner(
    ings.list,
    sections,
    keys,
    (item) => plainText(item) || item,
  );

  const notes = await ctx.queryNotes(ctx.notes().where('kind', '==', 'recipe'));
  const recipes = notes
    .filter((n) => n.exists && !inTrash(n.known()))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const runId = args.run ? newId() : undefined;
  const result: MigrateResult = {
    dryRun: !args.run,
    ...(runId ? { runId } : {}),
    recipes: recipes.length,
    done: 0,
    todo: 0,
    items: noItems(),
    created: 0,
    refused: { count: 0, ids: [] },
    left: 0,
    pantry: { state: 'waiting', note: false, counts: noPantry() },
    list: { state: 'waiting', note: false, counts: noList() },
    plan: { state: 'waiting', counts: noPlanCounts() },
  };
  const refuse = (id: string) => {
    result.refused.count++;
    result.refused.ids.push(id);
  };
  /** Whether a recipe as first read would be written: readable, and not done unless forced. */
  const toDo = (snap: (typeof recipes)[number]) => {
    const known = snap.known();
    if (refusal(known, snap.locked)) return false;
    return !(storedMeta(known!['meta']) as RecipeMetaValue | undefined)?.migrated || !!args.force;
  };
  const every = Math.max(1, args.refreshEvery ?? MIGRATE_REFRESH_EVERY);
  let sinceRead = 0;

  try {
    for (const [i, snap] of recipes.entries()) {
      const known = snap.known();
      const why = refusal(known, snap.locked);
      if (why) {
        refuse(snap.id);
        continue;
      }
      const meta = storedMeta(known!['meta']) as RecipeMetaValue | undefined;
      if (meta?.migrated && !args.force) {
        result.done++;
        continue;
      }
      if (args.run && args.stop?.()) {
        // Only those it would still write: not those done or refused.
        result.left = recipes.slice(i).filter(toDo).length;
        break;
      }
      if (!args.run) {
        const plan = planner.plan(String(known!['body'] ?? ''), meta);
        planner.accept(plan);
        result.todo++;
        addCounts(result.items, plan.counts);
        result.created += plan.creates.length;
        continue;
      }
      if (sinceRead >= every) {
        planner.refresh((await ingredientsOf(ctx)).list);
        sinceRead = 0;
      }
      sinceRead++;
      try {
        const did = await migrateRecipe(ctx, snap.id, planner, runId!, args.force === true);
        if (did === 'done') result.done++;
        else {
          result.todo++;
          addCounts(result.items, did.counts);
          result.created += did.created;
        }
      } catch (err) {
        if (!(err instanceof ToolError)) throw err;
        refuse(snap.id);
      }
    }
    // The pantry, once no recipe is left to do (#392 stage 3): so an item
    // meets the ingredients the recipes made.
    if (!result.left && !(args.run && args.stop?.())) {
      result.pantry = args.run
        ? await movePantry(ctx, runId!, keys.ingredientId)
        : await countPantry(ctx, planner, ings.list, keys.ingredientId);
      // The list, once the pantry has moved (#392 stage 4a): Done
      // shopping on the computed list puts on hand into stock. A dry run
      // counts it when the pantry would move too.
      const p = result.pantry.state;
      if (p === 'moved' || p === 'now' || (!args.run && p === 'todo')) {
        result.list = args.run
          ? await moveList(ctx, runId!, keys.ingredientId)
          : await countList(ctx, keys.ingredientId);
      }
      // The plan, once the list has moved (#392 stage 4b): the list is
      // then worked out from the weeks' slots. Not when the run is out
      // of time: a press again goes on.
      const l = result.list.state;
      if (l === 'moved' || l === 'now' || (!args.run && l === 'todo')) {
        result.plan = !args.run
          ? await countPlan(ctx)
          : args.stop?.()
            ? result.plan
            : await movePlan(ctx, runId!);
      }
    }
  } finally {
    // One entry for the run, for what it did, even when it failed after
    // some recipes: each of those carries the run id too.
    if (
      runId &&
      (result.todo ||
        result.pantry.state === 'now' ||
        result.list.state === 'now' ||
        result.plan.state === 'now')
    ) {
      await runEntry(ctx, runId, result);
    }
  }
  return result;
}

/** A pantry item read as an ingredient's name, as the recipes' items are. */
const nameOf = (item: string) => plainText(item) || item;

/** The pantry note's own meta, if it is a map. */
function pantryMeta(meta: unknown): RecordData | undefined {
  const raw =
    meta && typeof meta === 'object' ? (meta as Record<string, unknown>)['pantry'] : undefined;
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as RecordData) : undefined;
}

/** Why the pantry note is refused, if it is; whether it is there to move. */
function pantryRefusal(
  known: Data | undefined,
  locked: boolean,
): { note: boolean; refused?: string } {
  if (!known || inTrash(known)) return { note: false };
  if (locked) return { note: true, refused: `${PANTRY_ID} will not open` };
  if (known['kind'] !== 'pantry' || !Note.safeParse(withoutDeletes(known)).success) {
    return { note: true, refused: `${PANTRY_ID} is not a whole pantry note` };
  }
  const meta = pantryMeta(known['meta']);
  if (meta !== undefined && !PantryMetaDef.schema.safeParse(meta).success) {
    return { note: true, refused: `${PANTRY_ID}'s meta does not read` };
  }
  return { note: true };
}

/**
 * Notes of kind pantry other than the one at id `pantry`, outside Trash
 * (review of #398, 2026-12-06): only that one is moved, as it is the
 * only one any reader ever read; these are counted and left as they are.
 */
async function otherPantryNotes(ctx: ToolsContext): Promise<number> {
  const notes = await ctx.queryNotes(ctx.notes().where('kind', '==', 'pantry'));
  return notes.filter((d) => d.id !== PANTRY_ID && d.get('deletedAt') === undefined).length;
}

/** The first ingredient that does not read here, which refuses the pantry's move. */
function unreadIngredient(reads: readonly { id: string; value?: unknown; locked: unknown[] }[]) {
  const unread = reads.find((r) => !r.value || r.locked.length);
  return unread ? `ingredient ${unread.id} does not read here` : undefined;
}

/**
 * The dry run's pantry: the counts a move would make, writing nothing;
 * refused as the run would refuse it, an unreadable ingredient too
 * (2026-12-06, review of #398: before, the dry run left it out and
 * counted a move the run then refused).
 */
async function countPantry(
  ctx: ToolsContext,
  planner: KitchenMigrationPlanner,
  stored: readonly StockIngredient[],
  idOf: (name: string) => string,
): Promise<PantryMoveResult> {
  if (await pantryMoved(ctx)) return { state: 'moved', note: false, counts: noPantry() };
  const doc = await ctx.readNote(PANTRY_ID);
  const known = doc.exists ? doc.known() : undefined;
  const { note, refused } = pantryRefusal(known, doc.locked);
  if (refused) return { state: 'refused', note, counts: noPantry(), refused };
  const unread = unreadIngredient(await ctx.records(IngredientDef).query({}));
  if (unread) return { state: 'refused', note, counts: noPantry(), refused: unread };
  // The ingredients as they are, and those the recipes' move would make.
  const facts = new Map(stored.map((i) => [i.id, i]));
  const list = planner.ingredients().map((i) => ({ ...facts.get(i.id), ...i }));
  const plan = planPantryMove(note ? String(known!['body'] ?? '') : '', list, idOf, nameOf);
  plan.counts.otherNotes = await otherPantryNotes(ctx);
  return { state: 'todo', note, counts: plan.counts };
}

/**
 * The run's pantry (#392 stage 3), in one transaction: refused, writing
 * nothing, when the note will not open or does not read, an ingredient
 * does not read here (an item might be its name), or the items need more
 * writes than one transaction takes.
 */
async function movePantry(
  ctx: ToolsContext,
  runId: string,
  idOf: (name: string) => string,
): Promise<PantryMoveResult> {
  const others = await otherPantryNotes(ctx);
  return ctx.db.runTransaction(async (tx) => {
    if (await pantryMoved(ctx, tx)) return { state: 'moved', note: false, counts: noPantry() };
    const doc = await ctx.readNote(PANTRY_ID, tx);
    const known = doc.exists ? doc.known() : undefined;
    const { note, refused } = pantryRefusal(known, doc.locked);
    if (refused) return { state: 'refused', note, counts: noPantry(), refused };
    const reads = await ctx.records(IngredientDef).query({}, tx);
    const unread = unreadIngredient(reads);
    if (unread) return { state: 'refused', note, counts: noPantry(), refused: unread };
    const list = reads.map((r) => ({ ...r.value!, id: r.id }));
    const plan = planPantryMove(note ? String(known!['body'] ?? '') : '', list, idOf, nameOf);
    plan.counts.otherNotes = others;
    if (plan.writes.length + 2 > PANTRY_WRITES_MAX) {
      return {
        state: 'refused',
        note,
        counts: plan.counts,
        refused: `${PANTRY_ID} has more items than one move takes (${PANTRY_WRITES_MAX - 2})`,
      };
    }
    const now = Timestamp.fromMillis(ctx.now());
    const moved = KitchenMove.parse({ v: 1, run: runId, movedAt: now, updatedAt: now });
    const made = await ctx.recordsIn(
      tx,
      [
        ...stockRecordWrites(ctx, plan.writes, now),
        { def: KitchenMoveDef, id: PANTRY_MOVED, set: moved, create: true },
      ],
      'Moved what is on hand to Kitchen’s ingredients',
    );
    let update: Data | undefined;
    if (note) {
      let write: ReturnType<typeof noteMetaWrite>;
      try {
        write = noteMetaWrite(PantryMetaDef, pantryMeta(known!['meta']), { migrated: runId });
      } catch (err) {
        return {
          state: 'refused',
          note,
          counts: plan.counts,
          refused: `${PANTRY_ID}: ${err instanceof Error ? err.message : 'its meta would not be whole'}`,
        };
      }
      // Archived, marked, stamped: never the body, the title or the source.
      update = { ...dotted(write.set, ''), archived: true, ...ctx.stamp() };
      const whole = {
        ...known,
        ...ctx.stamp(),
        archived: true,
        meta: { ...(known!['meta'] as Data | undefined), pantry: write.after },
      };
      if (!Note.safeParse(withoutDeletes(whole)).success) {
        return {
          state: 'refused',
          note,
          counts: plan.counts,
          refused: `${PANTRY_ID} would not be a whole note`,
        };
      }
    }
    made.commit();
    if (update) await ctx.writeNote(tx, 'update', ctx.notes().doc(PANTRY_ID), update);
    return { state: 'now', note, counts: plan.counts };
  });
}

/** The grocery list note, its week, and why it is refused, if it is; read, never written. */
async function listNote(ctx: ToolsContext, tx?: Transaction) {
  const settings = await ctx.db.doc(paths.modules(ctx.uid)).get();
  const config = kitchenConfig(settings.get('kitchen.config'));
  const id = await groceryList(ctx, config);
  const doc = id === undefined ? undefined : await ctx.readNote(id, tx);
  const known = doc?.exists ? doc.known() : undefined;
  if (!doc || !known || inTrash(known)) return { config, note: false as const };
  if (doc.locked) return { config, note: true as const, refused: `${doc.id} will not open` };
  const start = known['periodStart'];
  return {
    config,
    note: true as const,
    id: doc.id,
    body: String(known['body'] ?? ''),
    start: typeof start === 'string' ? start : undefined,
  };
}

/**
 * Which dishes of the week want each ingredient, for the bought acts'
 * `for`, and what the week wants of it, for their `got` (review of
 * #399), from the week the Shopping screen will show.
 */
async function wantedFor(ctx: ToolsContext, start: string) {
  const week = await computeWeek(ctx, start);
  const by = new Map<string, NeedRow>();
  for (const r of [...week.list.rows, ...week.list.enough]) {
    if (r.ingredient) by.set(r.ingredient, r);
  }
  return {
    forOf: (id: string) => by.get(id)?.dishKeys ?? [],
    gotOf: (id: string) => by.get(id)?.cover,
  };
}

/** The dry run's list: what a move would keep, counted, writing nothing. */
async function countList(
  ctx: ToolsContext,
  idOf: (name: string) => string,
): Promise<ListMoveResult> {
  if (await listMoved(ctx)) return { state: 'moved', note: false, counts: noList() };
  const found = await listNote(ctx);
  if (found.refused) {
    return { state: 'refused', note: true, counts: noList(), refused: found.refused };
  }
  if (!found.note) return { state: 'todo', note: false, counts: noList() };
  const ings = await ingredientsOf(ctx);
  const plan = planListMove(found.body!, ings.list, found.config.wrote, { idOf, nameOf });
  return { state: 'todo', note: true, counts: plan.counts };
}

/**
 * The run's list (#392 stage 4a), in one transaction, once the pantry
 * has moved: the bought acts and his own items on the week's record,
 * the ★ staples' ingredients marked every week (made when none has the
 * name; review of #399), and the mark. The note is read, never written.
 * The acts go on the week the Shopping screen shows (`listWeek`), not
 * the note's own week, which may be an older one (review of #399).
 */
async function moveList(
  ctx: ToolsContext,
  runId: string,
  idOf: (name: string) => string,
): Promise<ListMoveResult> {
  const first = await listNote(ctx);
  const start = await listWeek(ctx);
  const wanted =
    first.note && !first.refused
      ? await wantedFor(ctx, start)
      : { forOf: () => [], gotOf: () => undefined };
  return ctx.db.runTransaction(async (tx) => {
    if (await listMoved(ctx, tx)) return { state: 'moved', note: false, counts: noList() };
    if (!(await pantryMoved(ctx, tx))) return { state: 'waiting', note: false, counts: noList() };
    const found = await listNote(ctx, tx);
    if (found.refused) {
      return { state: 'refused', note: true, counts: noList(), refused: found.refused };
    }
    const reads = await ctx.records(IngredientDef).query({}, tx);
    const unread = unreadIngredient(reads);
    if (found.note && unread) {
      return { state: 'refused', note: true, counts: noList(), refused: unread };
    }
    const list = reads.map((r) => ({ ...r.value!, id: r.id }));
    const week = start;
    const stored = await ctx.records(KitchenWeekDef).get(week, tx);
    const had = Object.keys((stored?.value as { list?: object } | undefined)?.list ?? {});
    const plan = found.note
      ? planListMove(found.body!, list, found.config.wrote, {
          ...wanted,
          room: WEEK_LIST_MAX - had.length,
          idOf,
          nameOf,
        })
      : { entries: {}, weekly: [], counts: noList() };
    const now = Timestamp.fromMillis(ctx.now());
    // An entry already on the week (another device's act) is left as it is.
    const entries = Object.fromEntries(
      Object.entries(plan.entries)
        .filter(([k]) => !had.includes(k))
        .map(([k, e]) => [k, { ...e, at: now }]),
    );
    const stamp = { updatedAt: now, updatedBy: 'claude', agent: ctx.agent };
    const moved = KitchenMove.parse({ v: 1, run: runId, movedAt: now, updatedAt: now });
    const made = await ctx.recordsIn(
      tx,
      [
        // The staples: every week from now on, as the ★ carried them.
        ...plan.weekly.map((w) => ({
          def: IngredientDef,
          id: w.id,
          set: {
            ...(w.create ? { names: w.create.names, createdAt: now } : {}),
            weekly: true,
            ...stamp,
          },
          ...(w.create ? { create: true } : {}),
        })),
        ...(Object.keys(entries).length
          ? [
              {
                def: KitchenWeekDef,
                id: week,
                set: { start: week, list: entries, updatedAt: now },
                create: true,
              },
            ]
          : []),
        { def: KitchenMoveDef, id: LIST_MOVED, set: moved, create: true },
      ],
      'Made the grocery list worked out from the plan',
    );
    made.commit();
    return { state: 'now', note: found.note, counts: plan.counts };
  });
}

/**
 * The run's one activity entry (review of #397, 2026-12-06): its counts,
 * never a name, the run id in `migration`, agent `migration`, no notes
 * (Put back cannot undo meta, so none is offered).
 */
async function runEntry(ctx: ToolsContext, runId: string, r: MigrateResult): Promise<void> {
  const recipes = r.todo
    ? `Moved ${plural(r.todo, 'recipe')} to Kitchen's new data: tied ` +
      `${plural(tied(r.items), 'ingredient line')}, added ${plural(r.created, 'ingredient')}`
    : '';
  // The pantry's counts, naming no item (#392 stage 3).
  const p = r.pantry.counts;
  const pantry =
    r.pantry.state !== 'now'
      ? ''
      : !r.pantry.note
        ? 'kept what is on hand on ingredients from now on'
        : `moved ${plural(p.items - p.left, 'item')} on hand to ingredients` +
          (p.created ? `, adding ${plural(p.created, 'ingredient')}` : '') +
          (p.left ? `, leaving ${plural(p.left, 'item')} in the old note` : '');
  // The list's counts, naming no line (#392 stage 4a).
  const l = r.list.counts;
  const list =
    r.list.state !== 'now'
      ? ''
      : `made the grocery list worked out from the plan` +
        (l.bought || l.own
          ? `, keeping ${plural(l.bought, 'item')} bought and ${plural(l.own, 'item')} of yours`
          : '') +
        (l.staples ? `, ${plural(l.staples, 'staple')} every week` : '') +
        (l.staplesUnsure ? `, ${plural(l.staplesUnsure, 'staple')} not yet every week` : '');
  // The plan's counts, naming no recipe and no words (#392 stage 4b).
  const c = r.plan.counts;
  const plan =
    r.plan.state !== 'now'
      ? ''
      : !c.weeks && !c.earlier
        ? "kept the plan on Kitchen's weeks from now on"
        : `moved the plan to Kitchen's weeks: ${plural(c.weeks, 'week')} whole, ` +
          `${plural(c.slots, 'slot')}, made history of ${plural(c.earlier, 'earlier week')}` +
          planLeftWords(c)
            .map((w) => `, ${w}`)
            .join('');
  const parts = [recipes, pantry, list, plan].filter(Boolean).join('; ');
  const summary = `${parts[0]!.toUpperCase()}${parts.slice(1)}`;
  await ctx.db.runTransaction(async (tx) => {
    tx.set(...ctx.activity(MIGRATE_TOOL, summary, [], [], { migration: runId }));
  });
}

/**
 * One recipe, in a transaction of its own: read again, planned from its
 * text as it is now, its new ingredients made, and its meta made of its
 * pins and the ties planned (a tie no longer made removed) with the
 * run's mark. 'done' when another run did it meanwhile. Throws a
 * ToolError, writing nothing, when it is refused.
 */
async function migrateRecipe(
  ctx: ToolsContext,
  id: string,
  planner: KitchenMigrationPlanner,
  runId: string,
  force: boolean,
): Promise<'done' | { counts: MigrationItemCounts; created: number }> {
  const ref = ctx.notes().doc(id);
  const out = await ctx.db.runTransaction(async (tx) => {
    const doc = await ctx.readNote(id, tx);
    const known = doc.exists ? doc.known() : undefined;
    if (!known || known['kind'] !== 'recipe' || inTrash(known)) {
      throw new ToolError(`${id} is no longer a recipe`);
    }
    const why = refusal(known, doc.locked);
    if (why) throw new ToolError(`${id} ${why}`);
    const stored = storedMeta(known['meta']);
    const meta = stored as RecipeMetaValue | undefined;
    if (meta?.migrated && !force) return 'done' as const;
    const plan = planner.plan(String(known['body'] ?? ''), meta);
    const kept = Object.keys(meta?.items ?? {}).filter((k) => !plan.stale.includes(k));
    if (new Set([...kept, ...Object.keys(plan.ties)]).size > RECIPE_ITEMS_MAX) {
      throw new ToolError(`${id} has more than ${RECIPE_ITEMS_MAX} ingredient lines`);
    }
    const now = Timestamp.fromMillis(ctx.now());
    // Every read before any write: the ingredients' reads happen here.
    const made = await ctx.recordsIn(
      tx,
      plan.creates.map((c) => ({
        def: IngredientDef,
        id: c.id,
        set: {
          names: c.names,
          ...(c.section ? { section: c.section } : {}),
          createdAt: now,
          updatedAt: now,
          updatedBy: 'claude',
          agent: ctx.agent,
        },
        absent: true,
      })),
      "Added a recipe's ingredients to Kitchen",
    );
    let write: ReturnType<typeof noteMetaWrite>;
    try {
      // `items` named empty when the meta has none: inside this
      // transaction, which read the note, nothing of another device's can
      // be wiped, and a build of #396, which needs `items`, reads it.
      // Never when it is there (noteMetaWrite refuses that).
      const ties = Object.keys(plan.ties).length;
      write = noteMetaWrite(
        RecipeMetaDef,
        stored,
        { ...(ties ? { items: plan.ties } : {}), migrated: runId },
        plan.stale.map((k) => `items.${k}`),
        !ties && stored?.['items'] === undefined ? ['items'] : [],
      );
    } catch (err) {
      throw new ToolError(
        `${id}: ${err instanceof Error ? err.message : 'its meta would not be whole'}`,
      );
    }
    // The meta's own fields only, merged key by key, a stale tie deleted,
    // and who wrote it: never the body, the title or the source.
    const update: Data = { ...dotted(write.set, ''), ...ctx.stamp() };
    for (const path of write.remove) update[path] = FieldValue.delete();
    const was = known['meta'];
    const whole = {
      ...known,
      ...ctx.stamp(),
      meta: { ...(was as Data | undefined), recipe: write.after },
    };
    if (!Note.safeParse(withoutDeletes(whole)).success) {
      throw new ToolError(`${id} would not be a whole note`);
    }
    made.commit();
    await ctx.writeNote(tx, 'update', ref, update);
    return { counts: plan.counts, created: made.writes, plan };
  });
  if (out === 'done') return out;
  planner.accept(out.plan);
  return { counts: out.counts, created: out.created };
}

/**
 * Whether the move reads a plan note: one not archived and not in Trash.
 * Those are read off the note's plain fields first, which a sealed note
 * has too (review of #400, 2026-12-06), so an archived or binned note
 * that will not open never refuses the move; one that is neither and
 * will not open is read, and refuses it.
 */
function movesPlanNote(d: { exists: boolean; locked: boolean; known(): Data | undefined }) {
  const known = d.exists ? d.known() : undefined;
  if (!known) return false;
  if (inTrash(known) || known['archived'] === true || known['kind'] !== 'mealplan') return false;
  return true;
}

/** The plan notes the move reads: every meal plan not archived and not in Trash, by id. */
async function planNotes(ctx: ToolsContext) {
  const docs = await ctx.queryNotes(ctx.notes().where('kind', '==', 'mealplan'));
  return docs.filter(movesPlanNote).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * The weeks the plan notes become (design 7.3): each week from `whole`
 * on whole, each earlier one its made slots only; a second note for a
 * week adds only the slots the first left empty. Undefined, and why,
 * when a note will not open.
 */
function planWeeks(
  notes: readonly { id: string; locked: boolean; known(): Data | undefined }[],
  whole: string,
  recipeIdOf: (name: string) => string | undefined,
): { weeks: Map<string, Record<string, MovedSlot>>; counts: PlanMoveCounts } | { refused: string } {
  const weeks = new Map<string, Record<string, MovedSlot>>();
  const counts = noPlanCounts();
  for (const n of notes) {
    if (n.locked) return { refused: `${n.id} will not open` };
    const known = n.known()!;
    const start = known['periodStart'];
    if (typeof start !== 'string' || !isIsoDate(start)) continue;
    const earlier = start < whole;
    const moved = planWeekMove(String(known['body'] ?? ''), start, recipeIdOf, {
      madeOnly: earlier,
    });
    const had = weeks.get(start) ?? {};
    const fresh = !weeks.has(start);
    for (const [key, slot] of Object.entries(moved.slots)) if (!(key in had)) had[key] = slot;
    if (Object.keys(had).length) weeks.set(start, had);
    if (fresh) {
      if (earlier) counts.earlier++;
      else counts.weeks++;
    }
    addPlanCounts(counts, { ...moved.counts, weeks: 0, earlier: 0 });
  }
  return { weeks, counts };
}

/**
 * The recipes' ids by name, and the first week the move carries whole,
 * as it reads them. That is the week before this one by the server's
 * day (review of #400, 2026-12-06): the server's day is UTC, so from
 * Sunday evening in a Western zone it reads Monday, and the week still
 * running in Eric's would be an earlier one, carrying only its made
 * slots. A week of slack carries it whole; last week whole too costs
 * nothing, its slots being what they were.
 */
async function planReading(ctx: ToolsContext) {
  const settings = await ctx.db.doc(paths.modules(ctx.uid)).get();
  const config = kitchenConfig(settings.get('kitchen.config'));
  const recipes = await ctx.queryNotes(ctx.notes().where('kind', '==', 'recipe'));
  const ids = new Set(
    recipes.filter((d) => d.exists && !inTrash(d.known()) && !d.locked).map((d) => d.id),
  );
  const recipeIdOf = recipeIdOfNames(await ctx.names(), (id) => ids.has(id));
  const thisWeek = planStartFor(localDate(ctx.now()), config.weekStart, []);
  return { config, recipeIdOf, whole: addDays(thisWeek, -7) };
}

/** The dry run's plan: what a move would carry, counted, writing nothing. */
async function countPlan(ctx: ToolsContext): Promise<PlanMoveResult> {
  if (await planMoved(ctx)) return { state: 'moved', counts: noPlanCounts() };
  const { recipeIdOf, whole } = await planReading(ctx);
  const planned = planWeeks(await planNotes(ctx), whole, recipeIdOf);
  if ('refused' in planned) {
    return { state: 'refused', counts: noPlanCounts(), refused: planned.refused };
  }
  if (planned.weeks.size > PLAN_WEEKS_MAX) {
    return { state: 'refused', counts: planned.counts, refused: 'too many weeks for one move' };
  }
  return { state: 'todo', counts: planned.counts };
}

/**
 * The run's plan (#392 stage 4b), in one transaction, once the list has
 * moved: the plan notes read again in it, every week's slots merged
 * into its record (a week's list acts stay), the mark, the section
 * order carried, and the old configuration's `wrote`, `sections` and
 * `groceryList` deleted. No note is written. All or none, so the app
 * and the tools read the notes before it and the weeks after it.
 */
async function movePlan(ctx: ToolsContext, runId: string): Promise<PlanMoveResult> {
  const { config, recipeIdOf, whole } = await planReading(ctx);
  const found = await planNotes(ctx);
  const ings = await ingredientsOf(ctx);
  return ctx.db.runTransaction(async (tx) => {
    if (await planMoved(ctx, tx)) return { state: 'moved', counts: noPlanCounts() };
    if (!(await listMoved(ctx, tx))) return { state: 'waiting', counts: noPlanCounts() };
    const notes = await ctx.readNotes(
      found.map((d) => d.id),
      tx,
    );
    const live = notes.filter(movesPlanNote);
    const planned = planWeeks(live, whole, recipeIdOf);
    if ('refused' in planned) {
      return { state: 'refused', counts: noPlanCounts(), refused: planned.refused };
    }
    if (planned.weeks.size > PLAN_WEEKS_MAX) {
      return { state: 'refused', counts: planned.counts, refused: 'too many weeks for one move' };
    }
    // Read before any write: an update of settings that are not there
    // would fail the whole move.
    const modules = ctx.db.doc(paths.modules(ctx.uid));
    const hasModules = (await tx.get(modules)).exists;
    const settings = await ctx.records(KitchenSettingsDef).get(KITCHEN_SETTINGS_ID, tx);
    const hasOrder = !!(settings?.value as { sectionOrder?: unknown[] } | undefined)?.sectionOrder
      ?.length;
    const order = hasOrder ? [] : defaultSectionOrder(config.sections, ings.list);
    const now = Timestamp.fromMillis(ctx.now());
    const moved = KitchenMove.parse({ v: 1, run: runId, movedAt: now, updatedAt: now });
    const made = await ctx.recordsIn(
      tx,
      [
        ...[...planned.weeks].map(([start, slots]) => ({
          def: KitchenWeekDef,
          id: start,
          set: { start, slots, updatedAt: now },
          create: true,
        })),
        // The learned sections go below: their order, kept (design 5.5).
        ...(order.length
          ? [
              {
                def: KitchenSettingsDef,
                id: KITCHEN_SETTINGS_ID,
                set: { sectionOrder: order, updatedAt: now },
                create: true,
              },
            ]
          : []),
        { def: KitchenMoveDef, id: PLAN_MOVED, set: moved, create: true },
      ],
      "Moved the plan to Kitchen's weeks",
    );
    // What the plan notes needed and nothing reads now (design 5.5).
    const gone = {
      'kitchen.config.wrote': FieldValue.delete(),
      'kitchen.config.sections': FieldValue.delete(),
      'kitchen.config.groceryList': FieldValue.delete(),
    };
    if (hasModules) tx.update(modules, gone);
    made.commit();
    return { state: 'now', counts: planned.counts };
  });
}
