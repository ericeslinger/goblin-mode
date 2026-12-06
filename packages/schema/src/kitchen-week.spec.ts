import { describe, expect, it } from 'vitest';
import { recordDefProblems } from './records/def';
import { KitchenSettingsDef, KitchenWeekDef } from './records/registry';
import { matchKey } from './match';
import { planSlots } from './mealplan';
import { ingredients as recipeLines } from './recipes';
import {
  type ListIngredient,
  type ListRecipe,
  type WeekDish,
  type WeekNeedsInput,
  TO_SORT,
  amountWords,
  defaultSectionOrder,
  dishKeyOf,
  doneShoppingOf,
  lineWording,
  orderSections,
  planListMove,
  ownItemRefusal,
  countWords,
  ownKey,
  rowAct,
  shoppingWeek,
  weekDishes,
  weekNeeds,
} from './kitchen-week';

// The shopping list, computed (#392 stage 4a, 2026-12-06), from Eric's
// report of 2026-12-05: water on the list, "3 eggs" where a dozen was
// meant, recipe wording on every line, no order by section, and what he
// has at home on it.

const idOf = (name: string) => `i-${matchKey(name).replace(/[^a-z0-9]+/g, '-')}`;

const ING = (id: string, names: string[], more: Partial<ListIngredient> = {}): ListIngredient => ({
  id,
  names,
  ...more,
});

const KITCHEN: ListIngredient[] = [
  ING('i-water', ['water'], { never: true }),
  ING('i-eggs', ['eggs', 'egg'], { section: 'Dairy', sold: { word: 'dozen', size: 12 } }),
  ING('i-buttermilk', ['buttermilk'], {
    section: 'Dairy',
    sold: { word: 'quart', size: 4, unit: 'cup' },
  }),
  ING('i-lemons', ['lemons', 'lemon'], { section: 'Produce' }),
  ING('i-lemon-juice', ['lemon juice'], { from: { id: 'i-lemons', per: 3, unit: 'tbsp' } }),
  ING('i-onions', ['onions', 'onion'], { section: 'Produce' }),
  ING('i-flour', ['flour', 'all-purpose flour'], { section: 'Dry goods' }),
  ING('i-salt', ['salt'], { stock: 'always' }),
  ING('i-rice', ['rice'], { section: 'Dry goods', stock: 'have' }),
  ING('i-limes', ['limes'], { section: 'Produce', stock: 'out' }),
  ING('i-cilantro', ['cilantro']),
];

let n = 0;
/** A dish of `lines`, on `day` dinner. */
function dish(name: string, lines: string[], day = 'Mon', more: Partial<WeekDish> = {}): WeekDish {
  const recipe: ListRecipe = {
    id: `r-${name}-${n++}`,
    body: `## Ingredients\n\n${lines.map((l) => `- ${l}`).join('\n')}\n\n## Method\n`,
  };
  return { key: dishKeyOf(day, 'dinner', recipe.id), label: `${name} (${day})`, recipe, ...more };
}

function needs(dishes: WeekDish[], more: Partial<WeekNeedsInput> = {}) {
  return weekNeeds({ dishes, ingredients: KITCHEN, list: {}, idOf, ...more });
}

const words = (l: ReturnType<typeof weekNeeds>) => l.rows.map((r) => r.words);
const row = (l: ReturnType<typeof weekNeeds>, key: string) =>
  [...l.rows, ...l.enough].find((r) => r.key === key);

describe('the records', () => {
  it('are whole definitions', () => {
    expect(recordDefProblems(KitchenWeekDef)).toEqual([]);
    expect(recordDefProblems(KitchenSettingsDef)).toEqual([]);
  });

  it('take a full Done shopping as one merge within a document', () => {
    const { writes } = KitchenWeekDef.worstCase(() => ({ seconds: 1, nanoseconds: 0 }));
    expect(KitchenWeekDef.schema.safeParse({ ...writes[0], ...writes[1] }).success).toBe(true);
    // Firestore holds a document of at most 1 MiB.
    expect(JSON.stringify({ ...writes[0], ...writes[1] }).length).toBeLessThan(1_000_000);
  });
});

describe("Eric's examples", () => {
  it('never puts water on the list', () => {
    const l = needs([dish('Bread', ['10 c water', '3 cups flour'])]);
    expect(words(l)).toEqual(['flour']);
    expect(row(l, 'i-water')).toBeUndefined();
  });

  it('buys eggs by the dozen: 3 is a dozen, 13 two', () => {
    expect(words(needs([dish('Cake', ['3 eggs'])]))).toEqual(['dozen eggs']);
    expect(words(needs([dish('Cake', ['3 eggs']), dish('Flan', ['10 eggs'], 'Tue')]))).toEqual([
      '2 dozen eggs',
    ]);
  });

  it('buys buttermilk by the quart: 2/3 cup and 1 1/2 cups is a quart', () => {
    const l = needs([
      dish('Waffles', ['2/3 cup buttermilk']),
      dish('Biscuits', ['1 1/2 cups buttermilk, cold'], 'Tue'),
    ]);
    expect(words(l)).toEqual(['quart buttermilk']);
    expect(row(l, 'i-buttermilk')!.dishes).toEqual(['Waffles (Mon)', 'Biscuits (Tue)']);
  });

  it('sums onions across three dishes, one row', () => {
    const l = needs([
      dish('Shakshuka', ['1 onion, diced']),
      dish('Chili', ['2 onions, chopped'], 'Tue'),
      dish('Dal', ['an onion'], 'Wed'),
    ]);
    expect(words(l)).toEqual(['4 onions']);
    expect(row(l, 'i-onions')!.lines).toEqual([
      '1 onion (Shakshuka (Mon))',
      '2 onions (Chili (Tue))',
      'an onion (Dal (Wed))',
    ]);
  });

  it('does not sum flour in cups and grams: one row, each amount as written', () => {
    const l = needs([dish('Bread', ['2 cups flour']), dish('Cake', ['270 g flour'], 'Tue')]);
    expect(row(l, 'i-flour')).toMatchObject({ words: 'flour', measure: '2 cups + 270 g' });
  });

  it('reads the lemon juice line as the parser does, and never makes up a number', () => {
    const line =
      '1/3 cup plus 2 tablespoons lemon juice (3 lemons), divided, plus lemon wedges for serving';
    // What the parser gives: 1/3 cup of "plus 2 tablespoons lemon juice (3 lemons)".
    expect(recipeLines(`## Ingredients\n- ${line}`)[0]).toMatchObject({
      quantity: '1/3',
      unit: 'cup',
      item: 'plus 2 tablespoons lemon juice (3 lemons)',
    });
    // No ingredient is surely "lemon juice (3 lemons)": its own row, under
    // To sort, in its recipe's words without the prep words.
    const unsure = needs([dish('Salad', [line])]);
    expect(unsure.rows).toHaveLength(1);
    expect(unsure.rows[0]).toMatchObject({
      section: TO_SORT,
      words: '1/3 cup plus 2 tablespoons lemon juice (3 lemons)',
    });
    expect(unsure.rows[0].ingredient).toBeUndefined();
    // Pinned to lemon juice, it is bought as lemons, with no amount: cups
    // and tablespoons do not sum, so no number is made up.
    const d = dish('Salad', [line]);
    d.recipe.pins = { items: { pin: 'i-lemon-juice' }, pins: { pin: true } };
    const pinned = needs([d], { pinKey: () => 'pin' });
    expect(pinned.rows).toHaveLength(1);
    expect(pinned.rows[0]).toMatchObject({ key: 'i-lemons', words: 'lemons', section: 'Produce' });
    expect(pinned.rows[0].measure).toBeUndefined();
  });

  it('turns lemon juice into lemons by per when the units agree', () => {
    const l = needs([dish('Dressing', ['6 tbsp lemon juice']), dish('Fish', ['2 lemons'], 'Tue')]);
    expect(words(l)).toEqual(['4 lemons']);
    // In another unit: the lemons once, with no amount for that line.
    const cups = needs([
      dish('Dressing', ['1/2 cup lemon juice']),
      dish('Fish', ['2 lemons'], 'Tue'),
    ]);
    expect(row(cups, 'i-lemons')).toMatchObject({ words: 'lemons', measure: '2 + more' });
  });

  it('puts what he has under Check you have enough, with the week’s total and dishes', () => {
    const l = needs([dish('Pilaf', ['1 cup rice']), dish('Bowls', ['2 cups rice'], 'Tue')]);
    expect(l.rows).toEqual([]);
    expect(l.enough).toHaveLength(1);
    expect(l.enough[0]).toMatchObject({
      key: 'i-rice',
      words: 'rice',
      measure: '3 cups',
      dishes: ['Pilaf (Mon)', 'Bowls (Tue)'],
      have: true,
    });
  });

  it('puts it on the list once wanted', () => {
    const l = needs([dish('Pilaf', ['1 cup rice'])], {
      list: { 'i-rice': { state: 'wanted' } },
    });
    expect(l.enough).toEqual([]);
    expect(row(l, 'i-rice')).toMatchObject({ section: 'Dry goods', wanted: true, state: 'open' });
  });

  it('never merges a probable match: it stays its own row under To sort', () => {
    const l = needs([dish('Salsa', ['2 limes']), dish('Tacos', ['3 fresh limes, juiced'], 'Tue')]);
    expect(row(l, 'i-limes')).toMatchObject({ words: '2 limes', section: 'Produce' });
    const unsure = l.rows.find((r) => r.section === TO_SORT)!;
    expect(unsure).toMatchObject({ words: '3 fresh limes', key: idOf('fresh limes') });
    expect(unsure.ingredient).toBeUndefined();
  });

  it('leaves off what is always on hand', () => {
    expect(words(needs([dish('Soup', ['1 tsp salt', '1 onion'])]))).toEqual(['1 onion']);
  });

  it('puts an ingredient with neither section nor how it is sold under To sort, in recipe words', () => {
    const l = needs([dish('Tacos', ['1 bunch cilantro, chopped'])]);
    expect(l.sections.map((s) => s.name)).toEqual([TO_SORT]);
    expect(l.rows[0]).toMatchObject({
      key: 'i-cilantro',
      ingredient: 'i-cilantro',
      words: '1 bunch cilantro',
    });
  });
});

describe('amounts and words', () => {
  it('buys for the larger end of a range', () => {
    expect(words(needs([dish('Chili', ['2-3 onions'])]))).toEqual(['3 onions']);
  });

  it('scales by the dish’s ratio, wording too', () => {
    const l = needs([dish('Chili', ['4 onions, sliced'], 'Mon', { ratio: 0.5 })]);
    expect(words(l)).toEqual(['2 onions']);
    expect(l.rows[0].lines).toEqual(['2 onions (Chili (Mon))']);
  });

  it('says a measure beside the name when not sold by a pack', () => {
    const l = needs([dish('Bread', ['1 1/2 cups flour']), dish('Cake', ['1 cup flour'], 'Tue')]);
    expect(row(l, 'i-flour')).toMatchObject({ words: 'flour', measure: '2 1/2 cups' });
  });

  it('keeps prep words off the list', () => {
    expect(lineWording(recipeLines('## Ingredients\n- 2 onions, finely diced, divided')[0])).toBe(
      '2 onions',
    );
  });

  it('says amounts as a list does', () => {
    expect([0.5, 1.5, 2, 0.333, 2.75, 1.2].map(amountWords)).toEqual([
      '1/2',
      '1 1/2',
      '2',
      '1/3',
      '2 3/4',
      '1.2',
    ]);
  });

  it('sums the plus of one unit', () => {
    const l = needs([dish('Bread', ['1 cup plus 1/2 cup flour'])]);
    expect(row(l, 'i-flour')).toMatchObject({ words: 'flour', measure: '1 1/2 cups' });
  });
});

describe('the week', () => {
  it('feeds nothing from a made dinner', () => {
    const body =
      '- [x] Mon dinner: [[Chili]]\n- [ ] Tue dinner: [[Dal]] (half recipe)\n- [ ] Wed dinner: out\n';
    const recipes: Record<string, ListRecipe> = {
      chili: { id: 'r1', body: '## Ingredients\n- 2 onions\n' },
      dal: { id: 'r2', body: '## Ingredients\n- 2 onions\n' },
    };
    const dishes = weekDishes(planSlots(body, '2026-12-07'), (n) => recipes[n.toLowerCase()]);
    expect(dishes.map((d) => [d.label, d.ratio])).toEqual([['Dal (Tue)', 0.5]]);
    expect(words(needs(dishes))).toEqual(['1 onion']);
  });

  it('shops for the newest week planned from this one on', () => {
    const today = Date.UTC(2026, 11, 9, 12); // a Wednesday
    const slots = (made: boolean) =>
      planSlots(`- [${made ? 'x' : ' '}] Mon dinner: [[Chili]]\n`, '2026-12-14');
    expect(shoppingWeek(today, 'Mon', [])).toBe('2026-12-07');
    expect(shoppingWeek(today, 'Mon', [{ start: '2026-12-14', slots: slots(false) }])).toBe(
      '2026-12-14',
    );
    expect(shoppingWeek(today, 'Mon', [{ start: '2026-12-14', slots: slots(true) }])).toBe(
      '2026-12-07',
    );
  });

  it('does not follow a week that holds only the fish placeholder', () => {
    const today = Date.UTC(2026, 11, 9, 12); // a Wednesday
    const fish = planSlots('- [ ] Thu dinner: [[Fish of the week]]\n', '2026-12-14');
    expect(shoppingWeek(today, 'Mon', [{ start: '2026-12-14', slots: fish }])).toBe('2026-12-07');
    // By id, as a week's record holds it.
    const byId = [{ made: false, dishes: [{ recipe: 'recipe-fish-of-the-week' }] }];
    expect(shoppingWeek(today, 'Mon', [{ start: '2026-12-14', slots: byId }])).toBe('2026-12-07');
    // Typed by hand in another case, it is the placeholder all the same.
    const typed = planSlots('- [ ] Thu dinner: [[fish of the week]]\n', '2026-12-14');
    expect(shoppingWeek(today, 'Mon', [{ start: '2026-12-14', slots: typed }])).toBe('2026-12-07');
    // A real dish beside it is a week planned.
    const both = planSlots(
      '- [ ] Thu dinner: [[Fish of the week]]\n- [ ] Fri dinner: [[Chili]]\n',
      '2026-12-14',
    );
    expect(shoppingWeek(today, 'Mon', [{ start: '2026-12-14', slots: both }])).toBe('2026-12-14');
  });

  it('joins weekly staples', () => {
    const l = weekNeeds({
      dishes: [],
      ingredients: [
        ...KITCHEN,
        ING('i-milk', ['milk'], { weekly: true, section: 'Dairy', sold: { word: 'half gallon' } }),
      ],
      list: {},
      idOf,
    });
    expect(l.rows).toMatchObject([{ key: 'i-milk', words: 'half gallon milk', kind: 'weekly' }]);
  });
});

describe('order', () => {
  it('draws sections in Eric’s order, unknown after, To sort last', () => {
    expect(
      orderSections([TO_SORT, 'Bakery', 'Dairy', 'Produce', 'Asian'], ['Produce', 'Dairy']),
    ).toEqual(['Produce', 'Dairy', 'Asian', 'Bakery', TO_SORT]);
    const l = needs([dish('All', ['3 eggs', '1 onion', '1 cup flour', '1 bunch cilantro'])], {
      sectionOrder: ['Produce', 'Dry goods', 'Dairy'],
    });
    expect(l.sections.map((s) => s.name)).toEqual(['Produce', 'Dry goods', 'Dairy', TO_SORT]);
  });

  it('defaults to the headings Kitchen learned, in its order, then the rest A to Z', () => {
    expect(
      defaultSectionOrder({ a: 'Produce', b: 'From recipes', c: 'Butcher', d: 'Produce' }, [
        { section: 'Dairy' },
        { section: 'Bakery' },
      ]),
    ).toEqual(['Produce', 'Butcher', 'Bakery', 'Dairy']);
  });
});

describe('the acts', () => {
  it('ticks a row bought for the dishes that want it, and reopens it for a dish planned later', () => {
    const chili = dish('Chili', ['2 onions']);
    const first = needs([chili]);
    const act = rowAct(first.rows[0], 'bought')!;
    // What it was ticked at, plain: a count, no name (review of #399).
    expect(act).toEqual({ state: 'bought', for: [chili.key], got: { n: 2 } });
    const list = { 'i-onions': act };
    expect(needs([chili], { list }).rows[0].state).toBe('bought');
    const later = needs([chili, dish('Dal', ['1 onion'], 'Tue')], { list });
    expect(later.rows[0]).toMatchObject({ state: 'open', reopened: ['Dal (Tue)'] });
  });

  it('skips a row', () => {
    const l = needs([dish('Chili', ['2 onions'])], { list: { 'i-onions': { state: 'skipped' } } });
    expect(l.rows[0].state).toBe('skipped');
  });

  it('draws his own items under their sections, Other when none', () => {
    const l = needs([], {
      list: {
        'o-1': { text: 'paper towels', section: 'Household' },
        'o-2': { text: 'birthday card', done: true },
      },
    });
    expect(l.rows.map((r) => [r.section, r.words, r.state, r.kind])).toEqual([
      ['Household', 'paper towels', 'open', 'own'],
      ['Other', 'birthday card', 'bought', 'own'],
    ]);
  });

  it('unticks a row wanted although on hand back to wanted', () => {
    expect(rowAct({ kind: 'need', dishKeys: [], have: true }, 'open')).toEqual({ state: 'wanted' });
    expect(rowAct({ kind: 'need', dishKeys: [] }, 'open')).toBeUndefined();
    expect(rowAct({ kind: 'own', dishKeys: [] }, 'bought')).toEqual({ done: true });
  });

  it('buys at Done shopping what was ticked, and clears it', () => {
    const chili = dish('Chili', ['2 onions', '1 bunch fresh parsley']);
    const first = needs([chili]);
    const parsley = first.rows.find((r) => r.section === TO_SORT)!;
    const list = {
      'i-onions': rowAct(
        first.rows.find((r) => r.key === 'i-onions')!,
        'bought',
      )!,
      [parsley.key]: rowAct(parsley, 'bought')!,
      'o-1': { text: 'paper towels', section: 'Household', done: true },
      'o-2': { text: 'card' },
    };
    const done = doneShoppingOf(needs([chili], { list }), KITCHEN);
    expect(done.bought).toEqual(
      expect.arrayContaining([
        { text: 'onions', section: 'Produce' },
        { text: 'fresh parsley', section: '' },
        { text: 'paper towels', section: 'Household' },
      ]),
    );
    expect(done.clear.sort()).toEqual(['i-onions', 'o-1', parsley.key].sort());
  });

  it('makes own keys and refuses too long an item', () => {
    expect(ownKey()).toMatch(/^o-[A-Za-z0-9]{16}$/);
    expect(ownItemRefusal('  ')).toBe('Say what to add.');
    expect(ownItemRefusal('x'.repeat(121))).toMatch(/at most 120/);
    expect(ownItemRefusal('limes', 'Produce')).toBeUndefined();
  });
});

describe('planListMove (#392 stage 4a)', () => {
  const ings = [
    { id: 'i-onions', names: ['onions'] },
    { id: 'i-limes', names: ['limes', 'lime'] },
    { id: 'i-a', names: ['green onion'] },
    { id: 'i-b', names: ['scallions', 'green onion'] },
  ];
  const BODY = [
    'Shopping list',
    '',
    '## Produce',
    '',
    '- [x] 2 onions',
    '- [x] lime',
    '- [x] green onion',
    '- [x] dragon fruit',
    '- [ ] 2 onions',
    '- [ ] birthday candles',
    '',
    '## From recipes',
    '',
    '- [ ] 1 cup rice',
    '- [ ] *coffee',
    '',
  ].join('\n');
  let n = 0;
  const key = () => `o-${String(++n).padStart(16, '0')}`;

  it('buys ticked lines that surely are an ingredient, keeps his own, leaves the plan’s', () => {
    n = 0;
    const { entries, counts } = planListMove(
      BODY,
      ings,
      { 'W/Mon/dinner': ['- [ ] 2 onions'] },
      { forOf: (id) => (id === 'i-onions' ? ['Mon-dinner-x'] : []), key },
    );
    expect(entries).toEqual({
      'i-onions': { state: 'bought', for: ['Mon-dinner-x'] },
      'i-limes': { state: 'bought' },
      'o-0000000000000001': { text: 'birthday candles', section: 'Produce' },
      'o-0000000000000002': { text: '1 cup rice' },
      'o-0000000000000003': { text: '*coffee' },
    });
    // A name two claim and one no ingredient has stay ticked in the note.
    expect(counts).toEqual({
      lines: 8,
      bought: 2,
      own: 3,
      planned: 1,
      left: 2,
      staples: 0,
      staplesUnsure: 0,
    });
  });

  it('keeps to the room the week has', () => {
    n = 0;
    const { counts } = planListMove(BODY, ings, {}, { room: 2, key });
    expect(counts.bought + counts.own).toBe(2);
    expect(counts.left).toBe(6);
  });
});

// The review of #399 (2026-12-06): never a smaller amount than needed,
// a tick that reopens when the week wants more, counts said plainly,
// the dishes that could not be read, and the ★ staples through the move.
describe('never short (review of #399)', () => {
  it('reads a further amount after the comma: the same item adds, another is not summed', () => {
    expect(words(needs([dish('Soup', ['1 onion, plus 1 onion for garnish'])]))).toEqual([
      '2 onions',
    ]);
    expect(words(needs([dish('Soup', ['1 onion, plus 1 for garnish'])]))).toEqual(['2 onions']);
    // Another unit: each amount as written, never "1 cup" alone.
    expect(row(needs([dish('Cake', ['1 cup flour, plus 2 tbsp'])]), 'i-flour')).toMatchObject({
      words: 'flour',
      measure: '1 cup + more',
    });
    // Not a further amount of it: read as before.
    expect(words(needs([dish('Fish', ['1 lemon, cut into 8 wedges'])]))).toEqual(['1 lemon']);
  });

  it('says a count with a word and no size as is, and plurals plainly', () => {
    const tomatoes = ING('i-tomatoes', ['tomatoes'], { section: 'Cans', sold: { word: 'can' } });
    const l = (line: string) =>
      words(needs([dish('Sauce', [line])], { ingredients: [...KITCHEN, tomatoes] }));
    expect(l('3 tomatoes')).toEqual(['3 cans tomatoes']);
    expect(l('1 tomatoes')).toEqual(['1 can tomatoes']);
    expect(words(needs([dish('Cake', ['13 eggs'])]))).toEqual(['2 dozen eggs']);
    const big = needs([dish('Waffles', ['6 cups buttermilk'])]);
    expect(words(big)).toEqual(['2 quarts buttermilk']);
  });

  it('makes a last word singular or plural, leaving one it is unsure of', () => {
    expect(countWords('onions', 1)).toBe('onion');
    expect(countWords('onion', 2)).toBe('onions');
    expect(countWords('green onions', 1)).toBe('green onion');
    expect(countWords('cherries', 1)).toBe('cherry');
    expect(countWords('tomatoes', 1)).toBe('tomato');
    expect(countWords('bunch', 2)).toBe('bunches');
    expect(countWords('dozen', 2)).toBe('dozen');
    expect(countWords('garlic', 2)).toBe('garlic');
    expect(countWords('glass', 1)).toBe('glass');
    expect(countWords('eggs', 3)).toBe('eggs');
  });

  it('reopens a tick when the week wants more than it was ticked at', () => {
    const chili = dish('Chili', ['2 onions']);
    const act = rowAct(needs([chili]).rows[0], 'bought')!;
    const list = { 'i-onions': act };
    // The ratio doubled: four onions where two were bought.
    const doubled = needs([{ ...chili, ratio: 2 }], { list });
    expect(doubled.rows[0]).toMatchObject({ state: 'open', more: true });
    expect(doubled.rows[0].reopened).toBeUndefined();
    // Fewer is still bought.
    expect(needs([{ ...chili, ratio: 0.5 }], { list }).rows[0].state).toBe('bought');
    // A pack covers what it holds: a dozen ticked at 3 eggs covers 10.
    const cake = dish('Cake', ['3 eggs']);
    const eggs = { 'i-eggs': rowAct(needs([cake]).rows[0], 'bought')! };
    expect(eggs['i-eggs'].got).toEqual({ n: 12 });
    expect(needs([{ ...cake, ratio: 10 / 3 }], { list: eggs }).rows[0].state).toBe('bought');
    expect(needs([{ ...cake, ratio: 5 }], { list: eggs }).rows[0].more).toBe(true);
  });

  it('reopens a tick whose need is no longer in the unit it was ticked in', () => {
    const bread = dish('Bread', ['2 cups flour']);
    const list = { 'i-flour': rowAct(needs([bread]).rows[0], 'bought')! };
    expect(list['i-flour'].got).toEqual({ n: 2, unit: 'cup' });
    const mixed = needs([bread], { list });
    expect(mixed.rows[0].state).toBe('bought');
    const more = needs(
      [
        {
          ...bread,
          recipe: { ...bread.recipe, body: '## Ingredients\n- 2 cups flour\n- 50 g flour\n' },
        },
      ],
      { list },
    );
    expect(more.rows[0]).toMatchObject({ state: 'open', more: true });
  });

  it('marks his own item from an unsure staple as not every week yet', () => {
    const l = needs([], { list: { 'o-1': { text: 'oat milk', staple: true } } });
    expect(l.rows[0]).toMatchObject({ kind: 'own', words: 'oat milk', notWeekly: true });
  });

  it('names the slots of dishes whose recipe could not be read, never the dish', () => {
    const missed: string[] = [];
    const dishes = weekDishes(
      planSlots(
        '- [ ] Mon dinner: [[Chili]]\n- [ ] Tue lunch: [[Gone]]\n- [ ] Wed dinner: out\n',
        '2026-12-07',
      ),
      (n) => (n === 'Chili' ? { id: 'r1', body: '## Ingredients\n- 2 onions\n' } : undefined),
      missed,
    );
    expect(dishes).toHaveLength(1);
    expect(missed).toEqual(['Tue lunch']);
  });
});

describe('planListMove, the staples (review of #399)', () => {
  const ings = [
    { id: 'i-milk', names: ['milk'] },
    { id: 'i-rice', names: ['rice'] },
    { id: 'i-a', names: ['green onion'] },
    { id: 'i-b', names: ['scallions', 'green onion'] },
    { id: 'i-lemons', names: ['lemons'] },
    { id: 'i-juice', names: ['lemon juice'], from: { id: 'i-lemons' } },
  ];
  let n = 0;
  const key = () => `o-${String(++n).padStart(16, '0')}`;
  const idOf = (name: string) => `i-new-${matchKey(name).replace(/[^a-z0-9]+/g, '-')}`;

  it('marks a sure staple every week, makes one no ingredient names, keeps an unsure one', () => {
    n = 0;
    const body = [
      '## Dairy',
      '- [ ] milk ★',
      '- [x] rice ★',
      '- [ ] ★ sourdough',
      '- [ ] green onion ★',
      '- [ ] onions',
      '',
    ].join('\n');
    const { entries, weekly, counts } = planListMove(body, ings, {}, { key, idOf });
    expect(weekly).toEqual([
      { id: 'i-milk' },
      { id: 'i-rice' },
      { id: 'i-new-sourdough', create: { names: ['sourdough'] } },
    ]);
    expect(entries).toEqual({
      'i-rice': { state: 'bought' },
      // A name two claim: his own item, no star, not every week yet.
      'o-0000000000000001': { text: 'green onion', section: 'Dairy', staple: true },
      'o-0000000000000002': { text: 'onions', section: 'Dairy' },
    });
    expect(JSON.stringify(entries)).not.toContain('★');
    expect(counts).toMatchObject({ lines: 5, bought: 1, own: 2, staples: 3, staplesUnsure: 1 });
  });

  it('counts a staple it cannot make as unsure when no ids can be made (a dry run without keys)', () => {
    n = 0;
    const { weekly, counts } = planListMove('- [ ] sourdough ★\n', ings, {}, { key });
    expect(weekly).toEqual([]);
    expect(counts).toMatchObject({ staples: 0, staplesUnsure: 1, own: 1 });
  });

  it('files a ticked line bought as another on that one, with what it was ticked at', () => {
    const { entries } = planListMove(
      '- [x] lemon juice\n',
      ings,
      {},
      {
        gotOf: (id) => (id === 'i-lemons' ? { n: 2 } : undefined),
      },
    );
    expect(entries).toEqual({ 'i-lemons': { state: 'bought', got: { n: 2 } } });
  });
});
