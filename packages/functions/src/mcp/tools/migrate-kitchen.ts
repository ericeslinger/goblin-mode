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
import {
  IngredientDef,
  KitchenMigrationPlanner,
  type MigrationItemCounts,
  Note,
  RECIPE_ITEMS_MAX,
  RecipeMetaDef,
  type RecipeMetaValue,
  type RecordData,
  addCounts,
  ingredientId,
  kitchenConfig,
  noItems,
  noteMetaWrite,
  paths,
  recipeItemKey,
} from '@mossgoblin/schema';
import { plainText } from '@mossgoblin/editor/grammar';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { ToolError } from '../tool-error';
import type { ToolsContext } from './context';
import { ingredientsOf } from './ingredient';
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
}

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
  } finally {
    // One entry for the run, for what it did, even when it failed after
    // some recipes: each of those carries the run id too.
    if (runId && result.todo) await runEntry(ctx, runId, result);
  }
  return result;
}

/**
 * The run's one activity entry (review of #397, 2026-12-06): its counts,
 * never a name, the run id in `migration`, agent `migration`, no notes
 * (Put back cannot undo meta, so none is offered).
 */
async function runEntry(ctx: ToolsContext, runId: string, r: MigrateResult): Promise<void> {
  const summary =
    `Moved ${plural(r.todo, 'recipe')} to Kitchen's new data: tied ` +
    `${plural(tied(r.items), 'ingredient line')}, added ${plural(r.created, 'ingredient')}`;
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
      write = noteMetaWrite(
        RecipeMetaDef,
        stored,
        { ...(Object.keys(plan.ties).length ? { items: plan.ties } : {}), migrated: runId },
        plan.stale.map((k) => `items.${k}`),
        ['items'],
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
