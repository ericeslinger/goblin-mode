import { describe, expect, it } from 'vitest';
import { dinnerLines, listSources } from './grocery';
import { matchKey } from './match';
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
    // Still exact: no plurals, synonyms or kinds folded (#391 proposal).
    expect(matchKey('onion')).not.toBe(matchKey('onions'));
    expect(matchKey('kosher salt')).not.toBe(matchKey('salt'));
    expect(matchKey('rice ★')).toBe('rice ★');
  });

  // Where the two keys before it disagreed: the list read a line once
  // (`ingredientKey`, `itemKey` of a list line), use-up, suggestions
  // and a bought item's pantry line read the item again. These are the
  // only results that change, each now what reading until the item
  // stops changing gives: the second reading, but for the third case.
  it.each([
    ['1 can 400g chopped tomatoes', '400g chopped tomatoes', 'chopped tomatoes'],
    ['1 tin 14 oz coconut milk', '14 oz coconut milk', 'coconut milk'],
    // Read a third time: "cans" is a unit too. Neither key before gave this.
    ['2 400g cans tomatoes', '400g cans tomatoes', 'tomatoes'],
    ['1 bunch 6 scallions', '6 scallions', 'scallions'],
    ['1 slice pound cake', 'pound cake', 'cake'],
    ['2 tbsp tbsp butter', 'tbsp butter', 'butter'],
  ])('keys "%s" as its pantry line does, not "%s" but "%s"', (line, once, key) => {
    expect(matchKey(line)).toBe(key);
    // What Done shopping writes for it keys the same.
    const bought = addBought('', [{ text: line, section: 'Dry goods' }]);
    expect(bought.added).toEqual([once]);
    expect([...onHand(bought.body)]).toEqual([key]);
    // So a recipe wanting it is skipped once it is on hand, as use-up and
    // suggestions already saw it.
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

  it('reads a recipe line with a dinner or ratio at its end as the list does', () => {
    // Use-up read the item, cut at the comma, so the dinner stayed.
    expect([...recipeKeys(recipe('2 eggs (Shakshuka, Mon)'))]).toEqual(['eggs']);
    // Feeding kept the ratio as part of the item.
    expect(dinnerLines(recipe('salt ×2')).map((l) => l.key)).toEqual(['salt']);
  });
});
