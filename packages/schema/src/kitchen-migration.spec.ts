import { describe, expect, it } from 'vitest';
import { ingredientId, namesIndex, recipeItemKey, resolveItem } from './ingredients';
import { KitchenMigrationPlanner, addCounts, noItems } from './kitchen-migration';
import { newDataKey } from './sealed';

// The migration's recipes part, decided (#392 stage 2c, 2026-12-05):
// pins left, sure matches tied, a line no ingredient knows given one
// named as the parser reads it and filed where Kitchen learned it, a
// "probably" never tied; what one recipe makes known to the next.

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
    expect(plan.counts).toEqual({ exact: 1, otherName: 1, probably: 1, none: 3, pinned: 1 });
    const onions = ingredientId(key, 'onions');
    const flour = ingredientId(key, 'flour');
    expect(plan.creates).toEqual([
      { id: onions, name: 'onions', section: 'Produce' },
      { id: flour, name: 'flour' },
    ]);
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
  });

  it('makes one ingredient for an item many recipes name, once accepted', () => {
    const planner = new KitchenMigrationPlanner([], {}, keys);
    const first = planner.plan(body('1 tsp salt', 'salt, to taste'));
    expect(first.creates).toHaveLength(1);
    expect(first.counts.none).toBe(2);
    planner.accept(first);
    const second = planner.plan(body('2 tsp salt', '1 bunch fresh salt'));
    expect(second.creates).toEqual([]);
    expect(second.counts).toMatchObject({ exact: 1, probably: 1, none: 0 });
  });

  it('names a new ingredient as the item reads in plain text, never guessing more', () => {
    const planner = new KitchenMigrationPlanner([], {}, keys, (item) => item.replace(/[[\]]/g, ''));
    const plan = planner.plan(body('2 [[shallots]], minced'));
    expect(plan.creates).toEqual([{ id: ingredientId(key, 'shallots'), name: 'shallots' }]);
    // What the app's resolver says of the line once it is made: tied.
    const index = namesIndex([{ id: plan.creates[0].id, names: ['shallots'] }]);
    const k = keys.lineKey('2 [[shallots]], minced');
    expect(resolveItem('2 [[shallots]], minced', index, { items: plan.ties }, k).how).toBe('tied');
  });

  it('plans nothing for a recipe with no ingredient lines', () => {
    const plan = new KitchenMigrationPlanner([olive], {}, keys).plan('## Method\n\n1. Wait.\n');
    expect(plan).toEqual({ ties: {}, creates: [], counts: noItems() });
  });

  it('adds counts field by field', () => {
    const into = noItems();
    addCounts(into, { exact: 1, otherName: 2, probably: 3, none: 4, pinned: 5 });
    addCounts(into, { exact: 1, otherName: 0, probably: 0, none: 0, pinned: 0 });
    expect(into).toEqual({ exact: 2, otherName: 2, probably: 3, none: 4, pinned: 5 });
  });
});
