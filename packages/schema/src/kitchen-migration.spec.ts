import { describe, expect, it } from 'vitest';
import { ingredientId, itemKeyer, namesIndex, recipeItemKey, resolveItem } from './ingredients';
import { KitchenMigrationPlanner, addCounts, noItems } from './kitchen-migration';
import { newDataKey } from './sealed';

// The migration's recipes part, decided (#392 stage 2c, 2026-12-05):
// pins left, sure matches tied, a line no ingredient knows given one
// named as the parser reads it and filed where Kitchen learned it, a
// "probably" never tied; what one recipe makes known to the next. And
// since the review of #397 (2026-12-06): a name two claim never tied,
// "onion" and "onions" never two ingredients, a stale tie dropped.

const key = newDataKey();
const keys = {
  lineKey: (text: string) => recipeItemKey(key, text),
  ingredientId: (name: string) => ingredientId(key, name),
};
const olive = { id: ingredientId(key, 'olive oil'), names: ['olive oil', 'EVOO'] };
const basil = { id: ingredientId(key, 'basil'), names: ['basil'] };
const body = (...lines: string[]) =>
  `## Ingredients\n\n${lines.map((l) => `- ${l}`).join('\n')}\n\n## Method\n\n1. Cook.\n`;

describe('planning a recipe', () => {
  it('ties sure matches, makes the new, and leaves a probable match and a pin', () => {
    const planner = new KitchenMigrationPlanner([olive, basil], { onions: 'Produce' }, keys);
    const pinnedKey = keys.lineKey('2 cloves garlic');
    const plan = planner.plan(
      body(
        '2 tbsp olive oil',
        '1 tbsp EVOO',
        '1 bunch fresh basil',
        '2 onions, sliced',
        '3 onions',
        '2 cloves garlic',
        '1 cup flour',
      ),
      { v: 1, items: { [pinnedKey]: basil.id }, pins: { [pinnedKey]: true } } as never,
    );
    // "3 onions" meets the onions "2 onions" made, by its first name.
    expect(plan.counts).toEqual({ exact: 2, otherName: 1, probably: 1, none: 2, pinned: 1 });
    const onions = ingredientId(key, 'onions');
    const flour = ingredientId(key, 'flour');
    expect(plan.creates).toEqual([
      { id: onions, name: 'onions', names: ['onions'], section: 'Produce' },
      { id: flour, name: 'flour', names: ['flour'] },
    ]);
    expect(plan.stale).toEqual([]);
    expect(plan.ties).toEqual({
      [keys.lineKey('2 tbsp olive oil')]: olive.id,
      [keys.lineKey('1 tbsp EVOO')]: olive.id,
      [keys.lineKey('2 onions')]: onions,
      [keys.lineKey('1 cup flour')]: flour,
    });
    // Neither the pin nor the probable match is tied.
    expect(plan.ties[pinnedKey]).toBeUndefined();
    expect(plan.ties[keys.lineKey('1 bunch fresh basil')]).toBeUndefined();
  });

  it('reads a #396 pin from its list, and ties again a tie that is not a pin', () => {
    const planner = new KitchenMigrationPlanner([olive], {}, keys);
    const k = keys.lineKey('olive oil');
    const old = planner.plan(body('olive oil'), { items: { [k]: basil.id }, pinned: [k] });
    expect(old.counts.pinned).toBe(1);
    expect(old.ties).toEqual({});
    const tie = planner.plan(body('olive oil'), { items: { [k]: basil.id } });
    expect(tie.ties).toEqual({ [k]: olive.id });
    expect(tie.stale).toEqual([]);
  });

  it('drops a tie the names no longer make, and keeps a pin', () => {
    const planner = new KitchenMigrationPlanner([olive, basil], {}, keys);
    const fresh = keys.lineKey('1 bunch fresh basil');
    const oil = keys.lineKey('1 tbsp olive oil');
    const gone = keys.lineKey('a line taken out');
    const plan = planner.plan(body('1 bunch fresh basil', '1 tbsp olive oil'), {
      items: { [fresh]: basil.id, [oil]: basil.id, [gone]: olive.id },
      pins: { [oil]: true },
    });
    // Fresh basil is only probably basil now; the pin stands; the line
    // no longer in the recipe goes.
    expect(plan.ties).toEqual({});
    expect(plan.stale.sort()).toEqual([fresh, gone].sort());
    expect(plan.counts).toMatchObject({ probably: 1, pinned: 1 });
  });

  it('never ties a name two ingredients claim', () => {
    const black = { id: 'i-' + 'a'.repeat(22), names: ['black pepper', 'pepper'] };
    const bell = { id: 'i-' + 'b'.repeat(22), names: ['bell pepper', 'pepper'] };
    const plan = new KitchenMigrationPlanner([black, bell], {}, keys).plan(
      body('1 tsp pepper', '1 bell pepper'),
    );
    expect(plan.ties).toEqual({ [keys.lineKey('1 bell pepper')]: bell.id });
    expect(plan.counts).toMatchObject({ exact: 1, probably: 1, none: 0 });
    expect(plan.creates).toEqual([]);
  });

  it('makes one ingredient for onion and onions in one recipe, the second only probably it', () => {
    const planner = new KitchenMigrationPlanner([], {}, keys);
    const plan = planner.plan(body('1 onion', '2 onions, sliced'));
    expect(plan.creates.map((c) => c.name)).toEqual(['onion']);
    expect(plan.counts).toMatchObject({ none: 1, probably: 1 });
    expect(Object.keys(plan.ties)).toEqual([keys.lineKey('1 onion')]);
    // And across recipes the same.
    planner.accept(plan);
    expect(planner.plan(body('3 onions')).creates).toEqual([]);
  });

  it('takes ingredients read again mid-run, keeping those it made', () => {
    const planner = new KitchenMigrationPlanner([], {}, keys);
    const made = planner.plan(body('1 tsp salt'));
    planner.accept(made);
    // Another tab made "onions" meanwhile: "1 onion" is only probably it.
    // The read comes after the run's commit, so it holds the salt made.
    const salt = { id: made.creates[0].id, names: made.creates[0].names };
    planner.refresh([salt, { id: ingredientId(key, 'onions'), names: ['onions'] }]);
    const next = planner.plan(body('1 onion', '2 tsp salt'));
    expect(next.creates).toEqual([]);
    expect(next.counts).toMatchObject({ probably: 1, exact: 1 });
  });

  // N3 (#392 stage 3, carried from the review of #397): an ingredient
  // the run made and someone deleted since is gone from the run too, so
  // no line is tied to its id; the next recipe naming it makes it again.
  it('drops what it made that a read no longer holds', () => {
    const planner = new KitchenMigrationPlanner([], {}, keys);
    const made = planner.plan(body('1 tsp salt'));
    planner.accept(made);
    planner.refresh([]);
    const next = planner.plan(body('2 tsp salt'));
    expect(next.creates.map((c) => c.id)).toEqual([made.creates[0].id]);
    expect(next.counts).toMatchObject({ none: 1, exact: 0 });
    expect(planner.ingredients()).toEqual([]);
  });

  // N2 (#392 stage 3): the derived id is held by an ingredient that no
  // longer names the item (renamed), so the line is left to check,
  // never tied to it by id.
  it('never ties a line by id to an ingredient that no longer names it', () => {
    const renamed = { id: ingredientId(key, 'shallots'), names: ['echalion'] };
    const plan = new KitchenMigrationPlanner([renamed], {}, keys).plan(body('2 shallots'));
    expect(plan.ties).toEqual({});
    expect(plan.creates).toEqual([]);
    expect(plan.counts).toMatchObject({ probably: 1, none: 0 });
  });

  it('makes one ingredient for an item many recipes name, once accepted', () => {
    const planner = new KitchenMigrationPlanner([], {}, keys);
    const first = planner.plan(body('1 tsp salt', 'salt, to taste'));
    expect(first.creates).toHaveLength(1);
    expect(first.counts).toMatchObject({ none: 1, exact: 1 });
    planner.accept(first);
    const second = planner.plan(body('2 tsp salt', '1 bunch fresh salt'));
    expect(second.creates).toEqual([]);
    expect(second.counts).toMatchObject({ exact: 1, probably: 1, none: 0 });
  });

  it('names a new ingredient as the item reads in plain text, never guessing more', () => {
    const planner = new KitchenMigrationPlanner([], {}, keys, (item) => item.replace(/[[\]]/g, ''));
    const plan = planner.plan(body('2 [[shallots]], minced'));
    // A link keys as its words (review of #400, 2026-12-06): no
    // bracketed second name.
    expect(plan.creates).toEqual([
      { id: ingredientId(key, 'shallots'), name: 'shallots', names: ['shallots'] },
    ]);
    // What the app's resolver says of the line once it is made: tied.
    const index = namesIndex([{ id: plan.creates[0].id, names: plan.creates[0].names }]);
    const k = keys.lineKey('2 [[shallots]], minced');
    expect(resolveItem('2 [[shallots]], minced', index, { items: plan.ties }, k).how).toBe('tied');
    expect(itemKeyer(index)('2 [[shallots]], minced')).toBe('shallots');
    // As a run before this made it (Eric's, 2026-12-06): still tied.
    const before = namesIndex([{ id: plan.creates[0].id, names: ['shallots', '[[shallots]]'] }]);
    expect(resolveItem('2 [[shallots]], minced', before, { items: plan.ties }, k).how).toBe('tied');
    expect(itemKeyer(before)('2 [[shallots]], minced')).toBe('shallots');
  });

  it('reads a link’s label as the app shows it: no bracketed second name', () => {
    const planner = new KitchenMigrationPlanner([], {}, keys, (item) =>
      item.replace(/\[\[[^\]|]*\|([^\]]*)\]\]/g, '$1'),
    );
    const plan = planner.plan(body('1 bunch [[Basil|Thai basil]]'));
    expect(plan.creates.map((c) => c.names)).toEqual([['Thai basil']]);
    expect(plan.counts).toMatchObject({ none: 1 });
  });

  it('plans nothing for a recipe with no ingredient lines', () => {
    const plan = new KitchenMigrationPlanner([olive], {}, keys).plan('## Method\n\n1. Wait.\n');
    expect(plan).toEqual({ ties: {}, stale: [], creates: [], counts: noItems() });
  });

  it('adds counts field by field', () => {
    const into = noItems();
    addCounts(into, { exact: 1, otherName: 2, probably: 3, none: 4, pinned: 5 });
    addCounts(into, { exact: 1, otherName: 0, probably: 0, none: 0, pinned: 0 });
    expect(into).toEqual({ exact: 2, otherName: 2, probably: 3, none: 4, pinned: 5 });
  });
});
