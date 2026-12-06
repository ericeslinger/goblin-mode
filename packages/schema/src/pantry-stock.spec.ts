import { describe, expect, it } from 'vitest';
import { ingredientKeys, itemKeyer, namesIndex } from './ingredients';
import { matchKey } from './match';
import { planPantryMove } from './kitchen-migration';
import { INGREDIENT_AMOUNT_MAX, INGREDIENT_NAME_MAX, INGREDIENT_SECTION_MAX } from './ingredients';
import {
  type StockIngredient,
  boughtStock,
  checkEnough,
  editStock,
  neverBought,
  pantryLines,
  stockBody,
  stockItems,
  stockOnHand,
  usedStock,
} from './pantry';

// On hand as stock (#392 stage 3, 2026-12-06): what the app and the
// tools read and write once a gardener's pantry has moved.

const idOf = (name: string) => `i-${matchKey(name).replace(/\s+/g, '-')}`;

const KITCHEN: StockIngredient[] = [
  { id: 'i-oil', names: ['olive oil', 'EVOO'], section: 'Dry goods', stock: 'always' },
  { id: 'i-rice', names: ['rice'], section: 'Dry goods', stock: 'have', amount: 'half a bag' },
  { id: 'i-buttermilk', names: ['buttermilk'], section: 'Dairy', stock: 'have' },
  { id: 'i-limes', names: ['limes'], stock: 'out' },
  { id: 'i-water', names: ['water'], never: true },
  { id: 'i-salt', names: ['salt'], stock: 'always' },
];

describe('itemKeyer and a name two ingredients claim (N4)', () => {
  const both: StockIngredient[] = [
    { id: 'i-a', names: ['stock', 'chicken stock'] },
    { id: 'i-b', names: ['veg stock', 'stock'] },
  ];
  const index = namesIndex(both);
  const key = itemKeyer(index);

  it('keys a claimed name as itself, never as either ingredient', () => {
    expect(key('stock')).toBe('stock');
    expect(key('veg stock')).toBe('veg stock');
  });

  it('keys every name of an ingredient whose first name is claimed as itself', () => {
    expect(key('chicken stock')).toBe('chicken stock');
  });

  it('gives an ingredient no key for a name another claims too', () => {
    expect(ingredientKeys(index, both[0])).toEqual(['chicken stock']);
    expect(ingredientKeys(index, both[1])).toEqual(['veg stock']);
  });
});

describe('what is on hand and never bought, from stock', () => {
  it('reads have and always as on hand, by every name, and never bought apart', () => {
    expect(stockOnHand(KITCHEN)).toEqual(new Set(['olive oil', 'rice', 'buttermilk', 'salt']));
    // EVOO keys as olive oil, so a recipe's EVOO line is on hand.
    expect(itemKeyer(namesIndex(KITCHEN))('2 tbsp EVOO')).toBe('olive oil');
    expect(neverBought(KITCHEN)).toEqual(new Set(['water']));
  });

  it('lists what is on hand by section, none last, then by name', () => {
    expect(stockItems(KITCHEN).map((i) => [i.section, i.item, i.amount, i.always])).toEqual([
      ['Dairy', 'buttermilk', undefined, false],
      ['Dry goods', 'olive oil', undefined, true],
      ['Dry goods', 'rice', 'half a bag', false],
      ['', 'salt', undefined, true],
    ]);
    expect(stockItems(KITCHEN)[1].also).toEqual(['EVOO']);
  });

  it('writes stock out as pantry lines that read back as the same items', () => {
    const body = stockBody(KITCHEN);
    expect(body).toBe(
      '## Dairy\n\n- buttermilk\n\n## Dry goods\n\n- olive oil: always\n- rice: half a bag\n\n' +
        '## Other\n\n- salt: always\n',
    );
    expect(pantryLines(body).items.map((p) => p.item)).toEqual([
      'buttermilk',
      'olive oil',
      'rice',
      'salt',
    ]);
  });
});

describe('Done shopping on stock', () => {
  it('sets what was bought to have, named from the item, never the recipe wording', () => {
    const r = boughtStock(
      [
        { text: '1 lime ×2 (Tacos, Mon)', section: 'From recipes' },
        { text: '500 ml buttermilk (Waffles, Sat)', section: 'Dairy' },
        { text: 'eggs', section: 'Dairy' },
        { text: 'olive oil', section: 'Dry goods' },
      ],
      KITCHEN,
      idOf,
    );
    const eggs = r.writes.find((w) => w.id === 'i-eggs');
    expect(eggs).toEqual({
      id: 'i-eggs',
      create: { names: ['eggs'], section: 'Dairy' },
      stock: 'have',
    });
    // Buttermilk is had already, olive oil is always: neither is written.
    expect(r.writes.find((w) => w.id === 'i-buttermilk')).toBeUndefined();
    expect(r.writes.find((w) => w.id === 'i-oil')).toBeUndefined();
    expect(r.added).toContain('eggs');
    expect(r.added).not.toContain('olive oil');
    // No write names a dinner or a ratio.
    for (const w of r.writes) expect(w.create?.names.join(' ') ?? '').not.toMatch(/Tacos|×/);
  });

  it('leaves a name two ingredients claim, and one whose id another holds', () => {
    const list: StockIngredient[] = [
      { id: 'i-a', names: ['stock'] },
      { id: 'i-b', names: ['stock'] },
      { id: 'i-eggs', names: ['hen eggs'] },
    ];
    const r = boughtStock(
      [
        { text: 'stock', section: 'Other' },
        { text: 'eggs', section: 'Other' },
      ],
      list,
      idOf,
    );
    expect(r.writes).toEqual([]);
    expect(r.left).toEqual(['stock', 'eggs']);
  });
});

describe('a dinner made, on stock', () => {
  const pinKey = (t: string) => `k-${matchKey(t)}`;

  it('marks out what it surely used that was had, never what is always there', () => {
    const r = usedStock(
      [
        {
          body: '## Ingredients\n\n- 1 cup rice\n- 2 tbsp EVOO\n- salt\n- 1 cup buttermilk-ish\n',
        },
      ],
      KITCHEN,
    );
    expect(r).toEqual({ ids: ['i-rice'], names: ['rice'] });
  });

  it('follows a pin, and never a line only probably an ingredient', () => {
    const body = '## Ingredients\n\n- 1 cup long grain\n- 1 lime\n';
    const k = pinKey('1 cup long grain');
    const pins = { items: { [k]: 'i-rice' }, pins: { [k]: true as const } };
    const list = KITCHEN.map((i) => (i.id === 'i-limes' ? { ...i, stock: 'have' as const } : i));
    expect(usedStock([{ body, pins, pinKey }], list).ids).toEqual(['i-rice']);
  });
});

describe('update_pantry and On hand on stock', () => {
  it('adds, with an amount or always and a section, making what none has', () => {
    const r = editStock(
      {
        add: [
          { item: 'eggs', amount: '6', section: 'Dairy' },
          { item: 'EVOO', always: true },
        ],
      },
      KITCHEN,
      idOf,
    );
    expect(r).toEqual({
      writes: [
        { id: 'i-eggs', create: { names: ['eggs'], section: 'Dairy' }, stock: 'have', amount: '6' },
        { id: 'i-oil', stock: 'always' },
      ],
    });
  });

  it('removes (out) and marks always, taking an amount off', () => {
    const r = editStock({ remove: ['rice', 'saffron'], always: ['buttermilk'] }, KITCHEN, idOf);
    expect(r).toEqual({
      writes: [
        { id: 'i-rice', stock: 'out', amount: null },
        { id: 'i-buttermilk', stock: 'always' },
      ],
    });
  });

  it('refuses a name two claim, or one whose id another holds, writing nothing', () => {
    const list: StockIngredient[] = [
      { id: 'i-a', names: ['stock'] },
      { id: 'i-b', names: ['stock'] },
      { id: 'i-eggs', names: ['hen eggs'] },
    ];
    expect(editStock({ add: [{ item: 'stock' }] }, list, idOf)).toHaveProperty('refused');
    expect(editStock({ add: [{ item: 'eggs' }] }, list, idOf)).toHaveProperty('refused');
  });

  it('refuses a name, amount or section too long for an ingredient, in words', () => {
    const many = (n: number) => 'x'.repeat(n + 1);
    expect(editStock({ add: [{ item: many(INGREDIENT_NAME_MAX) }] }, [], idOf)).toEqual({
      refused: `A name is at most ${INGREDIENT_NAME_MAX} characters.`,
    });
    expect(
      editStock({ add: [{ item: 'rice', amount: many(INGREDIENT_AMOUNT_MAX) }] }, [], idOf),
    ).toEqual({ refused: `An amount is at most ${INGREDIENT_AMOUNT_MAX} characters.` });
    expect(
      editStock({ add: [{ item: 'rice', section: many(INGREDIENT_SECTION_MAX) }] }, [], idOf),
    ).toEqual({ refused: `A section is at most ${INGREDIENT_SECTION_MAX} characters.` });
  });

  it('leaves a bought name too long, and files one under too long a heading under none', () => {
    const long = 'x'.repeat(INGREDIENT_NAME_MAX + 1);
    const plan = boughtStock(
      [
        { text: long, section: 'Fruit' },
        { text: 'figs', section: 'S'.repeat(INGREDIENT_SECTION_MAX + 1) },
      ],
      [],
      idOf,
    );
    expect(plan.left).toEqual([long]);
    expect(plan.writes).toEqual([{ id: idOf('figs'), create: { names: ['figs'] }, stock: 'have' }]);
  });
});

describe('Check you have enough', () => {
  const dishes = [
    {
      recipe: 'Waffles',
      body: '## Ingredients\n\n- 500 ml buttermilk\n- 2 tbsp olive oil\n- salt\n- 1 cup water\n',
      ratio: 2,
    },
    { recipe: 'Pilaf', body: '## Ingredients\n\n- 1 cup rice\n- 2 eggs\n' },
  ];

  it('shows what is had that the week wants, with what each dish wants', () => {
    expect(checkEnough(dishes, KITCHEN, '')).toEqual([
      {
        id: 'i-buttermilk',
        name: 'buttermilk',
        section: 'Dairy',
        wants: ['500 ml buttermilk ×2 (Waffles)'],
      },
      { id: 'i-rice', name: 'rice', section: 'Dry goods', wants: ['1 cup rice (Pilaf)'] },
    ]);
  });

  it('leaves out what the list holds, ticked or not', () => {
    const list = '## Dairy\n\n- [x] buttermilk\n';
    expect(checkEnough(dishes, KITCHEN, list).map((r) => r.name)).toEqual(['rice']);
  });
});

describe('moving the pantry note (D)', () => {
  const PANTRY = [
    '## Produce',
    '',
    '- onions: 3',
    '- limes',
    '',
    '## Dry goods',
    '',
    '- EVOO: always',
    '- rice: a little',
    '- [ ] buy a new jar',
    '',
    '## Empty',
    '',
    'Some words about the pantry.',
    '',
  ].join('\n');

  it('makes each item its ingredient’s stock, merging only on an exact name', () => {
    const existing: StockIngredient[] = [
      { id: 'i-oil', names: ['olive oil', 'EVOO'] },
      { id: 'i-onions-x', names: ['red onions'] },
      { id: 'i-limes', names: ['limes'], section: 'Fruit', stock: 'out' },
    ];
    const { writes, counts } = planPantryMove(PANTRY, existing, idOf);
    expect(writes).toEqual([
      {
        id: 'i-onions',
        create: { names: ['onions'], section: 'Produce' },
        stock: 'have',
        amount: '3',
      },
      { id: 'i-limes', stock: 'have' },
      { id: 'i-oil', stock: 'always', section: 'Dry goods' },
      {
        id: 'i-rice',
        create: { names: ['rice'], section: 'Dry goods' },
        stock: 'have',
        amount: 'a little',
      },
    ]);
    expect(counts).toEqual({
      items: 4,
      matched: 2,
      created: 2,
      near: 0,
      left: 0,
      long: 0,
      otherNotes: 0,
      notItems: { headings: 1, checkboxes: 1, other: 1 },
    });
  });

  it('never merges into a clashing or probable ingredient', () => {
    const existing: StockIngredient[] = [
      { id: 'i-a', names: ['limes'] },
      { id: 'i-b', names: ['limes'] },
      // "onions" is only near "onion": a new ingredient, never this one.
      { id: 'i-onion', names: ['onion'], stock: 'out' },
      // Holds rice's derived id, named otherwise: left, never merged.
      { id: 'i-rice', names: ['basmati'] },
    ];
    const { writes, counts } = planPantryMove(PANTRY, existing, idOf);
    expect(writes.map((w) => w.id)).toEqual(['i-onions', 'i-evoo']);
    expect(writes.find((w) => w.id === 'i-onion')).toBeUndefined();
    expect(counts).toMatchObject({ items: 4, matched: 0, created: 2, near: 1, left: 2 });
  });

  // Review of #398 (2026-12-06): what an ingredient cannot hold is left
  // in the note and counted, never a write that fails the whole move.
  it('leaves a name, amount or section too long for an ingredient, counted', () => {
    const long = 'x'.repeat(INGREDIENT_NAME_MAX + 1);
    const body = [
      '## Fruit',
      '',
      `- ${long}`,
      `- limes: ${'2'.repeat(INGREDIENT_AMOUNT_MAX + 1)}`,
      '- quinces',
      '',
      `## ${'S'.repeat(INGREDIENT_SECTION_MAX + 1)}`,
      '',
      '- figs',
      '',
    ].join('\n');
    const { writes, counts } = planPantryMove(body, [], idOf);
    expect(writes.map((w) => w.id)).toEqual([idOf('quinces')]);
    expect(counts).toMatchObject({ items: 4, created: 1, left: 3, long: 3 });
  });

  it('is nothing for an empty note', () => {
    expect(planPantryMove('', [], idOf)).toEqual({
      writes: [],
      counts: {
        items: 0,
        matched: 0,
        created: 0,
        near: 0,
        left: 0,
        long: 0,
        otherNotes: 0,
        notItems: { headings: 0, checkboxes: 0, other: 0 },
      },
    });
  });
});
