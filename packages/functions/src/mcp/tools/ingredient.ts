// Kitchen's ingredients for the tools (#392 stage 2b, Eric, 2026-12-05;
// DESIGN.md, Kitchen, Ingredients): every read and write of one goes
// through `ctx.records(IngredientDef)` (mcp/records.ts), which opens,
// seals, checks and records it, so an activity summary here names no
// ingredient (its names are sealed). A recipe's pins are its note's
// meta, written with the note by update_note (`recipePinsUpdate`).
//
// The names index over them keys the Kitchen tools' matching
// (`itemKeyer`): the list's feed, use-up, suggestions and the pantry's
// dedupe read a line any ingredient knows by any name as that
// ingredient, and one none knows as `matchKey` always has.
import {
  INGREDIENT_NAMES_MAX,
  INGREDIENT_NAME_MAX,
  IngredientDef,
  KitchenMoveDef,
  PANTRY_MOVED,
  type StockWrite,
  type IngredientChange,
  type IngredientValue,
  type ItemKey,
  type NamesIndex,
  type RecordData,
  RecipeMetaDef,
  type RecipeMetaValue,
  cleanNames,
  ingredientId,
  ingredientMerge,
  ingredientSections,
  ingredientWrite,
  ingredients as recipeLines,
  itemKeyer,
  matchKey,
  namesIndex,
  noteMetaWrite,
  recipeItemKey,
  resolveItem,
} from '@mossgoblin/schema';
import { Timestamp, type Transaction } from 'firebase-admin/firestore';
import { ToolError } from '../tool-error';
import type { RecordBatchWrite } from '../records';
import type { ToolsContext } from './context';
import type { Data } from './shared';

/** An ingredient as the tools read it: its id and its value, opened. */
export type IngredientRow = IngredientValue & { id: string };

/** The ingredients, the names index over them, and the key Kitchen matches by. */
export interface Ingredients {
  list: IngredientRow[];
  index: NamesIndex;
  key: ItemKey;
  /** Where each ingredient with a section files, by key. */
  sections: Record<string, string>;
  /** Ingredients that could not be read whole here (a name that did not open). */
  unread: number;
}

/** Every ingredient, read as the app reads them (in `tx`, if given), and the names index. */
export async function ingredientsOf(ctx: ToolsContext, tx?: Transaction): Promise<Ingredients> {
  const reads = await ctx.records(IngredientDef).query({}, tx);
  const list = reads
    .flatMap((r) => (r.value && !r.locked.length ? [{ ...r.value, id: r.id }] : []))
    .sort((a, b) => a.names[0].localeCompare(b.names[0]));
  const index = namesIndex(list);
  return {
    list,
    index,
    key: itemKeyer(index),
    sections: ingredientSections(index, list),
    unread: reads.length - list.length,
  };
}

/** The ingredient `name` names, by any of its names. */
export function named(ings: Ingredients, name: string): IngredientRow | undefined {
  const id = ings.index.byKey.get(matchKey(name));
  return id === undefined ? undefined : ings.list.find((i) => i.id === id);
}

/** An ingredient as a tool returns it: its names, section and buying facts. */
export function ingredientView(ing: IngredientRow, ings: Ingredients) {
  const from = ing.from && ings.list.find((i) => i.id === ing.from!.id);
  return {
    id: ing.id,
    name: ing.names[0],
    also: ing.names.slice(1),
    ...(ing.section ? { section: ing.section } : {}),
    ...(ing.sold ? { sold: ing.sold } : {}),
    ...(ing.from
      ? {
          boughtAs: {
            ingredient: from ? from.names[0] : ing.from.id,
            ...(ing.from.per !== undefined ? { per: ing.from.per } : {}),
            ...(ing.from.unit ? { unit: ing.from.unit } : {}),
          },
        }
      : {}),
    ...(ing.never ? { never: true } : {}),
    ...(ing.stock === 'always' ? { always: true } : {}),
    ...(ing.weekly ? { weekly: true } : {}),
  };
}

/** The other names an ingredient knows `item` by, for get_pantry's `also`. */
export function alsoOf(ings: Ingredients, item: string): string[] {
  const ing = named(ings, item);
  if (!ing) return [];
  const own = matchKey(item);
  return ing.names.filter((n) => matchKey(n) !== own);
}

/** A recipe's pins as stored on its note, if they read. */
function storedPins(meta: unknown): RecordData | undefined {
  const raw =
    meta && typeof meta === 'object' ? (meta as Record<string, unknown>)['recipe'] : undefined;
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as RecordData) : undefined;
}

/**
 * A recipe's items with the ingredient each is (design 5.4): pinned,
 * exact, by another name, probably, or none, for get_note. Pins are
 * read only with the key (their keys are keyed digests); without it,
 * the names index alone.
 */
export async function recipeIngredients(ctx: ToolsContext, body: string, meta: unknown) {
  const ings = await ingredientsOf(ctx);
  const stored = storedPins(meta);
  const parsed = stored && RecipeMetaDef.schema.safeParse(stored);
  const pins = parsed?.success ? (parsed.data as RecipeMetaValue) : undefined;
  const pinKey = pins
    ? await ctx.codec
        .keyed('recipe', (key) => (text: string) => recipeItemKey(key, text))
        .catch(() => undefined)
    : undefined;
  return recipeLines(body).map((line) => {
    const r = resolveItem(line.text, ings.index, pins, pinKey?.(line.text));
    const ing = r.ingredient ? ings.list.find((i) => i.id === r.ingredient) : undefined;
    return {
      line: line.text,
      item: line.item || r.item,
      ...(r.how ? { how: r.how } : {}),
      ...(ing ? { ingredient: ingredientView(ing, ings) } : {}),
    };
  });
}

/** One pin as update_note takes it: a recipe item and the ingredient it is. */
export interface RecipePin {
  item: string;
  ingredient: string;
}

/** `data` as dotted update paths under `prefix`, a map's entries one by one. */
function dotted(data: RecordData, prefix: string): Data {
  const out: Data = {};
  for (const [k, v] of Object.entries(data)) {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      Object.assign(out, dotted(v as RecordData, `${prefix}${k}.`));
    } else out[`${prefix}${k}`] = v;
  }
  return out;
}

/**
 * The note update that pins recipe items to ingredients (the pins
 * update_note takes, the server's caller of `noteMetaWrite`): each item is
 * a line of the recipe, each ingredient one by name. Gives the dotted
 * fields for the note's own update, so each pin merges as its own field
 * and another device's pins stay, and the meta as the note will hold
 * it, to check the note whole.
 */
export async function recipePinsUpdate(
  ctx: ToolsContext,
  current: Data,
  pins: readonly RecipePin[],
): Promise<{ update: Data; after: RecordData }> {
  if (current['kind'] !== 'recipe') throw new ToolError('only a recipe has ingredients to pin');
  const ings = await ingredientsOf(ctx);
  const lines = recipeLines(String(current['body'] ?? ''));
  const keyOf = await ctx.codec.keyed(
    'recipe',
    (key) => (text: string) => recipeItemKey(key, text),
  );
  const items: Record<string, string> = {};
  for (const pin of pins) {
    const said = matchKey(pin.item);
    const line = lines.find((l) => l.text === pin.item.trim() || matchKey(l.text) === said);
    if (!line) throw new ToolError(`the recipe has no ingredient line for ${pin.item}`);
    const ing = named(ings, pin.ingredient);
    if (!ing) {
      throw new ToolError(
        `no ingredient is called ${pin.ingredient}: make it with update_ingredient first`,
      );
    }
    items[keyOf(line.text)] = ing.id;
  }
  const stored = storedPins(current['meta']);
  let write: ReturnType<typeof noteMetaWrite>;
  try {
    // Each pin is its key in `pins` (a map since #392 stage 2c), merged
    // as its own field; #396's `pinned` list is left as it is.
    write = noteMetaWrite(RecipeMetaDef, stored, {
      items,
      pins: Object.fromEntries(Object.keys(items).map((k) => [k, true])),
    });
  } catch (err) {
    throw new ToolError(err instanceof Error ? err.message : 'the recipe meta would not be whole');
  }
  return { update: dotted(write.set, ''), after: write.after };
}

/** How update_ingredient changes one: what is not given is left as it is. */
export interface IngredientArgs {
  name: string;
  also?: string[];
  section?: string | null;
  sold?: { word?: string; size?: number; unit?: string } | null;
  boughtAs?: { ingredient: string; per?: number; unit?: string } | null;
  never?: boolean;
  always?: boolean;
  /** On every week's list (review of #399, 2026-12-06). */
  weekly?: boolean;
}

/**
 * Sets an ingredient's buying facts (update_ingredient): its other
 * names (added to those it has), section, how it is sold, what it is
 * bought as (another ingredient, by name), never bought, always on
 * hand, on every week's list. Makes it, named `name`, when no ingredient has the name. One
 * merge of the fields given, through `ctx.records`.
 */
export async function updateIngredient(ctx: ToolsContext, args: IngredientArgs) {
  await ctx.requireModule('kitchen', 'changing an ingredient');
  const name = args.name.replace(/\s+/g, ' ').trim();
  if (!name) throw new ToolError('name the ingredient');
  if (name.length > INGREDIENT_NAME_MAX) {
    throw new ToolError(`a name is at most ${INGREDIENT_NAME_MAX} characters`);
  }
  const ings = await ingredientsOf(ctx);
  const had = named(ings, name);
  for (const other of args.also ?? []) {
    const owner = named(ings, other);
    if (owner && owner.id !== had?.id) {
      throw new ToolError(`${other} already names another ingredient, ${owner.names[0]}`);
    }
  }
  let from: IngredientChange['from'];
  if (args.boughtAs === null) from = null;
  else if (args.boughtAs) {
    const source = named(ings, args.boughtAs.ingredient);
    if (!source) {
      throw new ToolError(
        `no ingredient is called ${args.boughtAs.ingredient}: make it with update_ingredient first`,
      );
    }
    if (source.id === had?.id) throw new ToolError('an ingredient is not bought as itself');
    from = { id: source.id, per: args.boughtAs.per, unit: args.boughtAs.unit };
  }
  const names = cleanNames([...(had?.names ?? [name]), ...(args.also ?? [])]);
  if (names.length > INGREDIENT_NAMES_MAX) {
    throw new ToolError(`an ingredient has at most ${INGREDIENT_NAMES_MAX} names`);
  }
  const change: IngredientChange = {
    ...(!had || names.length !== had.names.length ? { names } : {}),
    ...(args.section !== undefined ? { section: args.section } : {}),
    ...(args.sold !== undefined ? { sold: args.sold } : {}),
    ...(from !== undefined ? { from } : {}),
    ...(args.never !== undefined ? { never: args.never } : {}),
    ...(args.weekly !== undefined ? { weekly: args.weekly } : {}),
    // Stage 2b sets only `always`: taking it off leaves another stock as it is.
    ...(args.always !== undefined && (args.always || had?.stock === 'always')
      ? { always: args.always }
      : {}),
  };
  const made = ingredientWrite(change);
  if ('refused' in made) throw new ToolError(made.refused);
  const now = Timestamp.fromMillis(ctx.now());
  const id = had?.id ?? (await ctx.codec.keyed('ingredient', (key) => ingredientId(key, name)));
  const stamp = { updatedAt: now, updatedBy: 'claude', agent: ctx.agent };
  const written = await ctx.records(IngredientDef).update(
    id,
    { ...made.set, ...stamp, ...(had ? {} : { createdAt: now }) },
    {
      tool: 'update_ingredient',
      // Names added are said, never which (review of #396): they are sealed.
      summary: !had
        ? names.length > 1
          ? 'Added an ingredient to Kitchen, with other names'
          : 'Added an ingredient to Kitchen'
        : names.length === had.names.length
          ? "Changed an ingredient's buying facts"
          : Object.keys(change).some((k) => k !== 'names')
            ? 'Added names to an ingredient and changed its buying facts'
            : 'Added names to an ingredient',
      remove: made.remove,
      create: !had,
    },
  );
  if (!written.value) throw new ToolError('the ingredient was written but could not be read back');
  const after = await ingredientsOf(ctx);
  return {
    made: !had,
    ingredient: ingredientView({ ...written.value, id }, after),
  };
}

/** Which ingredients merge_ingredients merges, each by any of its names. */
export interface MergeIngredientsArgs {
  /** The one that stays. */
  keep: string;
  /** The one folded into it, then removed. */
  gone: string;
}

/**
 * Merges one ingredient into another (merge_ingredients, Eric,
 * 2026-12-07; DESIGN.md, Merging two ingredients): what the app's
 * Ingredients, Merge does, from the schema's `ingredientMerge`. `keep`
 * takes every name of both and each fact it lacks, answers for `gone`
 * (`was`), every other ingredient bought as `gone` is bought as `keep`,
 * and `gone` is removed. Read and written in one transaction, all or
 * none, with one activity entry that names no ingredient (their names
 * are sealed) and no note, so Put back is not offered: a removed
 * ingredient is not something it can bring back.
 */
export async function mergeIngredients(ctx: ToolsContext, args: MergeIngredientsArgs) {
  await ctx.requireModule('kitchen', 'merging ingredients');
  if (!args.keep?.trim() || !args.gone?.trim()) throw new ToolError('name both ingredients');
  const summary = 'Merged one ingredient into another';
  const done = await ctx.db.runTransaction(async (tx) => {
    const ings = await ingredientsOf(ctx, tx);
    const keep = named(ings, args.keep);
    const gone = named(ings, args.gone);
    if (!keep) throw new ToolError(`no ingredient is called ${args.keep}`);
    if (!gone) throw new ToolError(`no ingredient is called ${args.gone}`);
    if (keep.id === gone.id) {
      throw new ToolError(
        `${args.keep} and ${args.gone} name the same ingredient, ${keep.names[0]}`,
      );
    }
    // One not read here might be bought as `gone`, and would be left
    // bought as an ingredient no longer there.
    if (ings.unread) {
      throw new ToolError(
        `${ings.unread} ingredient${ings.unread === 1 ? '' : 's'} could not be read here, so nothing was merged: merge them in the app`,
      );
    }
    const made = ingredientMerge(keep, gone, ings.list);
    if ('refused' in made) throw new ToolError(made.refused);
    const now = Timestamp.fromMillis(ctx.now());
    const stamp = { updatedAt: now, updatedBy: 'claude', agent: ctx.agent };
    const writes: RecordBatchWrite[] = [
      { def: IngredientDef, id: keep.id, set: { ...made.set, ...stamp }, remove: made.remove },
      ...made.repoint.map((r) => ({
        def: IngredientDef,
        id: r.id,
        set: { from: r.from, ...stamp },
      })),
    ];
    const write = await ctx.recordsIn(tx, writes, summary, [{ def: IngredientDef, id: gone.id }]);
    write.commit();
    tx.set(...ctx.activity('merge_ingredients', summary, []));
    return { keep: keep.id, gone: gone.names[0] };
  });
  const after = await ingredientsOf(ctx);
  const kept = after.list.find((i) => i.id === done.keep);
  if (!kept) throw new ToolError('the ingredients were merged but could not be read back');
  return { merged: true, ingredient: ingredientView(kept, after), gone: done.gone };
}

/**
 * Other names for pantry items (update_pantry's `also`): each item's
 * ingredient gains the names, made when no ingredient has the item's
 * name. One write across them, all or none.
 */
export async function addAlso(
  ctx: ToolsContext,
  also: readonly { item: string; names: string[] }[],
): Promise<void> {
  if (!also.length) return;
  const ings = await ingredientsOf(ctx);
  const now = Timestamp.fromMillis(ctx.now());
  const stamp = { updatedAt: now, updatedBy: 'claude', agent: ctx.agent };
  const byId = new Map<string, { set: RecordData; create: boolean }>();
  for (const { item, names: more } of also) {
    const had = named(ings, item);
    for (const other of more) {
      const owner = named(ings, other);
      if (owner && owner.id !== had?.id) {
        throw new ToolError(`${other} already names another ingredient, ${owner.names[0]}`);
      }
    }
    const id =
      had?.id ?? (await ctx.codec.keyed('ingredient', (key) => ingredientId(key, item.trim())));
    const before = (byId.get(id)?.set['names'] as string[] | undefined) ?? had?.names ?? [item];
    const names = cleanNames([...before, ...more]);
    const made = ingredientWrite({ names });
    if ('refused' in made) throw new ToolError(made.refused);
    byId.set(id, {
      set: { ...made.set, ...stamp, ...(had ? {} : { createdAt: now }) },
      create: !had,
    });
  }
  await ctx.recordsBatch(
    [...byId].map(([id, w]) => ({ def: IngredientDef, id, set: w.set, create: w.create })),
    { tool: 'update_pantry', summary: 'Gave ingredients other names' },
  );
}

/**
 * Whether this gardener's pantry has moved to stock (in `tx`, if given):
 * the mark the pantry's move writes (`KitchenMoveDef`, #392 stage 3,
 * 2026-12-06). With it, what is on hand is Kitchen's ingredients'
 * stock; without it, the pantry note, as before.
 */
export async function pantryMoved(ctx: ToolsContext, tx?: Transaction): Promise<boolean> {
  return (await ctx.records(KitchenMoveDef).get(PANTRY_MOVED, tx)) !== undefined;
}

/** Stock changes (`StockWrite`s, schema pantry.ts) as the records seam's writes. */
export function stockRecordWrites(
  ctx: ToolsContext,
  writes: readonly StockWrite[],
  now: Timestamp,
): RecordBatchWrite[] {
  const stamp = { updatedAt: now, updatedBy: 'claude', agent: ctx.agent };
  return writes.map((w) => ({
    def: IngredientDef,
    id: w.id,
    set: {
      ...(w.create
        ? {
            names: w.create.names,
            ...(w.create.section ? { section: w.create.section } : {}),
            createdAt: now,
          }
        : {}),
      ...(w.stock ? { stock: w.stock } : {}),
      ...(typeof w.amount === 'string' ? { amount: w.amount } : {}),
      ...(w.section ? { section: w.section } : {}),
      ...stamp,
    },
    ...(w.amount === null ? { remove: ['amount'] } : {}),
    ...(w.create ? { create: true } : {}),
  }));
}

/**
 * Stock changes written through the records seam, all or none, with one
 * activity entry whose summary names no ingredient (their names are
 * sealed).
 */
export async function writeStock(
  ctx: ToolsContext,
  writes: readonly StockWrite[],
  how: { tool: string; summary: string },
): Promise<void> {
  if (!writes.length) return;
  await ctx.recordsBatch(stockRecordWrites(ctx, writes, Timestamp.fromMillis(ctx.now())), how);
}
