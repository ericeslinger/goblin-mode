import { describe, expect, it } from 'vitest';
import {
  addRecipeNote,
  importPlaceholder,
  ingredients,
  isImportPlaceholder,
  isRange,
  methodSteps,
  parseIngredient,
  recipeBody,
  recipeSkeleton,
  untouchedRecipe,
} from './recipes';

describe('parseIngredient (#127)', () => {
  it('reads amount, unit, item and note', () => {
    expect(parseIngredient('2 cups flour, sifted')).toEqual({
      line: 0,
      text: '2 cups flour, sifted',
      quantity: '2',
      amount: 2,
      unit: 'cup',
      item: 'flour',
      note: 'sifted',
    });
    expect(parseIngredient('1 1/2 tbsp olive oil')).toMatchObject({
      quantity: '1 1/2',
      amount: 1.5,
      unit: 'tbsp',
      item: 'olive oil',
    });
    expect(parseIngredient('½ tsp salt')).toMatchObject({ amount: 0.5, unit: 'tsp', item: 'salt' });
    expect(parseIngredient('2-3 cloves garlic')).toMatchObject({
      quantity: '2-3',
      amount: 2,
      unit: 'clove',
      item: 'garlic',
    });
    expect(parseIngredient('400 g tinned tomatoes')).toMatchObject({
      amount: 400,
      unit: 'g',
      item: 'tinned tomatoes',
    });
  });

  it('takes a line with no amount as just the item', () => {
    expect(parseIngredient('a handful of parsley')).toMatchObject({
      unit: 'handful',
      item: 'parsley',
    });
    expect(parseIngredient('a handful of parsley').quantity).toBeUndefined();
    expect(parseIngredient('salt and pepper, to taste')).toEqual({
      line: 0,
      text: 'salt and pepper, to taste',
      item: 'salt and pepper',
      note: 'to taste',
    });
    expect(parseIngredient('3 eggs')).toMatchObject({ amount: 3, item: 'eggs' });
    expect(parseIngredient('3 eggs').unit).toBeUndefined();
    // A one-letter word is a unit only after an amount.
    expect(parseIngredient('t-bone steak').item).toBe('t-bone steak');
    // Any case, but T and t stay tablespoon and teaspoon (review on #135).
    expect(parseIngredient('1 Tbsp olive oil')).toMatchObject({ unit: 'tbsp', item: 'olive oil' });
    expect(parseIngredient('2 CUPS flour')).toMatchObject({ unit: 'cup', item: 'flour' });
    expect(parseIngredient('1 T butter').unit).toBe('tbsp');
    expect(parseIngredient('1 t salt').unit).toBe('tsp');
    expect(parseIngredient('2 constructor beams').unit).toBeUndefined();
  });

  // #391 (2026-12-05): a bare fraction was read as its numerator, the
  // rest of it left in the item ("/2 teaspoon salt").
  const read = (text: string) => {
    const { quantity, amount, unit, item } = parseIngredient(text);
    return { quantity, amount, unit, item };
  };

  it.each([
    ['1/2 teaspoon salt', '1/2', 0.5, 'tsp', 'salt'],
    ['1/2teaspoon salt', '1/2', 0.5, 'tsp', 'salt'],
    ['3/4 cup sugar', '3/4', 0.75, 'cup', 'sugar'],
    ['1/4 teaspoon baking soda', '1/4', 0.25, 'tsp', 'baking soda'],
    ['1/2 lb. butter', '1/2', 0.5, 'lb', 'butter'],
    ['1 1/2 cups flour', '1 1/2', 1.5, 'cup', 'flour'],
    ['1-1/2 cups flour', '1-1/2', 1.5, 'cup', 'flour'],
    ['½ tsp salt', '½', 0.5, 'tsp', 'salt'],
    ['1½ cups milk', '1½', 1.5, 'cup', 'milk'],
    ['1 ½ cups milk', '1 ½', 1.5, 'cup', 'milk'],
    ['0.5 cup oil', '0.5', 0.5, 'cup', 'oil'],
    ['.5 cup oil', '.5', 0.5, 'cup', 'oil'],
    ['4 to 16 tablespoons butter', '4 to 16', 4, 'tbsp', 'butter'],
    ['2-3 cloves garlic', '2-3', 2, 'clove', 'garlic'],
    ['1/2 to 1 cup stock', '1/2 to 1', 0.5, 'cup', 'stock'],
    ['1/2-1 cup stock', '1/2-1', 0.5, 'cup', 'stock'],
    // Fifths, tenths and hundredths too (review of #394).
    ['1 1/5 cups flour', '1 1/5', 1.2, 'cup', 'flour'],
    ['2 3/5 cups milk', '2 3/5', 2.6, 'cup', 'milk'],
    ['1/5 cup oil', '1/5', 0.2, 'cup', 'oil'],
    ['2/10 cup oil', '2/10', 0.2, 'cup', 'oil'],
    ['1/100 tsp salt', '1/100', 0.01, 'tsp', 'salt'],
    ['0.5 cup oil', '0.5', 0.5, 'cup', 'oil'],
    // A count of packs: the count is the amount, the pack size the item's.
    ['2 x 400g cans tomatoes', '2', 2, undefined, '400g cans tomatoes'],
    ['2x400g tins chickpeas', '2', 2, undefined, '400g tins chickpeas'],
    ['2 x 14 oz cans tomatoes', '2', 2, undefined, '14 oz cans tomatoes'],
    // The article after a part is the item's.
    ['1/2 an onion', '1/2', 0.5, undefined, 'onion'],
  ])('reads the amount of "%s" whole (#391)', (text, quantity, amount, unit, item) => {
    expect(read(text)).toEqual({ quantity, amount, unit, item });
  });

  it.each([
    '1/2-inch piece ginger',
    '1 1/2-inch piece ginger',
    '9x13 pan',
    '9 x 13 pan',
    '2% milk',
    '7-Up',
    '8 1/2 x 11 paper',
    '10/19',
    '1/24',
    'and/or',
    // A zero is a name's, not an amount (review of #394).
    '00 flour',
    '0 fat yogurt',
    // A unit word with no amount before it and no "of" after it is the name's.
    'Pound cake',
    'cup noodles',
    'clove oil',
    'can tomatoes',
  ])('leaves "%s" as written, a size or a name, not an amount (#391)', (text) => {
    expect(read(text)).toEqual({ item: text });
  });

  it('still reads an amount before a parenthesis, and a line that starts with a word', () => {
    expect(read('1 (14 oz) can tomatoes')).toEqual({
      quantity: '1',
      amount: 1,
      item: '(14 oz) can tomatoes',
    });
    expect(read('salt, 1/2 tsp')).toEqual({ item: 'salt' });
    // A unit word with "of" is a unit, amount or none.
    expect(read('pinch of salt')).toEqual({ unit: 'pinch', item: 'salt' });
    expect(read('a handful of parsley')).toEqual({ unit: 'handful', item: 'parsley' });
    // After an amount, a unit word is a unit; what follows is the name.
    expect(read('500 g 00 flour')).toEqual({
      quantity: '500',
      amount: 500,
      unit: 'g',
      item: '00 flour',
    });
    expect(read('1 cup gram flour')).toEqual({
      quantity: '1',
      amount: 1,
      unit: 'cup',
      item: 'gram flour',
    });
  });
});

describe('isRange (#391)', () => {
  it('tells a range from one number, a hyphened mixed number included', () => {
    for (const q of ['2-3', '4 to 16', '1/2 to 1', '1/2-1', '2–3']) expect(isRange(q)).toBe(true);
    for (const q of ['1', '1/2', '1-1/2', '1 1/2', '1½', '1 ½', '.5', '2,5']) {
      expect(isRange(q)).toBe(false);
    }
  });
});

describe('ingredients and methodSteps (#127)', () => {
  const body = [
    '## Ingredients',
    '',
    '- 2 onions, sliced',
    '### For the sauce',
    '- 400 g tomatoes',
    '* 1 tsp cumin',
    'a loose line',
    '',
    '## Method',
    '',
    '1. Soften the onions.',
    '2. Add the sauce.',
    '- Crack in the eggs.',
    '',
    '## Notes',
    '- not an ingredient',
  ].join('\n');

  it('reads the Ingredients section, line by line, with groups', () => {
    expect(ingredients(body).map((i) => [i.line, i.item, i.group])).toEqual([
      [2, 'onions', undefined],
      [4, 'tomatoes', 'For the sauce'],
      [5, 'cumin', 'For the sauce'],
    ]);
    expect(ingredients('No sections here')).toEqual([]);
  });

  it('reads the Method as steps', () => {
    expect(methodSteps(body)).toEqual([
      'Soften the onions.',
      'Add the sauce.',
      'Crack in the eggs.',
    ]);
  });

  it('writes a body from parts, and a skeleton', () => {
    const made = recipeBody({
      ingredients: ['2 onions', '### Sauce', '- 400 g tomatoes'],
      method: ['Soften the onions.', '2. Add tomatoes.'],
      notes: 'From Ottolenghi.',
    });
    expect(made).toBe(
      [
        '## Ingredients',
        '',
        '- 2 onions',
        '### Sauce',
        '- 400 g tomatoes',
        '',
        '## Method',
        '',
        '1. Soften the onions.',
        '2. Add tomatoes.',
        '',
        '## Notes',
        '',
        'From Ottolenghi.',
        '',
      ].join('\n'),
    );
    expect(ingredients(made).map((i) => i.item)).toEqual(['onions', 'tomatoes']);
    // A group heading in the method is not a numbered step.
    expect(recipeBody({ ingredients: [], method: ['### Dough', 'Mix.', 'Knead.'] })).toContain(
      '### Dough\n1. Mix.\n2. Knead.',
    );
    expect(recipeSkeleton()).toBe('## Ingredients\n\n## Method\n\n## Notes\n');
  });
});

describe('importing (#128)', () => {
  it('names a recipe after its site until the page is read', () => {
    const url = 'https://www.example.com/dal?x=1';
    expect(importPlaceholder(url)).toBe('Recipe from example.com');
    expect(importPlaceholder(url, 3)).toBe('Recipe from example.com (3)');
    expect(isImportPlaceholder('Recipe from example.com', url)).toBe(true);
    expect(isImportPlaceholder('Recipe from example.com (12)', url)).toBe(true);
    expect(isImportPlaceholder('Recipe from example.com, mine', url)).toBe(false);
    expect(isImportPlaceholder('Dal', url)).toBe(false);
    expect(importPlaceholder('not a url')).toBe('Recipe from a link');
  });

  it('knows a skeleton nobody has written in', () => {
    expect(untouchedRecipe(recipeSkeleton())).toBe(true);
    expect(untouchedRecipe('## Ingredients\n## Method\n\n## Notes')).toBe(true);
    expect(untouchedRecipe(recipeSkeleton() + 'a note')).toBe(false);
  });
});

describe('addRecipeNote (#129)', () => {
  it('adds a line under Notes, after what is there', () => {
    expect(addRecipeNote(recipeSkeleton(), '- Oct 19: good')).toBe(
      '## Ingredients\n\n## Method\n\n## Notes\n\n- Oct 19: good\n',
    );
    expect(addRecipeNote('## Notes\n\nfirst\n\n## Extra\n', '- b')).toBe(
      '## Notes\n\nfirst\n- b\n\n## Extra\n',
    );
    expect(addRecipeNote('just text', '- b')).toBe('just text\n\n## Notes\n\n- b\n');
  });
});
