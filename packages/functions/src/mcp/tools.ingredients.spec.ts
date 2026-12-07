import {
  IngredientDef,
  type IngredientValue,
  PANTRY_ID,
  ingredientId,
  isSealed,
  readRecord,
  recipeItemKey,
} from '@mossgoblin/schema';
import { Timestamp } from 'firebase-admin/firestore';
import { beforeEach, describe, expect, it } from 'vitest';
import { type Store, fakeDb } from '../testing/fake-firestore';
import { TEST_KEY, openedNote, testKeyFor } from '../testing/test-key';
import { NotesTools } from './tools';

// Kitchen's ingredients as Claude reaches them (#392 stage 2b,
// 2026-12-05): update_ingredient, get_pantry's and update_pantry's
// `also`, a recipe's ingredients in get_note, and its pins through
// update_note, written as the recipe's meta with the note. Against the
// small in-memory Firestore, with the spec key.

const UID = 'u1';
const T = Date.parse('2026-12-05T14:00:00Z');
type Data = Record<string, unknown>;

let store: Store;

const notePath = (id: string) => `users/${UID}/notes/${id}`;
const ingPath = (id: string) => `users/${UID}/ingredients/${id}`;
const MODULES = `users/${UID}/settings/modules`;
const idOf = (name: string) => ingredientId(TEST_KEY, name);
/** Ingredient `name`'s record as stored, opened. */
const ingredient = (name: string) =>
  readRecord<IngredientValue>(IngredientDef, store.get(ingPath(idOf(name)))!, {
    key: TEST_KEY,
    uid: UID,
    id: idOf(name),
  }).value;
const summaries = () =>
  [...store.entries()]
    .filter(([p]) => p.startsWith(`users/${UID}/activity/`))
    .map(([, d]) => String(d['summary']));

function put(id: string, body: string, over: Data = {}) {
  store.set(notePath(id), {
    kind: 'text',
    body,
    title: body.split('\n')[0],
    titleSource: 'words',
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

const RECIPE =
  '## Ingredients\n\n- 2 tbsp EVOO\n- 1 bunch fresh basil\n- 3 cloves garlic\n\n## Method\n';

function tools() {
  let t = T;
  return new NotesTools(fakeDb(store), UID, () => (t += 1000), undefined, undefined, testKeyFor);
}

beforeEach(() => {
  store = new Map();
  store.set(MODULES, {
    kitchen: { enabled: true, config: {} },
    updatedAt: Timestamp.fromMillis(T),
  });
});

describe('update_ingredient', () => {
  it('makes an ingredient with its facts, its names sealed, and changes it by any name', async () => {
    const t = tools();
    const made = await t.updateIngredient({
      name: 'eggs',
      also: ['egg'],
      section: 'Dairy',
      sold: { word: 'dozen', size: 12 },
    });
    expect(made).toEqual({
      made: true,
      ingredient: {
        id: idOf('eggs'),
        name: 'eggs',
        also: ['egg'],
        section: 'Dairy',
        sold: { word: 'dozen', size: 12 },
      },
    });
    const stored = store.get(ingPath(idOf('eggs')))!;
    expect((stored['names'] as unknown[]).every(isSealed)).toBe(true);
    expect(JSON.stringify(stored)).not.toMatch(/Dairy|dozen|"eggs"/);
    expect(stored).toMatchObject({ v: 1, updatedBy: 'claude' });
    // Changed by another of its names; a fact taken off with null.
    const changed = await t.updateIngredient({ name: 'Egg', section: null, always: true });
    expect(changed.made).toBe(false);
    expect(ingredient('eggs')).toMatchObject({ names: ['eggs', 'egg'], stock: 'always' });
    expect(ingredient('eggs')?.section).toBeUndefined();
    // Names added are said, never which (review of #396).
    expect(summaries().sort()).toEqual([
      'Added an ingredient to Kitchen, with other names',
      "Changed an ingredient's buying facts",
    ]);
    expect(summaries().join(' ')).not.toMatch(/eggs|Dairy/);
  });

  // On every week's list, the old list's ★ staple (review of #399, 2026-12-06).
  it('puts an ingredient on every week’s list, and takes it off', async () => {
    const t = tools();
    const on = await t.updateIngredient({ name: 'milk', weekly: true });
    expect(on.ingredient).toMatchObject({ name: 'milk', weekly: true });
    expect(ingredient('milk')).toMatchObject({ weekly: true });
    const off = await t.updateIngredient({ name: 'milk', weekly: false });
    expect(off.ingredient).not.toHaveProperty('weekly');
    expect(ingredient('milk')?.weekly).toBeUndefined();
  });

  it('says names were added, naming none (review of #396)', async () => {
    const t = tools();
    await t.updateIngredient({ name: 'olive oil' });
    await t.updateIngredient({ name: 'olive oil', also: ['EVOO'] });
    await t.updateIngredient({ name: 'olive oil', also: ['extra virgin olive oil'], never: false });
    expect(summaries().slice(1).sort()).toEqual([
      'Added names to an ingredient',
      'Added names to an ingredient and changed its buying facts',
    ]);
    expect(summaries().join(' ')).not.toMatch(/olive|EVOO/);
  });

  it('sets what one is bought as, by the other ingredient’s name, and refuses one not there', async () => {
    const t = tools();
    await t.updateIngredient({ name: 'lemons', also: ['lemon'] });
    await expect(
      t.updateIngredient({ name: 'lemon juice', boughtAs: { ingredient: 'limes' } }),
    ).rejects.toThrow(/no ingredient is called limes/);
    const juice = await t.updateIngredient({
      name: 'lemon juice',
      boughtAs: { ingredient: 'lemon', per: 3, unit: 'tbsp' },
    });
    expect(juice.ingredient).toMatchObject({
      boughtAs: { ingredient: 'lemons', per: 3, unit: 'tbsp' },
    });
    expect(ingredient('lemon juice')?.from).toEqual({ id: idOf('lemons'), per: 3, unit: 'tbsp' });
  });

  it('refuses a name another ingredient has, a unit Kitchen does not know, and Kitchen off', async () => {
    const t = tools();
    await t.updateIngredient({ name: 'olive oil', also: ['EVOO'] });
    await expect(t.updateIngredient({ name: 'oil', also: ['evoo'] })).rejects.toThrow(
      /evoo already names another ingredient, olive oil/,
    );
    await expect(
      t.updateIngredient({ name: 'water', sold: { size: 1, unit: 'jugs' } }),
    ).rejects.toThrow(/jugs is not a unit/);
    store.set(MODULES, { kitchen: { enabled: false }, updatedAt: Timestamp.fromMillis(T) });
    await expect(t.updateIngredient({ name: 'water', never: true })).rejects.toThrow(/Kitchen/);
  });
});

// One ingredient folded into another, as the app's Merge does (Eric,
// 2026-12-07): the schema's ingredientMerge, written in one transaction.
describe('merge_ingredients', () => {
  /** The activity entries, as stored. */
  const entries = () =>
    [...store.entries()].filter(([p]) => p.startsWith(`users/${UID}/activity/`)).map(([, d]) => d);
  /** The store as it is, to say a refusal wrote nothing. */
  const snapshot = () => JSON.stringify([...store.entries()].sort());

  it('gives keep both names, the facts it lacks and gone in was, and removes gone', async () => {
    const t = tools();
    await t.updateIngredient({ name: 'eggs', also: ['egg'], section: 'Dairy' });
    await t.updateIngredient({
      name: 'large eggs',
      section: 'Eggs',
      sold: { word: 'dozen', size: 12 },
      weekly: true,
    });
    const before = entries().length;
    const merged = await t.mergeIngredients({ keep: 'Egg', gone: 'large eggs' });
    expect(merged).toEqual({
      merged: true,
      ingredient: {
        id: idOf('eggs'),
        name: 'eggs',
        also: ['egg', 'large eggs'],
        section: 'Dairy',
        sold: { word: 'dozen', size: 12 },
        weekly: true,
      },
      gone: 'large eggs',
    });
    expect(store.has(ingPath(idOf('large eggs')))).toBe(false);
    expect(ingredient('eggs')).toMatchObject({
      names: ['eggs', 'egg', 'large eggs'],
      was: [idOf('large eggs')],
      updatedBy: 'claude',
      agent: 'Claude',
    });
    // Its names stay sealed, and its one entry names none and no note.
    expect(JSON.stringify(store.get(ingPath(idOf('eggs'))))).not.toMatch(/large|dozen/);
    const added = entries().slice(before);
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({
      tool: 'merge_ingredients',
      summary: 'Merged one ingredient into another',
      notes: [],
      reminders: [],
    });
    // Two more merged in later: was keeps the first.
    await t.updateIngredient({ name: 'quail eggs' });
    await t.mergeIngredients({ keep: 'eggs', gone: 'quail eggs' });
    expect(ingredient('eggs')?.was).toEqual([idOf('large eggs'), idOf('quail eggs')]);
  });

  it('re-points one bought as gone, and leaves keep bought as nothing of its own', async () => {
    const t = tools();
    await t.updateIngredient({ name: 'lemons' });
    await t.updateIngredient({ name: 'lemon' });
    await t.updateIngredient({
      name: 'lemon juice',
      boughtAs: { ingredient: 'lemon', per: 3, unit: 'tbsp' },
    });
    await t.updateIngredient({ name: 'zest', boughtAs: { ingredient: 'lemon' } });
    const merged = await t.mergeIngredients({ keep: 'lemon juice', gone: 'lemon' });
    // Keep was bought as gone, which was bought as nothing: it is no longer.
    expect(merged.ingredient).not.toHaveProperty('boughtAs');
    expect(ingredient('lemon juice')?.from).toBeUndefined();
    expect(ingredient('zest')?.from).toEqual({ id: idOf('lemon juice') });
    expect(ingredient('zest')).toMatchObject({ updatedBy: 'claude' });
    // A third bought as the one removed now names the one kept.
    await t.updateIngredient({ name: 'lime' });
    await t.updateIngredient({
      name: 'lime juice',
      boughtAs: { ingredient: 'lime', per: 2, unit: 'tbsp' },
    });
    await t.mergeIngredients({ keep: 'lemons', gone: 'lime' });
    expect(ingredient('lime juice')?.from).toEqual({ id: idOf('lemons'), per: 2, unit: 'tbsp' });
  });

  it('refuses one name of the same ingredient, a name none has, too many names, and Kitchen off, writing nothing', async () => {
    const t = tools();
    await t.updateIngredient({ name: 'olive oil', also: ['EVOO'] });
    await t.updateIngredient({
      name: 'oil',
      also: Array.from({ length: 19 }, (_, i) => `oil ${i}`),
    });
    const was = snapshot();
    await expect(t.mergeIngredients({ keep: 'olive oil', gone: 'evoo' })).rejects.toThrow(
      /olive oil and evoo name the same ingredient/,
    );
    await expect(t.mergeIngredients({ keep: 'olive oil', gone: 'ghee' })).rejects.toThrow(
      /no ingredient is called ghee/,
    );
    await expect(t.mergeIngredients({ keep: 'oil', gone: 'olive oil' })).rejects.toThrow(
      /more than 20 names/,
    );
    store.set(MODULES, { kitchen: { enabled: false }, updatedAt: Timestamp.fromMillis(T) });
    const off = snapshot();
    await expect(t.mergeIngredients({ keep: 'olive oil', gone: 'oil' })).rejects.toThrow(/Kitchen/);
    expect(snapshot()).toBe(off);
    store.set(MODULES, {
      kitchen: { enabled: true, config: {} },
      updatedAt: Timestamp.fromMillis(T),
    });
    expect(snapshot()).toBe(was);
  });

  it('refuses while an ingredient cannot be read, as one bought as gone would be missed', async () => {
    const t = tools();
    await t.updateIngredient({ name: 'eggs' });
    await t.updateIngredient({ name: 'large eggs' });
    store.set(ingPath('i-' + 'Z'.repeat(22)), { v: 1, names: 'not a list' });
    const was = snapshot();
    await expect(t.mergeIngredients({ keep: 'eggs', gone: 'large eggs' })).rejects.toThrow(
      /1 ingredient could not be read here, so nothing was merged/,
    );
    expect(snapshot()).toBe(was);
  });
});

describe('the pantry by other names', () => {
  it('gives an item other names, reads them back as also, and dedupes by them', async () => {
    const t = tools();
    await t.updatePantry({ add: [{ item: 'olive oil', section: 'Dry goods' }] });
    const named = await t.updatePantry({ also: [{ item: 'olive oil', names: ['EVOO'] }] });
    expect(named.items).toEqual([
      expect.objectContaining({ item: 'olive oil', section: 'Dry goods', also: ['EVOO'] }),
    ]);
    expect(ingredient('olive oil')?.names).toEqual(['olive oil', 'EVOO']);
    const body = openedNote(UID, PANTRY_ID, store.get(notePath(PANTRY_ID)))!['body'];
    // On hand already, by another name: the pantry is left as it was.
    const again = await t.updatePantry({ add: [{ item: 'EVOO' }] });
    expect(again.changed).toBe(false);
    expect(openedNote(UID, PANTRY_ID, store.get(notePath(PANTRY_ID)))!['body']).toBe(body);
  });

  it('suggests a recipe whose line names what is on hand by another name', async () => {
    const t = tools();
    put('r1', RECIPE, { kind: 'recipe', title: 'Pesto', titleSource: 'user' });
    await t.updatePantry({
      add: [{ item: 'olive oil' }, { item: 'garlic' }, { item: 'basil' }],
      also: [{ item: 'olive oil', names: ['EVOO'] }],
    });
    const ideas = (await t.suggestRecipes({ date: '2026-12-05' })) as unknown as {
      missing: string[];
    }[];
    // fresh basil is only probably basil, so it is still to buy.
    expect(ideas[0].missing).toEqual(['fresh basil']);
  });
});

describe('a recipe’s ingredients and pins', () => {
  it('reads each line with its ingredient and how it matched', async () => {
    const t = tools();
    put('r1', RECIPE, { kind: 'recipe', title: 'Pesto', titleSource: 'user' });
    await t.updateIngredient({ name: 'olive oil', also: ['EVOO'] });
    await t.updateIngredient({ name: 'basil' });
    const note = (await t.getNote({ id: 'r1' })) as { ingredients: Data[] };
    expect(note.ingredients).toEqual([
      expect.objectContaining({
        line: '2 tbsp EVOO',
        how: 'other name',
        ingredient: expect.objectContaining({ name: 'olive oil', also: ['EVOO'] }),
      }),
      expect.objectContaining({ line: '1 bunch fresh basil', how: 'probably' }),
      { line: '3 cloves garlic', item: 'garlic' },
    ]);
  });

  it('pins a line in the recipe meta with the note, its text untouched', async () => {
    const t = tools();
    put('r1', RECIPE, { kind: 'recipe', title: 'Pesto', titleSource: 'user' });
    await t.updateIngredient({ name: 'basil' });
    const before = openedNote(UID, 'r1', store.get(notePath('r1')))!['body'];
    await expect(
      t.updateNote({ id: 'r1', ingredients: [{ item: 'thyme', ingredient: 'basil' }] }),
    ).rejects.toThrow(/no ingredient line for thyme/);
    const done = await t.updateNote({
      id: 'r1',
      ingredients: [{ item: 'fresh basil', ingredient: 'basil' }],
    });
    expect(done.updated).toContain('meta');
    const stored = openedNote(UID, 'r1', store.get(notePath('r1')))!;
    expect(stored['body']).toBe(before);
    const k = recipeItemKey(TEST_KEY, '1 bunch fresh basil');
    expect(stored['meta']).toEqual({
      recipe: { v: 1, items: { [k]: idOf('basil') }, pins: { [k]: true } },
    });
    const note = (await t.getNote({ id: 'r1' })) as { ingredients: Data[] };
    expect(note.ingredients[1]).toMatchObject({ how: 'pinned', ingredient: { name: 'basil' } });
    // A second pin merges beside the first.
    await t.updateIngredient({ name: 'garlic' });
    await t.updateNote({
      id: 'r1',
      ingredients: [{ item: '3 cloves garlic', ingredient: 'garlic' }],
    });
    const meta = openedNote(UID, 'r1', store.get(notePath('r1')))!['meta'] as Data;
    expect(Object.keys((meta['recipe'] as Data)['items'] as Data)).toHaveLength(2);
  });

  it('pins nothing on a note that is not a recipe', async () => {
    const t = tools();
    put('n1', 'just words');
    await t.updateIngredient({ name: 'basil' });
    await expect(
      t.updateNote({ id: 'n1', ingredients: [{ item: 'basil', ingredient: 'basil' }] }),
    ).rejects.toThrow(/only a recipe/);
  });
});
