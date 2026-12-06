import {
  IngredientDef,
  type IngredientValue,
  aadFor,
  ingredientId,
  isSealed,
  newDataKey,
  readRecord,
  recipeItemKey,
  sealText,
} from '@mossgoblin/schema';
import { Timestamp } from 'firebase-admin/firestore';
import { beforeEach, describe, expect, it } from 'vitest';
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

    // One entry a recipe, naming the run and no ingredient, as `migration`.
    const entries = activity().filter((a) => a['tool'] === 'migrate_kitchen');
    expect(entries).toHaveLength(2);
    for (const a of entries) {
      expect(a).toMatchObject({ agent: 'migration', migration: runId, notes: [] });
      expect(String(a['summary'])).not.toMatch(WORDS);
    }
    expect(entries.map((a) => a['summary']).sort()).toEqual([
      "Tied a recipe's ingredients and added 1 ingredient to Kitchen",
      "Tied a recipe's ingredients and added 2 ingredients to Kitchen",
    ]);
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

    const forced = await tools().migrateKitchen({ run: true, force: true });
    expect(forced).toMatchObject({ done: 0, todo: 2, created: 0 });
    expect((meta('r1')!['items'] as Data)[keyOf('3 cloves garlic')]).toBe(idOf('basil'));
    expect(meta('r1')!['pins']).toEqual({ [keyOf('3 cloves garlic')]: true });
    expect(meta('r1')!['migrated']).toBe(forced.runId);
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
    const first = await tools().migrateKitchen({ run: true, stop: () => calls++ > 0 });
    expect(first).toMatchObject({ todo: 1, left: 1 });
    expect(meta('r1')!['migrated']).toBe(first.runId);
    expect(meta('r2')).toBeUndefined();
    const rest = await tools().migrateKitchen({ run: true });
    expect(rest).toMatchObject({ done: 1, todo: 1, left: 0 });
    expect(meta('r2')!['migrated']).toBe(rest.runId);
    expect(ingredientPaths()).toHaveLength(5);
  });

  it('marks a recipe with no ingredient lines done, with no items', async () => {
    put('r1', '## Ingredients\n\n## Method\n\n## Notes\n\nThe weekly fish.\n');
    const result = await tools().migrateKitchen({ run: true });
    expect(result).toMatchObject({ todo: 1, created: 0 });
    expect(meta('r1')).toEqual({ v: 1, migrated: result.runId });
    expect(activity().map((a) => a['summary'])).toEqual(["Tied a recipe's ingredients"]);
  });

  it('leaves a recipe in Trash alone', async () => {
    put('r1', body('1 lemon'), { deletedAt: Timestamp.fromMillis(T) });
    const before = new Map(store);
    expect(await tools().migrateKitchen({ run: true })).toMatchObject({ recipes: 0, todo: 0 });
    expect(store).toEqual(before);
  });
});
