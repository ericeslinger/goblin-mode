// The Kitchen tools (create_recipe, import_recipe, get_meal_plan,
// plan_meal, log_meal, suggest_recipes, get_pantry, update_pantry),
// and finishing an import for the recipeImport trigger and the
// pasted-page callable, moved from tools.ts as they were (#349 pass 4,
// second slice, 2026-12-01). Recipes, plans, grocery lists and the
// pantry are notes: every read and write of one goes through the note
// text boundary in tools.ts, reached through ToolsContext. The pure
// rules are the schema's (`schema.` names the four whose names these
// functions share).
//
// Since #392 stage 2b (2026-12-05) their matching reads Kitchen's
// ingredients (tools/ingredient.ts): a line keys as the ingredient that
// knows it by any name, else as `matchKey` did before. Since stage 3
// (2026-12-06) what is on hand is the ingredients' `stock` once the
// gardener's pantry has moved (`pantryMoved`), and the pantry note
// before: get_pantry, update_pantry, use-up, suggestions and the list's
// feed each ask, and never read both. An ingredient never bought (water)
// is never put on the list, moved or not.
import {
  Note,
  FISH_BODY,
  FISH_ID,
  FISH_NAME,
  type KitchenConfig,
  MEALS,
  type Meal,
  addDish,
  addRecipeNote,
  addSlotNote,
  dishName,
  removeDish,
  slotParts,
  SET_ASIDE_HEADING,
  hostOf,
  importPlaceholder,
  recipeSkeleton,
  ingredients,
  isIsoDate,
  planStartFor,
  planBody,
  planId,
  planSlots,
  planTitle,
  setSlot,
  shortDate,
  slotDishes,
  SHOPPING_LIST_NAME,
  feedsList,
  listIsOlder,
  shoppingListBody,
  shoppingListId,
  shoppingListTitle,
  pruneWrote,
  slotKey,
  type PlannedDinner,
  type Slot,
  listSections,
  PANTRY_BODY,
  PANTRY_ID,
  PANTRY_TITLE,
  editPantry,
  onHand,
  pantryItems,
  recipeKeys,
  madeHistory,
  mealLabel,
  weekdayOf,
  isImportPlaceholder,
  methodSteps,
  recipeBody,
  untouchedRecipe,
  normalizeName,
  paths,
  resolveLinks,
  SEALED_FORMS,
  millisOf as millis,
  RecipeMetaDef,
  type RecipeMetaValue,
  type UsedRecipe,
  editStock,
  ingredientId,
  neverBought,
  recipeItemKey,
  stockItems,
  stockOnHand,
  usedStock,
} from '@mossgoblin/schema';
import * as schema from '@mossgoblin/schema';
import {
  type DocumentReference,
  FieldValue,
  Timestamp,
  type Transaction,
} from 'firebase-admin/firestore';
import type { ImportedRecipe } from '../../kitchen/recipe-import';
import { screenRecipe } from '../../kitchen/screen';
import type { NoteSnap } from '../note-text';
import { ToolError } from '../tool-error';
import type { ToolsContext } from './context';
import { computeWeek, listMoved } from './shopping';
import {
  getMealPlanMoved,
  logMealMoved,
  madeFromWeeks,
  planMealMoved,
  planMoved,
  recipeBook,
} from './week';
import {
  type Ingredients,
  addAlso,
  alsoOf,
  ingredientsOf,
  pantryMoved,
  writeStock,
} from './ingredient';
import {
  type Data,
  MAX_NAME,
  inTrash,
  newId,
  plural,
  targetsOf,
  titleIn,
  touched,
  touchedNew,
  withSkipped,
} from './shared';

/**
 * A recipe (#127): its name, ingredient lines and steps as given (the
 * recipe's or Eric's words, not Claude's), notes, servings and source.
 * Refused when Kitchen is off or the name already answers to a note.
 */
export async function createRecipe(
  ctx: ToolsContext,
  args: {
    name: string;
    ingredients: string[];
    method: string[];
    notes?: string;
    servings?: number;
    source?: { url?: string; text?: string };
  },
) {
  await ctx.requireModule('kitchen', 'making a recipe');
  const name = args.name.trim();
  if (!name) throw new ToolError('name must not be empty');
  if (name.length > MAX_NAME) throw new ToolError(`a name is at most ${MAX_NAME} characters`);
  const names = await ctx.names();
  const owner = names.get(normalizeName(name));
  // An empty stub concept (a link written before the recipe) is folded
  // in, archived with mergedInto, as the app does; anything else refuses.
  const stubDoc = owner === undefined ? undefined : await ctx.readNote(owner);
  // A sealed stub that does not open is not known to be empty: not folded.
  const stub = stubDoc?.locked ? undefined : stubDoc?.data();
  const foldable =
    stub?.['kind'] === 'concept' &&
    !String(stub['body'] ?? '').trim() &&
    !((stub['synonyms'] as string[] | undefined) ?? []).length;
  if (owner !== undefined && !foldable) {
    throw new ToolError(`already a name in the garden: ${name} (${owner})`);
  }
  // A sealed concept or recipe that did not open may have this name.
  ctx.refuseWhileUnnamed(`making the recipe ${name}`);
  const body = recipeBody(args);
  const source = Object.fromEntries(
    Object.entries(args.source ?? {}).filter(([, v]) => typeof v === 'string' && v.trim()),
  );
  const now = Timestamp.fromMillis(ctx.now());
  const data = Note.parse({
    kind: 'recipe',
    body,
    title: name,
    // The name stays as given: a settle never retitles a recipe.
    titleSource: 'user',
    links: resolveLinks(targetsOf(body), names),
    tags: [],
    ...(Object.keys(source).length ? { source } : {}),
    ...(args.servings && args.servings > 0 ? { servings: Math.round(args.servings) } : {}),
    archived: false,
    createdAt: now,
    updatedAt: now,
    ...ctx.by(),
  });
  const id = newId();
  const batch = ctx.db.batch();
  const forms = SEALED_FORMS;
  await ctx.writeNote(batch, 'set', ctx.notes().doc(id), data);
  if (owner !== undefined) {
    await ctx.writeNote(batch, 'update', ctx.notes().doc(owner), {
      archived: true,
      mergedInto: id,
      ...ctx.stamp(),
    });
  }
  batch.set(
    ...ctx.activity('create_recipe', `Made the recipe ${titleIn(name, forms)}`, [
      touchedNew(id, data, forms),
    ]),
  );
  await batch.commit();
  return {
    id,
    title: name,
    ingredients: ingredients(body).length,
    steps: methodSteps(body).length,
  };
}

/**
 * The name an imported recipe takes (#128): the page's, else with its
 * site after it, else none. An empty stub concept of that name (a
 * [[link]] written first) is folded in, as create_recipe does.
 */
async function importedName(
  ctx: ToolsContext,
  name: string,
  url: string,
  self?: string,
): Promise<{ title: string; stub?: string } | undefined> {
  const names = await ctx.names();
  // A sealed concept or recipe that did not open may have the name:
  // the import keeps its placeholder name rather than take it.
  if (ctx.unnamedKnown()) return undefined;
  for (const title of [name.slice(0, MAX_NAME), `${name} (${hostOf(url)})`.slice(0, MAX_NAME)]) {
    const owner = names.get(normalizeName(title));
    if (owner === undefined || owner === self) return { title };
    const found = await ctx.readNote(owner);
    const stub = found.locked ? undefined : found.data();
    if (
      stub?.['kind'] === 'concept' &&
      !String(stub['body'] ?? '').trim() &&
      !((stub['synonyms'] as string[] | undefined) ?? []).length
    ) {
      return { title, stub: owner };
    }
  }
  return undefined;
}

/**
 * Asks for the recipe at a link (#128), as the app does: a recipe note
 * named for its site, with the link and importState 'requested', which
 * the recipeImport trigger reads and fills in. Claude in a chat never
 * reads the page: what reads it on the server has no tools (Eric,
 * 2026-10-18), and lines that do not read as a recipe are set aside.
 */
export async function importRecipe(ctx: ToolsContext, args: { url: string }) {
  await ctx.requireModule('kitchen', 'importing a recipe');
  const url = args.url.trim();
  if (!/^https?:\/\/[^/\s]+/i.test(url)) throw new ToolError('url must be an http or https link');
  const names = await ctx.names();
  // Its placeholder name may be a sealed recipe's that did not open.
  ctx.refuseWhileUnnamed('importing a recipe');
  let n = 1;
  while (names.has(normalizeName(importPlaceholder(url, n)))) n++;
  const title = importPlaceholder(url, n);
  const body = recipeSkeleton();
  const now = Timestamp.fromMillis(ctx.now());
  const data = Note.parse({
    kind: 'recipe',
    body,
    title,
    titleSource: 'user',
    links: [],
    tags: [],
    source: { url },
    importState: 'requested',
    archived: false,
    createdAt: now,
    updatedAt: now,
    ...ctx.by(),
  });
  const id = newId();
  const batch = ctx.db.batch();
  const forms = SEALED_FORMS;
  await ctx.writeNote(batch, 'set', ctx.notes().doc(id), data);
  batch.set(
    ...ctx.activity('import_recipe', `Asked to import a recipe from ${hostOf(url)}`, [
      touchedNew(id, data, forms),
    ]),
  );
  await batch.commit();
  return {
    id,
    title,
    importState: 'requested',
    next:
      'The server is reading the page. get_note on this id in a minute shows the recipe ' +
      '(importState done) or why it failed (importError). Do not read the page yourself. ' +
      'If the site does not let Mossgoblin read its pages, Eric can paste the page into ' +
      'the recipe in the app (Paste the page instead), or tell you the recipe for ' +
      'create_recipe.',
  };
}

/**
 * The app asked for an import (#128): a recipe note with its source
 * url and importState 'requested'. Claims it ('working'), reads the
 * page, and fills the note in. Text Eric has written meanwhile stays:
 * the page's recipe then goes beside it as the original text. A name
 * he has given stays too.
 */
export async function finishRecipeImport(
  ctx: ToolsContext,
  id: string,
  read: (url: string) => Promise<ImportedRecipe> = ctx.fetchRecipe,
): Promise<'done' | 'failed' | 'skipped'> {
  const ref = ctx.notes().doc(id);
  const url = await ctx.db.runTransaction(async (tx) => {
    const found = await ctx.readNote(id, tx);
    const data = found.known();
    const source = data?.['source'] as { url?: unknown } | undefined;
    if (data?.['kind'] !== 'recipe' || data['importState'] !== 'requested') return undefined;
    if (typeof source?.url !== 'string') return undefined;
    await ctx.writeNote(tx, 'update', ref, { importState: 'working' });
    return source.url;
  });
  if (url === undefined) return 'skipped';
  // Whatever goes wrong once claimed says so: a note left 'working'
  // would read its page forever, with no Try again (review on #136).
  try {
    await fillImport(ctx, ref, id, url, await read(url));
    return 'done';
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    const still = await ctx.readNote(id);
    if (still.exists) {
      await ctx.writeNote(null, 'update', ref, {
        importState: 'failed',
        importError: why.slice(0, 500),
      });
    }
    return 'failed';
  }
}

/**
 * A failed import done again from the page Eric pasted (2026-11-14),
 * for a site that will not let Mossgoblin read it: `read` reads the
 * paste as the trigger reads a fetched page, and the recipe is filled
 * in the same way, its link kept as its source, so it is marked as
 * imported from a page. Claimed as the trigger claims, so the two
 * never fill one recipe. A paste that holds no recipe puts the note
 * back as it was, failed with its first reason, and says why here.
 */
export async function finishPastedImport(
  ctx: ToolsContext,
  id: string,
  read: (url: string) => Promise<ImportedRecipe>,
): Promise<{ state: 'done' } | { state: 'failed'; error: string }> {
  await ctx.requireModule('kitchen', 'importing a recipe');
  const ref = ctx.notes().doc(id);
  const url = await ctx.db.runTransaction(async (tx) => {
    const found = await ctx.readNote(id, tx);
    const data = found.known();
    const source = data?.['source'] as { url?: unknown } | undefined;
    if (data?.['kind'] !== 'recipe' || inTrash(data)) throw new ToolError(`no recipe ${id}`);
    if (typeof source?.url !== 'string') {
      throw new ToolError('this recipe has no link to import from');
    }
    if (data['importState'] === 'requested' || data['importState'] === 'working') {
      throw new ToolError('this recipe is being read already; wait for it to finish');
    }
    if (data['importState'] !== 'failed') {
      throw new ToolError('only a recipe whose import failed takes a pasted page');
    }
    await ctx.writeNote(tx, 'update', ref, { importState: 'working' });
    return source.url;
  });
  try {
    await fillImport(ctx, ref, id, url, await read(url));
    return { state: 'done' };
  } catch (err) {
    const still = await ctx.readNote(id);
    if (still.exists) {
      await ctx.writeNote(null, 'update', ref, { importState: 'failed' });
    }
    return {
      state: 'failed',
      error: (err instanceof Error ? err.message : String(err)).slice(0, 500),
    };
  }
}

/** Fills a claimed import in from the recipe read off its page. */
async function fillImport(
  ctx: ToolsContext,
  ref: DocumentReference,
  id: string,
  url: string,
  recipe: ImportedRecipe,
): Promise<void> {
  // Lines that do not read as a recipe's words stay out of the recipe.
  const { recipe: kept, setAside } = screenRecipe(recipe);
  if (!kept.ingredients.length && !kept.method.length) {
    throw new Error('nothing on the page read as a recipe');
  }
  const named = kept.name ? await importedName(ctx, kept.name, url, id) : undefined;
  const names = await ctx.names();
  const body = recipeBody(kept);
  const aside = setAside.length
    ? [SET_ASIDE_HEADING, ...setAside.map((l) => `- ${l}`)].join('\n')
    : '';
  await ctx.db.runTransaction(async (tx) => {
    const doc = await ctx.readNote(id, tx);
    if (!doc.exists) return;
    const current = doc.data()!;
    const update: Data = {
      importState: 'done',
      importError: FieldValue.delete(),
      ...ctx.stamp(),
    };
    const text = String(current['body'] ?? '');
    const source = { ...(current['source'] as Data) };
    if (untouchedRecipe(text)) {
      update['body'] = body;
      update['baseHash'] = await ctx.bodyHash(doc, text);
      update['links'] = ctx.relink(body, names, current['links']);
      if (aside) source['text'] = aside;
    } else {
      source['text'] = [body, aside].filter(Boolean).join('\n\n');
    }
    if (source['text'] !== undefined) update['source'] = source;
    const title = String(current['title'] ?? '');
    const rename = named && isImportPlaceholder(title, url) ? named : undefined;
    if (rename) update['title'] = rename.title;
    if (current['servings'] === undefined && kept.servings) {
      update['servings'] = kept.servings;
    }
    const { importError: _, ...shown } = update;
    Note.parse({ ...current, ...shown });
    // The recipe keeps the form its text was found in.
    await ctx.writeNote(tx, 'update', ref, update);
    if (rename?.stub) {
      // No text in this write, so no form to keep; none is sealed.
      await ctx.writeNote(tx, 'update', ctx.notes().doc(rename.stub), {
        archived: true,
        mergedInto: id,
        ...ctx.stamp(),
      });
    }
    const after = { ...current, ...shown } as Data;
    tx.set(
      ...ctx.activity(
        'import_recipe',
        `Imported the recipe ${titleIn(after['title'], doc.forms)} from ${hostOf(url)}` +
          (setAside.length ? `, setting aside ${plural(setAside.length, 'line')}` : ''),
        [touched(id, after, doc.forms)],
      ),
    );
  });
}

/** Kitchen's configuration (#129), defaults filling what is unset. */
async function kitchenConfig(ctx: ToolsContext): Promise<KitchenConfig> {
  const doc = await ctx.db.doc(paths.modules(ctx.uid)).get();
  return schema.kitchenConfig(doc.get('kitchen.config'));
}

/** The week a date is in, refusing what is not a date. */
async function week(
  ctx: ToolsContext,
  date: string,
): Promise<{ start: string; config: KitchenConfig }> {
  if (!isIsoDate(date)) throw new ToolError('date must be a calendar date, YYYY-MM-DD');
  const config = await kitchenConfig(ctx);
  // Once the plan has moved (#392 stage 4b, 2026-12-06) the weeks are
  // records, and the old notes' starts no longer place one.
  const starts = (await planMoved(ctx))
    ? (await ctx.records(schema.KitchenWeekDef).query({})).map((r) => r.id)
    : (await ctx.queryNotes(ctx.notes().where('kind', '==', 'mealplan').select('periodStart'))).map(
        (d) => d.get('periodStart'),
      );
  return {
    start: planStartFor(
      date,
      config.weekStart,
      starts.filter((v): v is string => typeof v === 'string'),
    ),
    config,
  };
}

/**
 * The plan for the week starting `start`, made if missing (#129): its
 * slots from the configuration, the fish dinner linked to the "Fish of
 * the week" placeholder recipe, which is made too if missing. Says
 * whether it made the plan.
 */
async function ensurePlan(
  ctx: ToolsContext,
  start: string,
  config: KitchenConfig,
): Promise<{ id: string; made: boolean }> {
  const id = planId(start);
  const names = await ctx.names();
  const made = await ctx.db.runTransaction(async (tx) => {
    const ref = ctx.notes().doc(id);
    const fishRef = ctx.notes().doc(FISH_ID);
    const [plan, placeholder] = await ctx.readNotes([id, FISH_ID], tx);
    if (plan.exists) return false;
    const now = Timestamp.fromMillis(ctx.now());
    const base = { links: [], tags: [], archived: false, createdAt: now, updatedAt: now };
    const by = ctx.by();
    const body = planBody(start, config);
    // Both born sealed, as every note is (2026-11-15).
    const forms = SEALED_FORMS;
    const fishNamed = names.get(normalizeName(FISH_NAME));
    // Not while a sealed concept or recipe's name is unknown here: it
    // may be the placeholder's own, made with another id.
    if (
      body.includes(`[[${FISH_NAME}]]`) &&
      !placeholder.exists &&
      fishNamed === undefined &&
      !ctx.unnamedKnown()
    ) {
      await ctx.writeNote(
        tx,
        'set',
        fishRef,
        Note.parse({
          ...base,
          ...by,
          kind: 'recipe',
          body: FISH_BODY,
          title: FISH_NAME,
          titleSource: 'user',
        }),
      );
      names.set(normalizeName(FISH_NAME), FISH_ID);
    }
    await ctx.writeNote(
      tx,
      'set',
      ref,
      Note.parse({
        ...base,
        ...by,
        kind: 'mealplan',
        body,
        title: planTitle(start),
        titleSource: 'user',
        periodStart: start,
        links: resolveLinks(targetsOf(body), names),
      }),
    );
    return true;
  });
  return { id, made };
}

/**
 * A week's meal plan (#129): each slot with its day, date, meal, what
 * is planned (a recipe, delivery, out, empty), whether it was made,
 * any ratio, and the notes under it. A week not planned yet reads as
 * its empty slots, without being made. Since 2026-12-05 (#389) each
 * slot also has its `dishes`, every recipe it plans with its own ratio
 * and recipeId; `recipe`, `recipeId` and `ratio` stay the first's.
 */
export async function getMealPlan(ctx: ToolsContext, args: { date: string }) {
  await ctx.requireModule('kitchen', 'reading the meal plan');
  const { start, config } = await week(ctx, args.date);
  if (await planMoved(ctx)) return getMealPlanMoved(ctx, start, config.meals);
  const id = planId(start);
  const doc = await ctx.readNote(id);
  const body = doc.exists ? String(doc.get('body') ?? '') : planBody(start, config);
  const names = await ctx.names();
  return {
    id,
    periodStart: start,
    exists: doc.exists,
    slots: planSlots(body, start).map(({ line: _, ...s }) => ({
      ...s,
      ...(s.recipe ? { recipeId: names.get(normalizeName(s.recipe)) ?? null } : {}),
      dishes: s.dishes.map((d) => ({
        ...d,
        recipeId: names.get(normalizeName(d.recipe)) ?? null,
      })),
    })),
  };
}

/** Refuses a link that names no recipe (#129), as plan_meal checks each dish's. */
async function mustBeRecipe(ctx: ToolsContext, link: string): Promise<void> {
  const owner = (await ctx.names()).get(normalizeName(link));
  const kind = owner === undefined ? undefined : (await ctx.readNote(owner)).get('kind');
  if (kind !== 'recipe') {
    throw new ToolError(`no recipe named ${link}; make it with create_recipe or import_recipe`);
  }
}

/** A recipe as the slot names it, else as given. */
function named(slot: Slot | undefined, recipe: string): string {
  const key = normalizeName(recipe);
  return slot?.dishes.find((d) => normalizeName(d.recipe) === key)?.recipe ?? recipe;
}

/** "Chili and Cornbread", or "no recipe": what a slot's dishes are, said. */
function dishesSaid(slot: Slot | undefined): string {
  const names = (slot?.dishes ?? []).map((d) => d.recipe);
  if (!names.length) return 'no recipe';
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0];
}

/**
 * Plans one meal (#129), in one of three ways, exactly one given:
 * `slot`, the slot's whole text after its colon, replacing what it held
 * ("[[Shakshuka]] (half recipe)", "delivery", "out", or "" to clear;
 * since 2026-12-05, #389, several recipes joined by " + ", each with
 * its own ratio); or, since 2026-12-05 (#389), `add`, one recipe added
 * after what the slot holds ("[[Cornbread]] (half recipe)", brackets
 * optional for a bare name), or `remove`, one recipe taken out, the
 * rest of the slot as written (`addDish`, `removeDish`). Every dish's
 * [[link]] given must name a recipe. The week's plan is made if
 * missing, except to remove from. The result says what the slot holds
 * after (`slot`, `dishes`), and, when `slot` took out a recipe the slot
 * held, what it replaced (`replaced`), so an assistant that meant to
 * add a side learns it wiped the main.
 */
export async function planMeal(
  ctx: ToolsContext,
  args: {
    date: string;
    meal?: Meal | 'prep';
    slot?: string;
    add?: string;
    remove?: string;
    made?: boolean;
  },
) {
  await ctx.requireModule('kitchen', 'planning a meal');
  const forms = [args.slot, args.add, args.remove, args.made].filter((x) => x !== undefined);
  if (forms.length !== 1) {
    throw new ToolError(
      'give exactly one of slot (the whole slot, replacing it), add (one recipe to add to ' +
        'it), remove (one recipe to take out of it) or made (the slot made, or not)',
    );
  }
  const { start, config } = await week(ctx, args.date);
  // The week's record (#392 stage 4b, 2026-12-06): slots by key, dishes
  // by recipe id, made and prep there too.
  if (await planMoved(ctx)) {
    return planMealMoved(ctx, args, start, {
      rows: (s) => listRows(ctx, s),
      change: listChange,
      useUp: (ids) => useUpIds(ctx, ids),
    });
  }
  if (args.made !== undefined) {
    throw new ToolError(
      "made is for a plan on Kitchen's weeks; on this plan note, tick the slot with check_item",
    );
  }
  const meal = args.meal ?? 'dinner';
  if (meal === 'prep') throw new ToolError(`meal must be one of ${MEALS.join(', ')}`);
  if (!MEALS.includes(meal)) throw new ToolError(`meal must be one of ${MEALS.join(', ')}`);
  const oneLine = (value: string) => value.trim().replace(/\s*\n\s*/g, ' ');
  const text = args.slot === undefined ? undefined : oneLine(args.slot);
  // Every dish, not only the first (#389): a misspelt side is refused.
  for (const { recipe: link } of slotDishes(text ?? '')) await mustBeRecipe(ctx, link);
  let dish: string | undefined;
  /** The recipe `add` names. */
  let adding = '';
  if (args.add !== undefined) {
    const value = oneLine(args.add);
    // A bare name is a link to it.
    dish = !value || value.includes('[[') ? value : `[[${value}]]`;
    const parts = slotParts(dish);
    if (parts.length !== 1 || !parts[0].recipe) {
      throw new ToolError(
        'add takes one recipe, as "[[Cornbread]]" or "[[Cornbread]] (half recipe)"; to ' +
          'plan several at once, give the whole slot as slot',
      );
    }
    adding = parts[0].recipe;
    await mustBeRecipe(ctx, adding);
  }
  const gone = args.remove === undefined ? undefined : dishName(args.remove);
  if (gone === '') throw new ToolError('remove names one recipe the slot holds');
  const day = weekdayOf(args.date);
  const when = `${day} ${meal} (${shortDate(args.date)})`;
  let planned: { id: string; made: boolean };
  if (gone === undefined) {
    planned = await ensurePlan(ctx, start, config);
  } else {
    // Nothing to take out of a week not planned: no plan is made for it.
    planned = { id: planId(start), made: false };
    if (!(await ctx.readNote(planned.id)).exists) {
      throw new ToolError(`no plan for the week of ${start}, so no ${gone} to remove`);
    }
  }
  const { id, made } = planned;
  // Computed (#392 stage 4a, 2026-12-06): no list note is written; what
  // the change did to the week's computed list is said instead.
  const computed = await listMoved(ctx);
  const was = computed ? await listRows(ctx, start) : undefined;
  // Set in the edit below; typed so, as TypeScript cannot see it run.
  let before = undefined as Slot | undefined;
  let after = undefined as Slot | undefined;
  let others: Slot[] = [];
  const result = await ctx.editBody(
    id,
    'plan_meal',
    (body) => {
      const slots = planSlots(body, start);
      before = slots.find((s) => s.day === day && s.meal === meal);
      after = before;
      // Dinners already made need nothing more from the shop.
      others = slots.filter((s) => s !== before && !s.made);
      let next: string;
      let summary: string;
      if (text !== undefined) {
        next = setSlot(body, start, day, meal, text);
        summary = text ? `Planned ${when}: ${text}` : `Cleared ${when}`;
      } else {
        const change =
          dish !== undefined
            ? addDish(body, start, day, meal, dish)
            : removeDish(body, start, day, meal, gone!);
        if ('refused' in change) {
          throw new ToolError(
            change.refused === 'already'
              ? `${named(before, adding)} is in ${when} already; to change its ratio, remove it ` +
                  'and add it again'
              : change.refused === 'no-slot'
                ? `no ${meal} on ${args.date} in the plan`
                : `${when} has no ${gone}: it holds ${dishesSaid(before)}`,
          );
        }
        next = change.body;
        summary = dish !== undefined ? `Added ${adding} to ${when}` : `Took ${gone} out of ${when}`;
      }
      if (next === body) return undefined;
      after = planSlots(next, start).find((s) => s.day === day && s.meal === meal);
      return { body: next, summary };
    },
    { made },
  );
  const grocery = computed
    ? listChange(was!, result.changed ? await listRows(ctx, start) : was!, start)
    : result.changed
      ? await replanGrocery(ctx, start, config, before, after, mealLabel(day, meal), others)
      : { list: null, added: 0, removed: 0 };
  const names = await ctx.names();
  const held = (s: Slot | undefined) => (s?.dishes ?? []).map((d) => normalizeName(d.recipe));
  // `slot` replaced a recipe the slot held: said, with what it held.
  const wiped =
    text !== undefined && result.changed && held(before).some((d) => !held(after).includes(d));
  return {
    id,
    periodStart: start,
    day,
    meal,
    slot: after?.text ?? '',
    dishes: (after?.dishes ?? []).map((d) => ({
      ...d,
      recipeId: names.get(normalizeName(d.recipe)) ?? null,
    })),
    ...(wiped ? { replaced: before!.text } : {}),
    changed: result.changed,
    grocery,
  };
}

/** The week's computed list's rows (not his own, not Check you have enough), by key: their words. */
interface ListRows {
  rows: Map<string, string>;
  /** The fromWeb label of the rows that hold an imported recipe's words (review of #399). */
  fromWeb?: string;
}

async function listRows(ctx: ToolsContext, start: string): Promise<ListRows> {
  const week = await computeWeek(ctx, start);
  const rows = week.list.rows.filter((r) => r.kind !== 'own');
  return {
    rows: new Map(rows.map((r) => [r.key, r.measure ? `${r.words} (${r.measure})` : r.words])),
    ...week.fromWeb(rows),
  };
}

/**
 * What a plan change did to the computed list (#392 stage 4a): rows
 * that came on, went off, or changed their amount, in the list's words.
 */
function listChange(before: ListRows, after: ListRows, start: string) {
  const was = before.rows;
  const now = after.rows;
  const on = [...now].filter(([k]) => !was.has(k)).map(([, w]) => w);
  const off = [...was].filter(([k]) => !now.has(k)).map(([, w]) => w);
  const changed = [...now].filter(([k, w]) => was.has(k) && was.get(k) !== w).map(([, w]) => w);
  // A recipe imported from a page: its words are content (review of #399).
  const labels = new Set([before.fromWeb, after.fromWeb].filter((l): l is string => !!l));
  // `list` null as with no list note: the list is the Shopping screen.
  return {
    list: null,
    added: on.length,
    removed: off.length,
    computed: true,
    periodStart: start,
    on,
    off,
    changed,
    ...(labels.size ? { fromWeb: [...labels].join(' ') } : {}),
  };
}

/**
 * The grocery list the plan feeds (#130): the one Kitchen's settings
 * name, else the living note of the Shopping list template.
 */
export async function groceryList(
  ctx: ToolsContext,
  config: KitchenConfig,
): Promise<string | undefined> {
  if (config.groceryList) {
    const named = await ctx.readNote(config.groceryList);
    if (named.exists && named.get('archived') !== true && !inTrash(named.known())) return named.id;
  }
  const shopping = await shoppingTemplate(ctx);
  if (!shopping) return undefined;
  const living = await ctx.queryNotes(ctx.notes().where('fromTemplate', '==', shopping.id));
  const newest = living
    .filter((d) => d.get('archived') !== true && !inTrash(d.known()))
    .sort((a, b) => (millis(b.get('updatedAt')) ?? 0) - (millis(a.get('updatedAt')) ?? 0))[0];
  return newest?.id;
}

/**
 * Why a note's text may not change, when it is the old grocery list
 * note of a week the list's move covers (review of #399, 2026-12-06):
 * once the list is computed nothing reads the note, so a line added or
 * ticked there would be silently lost. Covered are the note Kitchen's
 * settings name as the list and any list made from the Shopping list
 * template for the week the list moved in or later; an older week's
 * list stays as it is. Undefined when the write may go ahead. Reads
 * the mark in `tx`, if given.
 */
export async function movedListRefusal(
  ctx: ToolsContext,
  id: string,
  note: Data,
  tx?: Transaction,
): Promise<string | undefined> {
  // A list note is a plain note, made from the Shopping list template.
  if ((note['kind'] ?? 'text') !== 'text') return undefined;
  const period = note['periodStart'];
  const mark = await ctx.records(schema.KitchenMoveDef).get(schema.LIST_MOVED, tx);
  if (!mark) return undefined;
  const config = await kitchenConfig(ctx);
  const current = await groceryList(ctx, config);
  let covered = id === current;
  if (!covered) {
    const template = await shoppingTemplate(ctx);
    if (!template || note['fromTemplate'] !== template.id) return undefined;
    if (typeof period !== 'string') return undefined;
    const at = millis((mark.value as { movedAt?: unknown } | undefined)?.movedAt);
    const since =
      at === undefined ? undefined : planStartFor(schema.localDate(at), config.weekStart, []);
    covered = since === undefined || period >= since;
  }
  if (!covered) return undefined;
  return (
    `${id} is the old grocery list note, kept as it was: the grocery list is now worked ` +
    'out from the plan and this note is no longer read, so a change here would be lost. Use ' +
    'update_shopping_list to add an item, tick or untick, and get_shopping_list to read it'
  );
}

/** The Shopping list template, if there is one. */
async function shoppingTemplate(ctx: ToolsContext) {
  const templates = await ctx.queryNotes(ctx.notes().where('kind', '==', 'template'));
  return templates.find(
    (d) =>
      d.known()!['title'] === SHOPPING_LIST_NAME &&
      d.get('archived') !== true &&
      !inTrash(d.known()),
  );
}

/**
 * The list a dinner planned into the week starting `start` goes on
 * (#207). A list for an older week is archived, never deleted, and
 * the week gets its own, as the app makes it: the Shopping list
 * template's text without its instructions or Meal plan section, the
 * old list's staples, `periodStart` and the week's name (or the one
 * the phone started already). A list from before #207, with no week,
 * is taken as this week's: its `periodStart` is stamped. A list for
 * this week or a newer one, or one with no template to follow, stays.
 * Returns the list's id and week.
 */
async function weekList(
  ctx: ToolsContext,
  current: string,
  start: string,
): Promise<{ id: string; start: string | undefined }> {
  const [names, shopping] = await Promise.all([ctx.names(), shoppingTemplate(ctx)]);
  return ctx.db.runTransaction(async (tx) => {
    const oldRef = ctx.notes().doc(current);
    const old = await ctx.readNote(current, tx);
    const raw = old.get('periodStart');
    const was = typeof raw === 'string' ? raw : undefined;
    const stay = { id: current, start: was };
    if (!old.exists || old.get('archived') === true || inTrash(old.known())) return stay;
    const title = titleIn(old.get('title'), old.forms) || 'the grocery list';
    if (was === undefined) {
      const update = { ...ctx.stamp(), periodStart: start };
      Note.parse({ ...old.data(), ...update });
      await ctx.writeNote(tx, 'update', oldRef, update);
      tx.set(
        ...ctx.activity('plan_meal', `Made ${title} the list for the week of ${shortDate(start)}`, [
          touched(current, old.data()!, old.forms),
        ]),
      );
      return { id: current, start };
    }
    if (!listIsOlder(was, start)) return stay;
    const own = old.get('fromTemplate');
    const templateId = typeof own === 'string' ? own : shopping?.id;
    const template = templateId ? await ctx.readNote(templateId, tx) : undefined;
    if (!template?.exists || template.get('kind') !== 'template' || inTrash(template.known()))
      return stay;
    // The phone may have started the week's list already, offline.
    let ref = ctx.notes().doc(shoppingListId(start));
    const derived = await ctx.readNote(ref.id, tx);
    const name = shoppingListTitle(start);
    const forms = SEALED_FORMS;
    if (!derived.exists || derived.get('archived') === true || inTrash(derived.known())) {
      if (derived.exists) ref = ctx.notes().doc(newId());
      const body = shoppingListBody(
        String(template.get('body') ?? ''),
        template.get('instructions') as string | undefined,
        String(old.get('body') ?? ''),
      );
      const now = Timestamp.fromMillis(ctx.now());
      const data = Note.parse({
        kind: 'text',
        body,
        title: name,
        titleSource: 'user',
        links: resolveLinks(targetsOf(body), names),
        tags: [],
        fromTemplate: template.id,
        periodStart: start,
        archived: false,
        createdAt: now,
        updatedAt: now,
        ...ctx.by(),
      });
      await ctx.writeNote(tx, 'set', ref, data);
    }
    const archived = { ...ctx.stamp(), archived: true };
    Note.parse({ ...old.data(), ...archived });
    await ctx.writeNote(tx, 'update', oldRef, archived);
    tx.set(
      ...ctx.activity('plan_meal', `Started ${titleIn(name, forms)} and archived ${title}`, [
        touched(ref.id, { title: name }, forms),
        touched(current, old.data()!, old.forms),
      ]),
    );
    return { id: ref.id, start };
  });
}

/**
 * A slot's dishes, as the grocery list needs them (#389): each recipe
 * that exists, its text and its own ratio. None for a slot planning no
 * recipe, or for none at all.
 */
async function dishesOf(
  ctx: ToolsContext,
  slot: Slot | undefined,
  label: string,
  /** Its plan's first day, for its keys in Kitchen's `wrote` (#207). */
  start?: string,
): Promise<PlannedDinner[]> {
  if (!slot?.dishes.length) return [];
  const names = await ctx.names();
  const out: PlannedDinner[] = [];
  for (const [i, dish] of slot.dishes.entries()) {
    const id = names.get(normalizeName(dish.recipe));
    const found = id === undefined ? undefined : await ctx.readNote(id);
    if (found?.get('kind') !== 'recipe') continue;
    // A sealed recipe that does not open says so, rather than shopping for nothing.
    const recipe = found.data()!;
    out.push({
      recipe: dish.recipe,
      recipeBody: String(recipe['body'] ?? ''),
      day: label,
      ratio: dish.ratio,
      ...(start ? { slot: slotKey(start, slot.day, slot.meal) } : {}),
      // The dish the line starts with: what the slot recorded before #389 is its.
      ...(i === 0 && slot.recipe ? { first: true } : {}),
      // A dinner made is not shopped for (2026-12-05).
      ...(slot.made ? { made: true } : {}),
    });
  }
  return out;
}

/**
 * A slot of the plan starting `start` changed (#130): for each dish
 * gone or changed (#389), the lines Kitchen recorded it writing come
 * off while untouched; each new dish's go on and are recorded
 * (`wrote`, #207); a dish left as it was is left alone; and where the list
 * files things is remembered in Kitchen's settings for next time. A
 * dinner planned into a week newer than the list's starts that week's
 * list first (`weekList`, #207); one in an older week feeds no list.
 */
async function replanGrocery(
  ctx: ToolsContext,
  start: string,
  config: KitchenConfig,
  before: Slot | undefined,
  after: Slot | undefined,
  label: string,
  others: readonly Slot[] = [],
): Promise<{ list: string | null; added: number; removed: number }> {
  const [current, from, to, ...rest] = await Promise.all([
    groceryList(ctx, config),
    dishesOf(ctx, before, label, start),
    dishesOf(ctx, after, label, start),
    ...others.map((s) => dishesOf(ctx, s, mealLabel(s.day, s.meal), start)),
  ]);
  if (!current || (!from.length && !to.length)) {
    return { list: current ?? null, added: 0, removed: 0 };
  }
  // A dinner in a week older than the list's feeds no list (#207, 2026-11-09).
  const held = (await ctx.readNote(current)).get('periodStart');
  if (!feedsList(typeof held === 'string' ? held : undefined, start)) {
    return { list: current, added: 0, removed: 0 };
  }
  // Only a dish to shop for starts a week's list: not one of a made dinner.
  const { id: list, start: listStart } = to.some((d) => !d.made)
    ? await weekList(ctx, current, start)
    : { id: current, start: undefined };
  let counts = { added: 0, removed: 0 };
  let sections: Record<string, string> = {};
  let wrote: Record<string, string[]> = config.wrote;
  // The week's key (its first day), not the module's `week` function.
  let week = listStart;
  // What is on hand, or never bought, is not shopped for (#131; #392 stage 3).
  const ings = await ingredientsOf(ctx);
  const have = await notShopped(ctx, ings);
  await ctx.editBody(list, 'plan_meal', (body, title) => {
    sections = listSections(body, ings.key);
    // An ingredient's own section first, then where the list files it.
    const remembered = { ...config.sections, ...ings.sections, ...sections };
    const planned = rest.flat();
    const next = schema.replanGrocery(
      body,
      from,
      to,
      remembered,
      have,
      planned,
      config.wrote,
      ings.key,
    );
    counts = { added: next.added, removed: next.removed };
    wrote = next.wrote;
    if (next.body === body) return undefined;
    const parts = [
      next.added && `added ${plural(next.added, 'line')}`,
      next.removed && `took off ${plural(next.removed, 'line')}`,
    ].filter(Boolean);
    return { body: next.body, summary: `${title}: ${parts.join(' and ')} for ${label}` };
  });
  if (week === undefined) {
    const was = (await ctx.readNote(list)).get('periodStart');
    week = typeof was === 'string' ? was : undefined;
  }
  const learned = { ...config.sections, ...sections };
  // An update, not a merge, so a slot's lines taken off leave the record.
  await ctx.db.doc(paths.modules(ctx.uid)).update({
    'kitchen.config.sections': learned,
    'kitchen.config.wrote': pruneWrote(wrote, week),
    ...(list !== current ? { 'kitchen.config.groceryList': list } : {}),
    updatedAt: Timestamp.fromMillis(ctx.now()),
  });
  return { list, ...counts };
}

/**
 * After a meal (#129): Eric's words on how it went, or what a delivery
 * was and from where, as a line under its slot on the plan; for a
 * recipe, also a dated line under its Notes, and since 2026-12-05
 * (#389) under every dish's Notes when the slot has several, or only
 * the one `recipe` names, which must be a dish of the slot.
 */
export async function logMeal(
  ctx: ToolsContext,
  args: { date: string; meal?: Meal | 'prep'; note: string; recipe?: string },
) {
  await ctx.requireModule('kitchen', 'noting a meal');
  const { start } = await week(ctx, args.date);
  if (await planMoved(ctx)) return logMealMoved(ctx, args, start);
  const meal = args.meal ?? 'dinner';
  if (meal === 'prep') throw new ToolError(`meal must be one of ${MEALS.join(', ')}`);
  const note = args.note.trim();
  if (!note) throw new ToolError('note must have some text');
  const id = planId(start);
  const plan = await ctx.readNote(id);
  if (!plan.exists) throw new ToolError(`no plan for the week of ${start}`);
  const slot = planSlots(String(plan.get('body') ?? ''), start).find(
    (s) => s.date === args.date && s.meal === meal,
  );
  if (!slot) throw new ToolError(`no ${meal} on ${args.date} in the plan`);
  const names = await ctx.names();
  let dishes = slot.dishes;
  // One dish of the slot (#389), checked before anything is written.
  if (args.recipe !== undefined) {
    const wanted = dishName(args.recipe);
    if (!wanted) throw new ToolError('recipe names one recipe of the slot');
    const when = `${slot.day} ${meal} (${shortDate(args.date)})`;
    const dish = slot.dishes.find((d) => normalizeName(d.recipe) === normalizeName(wanted));
    if (!dish) throw new ToolError(`${when} has no ${wanted}: it holds ${dishesSaid(slot)}`);
    await mustBeRecipe(ctx, dish.recipe);
    dishes = [dish];
  }
  await ctx.editBody(id, 'log_meal', (body) => ({
    body: addSlotNote(body, start, slot.day, meal, note),
    summary: `Noted ${slot.day} ${meal} (${shortDate(args.date)}) on the plan`,
  }));
  const recipeIds: string[] = [];
  for (const dish of dishes) {
    const recipe = names.get(normalizeName(dish.recipe));
    if (!recipe || recipeIds.includes(recipe)) continue;
    if ((await ctx.readNote(recipe)).get('kind') !== 'recipe') continue;
    await ctx.editBody(recipe, 'log_meal', (body, title) => ({
      body: addRecipeNote(body, `- ${shortDate(args.date)}: ${note}`),
      summary: `Noted how ${title} went`,
    }));
    recipeIds.push(recipe);
  }
  return { id, day: slot.day, meal, recipeId: recipeIds[0] ?? null, recipeIds };
}

/**
 * What dinners just made used, taken off the pantry (#131), every dish
 * of each (#389); `always` stays.
 */
export async function useUp(ctx: ToolsContext, made: readonly Slot[]): Promise<string[]> {
  if (await pantryMoved(ctx)) return useUpStock(ctx, made);
  const dinners = (await Promise.all(made.map((s) => dishesOf(ctx, s, s.day)))).flat();
  const ings = await ingredientsOf(ctx);
  const keys = new Set(dinners.flatMap((d) => [...recipeKeys(d.recipeBody, ings.key)]));
  // No pantry, or an archived one: nothing to use up (review on #140).
  if (!keys.size || !(await pantryBody(ctx))) return [];
  let used: string[] = [];
  await ctx.editBody(PANTRY_ID, 'check_item', (body) => {
    const next = schema.useUp(body, keys, ings.key);
    used = next.used;
    if (!next.used.length) return undefined;
    return { body: next.body, summary: `Took ${next.used.join(', ')} off what is on hand` };
  });
  return used;
}

/**
 * A dinner made, once the pantry is stock (#392 stage 3, 2026-12-06):
 * each `have` ingredient its recipes surely use (pinned, tied, or by one
 * of its names) goes `out`; an `always` one stays, and a line only
 * probably an ingredient marks nothing. One write, its summary naming
 * no ingredient. Gives the first names of those marked out.
 */
async function useUpStock(ctx: ToolsContext, made: readonly Slot[]): Promise<string[]> {
  const names = await ctx.names();
  return useUpIds(
    ctx,
    made.flatMap((s) => s.dishes.flatMap((d) => names.get(normalizeName(d.recipe)) ?? [])),
  );
}

/**
 * The stock use-up by the recipes' ids: a week's slot names its dishes
 * so once the plan has moved (#392 stage 4b, 2026-12-06), and the
 * pantry moved before it.
 */
export async function useUpIds(ctx: ToolsContext, recipeIds: readonly string[]): Promise<string[]> {
  const ids = [...new Set(recipeIds)];
  if (!ids.length) return [];
  const pinKey = await ctx.codec
    .keyed('recipe', (key) => (text: string) => recipeItemKey(key, text))
    .catch(() => undefined);
  const recipes: UsedRecipe[] = [];
  for (const id of ids) {
    const doc = await ctx.readNote(id);
    if (!doc.exists || doc.locked || doc.get('kind') !== 'recipe') continue;
    const raw = (doc.get('meta') as Record<string, unknown> | undefined)?.['recipe'];
    const parsed = raw === undefined ? undefined : RecipeMetaDef.schema.safeParse(raw);
    recipes.push({
      body: String(doc.get('body') ?? ''),
      ...(parsed?.success ? { pins: parsed.data as RecipeMetaValue } : {}),
      ...(pinKey ? { pinKey } : {}),
    });
  }
  const ings = await ingredientsOf(ctx);
  const used = usedStock(recipes, ings.list);
  await writeStock(
    ctx,
    used.ids.map((id) => ({
      id,
      stock: 'out' as const,
      ...(ings.list.find((i) => i.id === id)?.amount !== undefined ? { amount: null } : {}),
    })),
    {
      tool: 'check_item',
      summary: `Marked ${plural(used.ids.length, 'ingredient')} out, used by a dinner made`,
    },
  );
  return used.names;
}

/**
 * What a planned dinner does not shop for (#131; #392 stage 3): what is
 * on hand, from stock once the pantry has moved and from the pantry note
 * before, and what is never bought.
 */
async function notShopped(ctx: ToolsContext, ings: Ingredients): Promise<Set<string>> {
  const have = (await pantryMoved(ctx))
    ? stockOnHand(ings.list, ings.index)
    : onHand(await pantryBody(ctx), ings.key);
  for (const k of neverBought(ings.list, ings.index)) have.add(k);
  return have;
}

/** The pantry's text, or '' while there is none. */
async function pantryBody(ctx: ToolsContext): Promise<string> {
  const doc = await ctx.readNote(PANTRY_ID);
  const live = doc.exists && doc.get('archived') !== true && !inTrash(doc.known());
  return live ? String(doc.get('body') ?? '') : '';
}

/**
 * The pantry, made if missing (#131): its name and the store's
 * sections. An archived one is brought back, its text as it was.
 * Says whether it made the pantry.
 */
async function ensurePantry(ctx: ToolsContext): Promise<boolean | 'moved'> {
  return ctx.db.runTransaction(async (tx) => {
    // Read in the transaction (2026-12-06, review of #398): a move that
    // commits after update_pantry's first look must not leave the
    // archived note unarchived, nor a fresh one made beside the stock.
    if (await pantryMoved(ctx, tx)) return 'moved';
    const ref = ctx.notes().doc(PANTRY_ID);
    const doc = await ctx.readNote(PANTRY_ID, tx);
    if (doc.exists) {
      if (doc.get('archived') === true) {
        await ctx.writeNote(tx, 'update', ref, { archived: false, ...ctx.stamp() });
      }
      return false;
    }
    const now = Timestamp.fromMillis(ctx.now());
    await ctx.writeNote(
      tx,
      'set',
      ref,
      Note.parse({
        kind: 'pantry',
        body: PANTRY_BODY,
        title: PANTRY_TITLE,
        titleSource: 'user',
        links: [],
        tags: [],
        archived: false,
        createdAt: now,
        updatedAt: now,
        ...ctx.by(),
      }),
    );
    return true;
  });
}

/**
 * Recipes to suggest (#132): not made in the week before `date`, most
 * of what they need on hand first, then the longest since made. Each
 * says what would need buying.
 */
export async function suggestRecipes(ctx: ToolsContext, args: { date: string; limit?: number }) {
  await ctx.requireModule('kitchen', 'suggesting recipes');
  if (!isIsoDate(args.date)) throw new ToolError('date must be a calendar date, YYYY-MM-DD');
  const [recipes, plans, ings] = await Promise.all([
    ctx.queryNotes(ctx.notes().where('kind', '==', 'recipe')),
    ctx.queryNotes(ctx.notes().where('kind', '==', 'mealplan')),
    ingredientsOf(ctx),
  ]);
  const have = await notShopped(ctx, ings);
  const live = (d: NoteSnap) => d.get('archived') !== true && d.get('deletedAt') === undefined;
  // Once the plan has moved (#392 stage 4b, 2026-12-06) what was made is
  // the weeks' made slots, by recipe id, said under each title now.
  const moved = await planMoved(ctx);
  // Sealed recipes and plans that do not open are left out, and counted.
  const skipped = [...recipes, ...(moved ? [] : plans)].filter((d) => live(d) && d.locked).length;
  const open = (d: NoteSnap) => live(d) && !d.locked;
  const made = moved
    ? schema.madeByTitle(await madeFromWeeks(ctx), (await recipeBook(ctx)).titleOf)
    : madeHistory(
        plans.filter(open).map((d) => ({
          body: String(d.get('body') ?? ''),
          periodStart: d.get('periodStart') as string | undefined,
        })),
      );
  const suggested = schema.suggestRecipes(
    recipes.filter(open).map((d) => ({
      id: d.id,
      title: String(d.get('title') ?? ''),
      body: String(d.get('body') ?? ''),
    })),
    made,
    have,
    args.date,
    Math.min(Math.max(1, args.limit ?? 5), 20),
    ings.key,
  );
  return withSkipped(suggested, skipped, 'read');
}

/**
 * What is on hand (#131): each item, its amount as written, always, its
 * section, and since #392 stage 2b (2026-12-05) `also`, the other names
 * its ingredient knows it by.
 */
export async function getPantry(ctx: ToolsContext, _args: object = {}) {
  await ctx.requireModule('kitchen', 'reading what is on hand');
  // Moved (#392 stage 3): the ingredients on hand, each with its stock,
  // and those out by name; the shape as before, plus `stock` and `out`.
  if (await pantryMoved(ctx)) {
    const ings = await ingredientsOf(ctx);
    return {
      id: PANTRY_ID,
      exists: true,
      moved: true,
      // Never bought is not on hand, as On hand shows it (review of #398).
      items: stockItems(ings.list.filter((i) => !i.never)).map(({ id: _, also, ...p }) =>
        also.length ? { ...p, also } : p,
      ),
      out: ings.list.filter((i) => i.stock === 'out').map((i) => i.names[0]),
    };
  }
  const [body, ings] = await Promise.all([pantryBody(ctx), ingredientsOf(ctx)]);
  return {
    id: PANTRY_ID,
    exists: body !== '',
    items: pantryItems(body, ings.key).map(({ line: _, key: __, ...p }) => {
      const also = alsoOf(ings, p.item);
      return also.length ? { ...p, also } : p;
    }),
  };
}

/**
 * Changes what is on hand (#131): items added (to a section, with an
 * amount or always), removed, or marked always. Only the lines named
 * change. The pantry is made if missing. Since #392 stage 2b
 * (2026-12-05) `also` gives an item's ingredient other names (made if
 * none has the item's name), written first, so the edit matches by them.
 */
export async function updatePantry(
  ctx: ToolsContext,
  args: {
    add?: { item: string; amount?: string; always?: boolean; section?: string }[];
    remove?: string[];
    always?: string[];
    also?: { item: string; names: string[] }[];
  },
) {
  await ctx.requireModule('kitchen', 'changing what is on hand');
  const { also = [], ...lines } = args;
  if (!args.add?.length && !args.remove?.length && !args.always?.length && !also.length) {
    throw new ToolError('say what to add, remove, mark always or call by another name');
  }
  await addAlso(ctx, also);
  if (!lines.add?.length && !lines.remove?.length && !lines.always?.length) {
    return { changed: true, ...(await getPantry(ctx)) };
  }
  // Moved (#392 stage 3): the ingredients' stock, never the old note.
  const toStock = async () => {
    const ings = await ingredientsOf(ctx);
    const idOf = await ctx.codec.keyed(
      'ingredient',
      (key) => (name: string) => ingredientId(key, name),
    );
    const plan = editStock(lines, ings.list, idOf);
    if ('refused' in plan) throw new ToolError(plan.refused);
    const parts = [
      lines.add?.length && `added ${plural(lines.add.length, 'item')}`,
      lines.remove?.length && `took off ${plural(lines.remove.length, 'item')}`,
      lines.always?.length && `marked ${plural(lines.always.length, 'item')} always`,
    ].filter(Boolean);
    // Counts, never names: an ingredient's names are sealed.
    await writeStock(ctx, plan.writes, {
      tool: 'update_pantry',
      summary: `On hand: ${parts.join('; ')}`,
    });
    return { changed: plan.writes.length > 0 || also.length > 0, ...(await getPantry(ctx)) };
  };
  if (await pantryMoved(ctx)) return toStock();
  // The mark read again inside ensurePantry's transaction (review of
  // #398); a move after it archives the note, which editBody refuses.
  const made = await ensurePantry(ctx);
  if (made === 'moved') return toStock();
  const ings = await ingredientsOf(ctx);
  const result = await ctx.editBody(
    PANTRY_ID,
    'update_pantry',
    (body) => {
      const next = editPantry(body, lines, ings.key);
      if (next === body) return undefined;
      const parts = [
        args.add?.length && `added ${args.add.map((a) => a.item).join(', ')}`,
        args.remove?.length && `took off ${args.remove.join(', ')}`,
        args.always?.length && `marked ${args.always.join(', ')} always`,
      ].filter(Boolean);
      return { body: next, summary: `On hand: ${parts.join('; ')}` };
    },
    { made },
  );
  return { changed: result.changed || also.length > 0, ...(await getPantry(ctx)) };
}
