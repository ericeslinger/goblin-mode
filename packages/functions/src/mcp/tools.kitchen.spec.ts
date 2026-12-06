import {
  FISH_BODY,
  FISH_ID,
  aadFor,
  newDataKey,
  recipeSkeleton,
  sealText,
} from '@mossgoblin/schema';
import { Timestamp } from 'firebase-admin/firestore';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ImportedRecipe } from '../kitchen/recipe-import';
import { type Store, fakeDb } from '../testing/fake-firestore';
import { openedNote, testKeyFor } from '../testing/test-key';
import { SealedNoteError } from './note-text';
import { NotesTools, ToolError } from './tools';

// Kitchen's tools as Claude calls them (#129, #130, #207, #128), ahead
// of tools.ts being split by module (#349): plan_meal, the week's plan
// it makes (ensurePlan), the grocery list a planned dinner feeds
// (replanGrocery) and the week's own list (weekList), and
// import_recipe. Against the small in-memory Firestore, with the spec
// key; tools.emulator.spec.ts runs the same journeys against the
// emulator, inside npm run e2e only.

const UID = 'u1';
const T = Date.parse('2026-10-06T14:00:00Z');

type Data = Record<string, unknown>;

let store: Store;

const notePath = (id: string) => `users/${UID}/notes/${id}`;
const MODULES = `users/${UID}/settings/modules`;
/** Note `id` as stored, its sealed fields opened. */
const read = (id: string) => openedNote(UID, id, store.get(notePath(id)))!;
const notes = () =>
  [...store.keys()]
    .filter((p) => p.startsWith(`users/${UID}/notes/`) && p.split('/').length === 4)
    .map((p) => p.split('/')[3])
    .sort();
const summaries = () =>
  [...store.entries()]
    .filter(([p]) => p.startsWith(`users/${UID}/activity/`))
    .map(([, d]) => String(d['summary']))
    .sort();
const kitchen = () => store.get(MODULES)?.['kitchen'] as Data;

/** A note as Eric's app writes it, plain as an old one may be. */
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

function kitchenOn(config: Data = {}) {
  store.set(MODULES, { kitchen: { enabled: true, config }, updatedAt: Timestamp.fromMillis(T) });
}

function ticking() {
  let t = T;
  return new NotesTools(fakeDb(store), UID, () => (t += 1000), undefined, undefined, testKeyFor);
}

const recipe = (id: string, name: string, ingredients: string[]) =>
  put(id, `## Ingredients\n\n${ingredients.map((i) => `- ${i}`).join('\n')}\n\n## Method\n`, {
    kind: 'recipe',
    title: name,
    titleSource: 'user',
  });

/** The Shopping list template, living, as the app makes it. */
const template = (body = 'Shopping list\n') =>
  put('t1', body, {
    kind: 'template',
    title: 'Shopping list',
    titleSource: 'user',
    templateMode: 'living',
  });

beforeEach(() => {
  store = new Map();
});

describe('plan_meal: refusals', () => {
  it('refuses while Kitchen is off, making no plan', async () => {
    recipe('dal', 'Dal', ['1 cup lentils']);
    const before = new Map(store);
    await expect(ticking().planMeal({ date: '2026-10-19', slot: '[[Dal]]' })).rejects.toThrow(
      /Kitchen is switched off in Eric's settings/,
    );
    expect(store).toEqual(before);
  });

  it('refuses a date that is not one, a meal not planned, and a link to no recipe', async () => {
    kitchenOn();
    recipe('dal', 'Dal', ['1 cup lentils']);
    put('n1', 'Weeknight ideas');
    const before = new Map(store);
    const t = ticking();
    await expect(t.planMeal({ date: 'Oct 19', slot: 'out' })).rejects.toThrow(/YYYY-MM-DD/);
    await expect(
      t.planMeal({ date: '2026-10-19', meal: 'brunch' as never, slot: 'out' }),
    ).rejects.toThrow(/meal must be one of/);
    await expect(t.planMeal({ date: '2026-10-19', slot: '[[Nothing here]]' })).rejects.toThrow(
      'no recipe named Nothing here; make it with create_recipe or import_recipe',
    );
    // A note that is not a recipe is no dinner either.
    await expect(t.planMeal({ date: '2026-10-19', slot: '[[Weeknight ideas]]' })).rejects.toThrow(
      /no recipe named Weeknight ideas/,
    );
    expect(store).toEqual(before);
  });

  it('refuses a week whose plan is archived or in Trash, changing nothing', async () => {
    kitchenOn();
    put('meals-2026-10-19', '- [ ] Mon dinner: \n', {
      kind: 'mealplan',
      periodStart: '2026-10-19',
      titleSource: 'user',
      archived: true,
    });
    const t = ticking();
    await expect(t.planMeal({ date: '2026-10-19', slot: 'out' })).rejects.toThrow(
      'note meals-2026-10-19 is archived',
    );
    store.set(notePath('meals-2026-10-19'), {
      ...store.get(notePath('meals-2026-10-19'))!,
      archived: false,
      deletedAt: Timestamp.fromMillis(T - 1000),
    });
    const before = new Map(store);
    await expect(t.planMeal({ date: '2026-10-19', slot: 'out' })).rejects.toThrow(/is in Trash/);
    expect(store).toEqual(before);
  });

  it('leaves a plan sealed with a key it cannot open as it is, and makes no plan in its place', async () => {
    kitchenOn();
    const other = newDataKey();
    const id = 'meals-2026-10-19';
    put(id, sealText(other, aadFor(UID, id, 'body'), '- [ ] Mon dinner: \n'), {
      kind: 'mealplan',
      periodStart: '2026-10-19',
      titleSource: 'user',
      title: 'Meals, week of Oct 19',
    });
    const before = new Map(store);
    await expect(ticking().planMeal({ date: '2026-10-19', slot: 'out' })).rejects.toBeInstanceOf(
      SealedNoteError,
    );
    expect(store).toEqual(before);
  });
});

describe('plan_meal and the plan it makes (ensurePlan)', () => {
  it('makes the week’s plan once, sealed, with the fish placeholder linked from it', async () => {
    kitchenOn();
    recipe('dal', 'Dal', ['1 cup lentils']);
    const t = ticking();
    const planned = await t.planMeal({ date: '2026-10-21', slot: '  [[Dal]] (half recipe)  ' });
    expect(planned).toEqual({
      id: 'meals-2026-10-19',
      periodStart: '2026-10-19',
      day: 'Wed',
      meal: 'dinner',
      slot: '[[Dal]] (half recipe)',
      dishes: [{ recipe: 'Dal', ratio: 0.5, recipeId: 'dal' }],
      changed: true,
      grocery: { list: null, added: 0, removed: 0 },
    });
    const plan = read('meals-2026-10-19');
    expect(plan).toMatchObject({
      kind: 'mealplan',
      periodStart: '2026-10-19',
      title: 'Meals, week of Oct 19',
      titleSource: 'user',
      updatedBy: 'claude',
      agent: 'Claude',
      archived: false,
    });
    expect(plan['body']).toContain('Wed dinner: [[Dal]] (half recipe)');
    expect(plan['links']).toEqual(expect.arrayContaining(['dal', FISH_ID]));
    expect(read(FISH_ID)).toMatchObject({
      kind: 'recipe',
      title: 'Fish of the week',
      titleSource: 'user',
      body: FISH_BODY,
    });
    // Born sealed: neither text is stored in the clear.
    expect(String(store.get(notePath('meals-2026-10-19'))!['body'])).not.toContain('Dal');
    expect(String(store.get(notePath(FISH_ID))!['title'])).not.toContain('Fish');

    // The plan is made once; a second dinner goes into the same one.
    const made = store.get(notePath('meals-2026-10-19'))!['createdAt'];
    await t.planMeal({ date: '2026-10-20', slot: 'delivery' });
    expect(store.get(notePath('meals-2026-10-19'))!['createdAt']).toEqual(made);
    expect(notes()).toEqual(['dal', 'meals-2026-10-19', FISH_ID]);
    expect(read('meals-2026-10-19')['body']).toContain('Tue dinner: delivery');
    expect(read('meals-2026-10-19')['body']).toContain('Wed dinner: [[Dal]] (half recipe)');
    // A plan is a sealed note: no recipe's name in what assistants changed.
    expect(summaries()).toEqual(['Changed a sealed note', 'Changed a sealed note']);
  });

  it('keeps a slot to one line, clears one, and writes nothing when the slot is as asked', async () => {
    kitchenOn();
    const t = ticking();
    expect(await t.planMeal({ date: '2026-10-19', slot: 'out\n  with friends' })).toMatchObject({
      slot: 'out with friends',
      changed: true,
    });
    expect(read('meals-2026-10-19')['body']).toContain('Mon dinner: out with friends');
    const runs = summaries().length;
    const again = await t.planMeal({ date: '2026-10-19', slot: 'out with friends' });
    expect(again).toMatchObject({ changed: false, grocery: { list: null } });
    expect(summaries()).toHaveLength(runs);
    expect(await t.planMeal({ date: '2026-10-19', slot: '' })).toMatchObject({
      slot: '',
      changed: true,
    });
    expect((await t.getMealPlan({ date: '2026-10-19' })).slots[0]).toMatchObject({
      day: 'Mon',
      kind: 'empty',
    });
  });

  it('makes no fish placeholder when the week has no fish day, or one has its name', async () => {
    kitchenOn({ fishDay: 'none' });
    await ticking().planMeal({ date: '2026-10-19', slot: 'out' });
    expect(notes()).toEqual(['meals-2026-10-19']);

    store = new Map();
    kitchenOn();
    // Eric's own recipe of that name, under another id: linked, not doubled.
    recipe('my-fish', 'Fish of the week', ['cod']);
    await ticking().planMeal({ date: '2026-10-19', slot: 'out' });
    expect(notes()).toEqual(['meals-2026-10-19', 'my-fish']);
    expect(read('meals-2026-10-19')['links']).toContain('my-fish');
  });

  it('never writes over a fish placeholder that is there, archived or not', async () => {
    kitchenOn();
    put(FISH_ID, 'My own words', {
      kind: 'recipe',
      title: 'Old fish',
      titleSource: 'user',
      archived: true,
    });
    const before = store.get(notePath(FISH_ID));
    await ticking().planMeal({ date: '2026-10-19', slot: 'out' });
    expect(store.get(notePath(FISH_ID))).toEqual(before);
  });

  it('follows the configured week start and meals', async () => {
    kitchenOn({ weekStart: 'Sun', meals: ['lunch', 'dinner'], fishDay: 'none' });
    const planned = await ticking().planMeal({ date: '2026-10-21', meal: 'lunch', slot: 'out' });
    expect(planned).toMatchObject({ id: 'meals-2026-10-18', periodStart: '2026-10-18' });
    expect(read('meals-2026-10-18')['body']).toContain('Wed lunch: out');
  });
});

describe('the grocery list a dinner feeds (replanGrocery)', () => {
  it('feeds no list when there is none to feed', async () => {
    kitchenOn();
    recipe('dal', 'Dal', ['1 cup lentils']);
    const planned = await ticking().planMeal({ date: '2026-10-19', slot: '[[Dal]]' });
    expect(planned.grocery).toEqual({ list: null, added: 0, removed: 0 });
    expect(kitchen()).toEqual({ enabled: true, config: {} });
  });

  it('puts a dinner’s lines on and takes them off, Eric’s own lines kept word for word', async () => {
    kitchenOn();
    template();
    const mine = 'Shopping list\n\n## Produce\n\n- [ ] limes\n- [ ] *ripe* figs, the _good_ ones\n';
    put('g1', mine, { fromTemplate: 't1', periodStart: '2026-10-19' });
    recipe('dal', 'Dal', ['1 cup lentils', 'limes']);
    const t = ticking();
    const planned = await t.planMeal({ date: '2026-10-19', slot: '[[Dal]] (half recipe)' });
    expect(planned.grocery).toEqual({ list: 'g1', added: 1, removed: 0 });
    expect(read('g1')['body']).toBe(`${mine}\n## From recipes\n\n- [ ] 0.5 cup lentils\n`);
    expect(kitchen()).toMatchObject({
      enabled: true,
      config: {
        sections: expect.objectContaining({ limes: 'Produce' }),
        wrote: { '2026-10-19/Mon/dinner#dal': ['- [ ] 0.5 cup lentils'] },
      },
    });
    expect(kitchen()['config']).not.toHaveProperty('groceryList');

    // Replaced by a night out: its line comes off; his stay as they were.
    const out = await t.planMeal({ date: '2026-10-19', slot: 'out' });
    expect(out.grocery).toEqual({ list: 'g1', added: 0, removed: 1 });
    expect(read('g1')['body']).toContain(mine.trimEnd());
    expect(read('g1')['body']).not.toContain('lentils');
    expect((kitchen()['config'] as Data)['wrote']).toEqual({});
  });

  it('uses the list Kitchen’s settings name, unless it is archived', async () => {
    template();
    put('living', 'Shopping list\n', { fromTemplate: 't1', periodStart: '2026-10-19' });
    put('named', 'Groceries\n', { periodStart: '2026-10-19' });
    kitchenOn({ groceryList: 'named' });
    recipe('dal', 'Dal', ['1 cup lentils']);
    const t = ticking();
    expect((await t.planMeal({ date: '2026-10-19', slot: '[[Dal]]' })).grocery).toMatchObject({
      list: 'named',
      added: 1,
    });
    expect(read('living')['body']).toBe('Shopping list\n');

    store.set(notePath('named'), { ...store.get(notePath('named'))!, archived: true });
    expect((await t.planMeal({ date: '2026-10-20', slot: '[[Dal]]' })).grocery).toMatchObject({
      list: 'living',
      added: 1,
    });
  });

  it('feeds no list from a week older than the list’s, writing and recording nothing', async () => {
    kitchenOn();
    template();
    put('g1', 'Shopping list\n', { fromTemplate: 't1', periodStart: '2026-11-02' });
    recipe('dal', 'Dal', ['1 cup lentils']);
    const before = store.get(notePath('g1'));
    const older = await ticking().planMeal({ date: '2026-10-19', slot: '[[Dal]]' });
    expect(older.grocery).toEqual({ list: 'g1', added: 0, removed: 0 });
    expect(store.get(notePath('g1'))).toEqual(before);
    expect(kitchen()).toEqual({ enabled: true, config: {} });
  });

  it('reads a bare fraction as an amount: scaled, skipped when on hand, used up (#391)', async () => {
    kitchenOn();
    template();
    put('g1', 'Shopping list\n', { fromTemplate: 't1', periodStart: '2026-10-19' });
    put('pantry', '## Pantry\n\n- baking soda\n- rice\n', {
      kind: 'pantry',
      title: 'On hand',
      titleSource: 'user',
    });
    recipe('soda', 'Soda bread', ['1/2 teaspoon salt', '1/4 teaspoon baking soda']);
    const t = ticking();
    const planned = await t.planMeal({ date: '2026-10-19', slot: '[[Soda bread]] (half recipe)' });
    expect(planned.grocery).toEqual({ list: 'g1', added: 1, removed: 0 });
    expect(read('g1')['body']).toContain('- [ ] 0.25 teaspoon salt\n');
    expect(read('g1')['body']).not.toMatch(/\/\d|baking soda/);
    const made = await t.checkItem({ id: 'meals-2026-10-19', item: 'Mon dinner' });
    expect(made).toMatchObject({ usedUp: ['baking soda'] });
    expect(read('pantry')['body']).toBe('## Pantry\n\n- rice\n');
  });
});

// Once the pantry has moved (#392 stage 3, 2026-12-06): a planned
// dinner skips what stock has on hand, a made one marks what it had
// out, never what is always there, and the old note is never written.
describe('on hand as stock', () => {
  it('skips what is on hand, and uses up what was had, never what is always there', async () => {
    kitchenOn();
    template();
    put('g1', 'Shopping list\n', { fromTemplate: 't1', periodStart: '2026-10-19' });
    const pantryText = '## Pantry\n\n- baking soda\n- rice\n- salt: always\n';
    put('pantry', pantryText, { kind: 'pantry', title: 'On hand', titleSource: 'user' });
    recipe('soda', 'Soda bread', ['1/2 teaspoon salt', '1/4 teaspoon baking soda', '2 cups flour']);
    const t = ticking();
    expect((await t.migrateKitchen({ run: true })).pantry.state).toBe('now');
    // A gardener of stage 3: the pantry moved, the list and plan not yet.
    store.delete(`users/${UID}/kitchenMoves/list`);
    store.delete(`users/${UID}/kitchenMoves/plan`);
    const planned = await t.planMeal({ date: '2026-10-19', slot: '[[Soda bread]]' });
    expect(planned.grocery).toEqual({ list: 'g1', added: 1, removed: 0 });
    expect(read('g1')['body']).toContain('flour');
    expect(read('g1')['body']).not.toMatch(/salt|baking soda/);
    const made = await t.checkItem({ id: 'meals-2026-10-19', item: 'Mon dinner' });
    expect(made).toMatchObject({ usedUp: ['baking soda'] });
    const pantry = await t.getPantry();
    expect(pantry).toMatchObject({ moved: true, out: ['baking soda'] });
    expect(pantry.items.map((i) => [i.item, 'stock' in i ? i.stock : undefined])).toEqual([
      ['rice', 'have'],
      ['salt', 'always'],
    ]);
    expect(read('pantry')['body']).toBe(pantryText);
    expect(summaries()).toContain('Marked 1 ingredient out, used by a dinner made');
    expect(summaries().join(' ')).not.toMatch(/baking soda/);
  });

  // The computed list (#392 stage 4a, 2026-12-06): no list line is
  // written; what came on the week's list is said instead.
  it('writes no list line once the list is computed, and says what came on', async () => {
    kitchenOn();
    template();
    put('g1', 'Shopping list\n', { fromTemplate: 't1', periodStart: '2026-10-19' });
    put('pantry', '## Pantry\n\n- baking soda\n- salt: always\n', {
      kind: 'pantry',
      title: 'On hand',
      titleSource: 'user',
    });
    recipe('soda', 'Soda bread', ['1/2 teaspoon salt', '1/4 teaspoon baking soda', '2 cups flour']);
    const t = ticking();
    expect((await t.migrateKitchen({ run: true })).list.state).toBe('now');
    // A gardener of stage 4a: the list moved, the plan not yet.
    store.delete(`users/${UID}/kitchenMoves/plan`);
    const listBody = read('g1')['body'];
    const planned = await t.planMeal({ date: '2026-10-19', slot: '[[Soda bread]]' });
    expect(planned.grocery).toMatchObject({
      list: null,
      computed: true,
      periodStart: '2026-10-19',
      on: ['2 cups flour'],
      off: [],
    });
    expect(read('g1')['body']).toBe(listBody);
    const cleared = await t.planMeal({ date: '2026-10-19', slot: '' });
    expect(cleared.grocery).toMatchObject({ on: [], off: ['2 cups flour'] });
  });
});

describe('several recipes in a slot (#389, 2026-12-05)', () => {
  const chiliAndCornbread = '[[Chili, Texan-ish]] + [[Golden Northern Cornbread]]';
  const kitchenWithList = () => {
    kitchenOn();
    template();
    put('g1', 'Shopping list\n', { fromTemplate: 't1', periodStart: '2026-10-19' });
    recipe('chili', 'Chili, Texan-ish', ['1 lb beef', '2 onions']);
    recipe('cornbread', 'Golden Northern Cornbread', ['1 cup cornmeal', '2 onions']);
    recipe('biscuits', 'Buttermilk biscuits', ['2 cups flour']);
  };

  it('refuses a slot any of whose recipes is unknown, the second too, planning nothing', async () => {
    kitchenWithList();
    const before = new Map(store);
    await expect(
      ticking().planMeal({ date: '2026-10-25', slot: '[[Chili, Texan-ish]] + [[Cornbred]]' }),
    ).rejects.toThrow('no recipe named Cornbred; make it with create_recipe or import_recipe');
    // A doubled or unspaced plus joins too (review of #390): the side is checked.
    for (const slot of [
      '[[Chili, Texan-ish]] + + [[Cornbred]]',
      '[[Chili, Texan-ish]] +[[Cornbred]]',
    ]) {
      await expect(ticking().planMeal({ date: '2026-10-25', slot })).rejects.toThrow(
        /no recipe named Cornbred/,
      );
    }
    // A link after a plus is a dish, so it must be a recipe: refused since
    // #390, where only a leading link was checked before.
    put('mom', 'Mom', { kind: 'concept', title: 'Mom', titleSource: 'user' });
    await expect(
      ticking().planMeal({ date: '2026-10-25', slot: 'leftovers + [[Mom]]' }),
    ).rejects.toThrow('no recipe named Mom; make it with create_recipe or import_recipe');
    store.delete(notePath('mom'));
    expect(store).toEqual(before);
    // A link inside words is no dish, and is not checked, as before.
    kitchenOn();
    await ticking().planMeal({ date: '2026-10-25', slot: 'leftovers from [[Ma’s]]' });
  });

  it('puts every dish on the list and reads each back, with its own ratio', async () => {
    kitchenWithList();
    const t = ticking();
    const planned = await t.planMeal({
      date: '2026-10-25',
      slot: `${chiliAndCornbread} (half recipe)`,
    });
    expect(planned.grocery).toEqual({ list: 'g1', added: 3, removed: 0 });
    expect(read('g1')['body']).toBe(
      'Shopping list\n\n## From recipes\n\n- [ ] 1 lb beef\n- [ ] 2 onions\n- [ ] 0.5 cup cornmeal\n',
    );
    expect((kitchen()['config'] as Data)['wrote']).toEqual({
      '2026-10-19/Sun/dinner#chili, texan-ish': ['- [ ] 1 lb beef', '- [ ] 2 onions'],
      '2026-10-19/Sun/dinner#golden northern cornbread': ['- [ ] 0.5 cup cornmeal'],
    });
    const sunday = (await t.getMealPlan({ date: '2026-10-25' })).slots[6];
    expect(sunday).toMatchObject({
      day: 'Sun',
      kind: 'recipe',
      recipe: 'Chili, Texan-ish',
      recipeId: 'chili',
      dishes: [
        { recipe: 'Chili, Texan-ish', recipeId: 'chili' },
        { recipe: 'Golden Northern Cornbread', recipeId: 'cornbread', ratio: 0.5 },
      ],
    });
    // The first dish's own ratio: none, the half being the cornbread's.
    expect(sunday).not.toHaveProperty('ratio');
    // A slot with no recipe has no dishes.
    expect((await t.getMealPlan({ date: '2026-10-25' })).slots[0]).toMatchObject({
      kind: 'empty',
      dishes: [],
    });
  });

  it('changes only the side’s lines when the side changes, a ticked line of the main kept', async () => {
    kitchenWithList();
    const t = ticking();
    await t.planMeal({ date: '2026-10-25', slot: chiliAndCornbread });
    await t.checkItem({ id: 'g1', item: '1 lb beef' });
    const swapped = await t.planMeal({
      date: '2026-10-25',
      slot: '[[Chili, Texan-ish]] + [[Buttermilk biscuits]]',
    });
    expect(swapped.grocery).toEqual({ list: 'g1', added: 1, removed: 1 });
    const body = String(read('g1')['body']);
    expect(body).toContain('- [x] 1 lb beef');
    expect(body).not.toContain('- [ ] 1 lb beef');
    expect(body).not.toContain('cornmeal');
    expect(body).toContain('- [ ] 2 cups flour');
    expect(body.match(/2 onions/g)).toHaveLength(1);
  });

  it('takes a list planned before by its slot’s record, as the first dish’s', async () => {
    kitchenWithList();
    put('g1', 'Shopping list\n\n## From recipes\n\n- [ ] 1 lb beef\n- [ ] 2 onions\n', {
      fromTemplate: 't1',
      periodStart: '2026-10-19',
    });
    put('meals-2026-10-19', '## Week of Oct 19\n\n- [ ] Sun dinner: [[Chili, Texan-ish]]\n', {
      kind: 'mealplan',
      periodStart: '2026-10-19',
      title: 'Meals, week of Oct 19',
      titleSource: 'user',
    });
    kitchenOn({ wrote: { '2026-10-19/Sun/dinner': ['- [ ] 1 lb beef', '- [ ] 2 onions'] } });
    const t = ticking();
    // Adding a side puts on only the side's; nothing comes off.
    const added = await t.planMeal({ date: '2026-10-25', slot: chiliAndCornbread });
    expect(added.grocery).toEqual({ list: 'g1', added: 1, removed: 0 });
    expect((kitchen()['config'] as Data)['wrote']).toEqual({
      '2026-10-19/Sun/dinner#chili, texan-ish': ['- [ ] 1 lb beef', '- [ ] 2 onions'],
      '2026-10-19/Sun/dinner#golden northern cornbread': ['- [ ] 1 cup cornmeal'],
    });
    // Out: every line the slot wrote comes off.
    expect((await t.planMeal({ date: '2026-10-25', slot: 'out' })).grocery).toEqual({
      list: 'g1',
      added: 0,
      removed: 3,
    });
    expect(read('g1')['body']).toBe('Shopping list\n\n## From recipes\n\n');
  });

  it('a made slot uses up every dish’s items, counts each made, and its note goes to each', async () => {
    kitchenOn();
    recipe('chili', 'Chili, Texan-ish', ['1 lb beef', '2 onions']);
    recipe('cornbread', 'Golden Northern Cornbread', ['1 cup cornmeal']);
    put('pantry', '## Pantry\n\n- beef\n- cornmeal\n- rice\n', {
      kind: 'pantry',
      title: 'On hand',
      titleSource: 'user',
    });
    const t = ticking();
    await t.planMeal({ date: '2026-10-25', slot: chiliAndCornbread });
    const made = await t.checkItem({ id: 'meals-2026-10-19', item: 'Sun dinner' });
    expect(made).toMatchObject({ usedUp: ['beef', 'cornmeal'] });
    expect(read('pantry')['body']).toBe('## Pantry\n\n- rice\n');
    // Neither is suggested the next day: both were made.
    const ideas = await t.suggestRecipes({ date: '2026-10-26' });
    expect(JSON.stringify(ideas)).not.toMatch(/Chili|Cornbread/);
    const logged = await t.logMeal({ date: '2026-10-25', note: 'Lovely' });
    expect(logged).toMatchObject({
      day: 'Sun',
      recipeId: 'chili',
      recipeIds: ['chili', 'cornbread'],
    });
    expect(read('chili')['body']).toContain('## Notes\n\n- Oct 25: Lovely');
    expect(read('cornbread')['body']).toContain('## Notes\n\n- Oct 25: Lovely');
    expect(read('meals-2026-10-19')['body']).toContain(
      `- [x] Sun dinner: ${chiliAndCornbread}\n  - Lovely`,
    );
  });

  it('adds a side with add, only its lines going on, and takes it out with remove', async () => {
    kitchenWithList();
    const t = ticking();
    await t.planMeal({ date: '2026-10-25', slot: '[[Chili, Texan-ish]] (x2)' });
    await t.logMeal({ date: '2026-10-25', note: 'Use the dried chiles' });
    await t.checkItem({ id: 'g1', item: '2 lb beef' });
    // A bare name is the recipe's link; the main, its ratio and its note stay.
    const added = await t.planMeal({ date: '2026-10-25', add: 'Golden Northern Cornbread' });
    expect(added).toMatchObject({
      day: 'Sun',
      slot: '[[Chili, Texan-ish]] (x2) + [[Golden Northern Cornbread]]',
      dishes: [
        { recipe: 'Chili, Texan-ish', ratio: 2, recipeId: 'chili' },
        { recipe: 'Golden Northern Cornbread', recipeId: 'cornbread' },
      ],
      changed: true,
      // The onions are on already, as the chili's.
      grocery: { list: 'g1', added: 1, removed: 0 },
    });
    expect(added).not.toHaveProperty('replaced');
    expect(read('meals-2026-10-19')['body']).toContain(
      '- [ ] Sun dinner: [[Chili, Texan-ish]] (x2) + [[Golden Northern Cornbread]]\n' +
        '  - Use the dried chiles\n',
    );
    const withSide = String(read('g1')['body']);
    expect(withSide).toContain('- [x] 2 lb beef');
    expect(withSide).not.toContain('- [ ] 2 lb beef');
    expect(withSide).toContain('- [ ] 1 cup cornmeal');
    expect(withSide.match(/onions/g)).toHaveLength(1);
    expect((kitchen()['config'] as Data)['wrote']).toEqual({
      '2026-10-19/Sun/dinner#chili, texan-ish': ['- [ ] 2 lb beef', '- [ ] 4 onions'],
      '2026-10-19/Sun/dinner#golden northern cornbread': ['- [ ] 1 cup cornmeal'],
    });

    // Out again, by its link in any case: only its line comes off.
    const removed = await t.planMeal({
      date: '2026-10-25',
      remove: '[[golden northern cornbread]]',
    });
    expect(removed).toMatchObject({
      slot: '[[Chili, Texan-ish]] (x2)',
      dishes: [{ recipe: 'Chili, Texan-ish', ratio: 2, recipeId: 'chili' }],
      changed: true,
      grocery: { list: 'g1', added: 0, removed: 1 },
    });
    expect(removed).not.toHaveProperty('replaced');
    const without = String(read('g1')['body']);
    expect(without).not.toContain('cornmeal');
    expect(without).toContain('- [x] 2 lb beef');
    expect(without).toContain('- [ ] 4 onions');
    expect(read('meals-2026-10-19')['body']).toContain(
      '- [ ] Sun dinner: [[Chili, Texan-ish]] (x2)\n  - Use the dried chiles\n',
    );
  });

  it('adds to an empty slot, keeps a made slot ticked, and leaves words when the dish goes', async () => {
    kitchenOn();
    template();
    put('g1', 'Shopping list\n', { fromTemplate: 't1', periodStart: '2026-10-19' });
    recipe('cornbread', 'Golden Northern Cornbread', ['1 cup cornmeal']);
    recipe('slaw', 'Slaw', ['1 cabbage']);
    const t = ticking();
    // No plan yet: add makes it, as slot does, and is the slot's whole text.
    expect(
      await t.planMeal({ date: '2026-10-24', add: '[[Golden Northern Cornbread]] (half recipe)' }),
    ).toMatchObject({
      id: 'meals-2026-10-19',
      slot: '[[Golden Northern Cornbread]] (half recipe)',
      dishes: [{ recipe: 'Golden Northern Cornbread', ratio: 0.5, recipeId: 'cornbread' }],
    });
    await t.planMeal({ date: '2026-10-25', slot: 'leftovers' });
    await t.checkItem({ id: 'meals-2026-10-19', item: 'Sun dinner' });
    expect(read('g1')['body']).toContain('- [ ] 0.5 cup cornmeal');
    // A dinner made needs no shopping (2026-12-05): the slaw is not listed.
    expect(await t.planMeal({ date: '2026-10-25', add: '[[Slaw]]' })).toMatchObject({
      slot: 'leftovers + [[Slaw]]',
      grocery: { list: 'g1', added: 0, removed: 0 },
    });
    expect(read('g1')['body']).not.toContain('cabbage');
    // add and remove keep the tick; the words stay when the dish goes.
    expect(read('meals-2026-10-19')['body']).toContain('- [x] Sun dinner: leftovers + [[Slaw]]\n');
    expect(await t.planMeal({ date: '2026-10-25', remove: 'Slaw' })).toMatchObject({
      slot: 'leftovers',
      dishes: [],
    });
    expect(read('meals-2026-10-19')['body']).toContain('- [x] Sun dinner: leftovers\n');
    // The last dish out leaves the slot empty.
    expect(
      await t.planMeal({ date: '2026-10-24', remove: 'golden northern cornbread' }),
    ).toMatchObject({ slot: '', dishes: [], grocery: { list: 'g1', added: 0, removed: 1 } });
    expect(read('meals-2026-10-19')['body']).toContain('- [ ] Sat dinner:\n');
    expect(read('g1')['body']).not.toContain('cornmeal');
  });

  it('starts no newer week’s list for a side added to a made dinner (2026-12-05)', async () => {
    kitchenOn();
    template();
    put('g1', 'Shopping list\n', { fromTemplate: 't1', periodStart: '2026-10-19' });
    recipe('slaw', 'Slaw', ['1 cabbage']);
    const t = ticking();
    // A dinner in the next week, typed as words, then ticked made.
    await t.planMeal({ date: '2026-11-01', slot: 'leftovers' });
    await t.checkItem({ id: 'meals-2026-10-26', item: 'Sun dinner' });
    expect(await t.planMeal({ date: '2026-11-01', add: '[[Slaw]]' })).toMatchObject({
      slot: 'leftovers + [[Slaw]]',
      grocery: { list: 'g1', added: 0, removed: 0 },
    });
    expect(notes()).not.toContain('shopping-2026-10-26');
    expect(read('g1')).toMatchObject({ archived: false, body: 'Shopping list\n' });
    expect(kitchen()['config']).not.toHaveProperty('groceryList');
  });

  it('takes a dish out of a made slot off the list, the dish left fed nothing (2026-12-05)', async () => {
    kitchenOn();
    template();
    put('g1', 'Shopping list\n', { fromTemplate: 't1', periodStart: '2026-10-19' });
    recipe('chili', 'Chili', ['1 lb beef', '2 onions']);
    recipe('cornbread', 'Cornbread', ['1 cup cornmeal', '2 onions']);
    const t = ticking();
    await t.planMeal({ date: '2026-10-25', slot: '[[Chili]] + [[Cornbread]]' });
    expect(read('g1')['body']).toContain('- [ ] 2 onions');
    await t.checkItem({ id: 'meals-2026-10-19', item: 'Sun dinner' });
    expect(await t.planMeal({ date: '2026-10-25', remove: 'Chili' })).toMatchObject({
      grocery: { list: 'g1', added: 0, removed: 2 },
    });
    // The cornbread wants onions too, but it is cooked: none put back.
    expect(read('g1')['body']).not.toMatch(/beef|onions/);
    expect(read('g1')['body']).toContain('- [ ] 1 cup cornmeal');
    expect(read('meals-2026-10-19')['body']).toContain('- [x] Sun dinner: [[Cornbread]]\n');
  });

  it('feeds a main typed by hand when a side is added, and not one already shopped for', async () => {
    kitchenWithList();
    put('meals-2026-10-19', '## Week of Oct 19\n\n- [ ] Sun dinner: [[Chili, Texan-ish]]\n', {
      kind: 'mealplan',
      periodStart: '2026-10-19',
      title: 'Meals, week of Oct 19',
      titleSource: 'user',
    });
    const t = ticking();
    // Typed in Edit as text: never fed. Adding a side changes the slot,
    // so both go on (2026-12-05).
    const added = await t.planMeal({ date: '2026-10-25', add: '[[Golden Northern Cornbread]]' });
    expect(added.grocery).toEqual({ list: 'g1', added: 3, removed: 0 });
    expect(read('g1')['body']).toBe(
      'Shopping list\n\n## From recipes\n\n- [ ] 1 lb beef\n- [ ] 2 onions\n- [ ] 1 cup cornmeal\n',
    );
    // Shopped (the lines gone, the record kept), then another side: only its line.
    put('g1', 'Shopping list\n\n## From recipes\n\n', {
      fromTemplate: 't1',
      periodStart: '2026-10-19',
    });
    const more = await t.planMeal({ date: '2026-10-25', add: '[[Buttermilk biscuits]]' });
    expect(more.grocery).toEqual({ list: 'g1', added: 1, removed: 0 });
    const after = String(read('g1')['body']);
    expect(after).toContain('- [ ] 2 cups flour');
    expect(after).not.toMatch(/beef|onions|cornmeal/);
  });

  it('says what slot replaced when it took out a recipe the slot held', async () => {
    kitchenWithList();
    const t = ticking();
    await t.planMeal({ date: '2026-10-25', slot: '[[Chili, Texan-ish]] (x2)' });
    // Meant as a side, written as the slot: the chili is gone, and said.
    const wiped = await t.planMeal({ date: '2026-10-25', slot: '[[Golden Northern Cornbread]]' });
    expect(wiped).toMatchObject({
      slot: '[[Golden Northern Cornbread]]',
      replaced: '[[Chili, Texan-ish]] (x2)',
      grocery: { removed: 2 },
    });
    // Every recipe kept, a ratio changed or words replaced: nothing said.
    const kept = await t.planMeal({
      date: '2026-10-25',
      slot: '[[Golden Northern Cornbread]] (x2) + [[Buttermilk biscuits]]',
    });
    expect(kept).not.toHaveProperty('replaced');
    await t.planMeal({ date: '2026-10-24', slot: 'leftovers' });
    expect(await t.planMeal({ date: '2026-10-24', slot: 'out' })).not.toHaveProperty('replaced');
    // Clearing a slot of recipes says what it held.
    expect(await t.planMeal({ date: '2026-10-25', slot: '' })).toMatchObject({
      slot: '',
      replaced: '[[Golden Northern Cornbread]] (x2) + [[Buttermilk biscuits]]',
    });
  });

  it('refuses add and remove it cannot do, with words, changing nothing', async () => {
    kitchenWithList();
    const t = ticking();
    // Exactly one of the three.
    for (const args of [
      { date: '2026-10-25' },
      { date: '2026-10-25', slot: 'out', add: '[[Slaw]]' },
      { date: '2026-10-25', add: '[[Slaw]]', remove: 'Slaw' },
    ]) {
      await expect(t.planMeal(args)).rejects.toThrow(
        'give exactly one of slot (the whole slot, replacing it), add (one recipe to add to ' +
          'it), remove (one recipe to take out of it) or made (the slot made, or not)',
      );
    }
    // Nothing to take out of a week with no plan, and none is made for it.
    await expect(t.planMeal({ date: '2026-10-25', remove: 'Chili, Texan-ish' })).rejects.toThrow(
      'no plan for the week of 2026-10-19, so no Chili, Texan-ish to remove',
    );
    expect(notes()).not.toContain('meals-2026-10-19');
    await t.planMeal({ date: '2026-10-25', slot: '[[Chili, Texan-ish]]' });
    const before = new Map(store);
    await expect(t.planMeal({ date: '2026-10-25', add: '[[Cornbred]]' })).rejects.toThrow(
      'no recipe named Cornbred; make it with create_recipe or import_recipe',
    );
    for (const notOne of ['[[Slaw]] + [[Rice]]', 'soup from [[Ma’s]]', 'leftovers + [[Rice]]']) {
      await expect(t.planMeal({ date: '2026-10-25', add: notOne })).rejects.toThrow(
        /^add takes one recipe, as "\[\[Cornbread\]\]"/,
      );
    }
    await expect(
      t.planMeal({ date: '2026-10-25', add: '[[chili, texan-ish]] (half recipe)' }),
    ).rejects.toThrow(
      'Chili, Texan-ish is in Sun dinner (Oct 25) already; to change its ratio, remove it and add it again',
    );
    await expect(t.planMeal({ date: '2026-10-25', remove: 'Buttermilk biscuits' })).rejects.toThrow(
      'Sun dinner (Oct 25) has no Buttermilk biscuits: it holds Chili, Texan-ish',
    );
    await expect(t.planMeal({ date: '2026-10-24', remove: 'Chili, Texan-ish' })).rejects.toThrow(
      'Sat dinner (Oct 24) has no Chili, Texan-ish: it holds no recipe',
    );
    await expect(
      t.planMeal({ date: '2026-10-25', meal: 'lunch', remove: 'Chili, Texan-ish' }),
    ).rejects.toThrow('no lunch on 2026-10-25 in the plan');
    expect(store).toEqual(before);
  });

  it('log_meal with recipe notes one dish only, refusing one not in the slot', async () => {
    kitchenWithList();
    const t = ticking();
    await t.planMeal({ date: '2026-10-25', slot: chiliAndCornbread });
    const before = new Map(store);
    await expect(
      t.logMeal({ date: '2026-10-25', note: 'Flaky', recipe: 'Buttermilk biscuits' }),
    ).rejects.toThrow(
      'Sun dinner (Oct 25) has no Buttermilk biscuits: it holds Chili, Texan-ish and Golden Northern Cornbread',
    );
    await expect(
      t.logMeal({ date: '2026-10-25', note: 'Flaky', recipe: 'Cornbred' }),
    ).rejects.toThrow(/has no Cornbred/);
    expect(store).toEqual(before);
    const logged = await t.logMeal({
      date: '2026-10-25',
      note: 'Too dry; more buttermilk',
      recipe: '[[golden northern cornbread]]',
    });
    expect(logged).toMatchObject({ recipeId: 'cornbread', recipeIds: ['cornbread'] });
    expect(read('cornbread')['body']).toContain('## Notes\n\n- Oct 25: Too dry; more buttermilk');
    expect(read('chili')['body']).not.toContain('buttermilk');
    expect(read('meals-2026-10-19')['body']).toContain(
      `- [ ] Sun dinner: ${chiliAndCornbread}\n  - Too dry; more buttermilk`,
    );
  });

  it('log_meal with recipe refuses a dish whose recipe is gone, writing nothing', async () => {
    kitchenOn();
    put('meals-2026-10-19', '- [ ] Sun dinner: [[Chili]] + [[Lost bread]]\n', {
      kind: 'mealplan',
      periodStart: '2026-10-19',
      title: 'Meals, week of Oct 19',
      titleSource: 'user',
    });
    recipe('chili', 'Chili', ['1 lb beef']);
    const before = new Map(store);
    await expect(
      ticking().logMeal({ date: '2026-10-25', note: 'Fine', recipe: 'Lost bread' }),
    ).rejects.toThrow('no recipe named Lost bread; make it with create_recipe or import_recipe');
    expect(store).toEqual(before);
  });
});

describe('the week’s own list (weekList, #207)', () => {
  const tpl =
    'Shopping list\n\n## Meal plan\n\n## Produce\n\n## Dry goods\n\n' +
    '## Instructions for Claude\n\nAdd.\n';
  const old = 'Shopping list\n\n## Produce\n\n- [ ] limes\n\n## Dry goods\n\n- [x] rice ★\n';

  it('takes a list with no week as this week’s, stamping it and nothing else', async () => {
    kitchenOn();
    template(tpl);
    put('g1', old, { fromTemplate: 't1' });
    recipe('dal', 'Dal', ['1 cup lentils']);
    const t = ticking();
    // Clearing a slot leaves the list be.
    await t.planMeal({ date: '2026-10-27', slot: 'out' });
    expect(store.get(notePath('g1'))).not.toHaveProperty('periodStart');
    const adopted = await t.planMeal({ date: '2026-10-26', slot: '[[Dal]]' });
    expect(adopted.grocery).toEqual({ list: 'g1', added: 1, removed: 0 });
    expect(read('g1')).toMatchObject({ periodStart: '2026-10-26', archived: false });
    expect(read('g1')['body']).toBe(`${old}\n## From recipes\n\n- [ ] 1 cup lentils\n`);
    expect(summaries()).toContain('Made a sealed note the list for the week of Oct 26');
  });

  it('starts a newer week’s list from the template, carrying staples, and archives the old one whole', async () => {
    kitchenOn();
    template(tpl);
    put('g1', old, { fromTemplate: 't1', periodStart: '2026-10-26' });
    kitchenOn({ wrote: { '2026-10-26/Mon/dinner': ['- [ ] 1 cup lentils'] } });
    recipe('dal', 'Dal', ['1 cup lentils']);
    const planned = await ticking().planMeal({ date: '2026-11-02', slot: '[[Dal]]' });
    expect(planned.grocery).toEqual({ list: 'shopping-2026-11-02', added: 1, removed: 0 });
    // The old list archived, its words as they were.
    expect(read('g1')).toMatchObject({ archived: true, body: old, updatedBy: 'claude' });
    expect(read('shopping-2026-11-02')).toMatchObject({
      kind: 'text',
      title: 'Shopping list, week of Nov 2',
      titleSource: 'user',
      fromTemplate: 't1',
      periodStart: '2026-11-02',
      archived: false,
      body:
        'Shopping list\n\n## Produce\n\n## Dry goods\n\n- [ ] rice ★\n\n' +
        '## From recipes\n\n- [ ] 1 cup lentils\n',
    });
    const config = kitchen()['config'] as Data;
    expect(config['groceryList']).toBe('shopping-2026-11-02');
    // Older weeks' records go with the old list.
    expect(Object.keys(config['wrote'] as Data)).toEqual(['2026-11-02/Mon/dinner#dal']);
    expect(summaries()).toContain('Started a sealed note and archived a sealed note');
  });

  it('takes the week’s list the phone started already, its words kept', async () => {
    kitchenOn();
    template(tpl);
    put('g1', old, { fromTemplate: 't1', periodStart: '2026-10-26' });
    const phone = 'Shopping list, week of Nov 2\n\n## Produce\n\n- [ ] kale\n';
    put('shopping-2026-11-02', phone, {
      fromTemplate: 't1',
      periodStart: '2026-11-02',
      titleSource: 'user',
    });
    recipe('dal', 'Dal', ['1 cup lentils']);
    const planned = await ticking().planMeal({ date: '2026-11-02', slot: '[[Dal]]' });
    expect(planned.grocery.list).toBe('shopping-2026-11-02');
    expect(read('shopping-2026-11-02')['body']).toBe(
      `${phone}\n## From recipes\n\n- [ ] 1 cup lentils\n`,
    );
    expect(read('g1')['archived']).toBe(true);
  });

  it('starts a list under a new id when the week’s own id is archived', async () => {
    kitchenOn();
    template(tpl);
    put('g1', old, { fromTemplate: 't1', periodStart: '2026-10-26' });
    put('shopping-2026-11-02', 'An old try\n', { archived: true });
    recipe('dal', 'Dal', ['1 cup lentils']);
    const planned = await ticking().planMeal({ date: '2026-11-02', slot: '[[Dal]]' });
    const list = planned.grocery.list!;
    expect(list).not.toBe('shopping-2026-11-02');
    expect(read(list)).toMatchObject({ periodStart: '2026-11-02', fromTemplate: 't1' });
    expect(store.get(notePath('shopping-2026-11-02'))!['body']).toBe('An old try\n');
  });

  it('keeps an older list when there is no template to start a new one from', async () => {
    kitchenOn();
    put('g1', old, { periodStart: '2026-10-26' });
    kitchenOn({ groceryList: 'g1' });
    recipe('dal', 'Dal', ['1 cup lentils']);
    const planned = await ticking().planMeal({ date: '2026-11-02', slot: '[[Dal]]' });
    expect(planned.grocery).toMatchObject({ list: 'g1', added: 1 });
    expect(read('g1')).toMatchObject({ archived: false, periodStart: '2026-10-26' });
    expect(notes()).not.toContain('shopping-2026-11-02');
  });
});

describe('import_recipe (#128)', () => {
  const URL_ = 'https://www.seriouseats.com/hasselback-potato-gratin';

  it('refuses while Kitchen is off, and a link that is not http(s), writing nothing', async () => {
    const t = ticking();
    await expect(t.importRecipe({ url: URL_ })).rejects.toThrow(/Kitchen is switched off/);
    kitchenOn();
    for (const url of ['ftp://example.com/x', 'seriouseats.com/x', 'https:// spaced'])
      await expect(t.importRecipe({ url })).rejects.toThrow('url must be an http or https link');
    expect(notes()).toEqual([]);
  });

  it('asks for the import as the app does, never reading the page itself', async () => {
    kitchenOn();
    const fetchRecipe = vi.fn<(url: string) => Promise<ImportedRecipe>>();
    const t = new NotesTools(fakeDb(store), UID, () => T, undefined, fetchRecipe, testKeyFor);
    const asked = await t.importRecipe({ url: `  ${URL_}  ` });
    expect(asked).toMatchObject({
      title: 'Recipe from seriouseats.com',
      importState: 'requested',
      next: expect.stringContaining('Do not read the page yourself'),
    });
    expect(fetchRecipe).not.toHaveBeenCalled();
    expect(read(asked.id)).toMatchObject({
      kind: 'recipe',
      body: recipeSkeleton(),
      title: 'Recipe from seriouseats.com',
      titleSource: 'user',
      source: { url: URL_ },
      importState: 'requested',
      updatedBy: 'claude',
      agent: 'Claude',
      archived: false,
    });
    expect(summaries()).toEqual(['Asked to import a recipe from seriouseats.com']);
    // A second from the same site takes the next free placeholder name.
    expect((await t.importRecipe({ url: `${URL_}-2` })).title).toBe(
      'Recipe from seriouseats.com (2)',
    );
  });

  it('refuses while a sealed recipe’s name cannot be read: it may be the placeholder', async () => {
    kitchenOn();
    const other = newDataKey();
    put('r1', sealText(other, aadFor(UID, 'r1', 'body'), 'x'), {
      kind: 'recipe',
      title: sealText(other, aadFor(UID, 'r1', 'title'), 'Recipe from seriouseats.com'),
      titleSource: 'user',
    });
    await expect(ticking().importRecipe({ url: URL_ })).rejects.toThrow(
      /importing a recipe is refused for now: a sealed concept or recipe cannot be opened here/,
    );
    expect(notes()).toEqual(['r1']);
  });
});

describe('a ToolError, not a crash', () => {
  it('is what plan_meal throws for what Claude got wrong', async () => {
    kitchenOn();
    await expect(ticking().planMeal({ date: '2026-13-40', slot: 'out' })).rejects.toBeInstanceOf(
      ToolError,
    );
  });
});
