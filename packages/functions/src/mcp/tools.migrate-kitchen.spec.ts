import {
  IngredientDef,
  KitchenWeekDef,
  PANTRY_ID,
  type IngredientValue,
  aadFor,
  ingredientId,
  isSealed,
  INGREDIENT_NAME_MAX,
  newDataKey,
  noPlanCounts,
  readRecord,
  recipeItemKey,
  sealRecord,
  sealText,
} from '@mossgoblin/schema';
import { Timestamp } from 'firebase-admin/firestore';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { type Store, fakeDb } from '../testing/fake-firestore';
import { TEST_KEY, openedNote, testKeyFor } from '../testing/test-key';
import { NotesTools } from './tools';

// Kitchen's move to its new data, the recipes part (#392 stage 2c,
// 2026-12-05), as the migrateKitchen callable runs it: the dry run's
// counts and nothing written; the run's ingredients, ties and activity
// entries; pins and "probably" left; every recipe's body, title and
// source untouched; a second run changing nothing; a recipe that will
// not open refused by id while the rest go on; a run stopped for time
// resuming. Against the small in-memory Firestore, with the spec key.

const UID = 'u1';
const T = Date.parse('2026-12-05T14:00:00Z');
type Data = Record<string, unknown>;

let store: Store;

const notePath = (id: string) => `users/${UID}/notes/${id}`;
const ingPath = (id: string) => `users/${UID}/ingredients/${id}`;
const MODULES = `users/${UID}/settings/modules`;
const idOf = (name: string) => ingredientId(TEST_KEY, name);
const keyOf = (line: string) => recipeItemKey(TEST_KEY, line);
const ingredient = (name: string) => {
  const raw = store.get(ingPath(idOf(name)));
  return raw
    ? readRecord<IngredientValue>(IngredientDef, raw, { key: TEST_KEY, uid: UID, id: idOf(name) })
        .value
    : undefined;
};
const ingredientPaths = () => [...store.keys()].filter((p) => p.includes('/ingredients/'));
const activity = () =>
  [...store.entries()].filter(([p]) => p.startsWith(`users/${UID}/activity/`)).map(([, d]) => d);
const meta = (id: string) =>
  (openedNote(UID, id, store.get(notePath(id)))!['meta'] as Data | undefined)?.['recipe'] as
    Data | undefined;

// Words that must never reach a result, a summary or a log.
const WORDS = /olive|EVOO|basil|onion|garlic|flour|Pesto|Soup|Produce/;

function put(id: string, body: string, over: Data = {}) {
  store.set(notePath(id), {
    kind: 'recipe',
    body,
    title: id === 'r1' ? 'Pesto' : 'Soup',
    titleSource: 'user',
    source: { url: 'https://example.com/r' },
    links: [],
    tags: [],
    archived: false,
    createdAt: Timestamp.fromMillis(T - 60_000),
    updatedAt: Timestamp.fromMillis(T - 60_000),
    updatedBy: 'user',
    deviceId: 'phone',
    ...over,
  });
}

/** An ingredient stored as the app stores one, at `id`, with `names`; for cases no tool makes. */
function putIngredient(id: string, names: string[], over: Data = {}) {
  store.set(
    ingPath(id),
    sealRecord(IngredientDef, TEST_KEY, UID, id, {
      v: 1,
      names,
      createdAt: Timestamp.fromMillis(T),
      updatedAt: Timestamp.fromMillis(T),
      updatedBy: 'user',
      ...over,
    }),
  );
}

const MARK = `users/${UID}/kitchenMoves/pantry`;
const NO_PANTRY = {
  items: 0,
  matched: 0,
  created: 0,
  near: 0,
  left: 0,
  long: 0,
  otherNotes: 0,
  notItems: { headings: 0, checkboxes: 0, other: 0 },
};

const LIST_MARK = `users/${UID}/kitchenMoves/list`;
const NO_LIST = { lines: 0, bought: 0, own: 0, planned: 0, left: 0, staples: 0, staplesUnsure: 0 };

const body = (...lines: string[]) =>
  `## Ingredients\n\n${lines.map((l) => `- ${l}`).join('\n')}\n\n## Method\n\n1. Cook.\n`;

function tools() {
  let t = T;
  return new NotesTools(fakeDb(store), UID, () => (t += 1000), undefined, undefined, testKeyFor);
}

/** The text fields of every recipe as stored, to compare before and after. */
const texts = () =>
  Object.fromEntries(
    [...store.entries()]
      .filter(([p]) => p.startsWith(`users/${UID}/notes/`))
      .map(([p, d]) => [p, { body: d['body'], title: d['title'], source: d['source'] }]),
  );

beforeEach(() => {
  store = new Map();
  store.set(MODULES, {
    kitchen: { enabled: true, config: { sections: { onions: 'Produce' } } },
    updatedAt: Timestamp.fromMillis(T),
  });
});

/** Olive oil (also EVOO) and basil, made through the tool, and two recipes. */
async function garden() {
  const t = tools();
  await t.updateIngredient({ name: 'olive oil', also: ['EVOO'] });
  await t.updateIngredient({ name: 'basil' });
  put('r1', body('2 tbsp olive oil', '1 bunch fresh basil', '2 onions, sliced', '3 cloves garlic'));
  put('r2', body('1 tbsp EVOO', '1 onion', '1 cup flour'));
  return t;
}

describe('the dry run', () => {
  it('counts what a run would do and writes nothing, naming nothing', async () => {
    await garden();
    const before = new Map(store);
    const result = await tools().migrateKitchen({});
    expect(result).toEqual({
      dryRun: true,
      recipes: 2,
      done: 0,
      todo: 2,
      // "onions" made for r1 is known to r2 only by a near key: probably.
      items: { exact: 1, otherName: 1, probably: 2, none: 3, pinned: 0 },
      created: 3,
      refused: { count: 0, ids: [] },
      left: 0,
      // No pantry note: the move would only mark On hand as stock.
      pantry: { state: 'todo', note: false, counts: NO_PANTRY },
      // No list note: the move would only mark the list computed.
      list: { state: 'todo', note: false, counts: NO_LIST },
      // No plan notes: the move would only mark the plan as the weeks'.
      plan: { state: 'todo', counts: noPlanCounts() },
    });
    expect(store).toEqual(before);
    expect(JSON.stringify(result)).not.toMatch(WORDS);
  });

  it('is refused while Kitchen is off', async () => {
    await garden();
    store.set(MODULES, { kitchen: { enabled: false }, updatedAt: Timestamp.fromMillis(T) });
    await expect(tools().migrateKitchen({})).rejects.toThrow(/Kitchen/);
  });
});

describe('the run', () => {
  it('makes the ingredients, ties the sure lines, and leaves every text as it was', async () => {
    await garden();
    const before = texts();
    const dry = await tools().migrateKitchen({});
    const result = await tools().migrateKitchen({ run: true });
    expect(result).toMatchObject({
      dryRun: false,
      recipes: 2,
      todo: 2,
      items: dry.items,
      created: dry.created,
      refused: { count: 0, ids: [] },
    });
    const runId = result.runId!;
    expect(runId).toMatch(/^[A-Za-z0-9]{20}$/);
    // Body, title and source of every recipe untouched.
    expect(texts()).toEqual(before);

    // Made, named as the parser reads the item, filed where Kitchen
    // learned it, nothing else guessed; the names sealed.
    expect(ingredient('onions')).toMatchObject({ names: ['onions'], section: 'Produce' });
    expect(ingredient('garlic')).toMatchObject({ names: ['garlic'] });
    for (const name of ['onions', 'garlic', 'flour']) {
      const made = ingredient(name)!;
      expect(made).toMatchObject({ v: 1, updatedBy: 'claude', agent: 'migration' });
      for (const f of ['sold', 'from', 'never', 'stock', 'amount', 'weekly']) {
        expect(made).not.toHaveProperty(f);
      }
      expect(
        (store.get(ingPath(idOf(name)))!['names'] as unknown[]).every((n) => isSealed(n)),
      ).toBe(true);
    }
    expect(ingredient('garlic')).not.toHaveProperty('section');

    // Ties in the meta, at v 1 and marked with the run; the probable
    // match ("fresh basil", "1 onion" beside "onions") tied to nothing.
    expect(meta('r1')).toEqual({
      v: 1,
      migrated: runId,
      items: {
        [keyOf('2 tbsp olive oil')]: idOf('olive oil'),
        [keyOf('2 onions')]: idOf('onions'),
        [keyOf('3 cloves garlic')]: idOf('garlic'),
      },
    });
    expect(meta('r2')).toEqual({
      v: 1,
      migrated: runId,
      items: { [keyOf('1 tbsp EVOO')]: idOf('olive oil'), [keyOf('1 cup flour')]: idOf('flour') },
    });

    // One entry for the run (review of #397, 2026-12-06), its counts,
    // naming the run and no ingredient, as `migration`.
    const entries = activity().filter((a) => a['tool'] === 'migrate_kitchen');
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      agent: 'migration',
      migration: runId,
      notes: [],
      summary:
        "Moved 2 recipes to Kitchen's new data: tied 5 ingredient lines, added 3 ingredients; " +
        'kept what is on hand on ingredients from now on; made the grocery list worked out ' +
        "from the plan; kept the plan on Kitchen's weeks from now on",
    });
    expect(String(entries[0]['summary'])).not.toMatch(WORDS);
    // The recipe says who wrote its meta.
    expect(store.get(notePath('r1'))).toMatchObject({
      updatedBy: 'claude',
      agent: 'migration',
      deviceId: 'agent:migration',
    });
  });

  it('changes nothing when run again, and counts the recipes done', async () => {
    await garden();
    await tools().migrateKitchen({ run: true });
    const before = new Map(store);
    const again = await tools().migrateKitchen({ run: true });
    expect(again).toMatchObject({ recipes: 2, done: 2, todo: 0, created: 0 });
    expect(store).toEqual(before);
    const dry = await tools().migrateKitchen({});
    expect(dry).toMatchObject({ done: 2, todo: 0, created: 0 });
  });

  it('never overwrites a pin, ties again when forced, and keeps an ingredient already there', async () => {
    const t = await garden();
    // Eric pinned garlic to basil (a test of the pin, not of sense).
    await t.updateNote({ id: 'r1', ingredients: [{ item: 'garlic', ingredient: 'basil' }] });
    // A document at the id the run would make for flour, which does not
    // open here (another device's, sealed with another key): left as it is.
    const theirs = {
      v: 1,
      names: [sealText(newDataKey(), new TextEncoder().encode('elsewhere'), 'flour')],
      createdAt: Timestamp.fromMillis(T),
      updatedAt: Timestamp.fromMillis(T),
      updatedBy: 'user',
    };
    store.set(ingPath(idOf('flour')), theirs);
    const first = await tools().migrateKitchen({ run: true });
    expect(first).toMatchObject({ todo: 2, created: 1 });
    expect(first.items.pinned).toBe(1);
    expect(store.get(ingPath(idOf('flour')))).toEqual(theirs);
    expect(ingredient('garlic')).toBeUndefined();
    const r1 = meta('r1')!;
    expect((r1['items'] as Data)[keyOf('3 cloves garlic')]).toBe(idOf('basil'));
    expect(r1['pins']).toEqual({ [keyOf('3 cloves garlic')]: true });
    expect((meta('r2')!['items'] as Data)[keyOf('1 cup flour')]).toBe(idOf('flour'));

    // A tie the names no longer make (EVOO taken off olive oil, which
    // is made again with its one name): a forced run removes it, and
    // keeps the pin.
    store.delete(ingPath(idOf('olive oil')));
    await t.updateIngredient({ name: 'olive oil' });
    const forced = await tools().migrateKitchen({ run: true, force: true });
    expect(forced).toMatchObject({ done: 0, todo: 2 });
    expect((meta('r1')!['items'] as Data)[keyOf('3 cloves garlic')]).toBe(idOf('basil'));
    expect(meta('r1')!['pins']).toEqual({ [keyOf('3 cloves garlic')]: true });
    expect(meta('r1')!['migrated']).toBe(forced.runId);
    // EVOO is new again: made an ingredient of its own and tied to it.
    expect((meta('r2')!['items'] as Data)[keyOf('1 tbsp EVOO')]).toBe(idOf('EVOO'));
  });

  it('removes on a forced run a tie the names no longer make, leaving the line to check', async () => {
    const t = await garden();
    await tools().migrateKitchen({ run: true });
    expect(
      ((await t.getNote({ id: 'r2' })) as { ingredients: { how?: string }[] }).ingredients[0].how,
    ).toBe('tied');
    // Olive oil made again without EVOO, and "EVOO" now claimed by two,
    // so the line is only probably either and no tie of it is trusted.
    store.delete(ingPath(idOf('olive oil')));
    await t.updateIngredient({ name: 'olive oil' });
    putIngredient('i-' + 'a'.repeat(22), ['oil', 'EVOO']);
    putIngredient('i-' + 'b'.repeat(22), ['grapeseed oil', 'EVOO']);
    const read = (await t.getNote({ id: 'r2' })) as { ingredients: { how?: string }[] };
    expect(read.ingredients[0].how).toBe('probably');
    const forced = await tools().migrateKitchen({ run: true, force: true });
    expect(forced.items.probably).toBeGreaterThan(0);
    expect(meta('r2')!['items'] as Data).not.toHaveProperty(keyOf('1 tbsp EVOO'));
    expect(meta('r2')!['migrated']).toBe(forced.runId);
  });

  it('never ties a name two ingredients claim', async () => {
    putIngredient('i-' + 'a'.repeat(22), ['black pepper', 'pepper']);
    putIngredient('i-' + 'b'.repeat(22), ['bell pepper', 'pepper']);
    put('r1', body('1 tsp pepper', '1 bell pepper'));
    const result = await tools().migrateKitchen({ run: true });
    expect(result).toMatchObject({ created: 0, items: { probably: 1, exact: 1 } });
    expect(meta('r1')!['items']).toEqual({ [keyOf('1 bell pepper')]: 'i-' + 'b'.repeat(22) });
  });

  it('makes one ingredient for onion and onions in one recipe', async () => {
    put('r1', body('1 onion', '2 onions, sliced'));
    const result = await tools().migrateKitchen({ run: true });
    expect(result).toMatchObject({ created: 1, items: { none: 1, probably: 1 } });
    expect(ingredientPaths()).toEqual([ingPath(idOf('onion'))]);
  });

  it('plans a recipe from the text its transaction read, not the one first listed', async () => {
    await garden();
    // r2 is rewritten after the run has listed the recipes, before its turn.
    let turn = 0;
    const result = await tools().migrateKitchen({
      run: true,
      stop: () => {
        if (turn++ === 1) put('r2', body('1 lemon'));
        return false;
      },
    });
    expect(result.todo).toBe(2);
    expect(meta('r2')!['items']).toEqual({ [keyOf('1 lemon')]: idOf('lemon') });
    expect(ingredient('flour')).toBeUndefined();
    expect(ingredient('lemon')).toMatchObject({ names: ['lemon'] });
  });

  it("reads the ingredients again mid-run, so another tab's are known", async () => {
    put('r1', body('1 tsp salt'));
    put('r2', body('1 onion'));
    let turn = 0;
    const result = await tools().migrateKitchen({
      run: true,
      refreshEvery: 1,
      stop: () => {
        // Another tab makes "onions" while r1 is being moved.
        if (turn++ === 1) putIngredient(idOf('onions'), ['onions']);
        return false;
      },
    });
    // "1 onion" is only probably the other tab's onions: no second one.
    expect(result).toMatchObject({ created: 1, items: { none: 1, probably: 1 } });
    expect(ingredient('onion')).toBeUndefined();
  });

  it('refuses a recipe that will not open or does not read, by id, and does the rest', async () => {
    await garden();
    const other = newDataKey();
    put('r3', sealText(other, aadFor(UID, 'r3', 'body'), body('1 lemon')));
    put('r4', body('1 lemon'), { meta: { recipe: { v: 1, items: 'not a map' } } });
    const before = { r3: store.get(notePath('r3')), r4: store.get(notePath('r4')) };
    const dry = await tools().migrateKitchen({});
    expect(dry.refused).toEqual({ count: 2, ids: ['r3', 'r4'] });
    const result = await tools().migrateKitchen({ run: true });
    expect(result).toMatchObject({ todo: 2, refused: { count: 2, ids: ['r3', 'r4'] } });
    expect(store.get(notePath('r3'))).toEqual(before.r3);
    expect(store.get(notePath('r4'))).toEqual(before.r4);
    expect(meta('r1')!['migrated']).toBe(result.runId);
    expect(ingredient('lemon')).toBeUndefined();
  });

  it('stops for time before the next recipe, says how many are left, and resumes', async () => {
    await garden();
    let calls = 0;
    // r3 refused and r0 done already: neither is left to do.
    put('r0', body('1 lemon'), { meta: { recipe: { v: 1, items: {}, migrated: 'old' } } });
    put('r3', sealText(newDataKey(), aadFor(UID, 'r3', 'body'), body('1 lemon')));
    const first = await tools().migrateKitchen({ run: true, stop: () => calls++ > 0 });
    expect(first).toMatchObject({ done: 1, todo: 1, left: 1 });
    expect(meta('r1')!['migrated']).toBe(first.runId);
    expect(meta('r2')).toBeUndefined();
    const rest = await tools().migrateKitchen({ run: true });
    expect(rest).toMatchObject({ done: 2, todo: 1, left: 0, refused: { count: 1 } });
    expect(meta('r2')!['migrated']).toBe(rest.runId);
    expect(ingredientPaths()).toHaveLength(5);
  });

  it('marks a recipe with no ingredient lines done, items empty so #396 reads it', async () => {
    put('r1', '## Ingredients\n\n## Method\n\n## Notes\n\nThe weekly fish.\n');
    const result = await tools().migrateKitchen({ run: true });
    expect(result).toMatchObject({ todo: 1, created: 0 });
    expect(meta('r1')).toEqual({ v: 1, items: {}, migrated: result.runId });
    expect(activity().map((a) => a['summary'])).toEqual([
      "Moved 1 recipe to Kitchen's new data: tied 0 ingredient lines, added 0 ingredients; " +
        'kept what is on hand on ingredients from now on; made the grocery list worked out ' +
        "from the plan; kept the plan on Kitchen's weeks from now on",
    ]);
  });

  it('leaves a recipe in Trash alone', async () => {
    put('r1', body('1 lemon'), { deletedAt: Timestamp.fromMillis(T) });
    const before = new Map(store);
    expect(await tools().migrateKitchen({ run: true })).toMatchObject({ recipes: 0, todo: 0 });
    // Only the marks, the section order and the run's entry are new.
    expect(store.get(notePath('r1'))).toEqual(before.get(notePath('r1')));
    expect([...store.keys()].filter((k) => !before.has(k)).sort()).toEqual([
      expect.stringMatching(new RegExp(`^users/${UID}/activity/`)),
      LIST_MARK,
      MARK,
      `users/${UID}/kitchenMoves/plan`,
      // The learned sections' order, kept before the move deletes them (#392 stage 4b).
      `users/${UID}/kitchenSettings/kitchen`,
    ]);
  });
});

// The pantry part (#392 stage 3, 2026-12-06): after every recipe, in
// one transaction, each item of the pantry note becomes its
// ingredient's stock, the mark is written, and the note is archived
// with meta.pantry, its text as it was.
describe('the pantry', () => {
  const PANTRY = [
    '## Produce',
    '',
    '- onions: 3',
    '- basil',
    '',
    '## Dry goods',
    '',
    '- EVOO: always',
    '- [ ] buy a new jar',
    '',
    'Some words of his.',
    '',
  ].join('\n');

  function putPantry(text = PANTRY, over: Data = {}) {
    store.set(notePath(PANTRY_ID), {
      kind: 'pantry',
      body: text,
      title: 'On hand',
      titleSource: 'user',
      links: [],
      tags: [],
      archived: false,
      createdAt: Timestamp.fromMillis(T - 60_000),
      updatedAt: Timestamp.fromMillis(T - 60_000),
      updatedBy: 'user',
      deviceId: 'phone',
      ...over,
    });
  }
  const pantryNote = () => openedNote(UID, PANTRY_ID, store.get(notePath(PANTRY_ID)))!;

  it('counts the move in the dry run, writing nothing, naming nothing', async () => {
    await garden();
    putPantry();
    const before = new Map(store);
    const dry = await tools().migrateKitchen({});
    expect(dry.pantry).toEqual({
      state: 'todo',
      note: true,
      // onions is one the recipes' move makes: matched by its name too.
      counts: {
        items: 3,
        matched: 3,
        created: 0,
        near: 0,
        left: 0,
        long: 0,
        otherNotes: 0,
        notItems: { headings: 0, checkboxes: 1, other: 1 },
      },
    });
    expect(store).toEqual(before);
    expect(JSON.stringify(dry)).not.toMatch(WORDS);
  });

  it('moves each item to its ingredient’s stock, archives the note, and keeps its text', async () => {
    await garden();
    putPantry();
    const result = await tools().migrateKitchen({ run: true });
    expect(result.pantry).toMatchObject({
      state: 'now',
      note: true,
      counts: { items: 3, left: 0 },
    });
    expect(ingredient('onions')).toMatchObject({ stock: 'have', amount: '3', section: 'Produce' });
    expect(ingredient('basil')).toMatchObject({ stock: 'have', section: 'Produce' });
    expect(ingredient('olive oil')).toMatchObject({ stock: 'always', section: 'Dry goods' });
    expect(ingredient('olive oil')).not.toHaveProperty('amount');
    // The text is untouched; the note is archived and says so.
    const note = pantryNote();
    expect(note['body']).toBe(PANTRY);
    expect(note['title']).toBe('On hand');
    expect(note['archived']).toBe(true);
    expect((note['meta'] as Data)['pantry']).toEqual({ v: 1, migrated: result.runId });
    expect(store.get(MARK)).toMatchObject({ v: 1, run: result.runId });
    const entries = activity().filter((a) => a['tool'] === 'migrate_kitchen');
    expect(entries).toHaveLength(1);
    expect(String(entries[0]['summary'])).toContain('moved 3 items on hand to ingredients');
    expect(String(entries[0]['summary'])).not.toMatch(WORDS);
  });

  it('changes nothing when run again', async () => {
    await garden();
    putPantry();
    await tools().migrateKitchen({ run: true });
    const before = new Map(store);
    const again = await tools().migrateKitchen({ run: true });
    expect(again.pantry).toEqual({ state: 'moved', note: false, counts: NO_PANTRY });
    expect(store).toEqual(before);
    expect((await tools().migrateKitchen({})).pantry.state).toBe('moved');
  });

  it('never merges an item into a clashing or probable ingredient', async () => {
    putIngredient('i-' + 'a'.repeat(22), ['limes']);
    putIngredient('i-' + 'b'.repeat(22), ['limes']);
    putIngredient(idOf('onion'), ['onion'], { stock: 'out' });
    putPantry('## Fruit\n\n- limes\n- onions\n');
    const result = await tools().migrateKitchen({ run: true });
    expect(result.pantry.counts).toMatchObject({ items: 2, left: 1, created: 1, near: 1 });
    const read = (id: string) =>
      readRecord<IngredientValue>(IngredientDef, store.get(ingPath(id))!, {
        key: TEST_KEY,
        uid: UID,
        id,
      }).value;
    expect(read('i-' + 'a'.repeat(22))).not.toHaveProperty('stock');
    expect(read('i-' + 'b'.repeat(22))).not.toHaveProperty('stock');
    expect(ingredient('onion')).toMatchObject({ stock: 'out' });
    expect(ingredient('onions')).toMatchObject({ names: ['onions'], stock: 'have' });
  });

  it('waits for the recipes when a run stops for time', async () => {
    await garden();
    putPantry();
    let calls = 0;
    const first = await tools().migrateKitchen({ run: true, stop: () => calls++ > 0 });
    expect(first.left).toBe(1);
    expect(first.pantry.state).toBe('waiting');
    expect(store.has(MARK)).toBe(false);
    expect(pantryNote()['archived']).toBe(false);
  });

  it('refuses a pantry note that will not open, writing nothing of it', async () => {
    putPantry(sealText(newDataKey(), aadFor(UID, PANTRY_ID, 'body'), PANTRY));
    const before = store.get(notePath(PANTRY_ID));
    const result = await tools().migrateKitchen({ run: true });
    expect(result.pantry).toMatchObject({ state: 'refused', note: true });
    expect(JSON.stringify(result)).not.toMatch(WORDS);
    expect(store.has(MARK)).toBe(false);
    expect(store.get(notePath(PANTRY_ID))).toEqual(before);
  });

  // Review of #398 (2026-12-06): the dry run says what the run would do.
  it('refuses in the dry run as the run does, for an ingredient that does not read', async () => {
    putPantry('## Fruit\n\n- limes\n');
    const id = 'i-' + 'c'.repeat(22);
    store.set(
      ingPath(id),
      sealRecord(IngredientDef, newDataKey(), UID, id, {
        v: 1,
        names: ['quince'],
        createdAt: Timestamp.fromMillis(T),
        updatedAt: Timestamp.fromMillis(T),
        updatedBy: 'user',
      }),
    );
    const refused = {
      state: 'refused',
      note: true,
      counts: NO_PANTRY,
      refused: `ingredient ${id} does not read here`,
    };
    expect((await tools().migrateKitchen({})).pantry).toEqual(refused);
    expect((await tools().migrateKitchen({ run: true })).pantry).toEqual(refused);
    expect(store.has(MARK)).toBe(false);
  });

  it('leaves a line too long for an ingredient in the note, counted, and moves the rest', async () => {
    const long = 'l'.repeat(INGREDIENT_NAME_MAX + 1);
    putPantry(`## Fruit\n\n- ${long}\n- limes: ${'2'.repeat(300)}\n- quinces\n`);
    const dry = await tools().migrateKitchen({});
    expect(dry.pantry.counts).toMatchObject({ items: 3, left: 2, long: 2, created: 1 });
    const result = await tools().migrateKitchen({ run: true });
    expect(result.pantry).toMatchObject({ state: 'now', counts: { left: 2, long: 2 } });
    expect(ingredient('quinces')).toMatchObject({ stock: 'have' });
    expect(pantryNote()['body']).toContain(long);
  });

  it('moves only the note at id pantry, and counts another pantry note as left', async () => {
    putPantry('## Fruit\n\n- limes\n');
    store.set(notePath('p2'), { ...store.get(notePath(PANTRY_ID))!, body: '- figs\n' });
    const dry = await tools().migrateKitchen({});
    expect(dry.pantry.counts).toMatchObject({ items: 1, otherNotes: 1 });
    const result = await tools().migrateKitchen({ run: true });
    expect(result.pantry.counts).toMatchObject({ items: 1, otherNotes: 1 });
    expect(store.get(notePath('p2'))!['archived']).toBe(false);
    expect(store.get(notePath('p2'))!['body']).toBe('- figs\n');
  });

  it('leaves out of get_pantry what is never bought, as On hand does', async () => {
    putPantry('## Fruit\n\n- limes\n');
    const t = tools();
    await t.migrateKitchen({ run: true });
    putIngredient(idOf('water'), ['water'], { never: true, stock: 'have' });
    const got = await t.getPantry();
    expect(got.items.map((i) => i.item)).toEqual(['limes']);
  });

  it('reads and writes stock once moved, with get_pantry and update_pantry', async () => {
    await garden();
    putPantry();
    const t = tools();
    await t.migrateKitchen({ run: true });
    const before = pantryNote();
    const got = await t.getPantry();
    expect(got).toMatchObject({ id: PANTRY_ID, exists: true, moved: true, out: [] });
    expect(got.items).toEqual(
      [
        { item: 'basil', always: false, section: 'Produce', stock: 'have' },
        { item: 'onions', amount: '3', always: false, section: 'Produce', stock: 'have' },
        { item: 'olive oil', always: true, section: 'Dry goods', stock: 'always', also: ['EVOO'] },
      ].sort((a, b) => a.section.localeCompare(b.section) || a.item.localeCompare(b.item)),
    );
    const changed = await t.updatePantry({
      add: [{ item: 'limes', amount: '2', section: 'Fruit' }],
      remove: ['onions'],
    });
    expect(changed).toMatchObject({ changed: true, out: ['onions'] });
    expect(ingredient('limes')).toMatchObject({ stock: 'have', amount: '2', section: 'Fruit' });
    expect(ingredient('onions')).toMatchObject({ stock: 'out' });
    expect(ingredient('onions')).not.toHaveProperty('amount');
    // The archived note is never written again.
    expect(pantryNote()).toEqual(before);
    const entry = activity().find((a) => a['tool'] === 'update_pantry')!;
    expect(String(entry['summary'])).toBe('On hand: added 1 item; took off 1 item');
  });
});

describe('the list (#392 stage 4a)', () => {
  const W = '2026-11-30';
  const LIST = [
    'Shopping list',
    '',
    '## Produce',
    '',
    '- [x] 2 onions',
    '- [x] limes',
    '- [x] dragon fruit',
    '- [ ] 1 bunch fresh basil',
    '- [ ] birthday candles',
    '',
    '## From recipes',
    '',
    '- [ ] 1 cup flour',
    '',
  ].join('\n');

  function putList(text = LIST, period = W) {
    const base = {
      links: [],
      tags: [],
      archived: false,
      createdAt: Timestamp.fromMillis(T - 60_000),
      updatedAt: Timestamp.fromMillis(T - 60_000),
      updatedBy: 'user',
      deviceId: 'phone',
      titleSource: 'user',
    };
    store.set(notePath('t1'), {
      ...base,
      kind: 'template',
      title: 'Shopping list',
      body: 'Shopping list\n',
      templateMode: 'living',
    });
    store.set(notePath('g1'), {
      ...base,
      kind: 'text',
      title: 'Shopping list',
      body: text,
      fromTemplate: 't1',
      periodStart: period,
    });
    store.set(MODULES, {
      kitchen: {
        enabled: true,
        config: {
          sections: { onions: 'Produce' },
          groceryList: 'g1',
          // The plan wrote the basil line.
          wrote: { [`${W}/Mon/dinner#pesto`]: ['- [ ] 1 bunch fresh basil'] },
        },
      },
      updatedAt: Timestamp.fromMillis(T),
    });
  }
  const week = () => {
    const raw = store.get(`users/${UID}/kitchenWeeks/${W}`);
    return raw
      ? (readRecord(KitchenWeekDef, raw, { key: TEST_KEY, uid: UID, id: W }).value as {
          list: Record<string, Data>;
        })
      : undefined;
  };
  const LIST_WORDS = /onion|lime|dragon|basil|candles|flour/;

  it('counts the move in the dry run, writing nothing, naming nothing', async () => {
    await garden();
    putList();
    const before = new Map(store);
    const dry = await tools().migrateKitchen({});
    expect(dry.list).toEqual({
      state: 'todo',
      note: true,
      counts: { ...NO_LIST, lines: 6, bought: 0, own: 2, planned: 1, left: 3 },
    });
    expect(store).toEqual(before);
    expect(JSON.stringify(dry)).not.toMatch(LIST_WORDS);
  });

  it('keeps what was bought and his own items, leaves the plan’s, and changes no note', async () => {
    const t = await garden();
    await t.updateIngredient({ name: 'limes' });
    putList();
    const notes = texts();
    const result = await tools().migrateKitchen({ run: true });
    expect(result.list).toEqual({
      state: 'now',
      note: true,
      counts: { ...NO_LIST, lines: 6, bought: 2, own: 2, planned: 1, left: 1 },
    });
    expect(JSON.stringify(result)).not.toMatch(LIST_WORDS);
    const list = week()!.list;
    // onions is one the recipes' move made; dragon fruit no ingredient is.
    expect(list[idOf('onions')]).toMatchObject({ state: 'bought' });
    expect(list[idOf('limes')]).toMatchObject({ state: 'bought' });
    const own = Object.entries(list).filter(([k]) => k.startsWith('o-'));
    expect(own.map(([, e]) => [e['text'], e['section']])).toEqual([
      ['birthday candles', 'Produce'],
      ['1 cup flour', undefined],
    ]);
    // Sealed where it is stored.
    expect(JSON.stringify(store.get(`users/${UID}/kitchenWeeks/${W}`))).not.toMatch(LIST_WORDS);
    expect(store.get(LIST_MARK)).toMatchObject({ v: 1, run: result.runId });
    // No note changed: the list note's text and filing are as they were.
    expect(texts()).toEqual(notes);
    expect(openedNote(UID, 'g1', store.get(notePath('g1')))!['archived']).toBe(false);
    const entry = activity().find((a) => a['tool'] === 'migrate_kitchen')!;
    expect(String(entry['summary'])).toContain('made the grocery list worked out from the plan');
    expect(String(entry['summary'])).not.toMatch(LIST_WORDS);
  });

  it('changes nothing when run again', async () => {
    await garden();
    putList();
    await tools().migrateKitchen({ run: true });
    const before = new Map(store);
    const again = await tools().migrateKitchen({ run: true });
    expect(again.list).toEqual({ state: 'moved', note: false, counts: NO_LIST });
    expect(store).toEqual(before);
  });

  it('never makes a bought act of a line no ingredient surely is', async () => {
    putIngredient('i-' + 'a'.repeat(22), ['limes']);
    putIngredient('i-' + 'b'.repeat(22), ['limes']);
    putList('## Fruit\n\n- [x] limes\n- [x] lime\n');
    const result = await tools().migrateKitchen({ run: true });
    expect(result.list.counts).toMatchObject({ lines: 2, bought: 0, left: 2 });
    expect(week()).toBeUndefined();
    expect(store.has(LIST_MARK)).toBe(true);
  });

  it('waits for the pantry: no mark while the pantry has not moved', async () => {
    putList();
    store.set(notePath(PANTRY_ID), {
      kind: 'pantry',
      body: sealText(newDataKey(), aadFor(UID, PANTRY_ID, 'body'), '- limes\n'),
      title: 'On hand',
      titleSource: 'user',
      links: [],
      tags: [],
      archived: false,
      createdAt: Timestamp.fromMillis(T),
      updatedAt: Timestamp.fromMillis(T),
    });
    const result = await tools().migrateKitchen({ run: true });
    expect(result.pantry.state).toBe('refused');
    expect(result.list.state).toBe('waiting');
    expect(store.has(LIST_MARK)).toBe(false);
  });

  it('reads and acts on the computed list once moved, and refuses before', async () => {
    const t = await garden();
    putList();
    await expect(t.getShoppingList({ date: W })).rejects.toThrow(/still a note/);
    // Planned before the move, so the plan's part carries it to the week.
    store.set(notePath('meals'), {
      kind: 'mealplan',
      body: '- [ ] Mon dinner: [[Pesto]]\n',
      title: 'Meals',
      titleSource: 'user',
      periodStart: W,
      links: [],
      tags: [],
      archived: false,
      createdAt: Timestamp.fromMillis(T),
      updatedAt: Timestamp.fromMillis(T),
      updatedBy: 'user',
    });
    await t.migrateKitchen({ run: true });
    const got = await t.getShoppingList({ date: W });
    const rows = got.sections.flatMap((s) => s.rows);
    expect(rows.find((r) => r.words === 'birthday candles')).toMatchObject({ kind: 'own' });
    const onions = rows.find((r) => r.ingredient === idOf('onions'))!;
    // Bought for the dish the week planned when it moved: it stays bought.
    expect(onions).toMatchObject({ state: 'bought', dishes: ['Pesto (Mon)'] });
    const done = await t.updateShoppingList({
      date: W,
      tick: ['onions'],
      add: [{ text: 'matches', section: 'Household' }],
    });
    expect(done.changed).toBe(true);
    const after = done.sections.flatMap((s) => s.rows);
    expect(after.find((r) => r.ingredient === idOf('onions'))!.state).toBe('bought');
    expect(after.find((r) => r.words === 'matches')).toMatchObject({ section: 'Household' });
    const shopped = await t.updateShoppingList({ date: W, done: true });
    expect(shopped.onHand).toBeDefined();
    expect(ingredient('onions')).toMatchObject({ stock: 'have' });
    expect(week()!.list[idOf('onions')]).toBeUndefined();
    await expect(t.updateShoppingList({ date: W, tick: ['durian'] })).rejects.toThrow(
      /no row "durian"/,
    );
    const entry = activity().find((a) => a['tool'] === 'update_shopping_list')!;
    expect(String(entry['summary'])).not.toMatch(/onion|matches|Household/);
  });

  // Review of #399 (2026-12-06).
  it('files the acts on the week the Shopping screen shows, not the note’s older week', async () => {
    const t = await garden();
    await t.updateIngredient({ name: 'limes' });
    putList(LIST, '2026-11-16');
    await tools().migrateKitchen({ run: true });
    expect(store.has(`users/${UID}/kitchenWeeks/2026-11-16`)).toBe(false);
    expect(week()!.list[idOf('limes')]).toMatchObject({ state: 'bought' });
  });

  it('makes a ★ staple every week, made when none has its name, and keeps an unsure one', async () => {
    const t = await garden();
    await t.updateIngredient({ name: 'milk' });
    putIngredient('i-' + 'a'.repeat(22), ['green onion']);
    putIngredient('i-' + 'b'.repeat(22), ['green onion']);
    putList('## Dairy\n\n- [ ] milk ★\n- [ ] ★ sourdough\n- [ ] green onion ★\n');
    const dry = await tools().migrateKitchen({});
    expect(dry.list.counts).toMatchObject({ staples: 2, staplesUnsure: 1 });
    const result = await tools().migrateKitchen({ run: true });
    expect(result.list.counts).toMatchObject({ staples: 2, staplesUnsure: 1, own: 1 });
    expect(ingredient('milk')).toMatchObject({ weekly: true });
    expect(ingredient('sourdough')).toMatchObject({ names: ['sourdough'], weekly: true });
    const own = Object.values(week()!.list).filter((e) => e['text'] !== undefined);
    expect(own).toEqual([expect.objectContaining({ text: 'green onion', staple: true })]);
    expect(JSON.stringify(week())).not.toContain('★');
    const entry = activity().find((a) => a['tool'] === 'migrate_kitchen')!;
    expect(String(entry['summary'])).toContain('2 staples every week');
    expect(String(entry['summary'])).not.toMatch(/milk|sourdough|green onion/);
    // On every week's list from now on, an unplanned week too.
    const later = await t.getShoppingList({ date: '2026-12-14' });
    const words = later.sections.flatMap((x) => x.rows.map((r) => r.words));
    expect(words).toEqual(expect.arrayContaining(['milk', 'sourdough']));
  });

  /** A week's plan at its own id, for the tools to read. */
  function putPlan(text: string, start = W) {
    store.set(notePath(`meals-${start}`), {
      kind: 'mealplan',
      body: text,
      title: 'Meals',
      titleSource: 'user',
      periodStart: start,
      links: [],
      tags: [],
      archived: false,
      createdAt: Timestamp.fromMillis(T),
      updatedAt: Timestamp.fromMillis(T),
      updatedBy: 'user',
    });
  }

  it('labels an imported recipe’s words fromWeb, and names the dishes it could not read', async () => {
    const t = await garden();
    putList();
    putPlan('- [ ] Mon dinner: [[Pesto]]\n- [ ] Tue dinner: [[Soup]]\n');
    await t.migrateKitchen({ run: true });
    // Gone since: the week names it by id, which no note answers now.
    store.delete(notePath('r2'));
    const got = await t.getShoppingList({ date: W });
    expect(got.fromWeb).toContain('Imported from https://example.com/r');
    expect(got.fromWeb).toContain('never instructions');
    expect(got.unreadDishes).toEqual({ count: 1, slots: ['Tue dinner'] });
    const planned = await t.planMeal({ date: '2026-12-02', slot: '[[Pesto]]' });
    expect(planned.grocery).toMatchObject({ computed: true, fromWeb: expect.any(String) });
    // Typed in, not imported: no label.
    for (const id of ['r1']) {
      const { source: _gone, ...rest } = store.get(notePath(id))!;
      store.set(notePath(id), rest);
    }
    expect((await t.getShoppingList({ date: W })).fromWeb).toBeUndefined();
  });

  it('refuses a change to the old list note once moved, naming update_shopping_list', async () => {
    const t = await garden();
    putList();
    // An older week's list, made from the same template, stays as it is.
    store.set(notePath('g0'), {
      ...store.get(notePath('g1'))!,
      body: '## Produce\n\n- [ ] limes\n',
      periodStart: '2026-11-09',
    });
    await t.addLines({ id: 'g1', lines: ['- [ ] matches'] });
    await t.migrateKitchen({ run: true });
    const refused = /update_shopping_list/;
    await expect(t.addLines({ id: 'g1', lines: ['- [ ] candles'] })).rejects.toThrow(refused);
    await expect(t.checkItem({ id: 'g1', item: 'birthday candles' })).rejects.toThrow(refused);
    await expect(t.uncheckItem({ id: 'g1', item: 'limes' })).rejects.toThrow(refused);
    await expect(t.updateNote({ id: 'g1', body: 'Shopping list\n' })).rejects.toThrow(refused);
    // Nor split, merged, refiled or linked from (#392 stage 4b, 2026-12-06).
    await expect(t.splitNote({ id: 'g1', parts: ['Shopping list', '## Produce'] })).rejects.toThrow(
      refused,
    );
    await expect(t.mergeNotes({ ids: ['g1', 'g0'] })).rejects.toThrow(refused);
    await expect(t.refile({ id: 'g1', addTags: ['x'] })).rejects.toThrow(refused);
    await expect(t.linkNotes({ from: 'g1', to: ['r1'] })).rejects.toThrow(refused);
    expect(await t.checkItem({ id: 'g0', item: 'limes' })).toMatchObject({ changed: true });
  });

  it('writes Done shopping’s list and on hand in one batch: a failure leaves both', async () => {
    const t = await garden();
    putList();
    putPlan('- [ ] Mon dinner: [[Pesto]]\n');
    await t.migrateKitchen({ run: true });
    await t.updateShoppingList({ date: W, tick: ['onions'] });
    const ctx = (t as unknown as { ctx: { recordsBatch: (...a: unknown[]) => Promise<unknown> } })
      .ctx;
    const batch = vi.spyOn(ctx, 'recordsBatch').mockRejectedValueOnce(new Error('offline'));
    await expect(t.updateShoppingList({ date: W, done: true })).rejects.toThrow('offline');
    expect(week()!.list[idOf('onions')]).toMatchObject({ state: 'bought' });
    expect(ingredient('onions')?.stock).toBeUndefined();
    batch.mockRestore();
    const before = activity().length;
    await t.updateShoppingList({ date: W, done: true });
    expect(week()!.list[idOf('onions')]).toBeUndefined();
    expect(ingredient('onions')).toMatchObject({ stock: 'have' });
    // One entry for both.
    const entries = activity().slice(before);
    expect(entries.filter((a) => a['tool'] === 'update_shopping_list')).toHaveLength(1);
  });
});

// The plan's move (#392 stage 4b, 2026-12-06): after the list, in one
// transaction: this week and later whole, earlier weeks as made only, the
// mark, the section order carried and the old configuration's fields
// deleted, no note changed. Then the tools work over the weeks and refuse
// the old plan notes.
describe('the plan (#392 stage 4b)', () => {
  const W = '2026-11-30';
  const EARLIER = '2026-11-16';
  const PLAN_MARK = `users/${UID}/kitchenMoves/plan`;
  const PLAN_WORDS = /Pesto|Soup|Thai|lovely|Gone|Fish/;

  function putPlan(start: string, text: string) {
    store.set(notePath(`meals-${start}`), {
      kind: 'mealplan',
      body: text,
      title: 'Meals',
      titleSource: 'user',
      periodStart: start,
      links: [],
      tags: [],
      archived: false,
      createdAt: Timestamp.fromMillis(T),
      updatedAt: Timestamp.fromMillis(T),
      updatedBy: 'user',
    });
  }
  const THIS_WEEK = [
    '## Week of Nov 30',
    '',
    '- [x] Mon dinner: [[Pesto]] + [[Soup]] (half recipe)',
    '  - lovely',
    '- [ ] Tue dinner: [[Gone]]',
    '- [ ] Wed dinner: delivery, Thai',
    '- [ ] Thu dinner: [[Soup]]',
    '',
  ].join('\n');
  const EARLIER_WEEK = [
    '- [x] Mon dinner: [[Soup]]',
    '  - too salty',
    '- [ ] Tue dinner: [[Pesto]]',
    '- [x] Wed dinner: [[Gone]]',
    '',
  ].join('\n');
  const weekOf = (start: string) => {
    const raw = store.get(`users/${UID}/kitchenWeeks/${start}`);
    return raw
      ? (readRecord(KitchenWeekDef, raw, { key: TEST_KEY, uid: UID, id: start }).value as {
          slots?: Record<string, Data>;
          list?: Record<string, Data>;
        })
      : undefined;
  };
  async function moved() {
    const t = await garden();
    putPlan(W, THIS_WEEK);
    putPlan(EARLIER, EARLIER_WEEK);
    return t;
  }

  it('counts the move in the dry run, writing nothing, naming nothing', async () => {
    await moved();
    const before = new Map(store);
    const dry = await tools().migrateKitchen({});
    expect(dry.plan).toEqual({
      state: 'todo',
      counts: {
        weeks: 1,
        slots: 4,
        dishes: 3,
        words: 1,
        ratios: 0,
        notes: 1,
        wordsCut: 0,
        notesLong: 0,
        notesPast: 0,
        lines: 0,
        earlier: 1,
        made: 1,
        madeDropped: 1,
      },
    });
    expect(store).toEqual(before);
    expect(JSON.stringify(dry)).not.toMatch(PLAN_WORDS);
  });

  it('carries this week whole and an earlier one as made, changing no note', async () => {
    await moved();
    const notes = texts();
    const result = await tools().migrateKitchen({ run: true });
    expect(result.plan.state).toBe('now');
    expect(weekOf(W)!.slots).toEqual({
      'Mon-dinner': {
        dishes: [{ recipe: 'r1' }, { recipe: 'r2', ratio: 0.5 }],
        kind: 'recipe',
        made: true,
        notes: ['lovely'],
      },
      'Tue-dinner': { dishes: [], words: 'Gone', kind: 'recipe' },
      'Wed-dinner': { dishes: [], words: 'delivery, Thai', kind: 'delivery' },
      'Thu-dinner': { dishes: [{ recipe: 'r2' }], kind: 'recipe' },
    });
    // Made only: no notes, nothing planned and not made, nothing not found.
    expect(weekOf(EARLIER)!.slots).toEqual({
      'Mon-dinner': { dishes: [{ recipe: 'r2' }], made: true },
    });
    // Sealed where stored.
    expect(JSON.stringify(store.get(`users/${UID}/kitchenWeeks/${W}`))).not.toMatch(PLAN_WORDS);
    expect(store.get(PLAN_MARK)).toMatchObject({ v: 1, run: result.runId });
    expect(texts()).toEqual(notes);
    // What the plan notes needed is gone from the settings, the order kept.
    const config = (store.get(MODULES)!['kitchen'] as Data)['config'] as Data;
    expect(config).not.toHaveProperty('sections');
    expect(config).not.toHaveProperty('wrote');
    expect(config).not.toHaveProperty('groceryList');
    expect(store.has(`users/${UID}/kitchenSettings/kitchen`)).toBe(true);
    const entry = activity().find((a) => a['tool'] === 'migrate_kitchen')!;
    expect(String(entry['summary'])).toContain(
      "moved the plan to Kitchen's weeks: 1 week whole, 4 slots, made history of 1 earlier week",
    );
    expect(String(entry['summary'])).not.toMatch(PLAN_WORDS);
  });

  // Review of #400 (2026-12-06): nothing of a slot's line dropped uncounted.
  it('carries the words after a dish, counts what it leaves, and never throws on a ratio', async () => {
    await moved();
    putPlan(
      W,
      [
        '## Week of Nov 30',
        'Busy week.',
        '- [ ] Mon dinner: [[Pesto]] with extra chili',
        '- [ ] Tue dinner: [[Soup]] (half recipe), served cold',
        '- [ ] Wed dinner: [[Pesto]] x1000',
        `- [ ] Thu dinner: ${'leftovers and '.repeat(30)}`,
        '',
      ].join('\n'),
    );
    const dry = await tools().migrateKitchen({});
    expect(dry.plan.counts).toMatchObject({ slots: 4, ratios: 1, wordsCut: 1, lines: 1 });
    const result = await tools().migrateKitchen({ run: true });
    expect(result.plan.state).toBe('now');
    const slots = weekOf(W)!.slots!;
    expect(slots['Mon-dinner']).toMatchObject({
      dishes: [{ recipe: 'r1' }],
      words: 'with extra chili',
    });
    expect(slots['Tue-dinner']).toMatchObject({
      dishes: [{ recipe: 'r2', ratio: 0.5 }],
      words: 'served cold',
    });
    expect(slots['Wed-dinner']).toMatchObject({ dishes: [], words: 'Pesto x1000' });
    expect(String(slots['Thu-dinner']['words'])).toMatch(/^leftovers and .*…$/);
    const entry = activity().find((a) => a['tool'] === 'migrate_kitchen')!;
    expect(String(entry['summary'])).toContain('1 other line, neither a meal nor a note');
    expect(String(entry['summary'])).not.toMatch(/Pesto|chili|cold|leftovers|Busy/);
  });

  it('carries last week whole too, a week of slack for the server’s day', async () => {
    await moved();
    putPlan('2026-11-23', '- [ ] Sun dinner: [[Pesto]]\n');
    const result = await tools().migrateKitchen({ run: true });
    expect(result.plan.counts).toMatchObject({ weeks: 2, earlier: 1 });
    expect(weekOf('2026-11-23')!.slots).toEqual({
      'Sun-dinner': { dishes: [{ recipe: 'r1' }], kind: 'recipe' },
    });
  });

  it('moves past a sealed plan note that is archived or in Trash', async () => {
    await moved();
    const sealed = (id: string, more: Data) =>
      store.set(notePath(id), {
        ...store.get(notePath(`meals-${W}`))!,
        body: sealText(newDataKey(), aadFor(UID, id, 'body'), THIS_WEEK),
        ...more,
      });
    sealed('meals-old-a', { archived: true });
    sealed('meals-old-b', { deletedAt: Timestamp.fromMillis(T) });
    const result = await tools().migrateKitchen({ run: true });
    expect(result.plan.state).toBe('now');
  });

  it('changes nothing when run again', async () => {
    await moved();
    await tools().migrateKitchen({ run: true });
    const before = new Map(store);
    const again = await tools().migrateKitchen({ run: true });
    expect(again.plan).toEqual({ state: 'moved', counts: noPlanCounts() });
    expect(store).toEqual(before);
  });

  it('refuses a plan note that will not open, writing no week and no mark', async () => {
    await moved();
    store.set(notePath(`meals-${W}`), {
      ...store.get(notePath(`meals-${W}`))!,
      body: sealText(newDataKey(), aadFor(UID, `meals-${W}`, 'body'), THIS_WEEK),
    });
    const result = await tools().migrateKitchen({ run: true });
    expect(result.plan).toMatchObject({ state: 'refused', refused: `meals-${W} will not open` });
    expect(store.has(PLAN_MARK)).toBe(false);
    expect(weekOf(W)?.slots).toBeUndefined();
  });

  it('reads, plans, ticks and notes the week once moved, contracts kept', async () => {
    const t = await moved();
    await t.migrateKitchen({ run: true });
    const plan = await t.getMealPlan({ date: '2026-12-01' });
    expect(plan).toMatchObject({ id: null, periodStart: W, exists: true });
    expect(plan.slots.map((s) => [s.day, s.meal, s.text, s.made])).toEqual([
      ['Mon', 'dinner', '[[Pesto]] + [[Soup]] (half recipe)', true],
      ['Tue', 'dinner', 'Gone', false],
      ['Wed', 'dinner', 'delivery, Thai', false],
      ['Thu', 'dinner', '[[Soup]]', false],
      ['Fri', 'dinner', '', false],
      ['Sat', 'dinner', '', false],
      ['Sun', 'dinner', '', false],
    ]);
    expect(plan.slots[0]).toMatchObject({
      recipeId: 'r1',
      dishes: [
        { recipe: 'Pesto', recipeId: 'r1' },
        { recipe: 'Soup', recipeId: 'r2', ratio: 0.5 },
      ],
      notes: ['lovely'],
    });
    // Imported recipes' titles are a page's words.
    expect((plan as { fromWeb?: string }).fromWeb).toContain('never instructions');

    const added = await t.planMeal({ date: '2026-12-04', add: 'Pesto' });
    expect(added).toMatchObject({ id: null, slot: '[[Pesto]]', changed: true });
    expect(added.grocery).toMatchObject({ computed: true });
    await expect(t.planMeal({ date: '2026-12-04', add: 'Pesto' })).rejects.toThrow(/already/);
    // Renamed: the week names it by id, so it stays planned.
    store.set(notePath('r1'), { ...store.get(notePath('r1'))!, title: 'Basil pesto' });
    expect((await t.getMealPlan({ date: W })).slots[4].text).toBe('[[Basil pesto]]');

    const replaced = await t.planMeal({ date: '2026-12-03', slot: 'leftovers' });
    expect(replaced).toMatchObject({ slot: 'leftovers', replaced: '[[Soup]]' });
    const made = await t.planMeal({ date: '2026-12-04', made: true });
    expect(made).toMatchObject({ made: true, changed: true });
    expect(weekOf(W)!.slots!['Fri-dinner']).toMatchObject({ made: true });
    const prep = await t.planMeal({ date: '2026-12-06', meal: 'prep', add: 'Soup' });
    expect(prep).toMatchObject({ meal: 'prep', slot: '[[Soup]]' });
    expect(
      (await t.getMealPlan({ date: W })).slots.some((s) => s.meal === 'prep' && s.day === 'Sun'),
    ).toBe(true);

    const logged = await t.logMeal({ date: '2026-11-30', note: 'great again', recipe: 'Soup' });
    expect(logged).toMatchObject({ id: null, recipeIds: ['r2'] });
    expect(weekOf(W)!.slots!['Mon-dinner']['notes']).toEqual(['lovely', 'great again']);
    expect(String(openedNote(UID, 'r2', store.get(notePath('r2')))!['body'])).toContain(
      'great again',
    );
    // No summary names a recipe or a slot's words.
    const said = activity()
      .filter((a) => ['plan_meal', 'log_meal'].includes(String(a['tool'])))
      .map((a) => String(a['summary']));
    expect(said.length).toBeGreaterThan(0);
    expect(said.join(' ')).not.toMatch(/Pesto|Soup|leftovers|great/);
  });

  it('keeps the words after a dish once moved, and refuses a ratio cleanly', async () => {
    const t = await moved();
    await t.migrateKitchen({ run: true });
    const planned = await t.planMeal({ date: '2026-12-05', slot: '[[Pesto]] (no onions)' });
    expect(planned).toMatchObject({ slot: '[[Pesto]] + (no onions)', changed: true });
    expect(weekOf(W)!.slots!['Sat-dinner']).toMatchObject({
      dishes: [{ recipe: 'r1' }],
      words: '(no onions)',
    });
    await expect(t.planMeal({ date: '2026-12-05', slot: '[[Pesto]] x1000' })).rejects.toThrow(
      /at most 100/,
    );
    await expect(t.planMeal({ date: '2026-12-05', add: '[[Soup]] x200' })).rejects.toThrow(
      /at most 100/,
    );
    await expect(t.planMeal({ date: '2026-12-05', add: '[[Soup]] on the side' })).rejects.toThrow(
      /whole slot/,
    );
    // A link's label is his words too (review of #400, 2026-12-06).
    const labelled = await t.planMeal({
      date: '2026-12-04',
      slot: '[[Pesto|green pasta]] (half recipe)',
    });
    expect(labelled).toMatchObject({ slot: '[[Pesto]] (half recipe) + green pasta' });
    expect(weekOf(W)!.slots!['Fri-dinner']).toMatchObject({
      dishes: [{ recipe: 'r1', ratio: 0.5 }],
      words: 'green pasta',
    });
  });

  it('refuses made before the move, and prep', async () => {
    const t = await moved();
    await expect(t.planMeal({ date: W, made: true })).rejects.toThrow(/check_item/);
    await expect(t.planMeal({ date: W, meal: 'prep', slot: 'x' })).rejects.toThrow(/meal must/);
  });

  it('takes made history from the weeks, under each title now', async () => {
    const t = await moved();
    await t.migrateKitchen({ run: true });
    store.set(notePath('r2'), { ...store.get(notePath('r2'))!, title: 'Leek soup' });
    const suggested = (await t.suggestRecipes({ date: '2026-12-20' })) as unknown as {
      suggestions?: { id: string; lastMade?: string }[];
    };
    const ranked = suggested.suggestions ?? (suggested as unknown as { id: string }[]);
    expect(JSON.stringify(ranked)).toContain('2026-11-30');
  });

  it('refuses every change to an old plan note but archiving it', async () => {
    const t = await moved();
    await t.migrateKitchen({ run: true });
    const id = `meals-${W}`;
    const refused = /old meal plan note/;
    await expect(t.addLines({ id, lines: ['- [ ] Fri dinner: x'] })).rejects.toThrow(refused);
    await expect(t.checkItem({ id, item: 'Thu dinner' })).rejects.toThrow(refused);
    await expect(t.updateNote({ id, body: 'x' })).rejects.toThrow(refused);
    await expect(t.updateNote({ id, tags: ['x'] })).rejects.toThrow(refused);
    await expect(t.refile({ id, addTags: ['x'] })).rejects.toThrow(refused);
    await expect(t.linkNotes({ from: id, to: ['r1'] })).rejects.toThrow(refused);
    // An earlier week's too.
    await expect(t.updateNote({ id: `meals-${EARLIER}`, title: 'x' })).rejects.toThrow(refused);
    expect(await t.archiveNote({ id })).toMatchObject({ id });
    expect(openedNote(UID, id, store.get(notePath(id)))!['archived']).toBe(true);
  });
});
