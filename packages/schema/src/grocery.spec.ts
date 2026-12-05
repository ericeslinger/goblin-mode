import { describe, expect, it } from 'vitest';
import { doneShopping } from './checklist';
import {
  FROM_RECIPES,
  type PlannedDinner,
  addDinner,
  dinnerLines,
  dishKey,
  feedsList,
  listIsOlder,
  listSections,
  listSources,
  pruneWrote,
  removeDinner,
  replanGrocery,
  shoppingListBody,
  shoppingListId,
  shoppingListTitle,
  slotKey,
} from './grocery';
import { matchKey } from './match';

const RECIPE = [
  '## Ingredients',
  '',
  '- 2 onions, sliced',
  '- 400 g tomatoes',
  '- 2-3 cloves garlic',
  '- salt',
  '',
  '## Method',
  '',
  '1. Cook.',
].join('\n');

const LIST = [
  'Shopping list',
  '',
  '## Produce',
  '',
  '- [x] tomatoes',
  '- [ ] limes',
  '',
  '## Dry goods',
  '',
  '- [ ] salt',
  '',
].join('\n');

describe('the grocery list (#130)', () => {
  it('writes a dinner’s lines, scaled by its ratio, only the item (#207)', () => {
    expect(dinnerLines(RECIPE).map((l) => l.line)).toEqual([
      '- [ ] 2 onions, sliced',
      '- [ ] 400 g tomatoes',
      '- [ ] 2-3 cloves garlic',
      '- [ ] salt',
    ]);
    expect(dinnerLines(RECIPE, 0.5).map((l) => l.line)).toEqual([
      '- [ ] 1 onions, sliced',
      '- [ ] 200 g tomatoes',
      '- [ ] 2-3 cloves garlic ×0.5',
      '- [ ] salt ×0.5',
    ]);
  });

  it('files lines where their items went, skipping what is listed unticked', () => {
    const add = dinnerLines(RECIPE);
    const { body, added } = addDinner(LIST, add, { garlic: 'Produce' });
    expect(added).toBe(3);
    expect(body).toBe(
      [
        'Shopping list',
        '',
        '## Produce',
        '',
        '- [x] tomatoes',
        '- [ ] limes',
        '- [ ] 400 g tomatoes',
        '- [ ] 2-3 cloves garlic',
        '',
        '## Dry goods',
        '',
        '- [ ] salt',
        '',
        `## ${FROM_RECIPES}`,
        '',
        '- [ ] 2 onions, sliced',
        '',
      ].join('\n'),
    );
    // A second dinner needing onions: they are on the list, unticked.
    const again = addDinner(body, dinnerLines(RECIPE));
    expect(again.body).toBe(body);
    expect(again.added).toBe(0);
    // Something on hand (#131) is skipped too.
    expect(addDinner(LIST, add, {}, new Set(['onions', 'tomatoes', 'garlic'])).added).toBe(0);
  });

  it('learns sections from the list, and reads items under their amounts and dinners', () => {
    expect(matchKey('2 onions, sliced')).toBe('onions');
    // A list from before #207 still names the dinner.
    expect(matchKey('2 onions, sliced (Shakshuka, Mon)')).toBe('onions');
    expect(matchKey('salt ×0.5 (Dal, Tue)')).toBe('salt');
    expect(listSections(LIST)).toEqual({
      tomatoes: 'Produce',
      limes: 'Produce',
      salt: 'Dry goods',
    });
  });

  it('takes a dinner off: the lines it wrote, unticked as written; ticked, edited or Eric’s stay', () => {
    const { body, lines } = addDinner(LIST, dinnerLines(RECIPE));
    // What went on: not the salt, which Eric had listed already.
    expect(lines).toEqual([
      '- [ ] 2 onions, sliced',
      '- [ ] 2-3 cloves garlic',
      '- [ ] 400 g tomatoes',
    ]);
    const wrote = lines.map((line) => ({ line, key: matchKey(line.slice(6)) }));
    const edited = body
      .replace('- [ ] 2 onions, sliced', '- [ ] 3 onions')
      .replace('- [ ] 400 g tomatoes', '- [x] 400 g tomatoes');
    const { body: after, removed } = removeDinner(edited, wrote);
    expect(removed).toBe(1);
    expect(after).toContain('- [ ] 3 onions');
    expect(after).toContain('- [x] 400 g tomatoes');
    expect(after).not.toContain('garlic');
    // Eric's own salt reads as the recipe's would, and stays (#207).
    expect(after).toContain('- [ ] salt');
  });
});

describe('a bare fraction on the list (#391, 2026-12-05)', () => {
  const BAKE = [
    '## Ingredients',
    '',
    '- 1/2 teaspoon salt',
    '- 1-1/2 cups flour',
    '- 1/2 to 1 cup stock',
    '',
  ].join('\n');

  it('scales its amount as other amounts scale, a range kept with its ratio', () => {
    expect(dinnerLines(BAKE, 0.5)).toEqual([
      { key: 'salt', line: '- [ ] 0.25 teaspoon salt' },
      { key: 'flour', line: '- [ ] 0.75 cups flour' },
      { key: 'stock', line: '- [ ] 1/2 to 1 cup stock ×0.5' },
    ]);
    expect(dinnerLines(BAKE, 2).map((l) => l.line)).toEqual([
      '- [ ] 1 teaspoon salt',
      '- [ ] 3 cups flour',
      '- [ ] 1/2 to 1 cup stock ×2',
    ]);
    // A count of packs scales; a size is kept as written with the ratio.
    const packs = '## Ingredients\n\n- 2 x 400g cans tomatoes\n- 1 1/5 cups flour\n- 9 x 13 pan\n';
    expect(dinnerLines(packs, 0.5).map((l) => l.line)).toEqual([
      '- [ ] 1 x 400g cans tomatoes',
      '- [ ] 0.6 cups flour',
      '- [ ] 9 x 13 pan ×0.5',
    ]);
  });

  it('is the same item as the line without an amount, and as another fraction of it', () => {
    expect(matchKey('1/2 teaspoon salt')).toBe('salt');
    expect(matchKey('1/4 tsp salt ×0.5')).toBe('salt');
    // Eric's "salt", unticked, is the recipe's salt: not put on again.
    expect(addDinner(LIST, dinnerLines(BAKE)).lines).toEqual([
      '- [ ] 1-1/2 cups flour',
      '- [ ] 1/2 to 1 cup stock',
    ]);
    // Two dinners each wanting a fraction of it: one line.
    const first = addDinner('Shopping list\n', dinnerLines(BAKE));
    const second = addDinner(first.body, dinnerLines('## Ingredients\n\n- 1/4 tsp salt\n'));
    expect(second.added).toBe(0);
    // A line with no amount after one with a fraction: one line too.
    expect(addDinner(first.body, dinnerLines('## Ingredients\n\n- salt\n')).added).toBe(0);
    // Filed where the list keeps its salt, and skipped when on hand.
    expect(listSections('## Dry goods\n\n- [ ] 1/2 tsp salt\n')).toEqual({ salt: 'Dry goods' });
    expect(addDinner('Shopping list\n', dinnerLines(BAKE), {}, new Set(['salt'])).lines).toEqual([
      '- [ ] 1-1/2 cups flour',
      '- [ ] 1/2 to 1 cup stock',
    ]);
  });
});

describe('replanGrocery (#130)', () => {
  const SLOT = '2026-10-19/Mon/dinner';
  const MON = `${SLOT}#shakshuka`;
  const mon = { recipe: 'Shakshuka', recipeBody: RECIPE, day: 'Mon', slot: SLOT, first: true };

  it('swaps one dinner’s lines for another’s, and leaves a same dinner alone', () => {
    const dal = '## Ingredients\n\n- 1 cup lentils\n';
    const first = replanGrocery(LIST, [], [mon]);
    expect(first.added).toBe(3);
    // By dish since #389.
    expect(dishKey(SLOT, 'Shakshuka')).toBe(MON);
    expect(first.wrote).toEqual({
      [MON]: ['- [ ] 2 onions, sliced', '- [ ] 2-3 cloves garlic', '- [ ] 400 g tomatoes'],
    });
    const same = replanGrocery(
      first.body,
      [mon],
      [{ ...mon, recipe: 'shakshuka' }],
      {},
      new Set(),
      [],
      first.wrote,
    );
    expect(same.body).toBe(first.body);
    expect(same.wrote).toEqual(first.wrote);
    const dalMon = { recipe: 'Dal', recipeBody: dal, day: 'Mon', slot: SLOT, first: true };
    const swapped = replanGrocery(first.body, [mon], [dalMon], {}, new Set(), [], first.wrote);
    // Shakshuka's three lines; Eric's salt stays (#207).
    expect(swapped).toMatchObject({
      added: 1,
      removed: 3,
      wrote: { [`${SLOT}#dal`]: ['- [ ] 1 cup lentils'] },
    });
    expect(swapped.body).toContain('- [ ] 1 cup lentils');
    expect(swapped.body).toContain('- [ ] salt');
    expect(swapped.body).not.toContain('onions');
    const cleared = replanGrocery(swapped.body, [dalMon], [], {}, new Set(), [], swapped.wrote);
    expect(cleared).toMatchObject({ removed: 1, wrote: {} });
  });

  it('takes off an identical line only when the dinner wrote it (#207)', () => {
    const limes = {
      recipe: 'Soup',
      recipeBody: '## Ingredients\n\n- limes\n',
      day: 'Mon',
      slot: SLOT,
    };
    const own = '## Produce\n\n- [ ] limes\n';
    // Eric's limes were there first: the dinner wrote nothing, takes nothing.
    const skipped = replanGrocery(own, [], [limes]);
    expect(skipped).toMatchObject({ added: 0, wrote: {} });
    expect(replanGrocery(own, [limes], [], {}, new Set(), [], skipped.wrote).body).toBe(own);
    // The dinner's own limes, the very same words, go when it does.
    const put = replanGrocery('## Produce\n', [], [limes]);
    expect(put.body).toContain('- [ ] limes');
    const gone = replanGrocery(put.body, [limes], [], {}, new Set(), [], put.wrote);
    expect(gone).toMatchObject({ removed: 1, wrote: {} });
    expect(gone.body).not.toContain('limes');
    // A slot with nothing recorded (planned before the record) takes nothing.
    expect(replanGrocery(put.body, [limes], []).body).toBe(put.body);
  });

  it('puts back an item another dinner still needs when one comes off (review on #139)', () => {
    const TUE = '2026-10-19/Tue/dinner';
    const tue = { ...mon, day: 'Tue', slot: TUE };
    const once = replanGrocery(LIST, [], [mon]);
    // Tuesday's onions were already listed, for Monday: Tuesday wrote
    // nothing, and its record says so, empty (2026-12-05).
    const both = replanGrocery(once.body, [], [tue], {}, new Set(), [], once.wrote);
    expect(both.body).toBe(once.body);
    expect(both.wrote[`${TUE}#shakshuka`]).toEqual([]);
    const cleared = replanGrocery(both.body, [mon], [], {}, new Set(), [tue], both.wrote);
    expect(cleared.body.match(/2 onions, sliced/g)).toHaveLength(1);
    expect(cleared.body).toContain('- [ ] 400 g tomatoes');
    // Now Tuesday's own lines, recorded under its dish.
    expect(cleared.wrote).toEqual({
      [`${TUE}#shakshuka`]: expect.arrayContaining([
        '- [ ] 2 onions, sliced',
        '- [ ] 400 g tomatoes',
      ]),
    });
    // Something Eric took off himself is not brought back.
    const deleted = both.body.replace('- [ ] 400 g tomatoes\n', '');
    expect(replanGrocery(deleted, [mon], [], {}, new Set(), [tue], both.wrote).body).not.toContain(
      '400 g tomatoes',
    );
  });

  it('keeps the record to the list’s week and newer', () => {
    const wrote = {
      '2026-10-12/Mon/dinner': ['- [ ] rice'],
      '2026-10-12/Tue/dinner#dal': ['- [ ] lentils'],
      '2026-10-19/Mon/dinner': ['- [ ] limes'],
      '2026-10-19/Wed/dinner#dal': ['- [ ] lentils'],
      '2026-10-19/Tue/dinner': [],
    };
    // An empty record is kept: the dish was fed and put nothing on (2026-12-05).
    expect(pruneWrote(wrote, '2026-10-19')).toEqual({
      '2026-10-19/Mon/dinner': ['- [ ] limes'],
      '2026-10-19/Wed/dinner#dal': ['- [ ] lentils'],
      '2026-10-19/Tue/dinner': [],
    });
    expect(Object.keys(pruneWrote(wrote, undefined))).toHaveLength(5);
    expect(slotKey('2026-10-19', 'Mon', 'dinner')).toBe('2026-10-19/Mon/dinner');
  });
});

describe('replanGrocery over a slot’s dishes (#389, 2026-12-05)', () => {
  const SUN = '2026-10-19/Sun/dinner';
  const CHILI = '## Ingredients\n\n- 1 lb beef\n- 2 onions\n- limes\n';
  /** Eric's own limes, which the chili needs too: never the chili's. */
  const LIMES = '## Produce\n\n- [ ] limes\n';
  const CORNBREAD = '## Ingredients\n\n- 1 cup cornmeal\n- 2 eggs\n- 2 onions\n';
  const BISCUITS = '## Ingredients\n\n- 2 cups flour\n- 2 eggs\n';
  const chili = { recipe: 'Chili', recipeBody: CHILI, day: 'Sun', slot: SUN, first: true };
  const cornbread = { recipe: 'Cornbread', recipeBody: CORNBREAD, day: 'Sun', slot: SUN };
  const biscuits = { recipe: 'Biscuits', recipeBody: BISCUITS, day: 'Sun', slot: SUN };
  const replan = (
    body: string,
    before: (typeof chili | typeof cornbread)[],
    after: (typeof chili | typeof cornbread)[],
    wrote: Record<string, string[]>,
    others: (typeof chili | typeof cornbread)[] = [],
  ) => replanGrocery(body, before, after, {}, new Set(), others, wrote);

  describe('a dish kept that was never fed (2026-12-05)', () => {
    it('(a) feeds a main typed by hand, never recorded, when a side is added', () => {
      const side = replan(LIMES, [chili], [chili, cornbread], {});
      expect(side.body).toContain('- [ ] 1 lb beef');
      expect(side.body).toContain('- [ ] 1 cup cornmeal');
      expect(side.body.match(/2 onions/g)).toHaveLength(1);
      expect(side.wrote).toEqual({
        [`${SUN}#chili`]: ['- [ ] 1 lb beef', '- [ ] 2 onions'],
        [`${SUN}#cornbread`]: ['- [ ] 1 cup cornmeal', '- [ ] 2 eggs'],
      });
      // A change of words only is a change of the slot too.
      expect(replan(LIMES, [chili], [chili], {}).wrote).toEqual({
        [`${SUN}#chili`]: ['- [ ] 1 lb beef', '- [ ] 2 onions'],
      });
    });

    it('(b) leaves a main shopped for with Done shopping: only the side goes on', () => {
      const planned = replan(LIMES, [], [chili], {});
      const shopped = doneShopping(
        planned.body
          .replace('- [ ] 1 lb beef', '- [x] 1 lb beef')
          .replace('- [ ] 2 onions', '- [x] 2 onions'),
      );
      expect(shopped).not.toContain('beef');
      const side = replan(shopped, [chili], [chili, cornbread], planned.wrote);
      expect(side.added).toBe(3);
      expect(side.body).not.toContain('beef');
      expect(side.body).toContain('- [ ] 1 cup cornmeal');
      // The onions go on as the cornbread's: it needs them, and the chili's were bought.
      expect(side.wrote[`${SUN}#cornbread`]).toEqual([
        '- [ ] 1 cup cornmeal',
        '- [ ] 2 eggs',
        '- [ ] 2 onions',
      ]);
      expect(side.wrote[`${SUN}#chili`]).toEqual(planned.wrote[`${SUN}#chili`]);
    });

    it('(c) leaves a main whose line Eric ticked or deleted as it is', () => {
      const planned = replan(LIMES, [], [chili], {});
      for (const edited of [
        planned.body.replace('- [ ] 1 lb beef', '- [x] 1 lb beef'),
        planned.body.replace('- [ ] 1 lb beef\n', ''),
      ]) {
        const side = replan(edited, [chili], [chili, cornbread], planned.wrote);
        expect(side.body.match(/beef/g)?.length ?? 0).toBe(edited.includes('beef') ? 1 : 0);
        expect(side.body).not.toContain('- [ ] 1 lb beef');
        expect(side.wrote[`${SUN}#chili`]).toEqual(planned.wrote[`${SUN}#chili`]);
      }
    });

    it('(d) leaves a main with its record as it was', () => {
      const planned = replan(LIMES, [], [chili], {});
      const side = replan(planned.body, [chili], [chili, cornbread], planned.wrote);
      expect(side.added).toBe(2);
      expect(side.body.match(/1 lb beef/g)).toHaveLength(1);
      // Its record from before #389, under the slot's key, is a record too.
      const legacy = replan(planned.body, [chili], [chili, cornbread], {
        [SUN]: planned.wrote[`${SUN}#chili`],
      });
      expect(legacy.added).toBe(2);
      expect(legacy.wrote[`${SUN}#chili`]).toEqual(planned.wrote[`${SUN}#chili`]);
    });

    it('records a dish fed that put nothing on, so it is not fed again later', () => {
      // Everything the chili needs is listed already.
      const listed = '## Produce\n\n- [ ] limes\n- [ ] beef\n- [ ] onions\n';
      const planned = replan(listed, [], [chili], {});
      expect(planned).toMatchObject({ added: 0, wrote: { [`${SUN}#chili`]: [] } });
      // Shopped; then a side: the chili is not shopped for twice.
      const shopped = '## Produce\n\n- [ ] limes\n';
      const side = replan(shopped, [chili], [chili, cornbread], planned.wrote);
      expect(side.body).not.toContain('beef');
      expect(side.wrote[`${SUN}#chili`]).toEqual([]);
      // Gone, its empty record goes too.
      expect(
        replan(side.body, [chili, cornbread], [cornbread], side.wrote).wrote,
      ).not.toHaveProperty(`${SUN}#chili`);
    });
  });

  it('puts both dishes on, an item both need once, each recorded under its dish', () => {
    const both = replan(LIMES, [], [chili, cornbread], {});
    expect(both.added).toBe(4);
    expect(both.body.match(/2 onions/g)).toHaveLength(1);
    expect(both.wrote).toEqual({
      [`${SUN}#chili`]: ['- [ ] 1 lb beef', '- [ ] 2 onions'],
      [`${SUN}#cornbread`]: ['- [ ] 1 cup cornmeal', '- [ ] 2 eggs'],
    });
    // The list's back names both, for the item both need.
    expect(listSources(both.body, [chili, cornbread])).toContainEqual({
      item: '2 onions',
      dinners: ['Chili (Sun)', 'Cornbread (Sun)'],
    });
  });

  it('adding a side leaves the main’s lines, ticked ones included, and puts on only the side’s', () => {
    const one = replan(LIMES, [], [chili], {});
    const ticked = one.body.replace('- [ ] 1 lb beef', '- [x] 1 lb beef');
    const added = replan(ticked, [chili], [chili, cornbread], one.wrote);
    expect(added).toMatchObject({ added: 2, removed: 0 });
    expect(added.body).toContain('- [x] 1 lb beef');
    expect(added.body).not.toContain('- [ ] 1 lb beef');
    expect(added.body).toContain('- [ ] 1 cup cornmeal');
    expect(added.wrote[`${SUN}#chili`]).toEqual(one.wrote[`${SUN}#chili`]);
  });

  it('changing the side takes off only its lines, and an item the main needs stays', () => {
    const both = replan(LIMES, [], [chili, cornbread], {});
    const swapped = replan(both.body, [chili, cornbread], [chili, biscuits], both.wrote);
    // The cornmeal comes off; the eggs (the biscuits' too) go back as theirs.
    expect(swapped.body).not.toContain('cornmeal');
    expect(swapped.body.match(/- \[ \] 2 eggs/g)).toHaveLength(1);
    expect(swapped.body).toContain('- [ ] 2 cups flour');
    expect(swapped.body).toContain('- [ ] 1 lb beef');
    expect(swapped.wrote).toEqual({
      [`${SUN}#chili`]: ['- [ ] 1 lb beef', '- [ ] 2 onions'],
      [`${SUN}#biscuits`]: ['- [ ] 2 cups flour', '- [ ] 2 eggs'],
    });
    // Removing the side alone takes off only its lines.
    const main = replan(swapped.body, [chili, biscuits], [chili], swapped.wrote);
    expect(main).toMatchObject({ added: 0, removed: 2 });
    expect(main.body).toContain('- [ ] 1 lb beef');
    expect(main.wrote).toEqual({ [`${SUN}#chili`]: ['- [ ] 1 lb beef', '- [ ] 2 onions'] });
  });

  it('puts back an item a dish left in the slot needs when the main comes off', () => {
    const both = replan(LIMES, [], [chili, cornbread], {});
    // The onions were the chili's; the cornbread needs them too.
    const gone = replan(both.body, [chili, cornbread], [{ ...cornbread, first: true }], both.wrote);
    expect(gone.body).not.toContain('beef');
    expect(gone.body.match(/- \[ \] 2 onions/g)).toHaveLength(1);
    expect(gone.wrote).toEqual({
      [`${SUN}#cornbread`]: ['- [ ] 1 cup cornmeal', '- [ ] 2 eggs', '- [ ] 2 onions'],
    });
  });

  it('changing one dish’s ratio replaces only its lines', () => {
    const both = replan(LIMES, [], [chili, cornbread], {});
    const half = { ...cornbread, ratio: 0.5 };
    const next = replan(both.body, [chili, cornbread], [chili, half], both.wrote);
    expect(next.body).toContain('- [ ] 0.5 cup cornmeal');
    expect(next.body).toContain('- [ ] 1 eggs');
    expect(next.body).not.toContain('- [ ] 1 cup cornmeal');
    expect(next.body).toContain('- [ ] 1 lb beef');
  });

  it('takes a slot’s record from before #389 as its first dish’s', () => {
    // A list planned before: the chili recorded under the slot's own key.
    const before = replan(LIMES, [], [chili], {});
    const legacy = { [SUN]: before.wrote[`${SUN}#chili`] };
    // Adding a side keeps the chili's lines, now under its own key.
    const added = replan(before.body, [chili], [chili, cornbread], legacy);
    expect(added.body.match(/1 lb beef/g)).toHaveLength(1);
    expect(added.wrote).toEqual({
      [`${SUN}#chili`]: ['- [ ] 1 lb beef', '- [ ] 2 onions'],
      [`${SUN}#cornbread`]: ['- [ ] 1 cup cornmeal', '- [ ] 2 eggs'],
    });
    // Replacing the chili takes its lines off, by the old record too.
    const swapped = replan(before.body, [chili], [{ ...biscuits, first: true }], legacy);
    expect(swapped.body).not.toContain('beef');
    expect(swapped.wrote).toEqual({ [`${SUN}#biscuits`]: ['- [ ] 2 cups flour', '- [ ] 2 eggs'] });
    // A dish that is not the first takes nothing of the old record.
    const side = replan(before.body, [chili, cornbread], [chili], legacy);
    expect(side).toMatchObject({ removed: 0 });
    expect(side.body).toContain('- [ ] 1 lb beef');
  });

  it('keeps the same recipe in two slots apart', () => {
    const MON = '2026-10-19/Mon/dinner';
    const monChili = { ...chili, day: 'Mon', slot: MON };
    const sun = replan(LIMES, [], [chili, cornbread], {});
    // Monday's chili finds its lines listed: it writes none.
    const mon = replan(sun.body, [], [monChili], sun.wrote);
    expect(mon.added).toBe(0);
    // Sunday's chili goes; Monday's still wants beef and onions.
    const off = replan(mon.body, [chili, cornbread], [cornbread], mon.wrote, [monChili]);
    expect(off.body).toContain('- [ ] 1 lb beef');
    expect(off.wrote[`${MON}#chili`]).toEqual(['- [ ] 1 lb beef']);
  });

  describe('a slot ticked made (2026-12-05)', () => {
    const made = (d: PlannedDinner): PlannedDinner => ({ ...d, made: true });
    const go = (
      body: string,
      before: PlannedDinner[],
      after: PlannedDinner[],
      wrote: Record<string, string[]>,
    ) => replanGrocery(body, before, after, {}, new Set(), [], wrote);

    it('feeds nothing for a side added to it, nor for its main never fed', () => {
      const planned = go(LIMES, [], [chili], {});
      const side = go(planned.body, [made(chili)], [made(chili), made(cornbread)], planned.wrote);
      expect(side).toEqual({ body: planned.body, added: 0, removed: 0, wrote: planned.wrote });
      // A main typed by hand, never recorded: not fed either.
      const typed = go(LIMES, [made(chili)], [made(chili), made(cornbread)], {});
      expect(typed).toEqual({ body: LIMES, added: 0, removed: 0, wrote: {} });
    });

    it('takes a dish taken out of it off, and puts nothing back for the dish left', () => {
      const planned = go(LIMES, [], [chili, cornbread], {});
      expect(planned.body).toContain('- [ ] 2 onions');
      const out = go(
        planned.body,
        [made(chili), made(cornbread)],
        [made(cornbread)],
        planned.wrote,
      );
      expect(out.removed).toBe(2);
      expect(out.added).toBe(0);
      // The cornbread needs onions too, but it is cooked.
      expect(out.body).not.toMatch(/beef|onions/);
      expect(out.body).toContain('- [ ] 1 cup cornmeal');
      expect(out.wrote).toEqual({ [`${SUN}#cornbread`]: planned.wrote[`${SUN}#cornbread`] });
    });

    it('feeds a side added while it was made at its next change once unticked', () => {
      const planned = go(LIMES, [], [chili], {});
      const side = go(planned.body, [made(chili)], [made(chili), made(cornbread)], planned.wrote);
      const next = go(side.body, [chili, cornbread], [chili, cornbread, biscuits], side.wrote);
      expect(next.body).toContain('- [ ] 1 cup cornmeal');
      expect(next.body).toContain('- [ ] 2 cups flour');
      expect(next.body.match(/1 lb beef/g)).toHaveLength(1);
      expect(Object.keys(next.wrote).sort()).toEqual([
        `${SUN}#biscuits`,
        `${SUN}#chili`,
        `${SUN}#cornbread`,
      ]);
    });
  });
});

describe('a list a week (#207)', () => {
  it('names and ids a week’s list, and says when a plan wants a new one', () => {
    expect(shoppingListId('2026-10-19')).toBe('shopping-2026-10-19');
    expect(shoppingListTitle('2026-10-19')).toBe('Shopping list, week of Oct 19');
    expect(listIsOlder('2026-10-12', '2026-10-19')).toBe(true);
    expect(listIsOlder('2026-10-19', '2026-10-19')).toBe(false);
    expect(listIsOlder('2026-10-26', '2026-10-19')).toBe(false);
    // A list from before #207 has no week: taken as the week's, not older.
    expect(listIsOlder(undefined, '2026-10-19')).toBe(false);
    // A dinner in a week older than the list's feeds no list (2026-11-09).
    expect(feedsList('2026-10-26', '2026-10-19')).toBe(false);
    expect(feedsList('2026-10-26', '2026-10-26')).toBe(true);
    expect(feedsList('2026-10-26', '2026-11-02')).toBe(true);
    expect(feedsList(undefined, '2026-10-19')).toBe(true);
  });

  it('starts a list from the template, without its instructions or Meal plan, keeping staples', () => {
    const template = [
      'Shopping list',
      '',
      '## Meal plan',
      '',
      '- Mon: soup',
      '',
      '## Produce',
      '',
      '## Dry goods',
      '',
      '## Instructions for Claude',
      '',
      'Add things.',
      '',
    ].join('\n');
    expect(shoppingListBody(template)).toBe('Shopping list\n\n## Produce\n\n## Dry goods');
    const before = [
      'Shopping list',
      '',
      '## Produce',
      '',
      '- [ ] limes',
      '- [x] garlic ★',
      '',
      '## Dry goods',
      '',
      '- [ ] rice ★',
      '',
    ].join('\n');
    expect(shoppingListBody(template, 'Add things.', before)).toBe(
      [
        'Shopping list',
        '',
        '## Produce',
        '',
        '- [ ] garlic ★',
        '',
        '## Dry goods',
        '',
        '- [ ] rice ★',
      ].join('\n'),
    );
  });

  it('says which of the week’s dinners need each open item, never what is ticked', () => {
    const chili = '## Ingredients\n\n- 2 onions\n- beans\n';
    const list = [
      '## Produce',
      '',
      '- [ ] 2 onions, sliced',
      '- [x] 400 g tomatoes',
      '- [ ] limes',
      '',
      '## Dry goods',
      '',
      '- [ ] beans (Chili, Thu)',
    ].join('\n');
    const dinners = [
      { recipe: 'Shakshuka', recipeBody: RECIPE, day: 'Mon' },
      { recipe: 'Chili', recipeBody: chili, day: 'Thu' },
      { recipe: 'Chili', recipeBody: chili, day: 'Thu' },
    ];
    expect(listSources(list, dinners)).toEqual([
      { item: '2 onions, sliced', dinners: ['Shakshuka (Mon)', 'Chili (Thu)'] },
      { item: 'beans (Chili, Thu)', dinners: ['Chili (Thu)'] },
    ]);
  });
});
