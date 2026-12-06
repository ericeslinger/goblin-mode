import { FakeIngredients, FakeModules, FakeNotes, noteRecord } from '../testing/fakes';
import { type IngredientRow, IngredientsService } from './ingredients.service';
import { TestBed } from '@angular/core/testing';
import { addDish, planSlots, removeDish } from '@mossgoblin/schema';
import { ModulesService } from '../modules/modules.service';
import { NotesService, type NoteRecord } from '../notes/notes.service';
import { NOW, STORAGE } from '../platform/platform';
import { GroceryService, ON_HAND_HELD_KEY, heldActWords } from './grocery.service';

const LIST = 'Shopping list\n\n## Produce\n\n- [ ] limes\n';
const SHAKSHUKA = '## Ingredients\n\n- 2 onions\n- limes\n\n## Method\n\n1. Cook.\n';

function setup(notes: NoteRecord[]) {
  const fake = new FakeNotes();
  fake.signIn(notes);
  const modules = new FakeModules();
  // On hand is Kitchen's: off, Done shopping touches none (review of #398).
  modules.set('kitchen', true);
  TestBed.configureTestingModule({
    providers: [
      { provide: NotesService, useValue: fake },
      { provide: IngredientsService, useValue: new FakeIngredients() },
      { provide: ModulesService, useValue: modules },
      // Held acts on hand stay in this spec (review of #398).
      { provide: STORAGE, useValue: null },
      // Wednesday, Oct 21: the week of Oct 19.
      { provide: NOW, useValue: () => new Date(2026, 9, 21, 12).getTime() },
    ],
  });
  return { grocery: TestBed.inject(GroceryService), notes: fake, modules };
}

const W = '2026-10-19';
const MON = '2026-10-19/Mon/dinner#shakshuka';
const slot = (text: string) => planSlots(`- [ ] Mon dinner: ${text}`, '2026-10-19')[0];

describe('GroceryService (#130)', () => {
  const template: NoteRecord = {
    ...noteRecord('t1', 'Shopping list\n'),
    kind: 'template',
    title: 'Shopping list',
    templateMode: 'living',
  };
  const list: NoteRecord = { ...noteRecord('g1', LIST), fromTemplate: 't1' };
  const recipe: NoteRecord = { ...noteRecord('r1', SHAKSHUKA), kind: 'recipe', title: 'Shakshuka' };

  it('finds the list as the Shopping list’s living note, or the one Kitchen names', () => {
    const { grocery, modules } = setup([list, template, recipe]);
    expect(grocery.listId()).toBe('g1');
    modules.configureKitchen({ groceryList: 'r1' });
    expect(grocery.listId()).toBe('r1');
  });

  it('adds a planned dinner’s lines, skipping what is listed, and takes them off again', () => {
    const { grocery, notes, modules } = setup([list, template, recipe]);
    expect(grocery.replan(W, slot(''), slot('[[Shakshuka]]'), 'Mon')).toEqual({
      added: 1,
      removed: 0,
    });
    const [, body, opts] = notes.save.mock.calls[0];
    expect(body).toContain('## From recipes\n\n- [ ] 2 onions\n');
    expect(opts).toEqual({ base: LIST });
    // A list from before #207 is taken as the planned week's.
    expect(notes.setWeek).toHaveBeenCalledWith('g1', W);
    expect(notes.create).not.toHaveBeenCalled();
    // Where the list files things is remembered, and what the dinner wrote.
    expect(modules.configureKitchen).toHaveBeenCalledWith({
      sections: { limes: 'Produce' },
      wrote: { [MON]: ['- [ ] 2 onions'] },
    });

    notes.notes.set([{ ...list, body, periodStart: W }, template, recipe]);
    // Only the onions it wrote come off: Eric's limes stay (#207).
    expect(grocery.replan(W, slot('[[Shakshuka]]'), slot('delivery'), 'Mon')).toEqual({
      added: 0,
      removed: 1,
    });
    expect(notes.save.mock.calls.at(-1)![1]).toContain('- [ ] limes');
    expect(modules.config().wrote).toEqual({});
  });

  it('says when there is no list to feed, and makes one: the template and its living note', () => {
    const { grocery, notes, modules } = setup([recipe]);
    expect(grocery.replan(W, slot(''), slot('[[Shakshuka]]'), 'Mon')).toBeUndefined();
    const id = grocery.makeList();
    const [[templateId, , templateFields], [listId, listBody, listFields]] =
      notes.create.mock.calls;
    expect(templateFields).toMatchObject({ kind: 'template', templateMode: 'living' });
    expect(listId).toBe(id);
    expect(listId).not.toBe(templateId);
    expect(listBody).toContain('## Produce');
    // This week's list (#207), named for it.
    expect(listId).toBe('shopping-2026-10-19');
    expect(listFields).toEqual({
      fromTemplate: templateId,
      periodStart: '2026-10-19',
      title: 'Shopping list, week of Oct 19',
      titleSource: 'user',
    });
    expect(modules.configureKitchen).toHaveBeenCalledWith({ groceryList: id });
  });

  it('puts what was bought on hand, uses up what a made dinner needed, and skips what is here (#131)', () => {
    const pantry: NoteRecord = {
      ...noteRecord('pantry', '## Produce\n\n- salt: always\n'),
      kind: 'pantry',
      title: 'On hand',
    };
    const { grocery, notes } = setup([list, template, recipe, pantry]);
    const shopped = 'Shopping list\n\n## Produce\n\n- [x] limes\n- [ ] onions\n';
    expect(grocery.bought(shopped)).toEqual({ done: ['limes'] });
    const [id, body] = notes.save.mock.calls.at(-1)!;
    expect(id).toBe('pantry');
    expect(body).toBe('## Produce\n\n- salt: always\n- limes\n');

    notes.notes.set([list, template, recipe, { ...pantry, body }]);
    // Limes are on hand: Shakshuka adds only its onions.
    expect(grocery.replan(W, slot(''), slot('[[Shakshuka]]'), 'Mon')).toMatchObject({ added: 1 });
    expect(grocery.made(slot('[[Shakshuka]]'))).toEqual({ done: ['limes'] });
    expect(notes.save.mock.calls.at(-1)![1]).toBe('## Produce\n\n- salt: always\n');
  });

  // Review of #400 (2026-12-06): the week's record names recipes by id.
  it('uses up a made dinner’s recipes by id when given, whatever its title names', () => {
    const pantry: NoteRecord = {
      ...noteRecord('pantry', '## Produce\n\n- limes\n'),
      kind: 'pantry',
      title: 'On hand',
    };
    // A concept called Shakshuka holds the name; the recipe is found by id.
    const concept: NoteRecord = { ...noteRecord('c-shakshuka', 'x'), title: 'Shakshuka' };
    const renamed: NoteRecord = { ...recipe, title: 'Eggs in purgatory' };
    const { grocery, notes } = setup([list, template, renamed, concept, pantry]);
    expect(grocery.made(slot('[[Shakshuka]]'), ['r1'])).toEqual({ done: ['limes'] });
    expect(notes.save.mock.calls.at(-1)![1]).not.toContain('limes');
  });

  it('makes the week’s list under a fresh id while one by its id is in Trash (#364)', () => {
    const { grocery, notes } = setup([template, recipe]);
    const old = noteRecord('shopping-2026-10-19', 'Shopping list\n\n- [ ] saffron\n');
    notes.trash.set([{ ...old, fromTemplate: 't1', periodStart: W, deletedAt: 1 }]);
    const id = grocery.makeList();
    expect(id).not.toBe('shopping-2026-10-19');
    expect(notes.create.mock.calls.map(([made]) => made)).toEqual([id]);
    expect(notes.trashed('shopping-2026-10-19')?.body).toContain('saffron');
  });

  it('leaves the pantry alone while it is in Trash (#364)', () => {
    const { grocery, notes } = setup([list, template, recipe]);
    notes.trash.set([
      { ...noteRecord('pantry', '## Produce\n\n- salt: always\n'), kind: 'pantry', deletedAt: 1 },
    ]);
    expect(grocery.bought('Shopping list\n\n## Produce\n\n- [x] limes\n')).toEqual({ done: [] });
    expect(grocery.made(slot('[[Shakshuka]]'))).toEqual({ done: [] });
    expect(notes.save).not.toHaveBeenCalled();
  });

  it('starts a new week’s list on the first dinner planned into a newer week (#207)', () => {
    const old: NoteRecord = {
      ...list,
      body: 'Shopping list\n\n## Produce\n\n- [ ] limes\n\n## Dry goods\n\n- [x] rice ★\n',
      periodStart: W,
    };
    const { grocery, notes, modules } = setup([old, template, recipe]);
    modules.configureKitchen({ wrote: { '2026-10-12/Mon/dinner': ['- [ ] rice'] } });
    // Clearing a newer week's slot, or planning the list's own week or
    // an older one: the list stays.
    grocery.replan('2026-10-26', slot('[[Shakshuka]]'), slot(''), 'Mon');
    grocery.replan('2026-10-12', slot(''), slot('[[Shakshuka]]'), 'Mon');
    expect(notes.create).not.toHaveBeenCalled();
    expect(notes.setArchived).not.toHaveBeenCalled();

    expect(grocery.replan('2026-10-26', slot(''), slot('[[Shakshuka]]'), 'Mon')).toEqual({
      added: 2,
      removed: 0,
    });
    const [id, body, fields] = notes.create.mock.calls[0];
    expect(id).toBe('shopping-2026-10-26');
    // The template's text, the staple unticked, and the dinner's lines,
    // limes under Produce where the old list filed them; the old list's
    // own limes stay behind with it.
    expect(body).toBe(
      'Shopping list\n\n## Dry goods\n\n- [ ] rice ★\n\n## From recipes\n\n- [ ] 2 onions\n\n## Produce\n\n- [ ] limes\n',
    );
    expect(fields).toEqual({
      fromTemplate: 't1',
      periodStart: '2026-10-26',
      title: 'Shopping list, week of Oct 26',
      titleSource: 'user',
    });
    expect(notes.setArchived).toHaveBeenCalledWith('g1', true);
    // Kitchen names the new list, and forgets what older weeks wrote.
    expect(modules.config()).toMatchObject({
      groceryList: id,
      wrote: { '2026-10-26/Mon/dinner#shakshuka': ['- [ ] 2 onions', '- [ ] limes'] },
    });
  });

  it('feeds no list from a week older than the list’s (2026-11-09)', () => {
    const later: NoteRecord = { ...list, periodStart: '2026-10-26' };
    const { grocery, notes, modules } = setup([later, template, recipe]);
    const wrote = { '2026-10-26/Mon/dinner': ['- [ ] rice'] };
    modules.configureKitchen({ wrote });
    modules.configureKitchen.mockClear();
    expect(grocery.replan(W, slot(''), slot('[[Shakshuka]]'), 'Mon')).toEqual({
      added: 0,
      removed: 0,
    });
    expect(grocery.replan(W, slot('[[Shakshuka]]'), slot(''), 'Mon')).toEqual({
      added: 0,
      removed: 0,
    });
    expect(notes.save).not.toHaveBeenCalled();
    expect(notes.create).not.toHaveBeenCalled();
    expect(notes.setWeek).not.toHaveBeenCalled();
    expect(modules.configureKitchen).not.toHaveBeenCalled();
    expect(modules.config().wrote).toEqual(wrote);
  });

  it('reads every dish of a slot: on the list, used up, and on the list’s back (#389)', () => {
    const pantry: NoteRecord = {
      ...noteRecord('pantry', '## Pantry\n\n- cornmeal\n- onions\n- rice\n'),
      kind: 'pantry',
      title: 'On hand',
    };
    const cornbread: NoteRecord = {
      ...noteRecord('r2', '## Ingredients\n\n- 1 cup cornmeal\n- 2 eggs\n'),
      kind: 'recipe',
      title: 'Cornbread',
    };
    const biscuits: NoteRecord = {
      ...noteRecord('r3', '## Ingredients\n\n- 2 cups flour\n'),
      kind: 'recipe',
      title: 'Biscuits',
    };
    const dated: NoteRecord = { ...list, periodStart: W };
    const { grocery, notes, modules } = setup([dated, template, recipe, cornbread, biscuits]);
    // Both dishes on: the onions and the eggs; Eric's limes were there.
    expect(grocery.replan(W, slot(''), slot('[[Shakshuka]] + [[Cornbread]]'), 'Mon')).toEqual({
      added: 3,
      removed: 0,
    });
    const both = notes.save.mock.calls.at(-1)![1];
    expect(both).toContain('- [ ] 2 onions\n- [ ] 1 cup cornmeal\n- [ ] 2 eggs');
    expect(modules.config().wrote).toEqual({
      [MON]: ['- [ ] 2 onions'],
      '2026-10-19/Mon/dinner#cornbread': ['- [ ] 1 cup cornmeal', '- [ ] 2 eggs'],
    });
    // Its side changed: only the side's lines change.
    notes.notes.set([{ ...dated, body: both }, template, recipe, cornbread, biscuits]);
    expect(
      grocery.replan(
        W,
        slot('[[Shakshuka]] + [[Cornbread]]'),
        slot('[[Shakshuka]] + [[Biscuits]]'),
        'Mon',
      ),
    ).toEqual({ added: 1, removed: 2 });
    const swapped = notes.save.mock.calls.at(-1)![1];
    expect(swapped).toContain('- [ ] 2 onions');
    expect(swapped).toContain('- [ ] 2 cups flour');
    expect(swapped).not.toContain('cornmeal');
    // The list's back names each dish that wants an item.
    const plan: NoteRecord = {
      ...noteRecord('meals-2026-10-19', '- [ ] Mon dinner: [[Shakshuka]] + [[Biscuits]]\n'),
      kind: 'mealplan',
      periodStart: W,
    };
    notes.notes.set([{ ...dated, body: swapped }, template, recipe, biscuits, plan, pantry]);
    expect(grocery.sources({ ...dated, body: swapped }).items).toEqual([
      { item: 'limes', dinners: ['Shakshuka (Mon)'] },
      { item: '2 onions', dinners: ['Shakshuka (Mon)'] },
      { item: '2 cups flour', dinners: ['Biscuits (Mon)'] },
    ]);
    // Made: what both used comes off what is on hand.
    notes.notes.set([dated, template, recipe, cornbread, pantry]);
    expect(grocery.made(slot('[[Shakshuka]] + [[Cornbread]] (half)'))).toEqual({
      done: ['cornmeal', 'onions'],
    });
    expect(notes.save.mock.calls.at(-1)![1]).toBe('## Pantry\n\n- rice\n');
  });

  it('follows a side added and taken out, one dish at a time (#389, 2026-12-05)', () => {
    const cornbread: NoteRecord = {
      ...noteRecord('r2', '## Ingredients\n\n- 1 cup cornmeal\n- limes\n'),
      kind: 'recipe',
      title: 'Cornbread',
    };
    const dated: NoteRecord = { ...list, periodStart: W };
    const plan = '- [ ] Mon dinner: [[Shakshuka]] (x2)\n';
    const at = (body: string) => planSlots(body, W)[0];
    const { grocery, notes, modules } = setup([dated, template, recipe, cornbread]);
    expect(grocery.replan(W, slot(''), at(plan), 'Mon')).toEqual({ added: 1, removed: 0 });
    // Eric ticks the main's onions.
    const ticked = notes.save.mock.calls.at(-1)![1].replace('- [ ] 4 onions', '- [x] 4 onions');
    notes.notes.set([{ ...dated, body: ticked }, template, recipe, cornbread]);
    // A side added: only its line goes on (the limes are listed); the main's stays ticked.
    const withSide = addDish(plan, W, 'Mon', 'dinner', '[[Cornbread]]') as { body: string };
    expect(grocery.replan(W, at(plan), at(withSide.body), 'Mon')).toEqual({
      added: 1,
      removed: 0,
    });
    const side = notes.save.mock.calls.at(-1)![1];
    expect(side).toContain('- [x] 4 onions');
    expect(side).not.toContain('- [ ] 4 onions');
    expect(side).toContain('- [ ] 1 cup cornmeal');
    expect(modules.config().wrote).toEqual({
      [MON]: ['- [ ] 4 onions'],
      '2026-10-19/Mon/dinner#cornbread': ['- [ ] 1 cup cornmeal'],
    });
    // Taken out: only its line comes off.
    notes.notes.set([{ ...dated, body: side }, template, recipe, cornbread]);
    const without = removeDish(withSide.body, W, 'Mon', 'dinner', 'Cornbread') as { body: string };
    expect(without.body).toBe(plan);
    expect(grocery.replan(W, at(withSide.body), at(without.body), 'Mon')).toEqual({
      added: 0,
      removed: 1,
    });
    const after = notes.save.mock.calls.at(-1)![1];
    expect(after).not.toContain('cornmeal');
    expect(after).toContain('- [x] 4 onions');
    expect(after).toContain('- [ ] limes');
    expect(modules.config().wrote).toEqual({ [MON]: ['- [ ] 4 onions'] });
  });

  it('feeds a main typed by hand when the week adds a side to it (2026-12-05)', () => {
    const cornbread: NoteRecord = {
      ...noteRecord('r2', '## Ingredients\n\n- 1 cup cornmeal\n'),
      kind: 'recipe',
      title: 'Cornbread',
    };
    const { grocery, notes, modules } = setup([
      { ...list, periodStart: W },
      template,
      recipe,
      cornbread,
    ]);
    // Typed in Edit as text: nothing recorded. Adding a side feeds both.
    expect(
      grocery.replan(W, slot('[[Shakshuka]]'), slot('[[Shakshuka]] + [[Cornbread]]'), 'Mon'),
    ).toEqual({ added: 2, removed: 0 });
    expect(notes.save.mock.calls.at(-1)![1]).toContain('- [ ] 2 onions\n- [ ] 1 cup cornmeal');
    expect(modules.config().wrote).toEqual({
      [MON]: ['- [ ] 2 onions'],
      '2026-10-19/Mon/dinner#cornbread': ['- [ ] 1 cup cornmeal'],
    });
  });

  it('shops for nothing added to a dinner made, and takes a dish taken out off (2026-12-05)', () => {
    const cornbread: NoteRecord = {
      ...noteRecord('r2', '## Ingredients\n\n- 1 cup cornmeal\n'),
      kind: 'recipe',
      title: 'Cornbread',
    };
    const dated: NoteRecord = { ...list, periodStart: W };
    const made = (text: string) => planSlots(`- [x] Mon dinner: ${text}`, W)[0];
    const { grocery, notes, modules } = setup([dated, template, recipe, cornbread]);
    // A main typed by hand and a side added, the dinner ticked made: nothing goes on.
    expect(
      grocery.replan(W, made('[[Shakshuka]]'), made('[[Shakshuka]] + [[Cornbread]]'), 'Mon'),
    ).toEqual({ added: 0, removed: 0 });
    expect(notes.save).not.toHaveBeenCalled();
    expect(modules.config().wrote ?? {}).toEqual({});
    // Nor does it start a newer week's list.
    grocery.replan(
      '2026-10-26',
      made('[[Shakshuka]]'),
      made('[[Shakshuka]] + [[Cornbread]]'),
      'Mon',
    );
    expect(notes.create).not.toHaveBeenCalled();
    expect(notes.setArchived).not.toHaveBeenCalled();
    // Planned before it was made: the side's own line comes off when it goes.
    grocery.replan(W, slot('[[Shakshuka]]'), slot('[[Shakshuka]] + [[Cornbread]]'), 'Mon');
    const fed = notes.save.mock.calls.at(-1)![1];
    expect(fed).toContain('- [ ] 1 cup cornmeal');
    notes.notes.set([{ ...dated, body: fed }, template, recipe, cornbread]);
    expect(
      grocery.replan(W, made('[[Shakshuka]] + [[Cornbread]]'), made('[[Shakshuka]]'), 'Mon'),
    ).toEqual({ added: 0, removed: 1 });
    expect(notes.save.mock.calls.at(-1)![1]).not.toContain('cornmeal');
    expect(modules.config().wrote).toEqual({ [MON]: ['- [ ] 2 onions'] });
  });

  it('takes a slot’s record from before #389 as its first dish’s', () => {
    const body =
      'Shopping list\n\n## Produce\n\n- [ ] limes\n\n## From recipes\n\n- [ ] 2 onions\n';
    const { grocery, notes, modules } = setup([
      { ...list, body, periodStart: W },
      template,
      recipe,
    ]);
    modules.configureKitchen({ wrote: { '2026-10-19/Mon/dinner': ['- [ ] 2 onions'] } });
    expect(grocery.replan(W, slot('[[Shakshuka]]'), slot('out'), 'Mon')).toEqual({
      added: 0,
      removed: 1,
    });
    expect(notes.save.mock.calls.at(-1)![1]).not.toContain('onions');
    expect(modules.config().wrote).toEqual({});
  });

  it('leaves things be with no list, and says which dinners want an item', () => {
    const { grocery, notes } = setup([template, recipe]);
    expect(grocery.replan(W, slot(''), slot('[[Shakshuka]]'), 'Mon')).toBeUndefined();
    expect(notes.create).not.toHaveBeenCalled();

    const plan: NoteRecord = {
      ...noteRecord(
        'meals-2026-10-19',
        '- [ ] Mon dinner: [[Shakshuka]]\n- [x] Tue dinner: [[Shakshuka]]\n',
      ),
      kind: 'mealplan',
      periodStart: '2026-10-19',
    };
    notes.notes.set([list, template, recipe, plan]);
    expect(grocery.isList(list)).toBe(true);
    expect(grocery.isList(recipe)).toBe(false);
    // A list from before #207 reads as this week's; a made dinner needs nothing.
    expect(grocery.sources({ ...list, body: '- [ ] 2 onions\n- [ ] limes\n' })).toEqual({
      start: '2026-10-19',
      items: [
        { item: '2 onions', dinners: ['Shakshuka (Mon)'] },
        { item: 'limes', dinners: ['Shakshuka (Mon)'] },
      ],
    });
  });
});

// Once the pantry has moved (#392 stage 3, 2026-12-06), on hand is the
// ingredients' stock: Done shopping, a made dinner and the list's feed
// read and write it, and the pantry note is never read, made or saved.
describe('GroceryService, on hand as stock (#392 stage 3)', () => {
  const template: NoteRecord = {
    ...noteRecord('t1', 'Shopping list\n'),
    kind: 'template',
    title: 'Shopping list',
    templateMode: 'living',
  };
  const list: NoteRecord = { ...noteRecord('g1', LIST), fromTemplate: 't1' };
  const recipe: NoteRecord = { ...noteRecord('r1', SHAKSHUKA), kind: 'recipe', title: 'Shakshuka' };
  const pantry: NoteRecord = {
    ...noteRecord('pantry', '## Produce\n\n- limes\n'),
    kind: 'pantry',
    title: 'On hand',
  };

  function moved(notes: NoteRecord[], stock: Partial<IngredientRow>[] = []) {
    const s = setup(notes);
    const ingredients = TestBed.inject(IngredientsService) as unknown as FakeIngredients;
    ingredients.pantryMoved.set(true);
    ingredients.list.set(stock.map((i) => ({ held: false, ...i }) as IngredientRow));
    return { ...s, ingredients };
  }

  it('puts what was bought on hand as stock, named from the item, never the note', () => {
    const { grocery, notes, ingredients } = moved(
      [list, template, recipe, pantry],
      [{ id: 'i-salt', names: ['salt'], stock: 'always' }],
    );
    const shopped =
      'Shopping list\n\n## Produce\n\n- [x] 2 limes (Shakshuka, Mon)\n- [x] salt\n- [ ] onions\n';
    expect(grocery.bought(shopped)).toEqual({ done: ['limes'] });
    const limes = ingredients.idOf()!('limes');
    expect(ingredients.applyStock).toHaveBeenCalledWith([
      { id: limes, create: { names: ['limes'], section: 'Produce' }, stock: 'have' },
    ]);
    expect(ingredients.find('i-salt')?.stock).toBe('always');
    expect(notes.save).not.toHaveBeenCalled();
    expect(notes.ensurePantry).not.toHaveBeenCalled();
  });

  it('skips what stock has on hand and what is never bought, and uses up what was had', () => {
    const { grocery, notes, ingredients } = moved(
      [{ ...list, body: 'Shopping list\n' }, template, recipe, pantry],
      [
        { id: 'i-limes', names: ['limes'], stock: 'have' },
        { id: 'i-onions', names: ['onions'], never: true },
      ],
    );
    // Limes are had and onions never bought: nothing goes on the list,
    // whatever the old note says.
    expect(grocery.replan(W, slot(''), slot('[[Shakshuka]]'), 'Mon')).toMatchObject({ added: 0 });
    expect(grocery.made(slot('[[Shakshuka]]'))).toEqual({ done: ['limes'] });
    expect(ingredients.find('i-limes')?.stock).toBe('out');
    expect(notes.save.mock.calls.some(([id]) => id === 'pantry')).toBe(false);
  });

  // Never dropped, never half done (2026-12-06, review of #398): while
  // this device cannot tell where on hand is, the act is held, kept on
  // the device, and applied whole once it can.
  const WAITING = { held: 'Held: On hand changes once this device has opened your data.' };
  const SHOPPED = 'Shopping list\n\n## Produce\n\n- [x] limes\n';

  it('holds Done shopping and a made dinner while the mark is unknown, then applies them', () => {
    const { grocery, notes, ingredients } = moved(
      [list, template, recipe, pantry],
      [{ id: 'i-onions', names: ['onions'], stock: 'have' }],
    );
    ingredients.pantryMoved.set(undefined);
    expect(grocery.bought(SHOPPED)).toEqual(WAITING);
    expect(grocery.made(slot('[[Shakshuka]]'))).toEqual(WAITING);
    expect(ingredients.applyStock).not.toHaveBeenCalled();
    expect(notes.save).not.toHaveBeenCalled();
    expect(grocery.onHandHeld()).toHaveLength(2);
    expect(grocery.onHandStatus()).toBe(
      '2 changes to On hand are held until this device has opened your data.',
    );
    // The mark answers: both apply, in order, without a press.
    ingredients.pantryMoved.set(true);
    TestBed.tick();
    expect(grocery.onHandHeld()).toEqual([]);
    expect(ingredients.find(ingredients.idOf()!('limes'))?.stock).toBe('out');
    expect(ingredients.find('i-onions')?.stock).toBe('out');
    expect(notes.save).not.toHaveBeenCalled();
    expect(grocery.onHandStatus()).toBe(
      'On hand is up to date: 2 held changes done (limes, onions, limes).',
    );
  });

  it('holds them for the note too, when the mark says not moved', () => {
    const { grocery, notes, ingredients } = moved([list, template, recipe, pantry]);
    ingredients.pantryMoved.set(undefined);
    expect(grocery.bought('Shopping list\n\n## Produce\n\n- [x] cumin\n')).toEqual(WAITING);
    ingredients.pantryMoved.set(false);
    TestBed.tick();
    expect(notes.save.mock.calls.at(-1)!.slice(0, 2)).toEqual([
      'pantry',
      '## Produce\n\n- limes\n- cumin\n',
    ]);
    expect(ingredients.applyStock).not.toHaveBeenCalled();
  });

  it('holds them while the ingredients are unheard or the key is missing', () => {
    const { grocery, ingredients } = moved(
      [list, template, recipe, pantry],
      [{ id: 'i-limes', names: ['limes'], stock: 'have' }],
    );
    ingredients.heard.set(false);
    expect(grocery.made(slot('[[Shakshuka]]'))).toEqual(WAITING);
    const idOf = ingredients.idOf();
    ingredients.idOf.set(undefined);
    ingredients.heard.set(true);
    TestBed.tick();
    // Heard, but no key: still held, the made dinner too.
    expect(grocery.bought(SHOPPED)).toEqual(WAITING);
    expect(ingredients.applyStock).not.toHaveBeenCalled();
    expect(ingredients.find('i-limes')?.stock).toBe('have');
    ingredients.idOf.set(idOf);
    TestBed.tick();
    expect(grocery.onHandHeld()).toEqual([]);
    // Used up first, then bought again: on hand, as Eric did it.
    expect(ingredients.find('i-limes')?.stock).toBe('have');
    expect(ingredients.applyStock.mock.calls.map(([w]) => w.map((x) => x.stock))).toEqual([
      ['out'],
      ['have'],
    ]);
  });

  it('keeps a held act on the device, so a reload applies it', () => {
    const storage = new Map<string, string>();
    const kept = {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => void storage.set(k, v),
      removeItem: (k: string) => void storage.delete(k),
    } as Storage;
    TestBed.overrideProvider(STORAGE, { useValue: kept });
    const first = moved([list, template, recipe, pantry]);
    first.ingredients.pantryMoved.set(undefined);
    first.grocery.bought(SHOPPED);
    expect(storage.get(ON_HAND_HELD_KEY)).toContain('limes');
    // A fresh app on the same device: it finds the act and applies it.
    TestBed.resetTestingModule();
    TestBed.overrideProvider(STORAGE, { useValue: kept });
    const again = moved([list, template, recipe, pantry]);
    expect(again.grocery.onHandHeld()).toHaveLength(1);
    TestBed.tick();
    expect(again.ingredients.find(again.ingredients.idOf()!('limes'))?.stock).toBe('have');
    expect(storage.has(ON_HAND_HELD_KEY)).toBe(false);
  });

  it('says a refusal, keeps the act, and applies it on Try again', () => {
    const { grocery, ingredients } = moved([list, template, recipe, pantry]);
    ingredients.applyStock.mockReturnValueOnce('Not saved: try again in a moment.');
    expect(grocery.bought(SHOPPED)).toEqual({
      held: 'Not saved: try again in a moment. 1 change to On hand is held: try again.',
    });
    // Not retried by itself, nor overtaken by a later act.
    TestBed.tick();
    expect(grocery.made(slot('[[Shakshuka]]'))).toMatchObject({ held: expect.any(String) });
    expect(grocery.onHandHeld()).toHaveLength(2);
    grocery.retryOnHand();
    expect(grocery.onHandHeld()).toEqual([]);
    expect(grocery.onHandRefused()).toBeUndefined();
    // Bought, then used up by the dinner: out, in that order.
    expect(ingredients.find(ingredients.idOf()!('limes'))?.stock).toBe('out');
  });

  it('says what this week wants that is had, and puts one on the list', () => {
    const plan: NoteRecord = {
      ...noteRecord('meals-2026-10-19', '- [ ] Mon dinner: [[Shakshuka]]\n'),
      kind: 'mealplan',
      periodStart: W,
    };
    const week: NoteRecord = { ...noteRecord('g1', 'Shopping list\n'), periodStart: W };
    const { grocery } = moved(
      [week, template, recipe, plan],
      [
        { id: 'i-limes', names: ['limes'], stock: 'have', section: 'Produce' },
        { id: 'i-onions', names: ['onions'], stock: 'always' },
      ],
    );
    const rows = grocery.checkEnough(week);
    expect(rows).toEqual([
      { id: 'i-limes', name: 'limes', section: 'Produce', wants: ['limes (Shakshuka)'] },
    ]);
    const body = grocery.putOn(week.body, rows[0]);
    expect(body).toContain('## Produce');
    expect(body).toContain('- [ ] limes');
    // On the list now, so no longer in the group.
    expect(grocery.checkEnough(week, body)).toEqual([]);
  });
});

describe('GroceryService, held acts and the computed list (#392 stage 4a)', () => {
  const template: NoteRecord = {
    ...noteRecord('t1', 'Shopping list\n'),
    kind: 'template',
    title: 'Shopping list',
    templateMode: 'living',
  };
  const list: NoteRecord = { ...noteRecord('g1', LIST), fromTemplate: 't1' };
  const recipe: NoteRecord = { ...noteRecord('r1', SHAKSHUKA), kind: 'recipe', title: 'Shakshuka' };
  const SHOPPED = 'Shopping list\n\n## Produce\n\n- [x] limes\n';

  function shared(): Storage {
    const m = new Map<string, string>();
    return {
      getItem: (k: string) => m.get(k) ?? null,
      setItem: (k: string, v: string) => void m.set(k, v),
      removeItem: (k: string) => void m.delete(k),
    } as Storage;
  }

  function at(notes: NoteRecord[], storage?: Storage) {
    if (storage) TestBed.overrideProvider(STORAGE, { useValue: storage });
    const s = setup(notes);
    const ingredients = TestBed.inject(IngredientsService) as unknown as FakeIngredients;
    return { ...s, ingredients };
  }

  it('holds a plan change while the list’s mark is unknown, then writes the note', () => {
    const { grocery, notes, ingredients } = at([list, template, recipe]);
    ingredients.listMoved.set(undefined);
    expect(grocery.replan(W, slot(''), slot('[[Shakshuka]]'), 'Mon')).toEqual({
      held: 'Held: the grocery list follows once this device has opened your data.',
    });
    expect(notes.save).not.toHaveBeenCalled();
    expect(grocery.listHeld()).toHaveLength(1);
    // Not an act on hand: On hand's line says nothing of it.
    expect(grocery.onHandStatus()).toBe('');
    ingredients.listMoved.set(false);
    TestBed.tick();
    expect(grocery.listHeld()).toEqual([]);
    expect(notes.save.mock.calls[0][1]).toContain('- [ ] 2 onions');
  });

  it('writes no list line once the list is computed, held or not', () => {
    const { grocery, notes, ingredients } = at([list, template, recipe]);
    ingredients.listMoved.set(undefined);
    grocery.replan(W, slot(''), slot('[[Shakshuka]]'), 'Mon');
    ingredients.listMoved.set(true);
    TestBed.tick();
    expect(grocery.listHeld()).toEqual([]);
    expect(grocery.replan(W, slot(''), slot('[[Shakshuka]]'), 'Mon')).toEqual({ computed: true });
    expect(notes.save).not.toHaveBeenCalled();
    expect(grocery.checkEnough(list)).toEqual([]);
  });

  it('keeps a plan change apart from a refused act on hand', () => {
    const { grocery, notes, ingredients } = at([list, template, recipe]);
    ingredients.pantryMoved.set(true);
    ingredients.applyStock.mockReturnValueOnce('Not saved: try again in a moment.');
    expect(grocery.bought(SHOPPED)).toMatchObject({ held: expect.any(String) });
    // The list is known: the plan's lines go on, not held behind On hand.
    expect(grocery.replan(W, slot(''), slot('[[Shakshuka]]'), 'Mon')).toMatchObject({
      added: 1,
    });
    expect(notes.save).toHaveBeenCalled();
  });

  it('plans each held act over what the one before it wrote', () => {
    const { grocery, ingredients } = at([list, template, recipe]);
    ingredients.pantryMoved.set(undefined);
    // The store has not heard the first act's writes when the second plans.
    ingredients.applyStock.mockImplementation(() => undefined);
    grocery.bought(SHOPPED);
    grocery.made(slot('[[Shakshuka]]'));
    ingredients.pantryMoved.set(true);
    TestBed.tick();
    const limes = ingredients.idOf()!('limes');
    expect(ingredients.applyStock.mock.calls).toEqual([
      [[{ id: limes, create: { names: ['limes'], section: 'Produce' }, stock: 'have' }]],
      [[{ id: limes, stock: 'out' }]],
    ]);
  });

  it('applies a held act once, though another tab took it first', () => {
    const storage = shared();
    const { grocery, ingredients } = at([list, template, recipe], storage);
    ingredients.pantryMoved.set(undefined);
    grocery.bought(SHOPPED);
    expect(grocery.onHandHeld()).toHaveLength(1);
    // Another tab drained it: storage no longer holds it.
    storage.removeItem(ON_HAND_HELD_KEY);
    ingredients.pantryMoved.set(true);
    TestBed.tick();
    expect(ingredients.applyStock).not.toHaveBeenCalled();
    expect(grocery.onHandHeld()).toEqual([]);
  });

  // Review of #399 (2026-12-06): the claim is a compare and remove, so a
  // tab that read the act but lost the race to take it leaves it.
  it('does not apply an act another tab took between its read and its claim', () => {
    const m = new Map<string, string>();
    let race = false;
    const storage = {
      getItem: (k: string) => {
        const v = m.get(k) ?? null;
        // The other tab takes it just after this tab has read it.
        if (race && k === ON_HAND_HELD_KEY && v !== null) {
          race = false;
          m.delete(k);
        }
        return v;
      },
      setItem: (k: string, v: string) => void m.set(k, v),
      removeItem: (k: string) => void m.delete(k),
    } as Storage;
    const { grocery, ingredients } = at([list, template, recipe], storage);
    ingredients.pantryMoved.set(undefined);
    grocery.bought(SHOPPED);
    expect(grocery.onHandHeld()).toHaveLength(1);
    race = true;
    ingredients.pantryMoved.set(true);
    TestBed.tick();
    expect(race).toBe(false);
    expect(ingredients.applyStock).not.toHaveBeenCalled();
  });

  it('gives an act kept before acts had ids one every tab names alike', () => {
    const storage = shared();
    const old = { u1: [{ kind: 'bought', items: [{ text: 'limes', section: 'Produce' }] }] };
    storage.setItem(ON_HAND_HELD_KEY, JSON.stringify(old));
    const { grocery, ingredients } = at([list, template, recipe], storage);
    ingredients.pantryMoved.set(undefined);
    const first = grocery.onHandHeld()[0].id;
    expect(first).toMatch(/^l0-/);
    TestBed.resetTestingModule();
    const again = at([list, template, recipe], storage);
    again.ingredients.pantryMoved.set(undefined);
    expect(again.grocery.onHandHeld()[0].id).toBe(first);
  });

  it('lets a refused act go on Discard, saying what goes, and applies the next', () => {
    const { grocery, ingredients } = at([list, template, recipe]);
    ingredients.pantryMoved.set(true);
    ingredients.list.set([
      { id: 'i-onions', names: ['onions'], stock: 'have', held: false } as IngredientRow,
    ]);
    ingredients.applyStock.mockReturnValueOnce('Not saved: try again in a moment.');
    grocery.bought(SHOPPED);
    grocery.made(slot('[[Shakshuka]]'));
    expect(grocery.onHandHeld()).toHaveLength(2);
    expect(heldActWords(grocery.onHandHeld()[0])).toBe("Done shopping's item will not go on hand.");
    expect(heldActWords(grocery.onHandHeld()[1])).toBe(
      'What Mon dinner used will not be marked out.',
    );
    grocery.discardOnHand();
    expect(grocery.onHandHeld()).toEqual([]);
    expect(grocery.onHandRefused()).toBeUndefined();
    expect(ingredients.find('i-onions')?.stock).toBe('out');
    expect(ingredients.find(ingredients.idOf()!('limes'))).toBeUndefined();
  });
});
