import { describe, expect, it } from 'vitest';
import { addBought, editPantry, itemText, onHand, pantryItems, recipeKeys, useUp } from './pantry';

const PANTRY = [
  '## Produce',
  '',
  '- onions: 3',
  '- 2 lemons',
  '',
  '## Dry goods',
  '',
  '- olive oil: always',
  '- [ ] not an item, a task',
  '',
].join('\n');

describe('on hand (#131)', () => {
  it('reads items, their amounts, always, and sections', () => {
    expect(pantryItems(PANTRY)).toEqual([
      { line: 2, item: 'onions', key: 'onions', amount: '3', always: false, section: 'Produce' },
      { line: 3, item: '2 lemons', key: 'lemons', always: false, section: 'Produce' },
      { line: 7, item: 'olive oil', key: 'olive oil', always: true, section: 'Dry goods' },
    ]);
    expect(onHand(PANTRY)).toEqual(new Set(['onions', 'lemons', 'olive oil']));
  });

  it('adds what was bought, under its section, once, without amounts or dinners', () => {
    const { body, added } = addBought(PANTRY, [
      { text: '400 g tomatoes (Shakshuka, Mon)', section: 'Produce' },
      { text: '1 cup lentils ×0.5 (Dal, Tue)', section: 'From recipes' },
      { text: 'onions', section: 'Produce' },
      { text: 'rice ★', section: 'Dry goods' },
      { text: 'chicken thighs', section: 'Butcher' },
    ]);
    expect(added).toEqual(['tomatoes', 'lentils', 'rice', 'chicken thighs']);
    expect(body).toBe(
      [
        '## Produce',
        '',
        '- onions: 3',
        '- 2 lemons',
        '- tomatoes',
        '',
        '## Dry goods',
        '',
        '- olive oil: always',
        '- [ ] not an item, a task',
        '- rice',
        '',
        '## Other',
        '',
        '- lentils',
        '',
        '## Butcher',
        '',
        '- chicken thighs',
        '',
      ].join('\n'),
    );
  });

  it('takes off what a made dinner used, except what is always there', () => {
    const recipe = '## Ingredients\n\n- 2 onions, sliced\n- 1 tbsp olive oil\n- salt\n';
    const { body, used } = useUp(PANTRY, recipeKeys(recipe));
    expect(used).toEqual(['onions']);
    expect(body).not.toContain('onions');
    expect(body).toContain('- olive oil: always');
    expect(useUp(PANTRY, new Set(['nothing'])).body).toBe(PANTRY);
  });

  it('reads a bare fraction as an amount, never part of the item (#391, 2026-12-05)', () => {
    // Done shopping writes the item, not "/2 teaspoon salt".
    const bought = addBought(PANTRY, [
      { text: '1/2 teaspoon salt', section: 'Dry goods' },
      { text: '1/4 tsp baking soda (Dal, Tue)', section: 'From recipes' },
      { text: '3/4 cup olive oil', section: 'Dry goods' },
    ]);
    expect(bought.added).toEqual(['salt', 'baking soda']);
    expect(bought.body).not.toMatch(/\/\d/);
    expect(bought.body).toContain('- olive oil: always\n- [ ] not an item, a task\n- salt\n');
    // What is on hand is the item a fraction of it asks for.
    const have = onHand(bought.body);
    expect(have.has('salt')).toBe(true);
    const recipe = '## Ingredients\n\n- 1/4 teaspoon baking soda\n- 1/2 tsp salt\n';
    expect([...recipeKeys(recipe)]).toEqual(['baking soda', 'salt']);
    expect(useUp(bought.body, recipeKeys(recipe)).used).toEqual(['salt', 'baking soda']);
    // An item Eric wrote with a fraction is that item too.
    expect(pantryItems('- 1/2 cup rice')[0].key).toBe('rice');
  });

  it('edits only the lines Claude names', () => {
    const body = editPantry(PANTRY, {
      add: [
        { item: 'rice', section: 'Dry goods' },
        { item: 'Onions' },
        { item: 'salt', always: true },
      ],
      remove: ['lemons'],
      always: ['onions'],
    });
    expect(body).toContain('- onions: always');
    expect(body).not.toContain('lemons');
    expect(body).toContain('- [ ] not an item, a task\n- rice');
    expect(body.match(/onions/g)).toHaveLength(1);
    expect(body.trimEnd().endsWith('## Other\n\n- salt: always')).toBe(true);
  });

  it('splits an item at its last colon, as a line is read (#288)', () => {
    expect(itemText('rice: half: a bag')).toEqual({
      item: 'rice: half',
      amount: 'a bag',
      always: false,
    });
    expect(itemText('salt: Always')).toEqual({ item: 'salt', amount: 'Always', always: true });
    expect(itemText('limes')).toEqual({ item: 'limes', amount: '', always: false });
    expect(pantryItems('- rice: half: a bag')[0]).toMatchObject({
      item: 'rice: half',
      amount: 'a bag',
    });
  });
});
