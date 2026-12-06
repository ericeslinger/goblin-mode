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
// (`ctx.recordsIn`, made only where none is there: ids are derived), the
// ties merged into its meta through `noteMetaWrite` and `writeNote`, as
// update_note writes pins, and one activity entry naming the run, its
// agent `migration`. A recipe's body, title and source are never in a
// write. A pin is never overwritten, nor a "probably" tied.
import {
  KitchenMigrationPlanner,
  type MigrationItemCounts,
  Note,
  type RecipeMetaValue,
  RecipeMetaDef,
  IngredientDef,
  RECIPE_ITEMS_MAX,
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
import { Timestamp } from 'firebase-admin/firestore';
import { ToolError } from '../tool-error';
import type { ToolsContext } from './context';
import { ingredientsOf } from './ingredient';
import { type Data, inTrash, newId, plural, withoutDeletes } from './shared';

/** The tool name the run's activity entries carry. */
export const MIGRATE_TOOL = 'migrate_kitchen';

/** The agent the run writes as. */
export const MIGRATION_AGENT = 'migration';

/** What Eric asked for. */
export interface MigrateArgs {
  /** Write; without it, count only (the dry run). */
  run?: boolean;
  /** Tie again a recipe already done (its pins kept). */
  force?: boolean;
  /** Whether to stop before the next recipe (the callable's time budget). */
  stop?: () => boolean;
}

/** What a dry run or a run answers: counts and ids only, never a name or a line. */
export interface MigrateResult {
  dryRun: boolean;
  /** The run's id, which its activity entries and each recipe it did carry. */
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
  /** Recipes left when it stopped for time: press again to go on. */
  left: number;
}

/** A recipe's meta as stored, if it is a map. */
function storedMeta(meta: unknown): RecordData | undefined {
  const raw =
    meta && typeof meta === 'object' ? (meta as Record<string, unknown>)['recipe'] : undefined;
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as RecordData) : undefined;
}

/** `data` as dotted update paths under `prefix`, a map's entries one by one. */
function dotted(data: RecordData, prefix: string): Data {
  const out: Data = {};
  for (const [k, v] of Object.entries(data)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Timestamp)) {
      Object.assign(out, dotted(v as RecordData, `${prefix}${k}.`));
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
      result.left = recipes.length - i;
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
  return result;
}

/**
 * One recipe, in a transaction of its own: read again, planned from its
 * text as it is now, its new ingredients made and its ties merged into
 * its meta, with one activity entry. 'done' when another run did it
 * meanwhile. Throws a ToolError, writing nothing, when it is refused.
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
    const items = { ...(meta?.items ?? {}), ...plan.ties };
    if (Object.keys(items).length > RECIPE_ITEMS_MAX) {
      throw new ToolError(`${id} has more than ${RECIPE_ITEMS_MAX} ingredient lines`);
    }
    const now = Timestamp.fromMillis(ctx.now());
    const summary = plan.creates.length
      ? `Tied a recipe's ingredients and added ${plural(plan.creates.length, 'ingredient')} to Kitchen`
      : "Tied a recipe's ingredients";
    // Every read before any write: the ingredients' reads happen here.
    const made = await ctx.recordsIn(
      tx,
      plan.creates.map((c) => ({
        def: IngredientDef,
        id: c.id,
        set: {
          names: [c.name],
          ...(c.section ? { section: c.section } : {}),
          createdAt: now,
          updatedAt: now,
          updatedBy: 'claude',
          agent: ctx.agent,
        },
        absent: true,
      })),
      summary,
    );
    let write: ReturnType<typeof noteMetaWrite>;
    try {
      write = noteMetaWrite(RecipeMetaDef, stored, {
        ...(Object.keys(plan.ties).length ? { items: plan.ties } : {}),
        migrated: runId,
      });
    } catch (err) {
      throw new ToolError(
        `${id}: ${err instanceof Error ? err.message : 'its meta would not be whole'}`,
      );
    }
    // The meta's own fields only, merged key by key, and who wrote it:
    // never the body, the title or the source.
    const update: Data = { ...dotted(write.set, ''), ...ctx.stamp() };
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
    tx.set(...ctx.activity(MIGRATE_TOOL, summary, [], [], { migration: runId }));
    return { counts: plan.counts, created: made.writes, plan };
  });
  if (out === 'done') return out;
  planner.accept(out.plan);
  return { counts: out.counts, created: out.created };
}
