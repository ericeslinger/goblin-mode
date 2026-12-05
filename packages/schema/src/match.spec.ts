import { describe, expect, it } from 'vitest';
import { addDinner, dinnerLines, listSources } from './grocery';
import { matchItem, matchKey } from './match';
import { addBought, onHand, recipeKeys } from './pantry';
import { suggestRecipes } from './suggest';

const recipe = (...lines: string[]) =>
  `## Ingredients\n\n${lines.map((l) => `- ${l}`).join('\n')}\n`;

describe('matchKey: one matcher (#392 stage 1, 2026-12-05)', () => {
  it('keys a line by its item, normalized, without amount, unit, dinner or ratio', () => {
    expect(matchKey('2 onions, sliced')).toBe('onions');
    expect(matchKey('1/2 teaspoon salt')).toBe('salt');
    expect(matchKey('400 g Tinned  Tomatoes')).toBe('tinned tomatoes');
    expect(matchKey('2 onions, sliced (Shakshuka, Mon)')).toBe('onions');
    expect(matchKey('salt ×0.5 (Dal, Tue)')).toBe('salt');
    expect(matchKey('a handful of parsley')).toBe('parsley');
    expect(matchKey('pinch of salt')).toBe('salt');
    // Still exact: no plurals, synonyms or kinds folded (#391 proposal).
    expect(matchKey('onion')).not.toBe(matchKey('onions'));
    expect(matchKey('kosher salt')).not.toBe(matchKey('salt'));
    expect(matchKey('rice ★')).toBe('rice ★');
  });

  // Review of #394: a name that starts with a unit word or a number is
  // the name of a food of its own, never the bare word after it.
  const NAMES = [
    'gram flour',
    '00 flour',
    'cup noodles',
    'pound cake',
    'clove oil',
    'stick cinnamon',
    'head cheese',
    'canola oil',
    'cloves',
    'ground cloves',
    '0 fat yogurt',
  ];

  it.each(NAMES)('keeps "%s" its own key, bare and after an amount and unit', (name) => {
    for (const line of [name, `1 cup ${name}`, `500 g ${name}`, `2 tbsp ${name}`]) {
      expect(matchKey(line)).toBe(name);
    }
    // With the plain food on hand it still goes on the list.
    const pantry = '- flour\n- oil\n- noodles\n- cake\n- cinnamon\n- cheese\n- fat yogurt\n';
    const lines = dinnerLines(recipe(`1 cup ${name}`));
    expect(addDinner('Shopping list\n', lines, {}, onHand(pantry)).added).toBe(1);
  });

  it('never gives two different foods one key', () => {
    const foods = [
      '500 g 00 flour',
      '1 cup gram flour',
      '2 cups flour',
      '1 tbsp clove oil',
      '2 tbsp canola oil',
      '1 tbsp olive oil',
      '1 cup cup noodles',
      '200 g noodles',
      '1 lb pound cake',
      '1 slice cake',
      '1 piece stick cinnamon',
      '1 tsp cinnamon',
      '1 lb head cheese',
      '100 g cheese',
      '1 tsp ground cloves',
      '6 cloves',
      '3 cloves garlic',
      '1 cup 0 fat yogurt',
      '1 cup yogurt',
      '1 cup 2% milk',
      '1 cup milk',
    ];
    expect(new Set(foods.map(matchKey)).size).toBe(foods.length);
  });

  // A further amount after the first (a pack's size, a count): read
  // again, so the line, what Done shopping writes and the pantry agree.
  it.each([
    ['1 can 400g chopped tomatoes', 'chopped tomatoes'],
    ['1 tin 14 oz coconut milk', 'coconut milk'],
    ['2 400g cans tomatoes', 'cans tomatoes'],
    ['2 x 400g cans tomatoes', 'cans tomatoes'],
    ['1 bunch 6 scallions', 'scallions'],
  ])('reads "%s" past its further amount, to "%s"', (line, key) => {
    expect(matchKey(line)).toBe(key);
    // Done shopping writes that clean item, which keys the same.
    const bought = addBought('', [{ text: line, section: 'Dry goods' }]);
    expect(bought.added).toEqual([key]);
    expect([...onHand(bought.body)]).toEqual([key]);
    // So a recipe wanting it is skipped once it is on hand, and every
    // reader sees it the same.
    const body = recipe(line);
    expect(dinnerLines(body).map((l) => l.key)).toEqual([key]);
    expect([...recipeKeys(body)]).toEqual([key]);
    expect(
      suggestRecipes([{ id: 'r', title: 'R', body }], new Map(), onHand(bought.body), '2026-12-05'),
    ).toMatchObject([{ onHand: 1, missing: [] }]);
    expect(listSources(`- [ ] ${line}`, [{ recipe: 'R', recipeBody: body, day: 'Mon' }])).toEqual([
      { item: line, dinners: ['R (Mon)'] },
    ]);
  });

  it('keys what it writes as it keyed the line: read twice is read once', () => {
    for (const line of [
      '1 can 400g chopped tomatoes',
      '2 x 400g cans tomatoes',
      '1/2 an onion',
      '500 g 00 flour',
      '1 lb pound cake',
      '3 8 oz cans',
      '1/4 cup + 2 tbsp sugar',
      'Pound cake',
      '2 onions, sliced (Shakshuka, Mon)',
    ]) {
      expect(matchKey(matchItem(line))).toBe(matchKey(line));
    }
  });

  // Every realistic line seen whose key is not what the list (one read)
  // or use-up (the item read again) gave before 2026-12-05. A line not
  // here keys as both did.
  it.each([
    // line, the list's key before, use-up's key before, the key now
    ['1/2 teaspoon salt', '/2 teaspoon salt', '/2 teaspoon salt', 'salt'],
    ['1-1/2 cups flour', '/2 cups flour', '/2 cups flour', 'flour'],
    ['1½ cups flour', '1⁄2 cups flour', 'flour', 'flour'],
    ['.5 cup milk', '.5 cup milk', '.5 cup milk', 'milk'],
    ['1/2 to 1 cup stock', '/2 to 1 cup stock', '/2 to 1 cup stock', 'stock'],
    ['1/2 an onion', '/2 an onion', '/2 an onion', 'onion'],
    [
      '1 can 400g chopped tomatoes',
      '400g chopped tomatoes',
      'chopped tomatoes',
      'chopped tomatoes',
    ],
    ['1 tin 14 oz coconut milk', '14 oz coconut milk', 'coconut milk', 'coconut milk'],
    ['1 bunch 6 scallions', '6 scallions', 'scallions', 'scallions'],
    ['2 400g cans tomatoes', '400g cans tomatoes', 'cans tomatoes', 'cans tomatoes'],
    ['2 x 400g cans tomatoes', 'x 400g cans tomatoes', 'x 400g cans tomatoes', 'cans tomatoes'],
    ['500 g 00 flour', '00 flour', 'flour', '00 flour'],
    ['1 cup gram flour', 'gram flour', 'flour', 'gram flour'],
    ['1 tbsp clove oil', 'clove oil', 'oil', 'clove oil'],
    ['1 cup cup noodles', 'cup noodles', 'noodles', 'cup noodles'],
    ['1 lb pound cake', 'pound cake', 'cake', 'pound cake'],
    ['1 piece stick cinnamon', 'stick cinnamon', 'cinnamon', 'stick cinnamon'],
    ['1 cup 2% milk', '2% milk', '% milk', '2% milk'],
    ['1 cup 7-Up', '7-up', '-up', '7-up'],
    ['1 tbsp 5-spice powder', '5-spice powder', '-spice powder', '5-spice powder'],
    ['2 5-oz cans tuna', '5-oz cans tuna', '-oz cans tuna', '5-oz cans tuna'],
    ['Pound cake', 'cake', 'cake', 'pound cake'],
    ['00 flour', 'flour', 'flour', '00 flour'],
    ['0 fat yogurt', 'fat yogurt', 'fat yogurt', '0 fat yogurt'],
    ['can tomatoes', 'tomatoes', 'tomatoes', 'can tomatoes'],
    ['handful parsley', 'parsley', 'parsley', 'handful parsley'],
    ['7-Up', '-up', '-up', '7-up'],
    ['2% milk', '% milk', '% milk', '2% milk'],
    ['1-inch piece ginger', '-inch piece ginger', '-inch piece ginger', '1-inch piece ginger'],
    ['9 x 13 pan', 'x 13 pan', 'x 13 pan', '9 x 13 pan'],
    ['2 eggs (Shakshuka, Mon)', 'eggs', 'eggs (shakshuka', 'eggs'],
  ])('keys "%s" (list "%s", use-up "%s") as "%s"', (line, _list, _use, key) => {
    expect(matchKey(line)).toBe(key);
  });
});
