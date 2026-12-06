import { describe, expect, it } from 'vitest';
import { weekNeeds, type ListIngredient } from './kitchen-week';
import { planSlots } from './mealplan';
import {
  addDishTo,
  addNoteTo,
  cutShort,
  markMade,
  parseSlotKey,
  planWeekMove,
  readSlotText,
  recordWeekDishes,
  removeDishFrom,
  replaceSlot,
  slotMerge,
  slotText,
  weekMadeHistory,
  weekOutBody,
  weekSlots,
  type TitledRecipe,
} from './week-plan';

// The week's plan as a record (#392 stage 4b, 2026-12-06).

const W = '2026-10-19'; // a Monday
const ids: Record<string, string> = { shakshuka: 'r1', cornbread: 'r2', 'chili, texan-ish': 'r3' };
const idOf = (name: string) => ids[name.trim().toLowerCase()];
const titles: Record<string, string> = { r1: 'Shakshuka', r2: 'Cornbread', r3: 'Chili, Texan-ish' };
const titleOf = (id: string) => titles[id];

describe('weekSlots: day then meal', () => {
  it('draws each day’s meals from settings, empty, and every stored slot in its place', () => {
    const slots = weekSlots(
      W,
      {
        'Tue-prep': { dishes: [{ recipe: 'r2' }] },
        'Tue-breakfast': { dishes: [], words: 'toast' },
        'Mon-dinner': { dishes: [{ recipe: 'r1', ratio: 0.5 }], made: true },
      },
      ['dinner'],
    );
    expect(slots.slice(0, 4).map((s) => s.key)).toEqual([
      'Mon-dinner',
      'Tue-breakfast',
      'Tue-dinner',
      'Tue-prep',
    ]);
    expect(slots).toHaveLength(9);
    expect(slots[0]).toMatchObject({ date: W, made: true, stored: true });
    expect(slots[2]).toMatchObject({ date: '2026-10-20', stored: false, dishes: [] });
  });

  it('starts on the week’s own first day', () => {
    const slots = weekSlots('2026-10-18', {}, ['dinner']);
    expect(slots[0]).toMatchObject({ day: 'Sun', date: '2026-10-18' });
  });

  it('reads leniently: a dish without a recipe is left out', () => {
    const [s] = weekSlots(W, { 'Mon-dinner': { dishes: [{ ratio: 2 }, { recipe: 'r1' }] } }, []);
    expect(s.dishes).toEqual([{ recipe: 'r1' }]);
  });

  it('reads slot keys back', () => {
    expect(parseSlotKey('Sun-prep')).toEqual({ day: 'Sun', meal: 'prep' });
    expect(parseSlotKey('Sun-supper')).toBeUndefined();
  });
});

describe('readSlotText: the plan grammar as input', () => {
  it('reads dishes by id with their own ratios, and other parts as words', () => {
    expect(readSlotText('[[Chili, Texan-ish]] + [[Cornbread]] (half recipe)', idOf)).toEqual({
      dishes: [{ recipe: 'r3' }, { recipe: 'r2', ratio: 0.5 }],
      kind: 'recipe',
      unresolved: [],
      ratios: 0,
    });
    expect(readSlotText('leftovers + [[Cornbread]]', idOf)).toMatchObject({
      dishes: [{ recipe: 'r2' }],
      words: 'leftovers',
      kind: 'other',
    });
    expect(readSlotText('delivery, Thai', idOf)).toEqual({
      dishes: [],
      words: 'delivery, Thai',
      kind: 'delivery',
      unresolved: [],
      ratios: 0,
    });
  });

  it('keeps a link that names no recipe as words, so nothing is dropped', () => {
    expect(readSlotText('[[Shakshuka]] + [[Mystery stew]] (x2)', idOf)).toEqual({
      dishes: [{ recipe: 'r1' }],
      words: 'Mystery stew (x2)',
      kind: 'recipe',
      unresolved: ['Mystery stew'],
      ratios: 0,
    });
  });

  // Review of #400 (2026-12-06): what follows a dish's link is his words.
  it('keeps the words after a dish as the slot’s words, its ratio said once', () => {
    expect(readSlotText('[[Shakshuka]] with extra chili', idOf)).toEqual({
      dishes: [{ recipe: 'r1' }],
      words: 'with extra chili',
      kind: 'recipe',
      unresolved: [],
      ratios: 0,
    });
    expect(readSlotText('[[Shakshuka]] (half recipe), served cold', idOf)).toMatchObject({
      dishes: [{ recipe: 'r1', ratio: 0.5 }],
      words: 'served cold',
    });
    expect(readSlotText('[[Shakshuka]] x2 + [[Cornbread]] (no butter)', idOf)).toMatchObject({
      dishes: [{ recipe: 'r1', ratio: 2 }, { recipe: 'r2' }],
      words: '(no butter)',
    });
    // A ratio read from further in is the dish's, and its words stay whole.
    expect(readSlotText('[[Shakshuka]] with double the garlic', idOf)).toMatchObject({
      dishes: [{ recipe: 'r1', ratio: 2 }],
      words: 'with double the garlic',
    });
    expect(readSlotText('[[Shakshuka]] (half recipe)', idOf)).not.toHaveProperty('words');
  });

  // Review of #400 (2026-12-06): a link's label is his words, kept.
  it('keeps a dish link’s label as the slot’s words, verbatim, before what follows', () => {
    expect(readSlotText('[[Shakshuka|eggs, Sam’s way]]', idOf)).toEqual({
      dishes: [{ recipe: 'r1' }],
      words: 'eggs, Sam’s way',
      kind: 'recipe',
      unresolved: [],
      ratios: 0,
    });
    expect(
      readSlotText('[[Shakshuka|eggs]] (half recipe) with toast + [[Cornbread]]', idOf),
    ).toMatchObject({
      dishes: [{ recipe: 'r1', ratio: 0.5 }, { recipe: 'r2' }],
      words: 'eggs with toast',
    });
    // A label that only says the name again adds nothing.
    expect(readSlotText('[[Shakshuka|shakshuka]]', idOf)).not.toHaveProperty('words');
  });

  it('keeps a ratio a slot cannot hold as words, counted, never a dish', () => {
    expect(readSlotText('[[Shakshuka]] x1000', idOf)).toEqual({
      dishes: [],
      words: 'Shakshuka x1000',
      kind: 'recipe',
      unresolved: [],
      ratios: 1,
    });
    const twice = readSlotText('[[Shakshuka]] x60 + [[Shakshuka]] x60', idOf);
    expect(twice.dishes).toEqual([{ recipe: 'r1', ratio: 60 }]);
    expect(twice).toMatchObject({ words: 'Shakshuka x60', ratios: 1 });
  });

  it('reads one recipe twice as one dish at the ratios added', () => {
    expect(readSlotText('[[Shakshuka]] + [[Shakshuka]]', idOf).dishes).toEqual([
      { recipe: 'r1', ratio: 2 },
    ]);
  });

  it('says a slot back as the grammar writes it', () => {
    const read = readSlotText('[[Shakshuka]] (half recipe) + leftovers', idOf);
    const text = slotText(read, titleOf);
    expect(text).toBe('[[Shakshuka]] (half recipe) + leftovers');
    expect(readSlotText(text, idOf).dishes).toEqual(read.dishes);
    expect(slotText({ dishes: [{ recipe: 'gone' }] }, titleOf)).toBe('a recipe not found');
    expect(slotText({ dishes: [{ recipe: 'r1', ratio: 1.5 }] }, titleOf)).toBe(
      '[[Shakshuka]] (x1.5)',
    );
  });
});

describe('slot edits as merges', () => {
  const stored = {
    stored: true,
    dishes: [{ recipe: 'r1' }],
    kind: 'recipe' as const,
    made: true,
    notes: ['good'],
  };

  it('replaces a slot, unticking it, its notes kept; the same again changes nothing', () => {
    const change = replaceSlot(stored, { dishes: [{ recipe: 'r2' }], kind: 'recipe' });
    expect(change).toEqual({
      set: { dishes: [{ recipe: 'r2' }], kind: 'recipe' },
      remove: ['made'],
      changed: true,
    });
    expect(slotMerge('Mon-dinner', stored, change)).toEqual({
      slot: { dishes: [{ recipe: 'r2' }], kind: 'recipe' },
      remove: ['slots.Mon-dinner.made'],
    });
    expect(replaceSlot(stored, { dishes: [{ recipe: 'r1' }], kind: 'recipe' })).toMatchObject({
      changed: false,
    });
    expect(slotMerge('Mon-dinner', stored, replaceSlot(stored, stored))).toBeUndefined();
  });

  it('clears words and kind when the slot is cleared', () => {
    const prev = {
      ...stored,
      dishes: [],
      words: 'delivery',
      kind: 'delivery' as const,
      made: false,
    };
    expect(replaceSlot(prev, { dishes: [] })).toEqual({
      set: {},
      remove: ['words', 'kind'],
      changed: true,
    });
    // A slot with dishes cleared: they are taken off, as read.
    expect(replaceSlot(stored, { dishes: [] })).toMatchObject({ set: { dishes: [] } });
  });

  it('refuses words too long for a slot, and a ratio it cannot hold', () => {
    expect(replaceSlot(undefined, { dishes: [], words: 'x'.repeat(300) })).toMatchObject({
      changed: true,
    });
    expect(replaceSlot(undefined, { dishes: [], words: 'x'.repeat(301) })).toEqual({
      refused: 'too-long',
    });
    expect(replaceSlot(undefined, { dishes: [{ recipe: 'r1', ratio: 1000 }] })).toEqual({
      refused: 'ratio',
    });
    expect(addDishTo(undefined, { recipe: 'r1', ratio: 101 })).toEqual({ refused: 'ratio' });
  });

  // Review of #400: a slot merely read as empty never gets `dishes: []`.
  it('never writes no dishes over a slot read as empty', () => {
    expect(slotMerge('Mon-dinner', undefined, replaceSlot(undefined, { dishes: [] }))).toBe(
      undefined,
    );
    expect(
      slotMerge(
        'Mon-dinner',
        undefined,
        replaceSlot(undefined, { dishes: [], words: 'leftovers', kind: 'other' }),
      ),
    ).toEqual({ slot: { words: 'leftovers', kind: 'other' }, remove: [] });
    expect(slotMerge('Mon-dinner', undefined, markMade(undefined, true))).toEqual({
      slot: { made: true },
      remove: [],
    });
    expect(slotMerge('Mon-dinner', undefined, addNoteTo(undefined, 'good'))).toEqual({
      slot: { notes: ['good'] },
      remove: [],
    });
  });

  it('adds a dish after the others, refusing one already there', () => {
    expect(addDishTo(stored, { recipe: 'r2', ratio: 0.5 })).toEqual({
      set: { dishes: [{ recipe: 'r1' }, { recipe: 'r2', ratio: 0.5 }] },
      remove: [],
      changed: true,
    });
    expect(addDishTo(stored, { recipe: 'r1', ratio: 2 })).toEqual({ refused: 'already' });
    // A slot not held yet is made with its dish, as a recipe slot.
    expect(slotMerge('Tue-lunch', undefined, addDishTo(undefined, { recipe: 'r1' }))).toEqual({
      slot: { dishes: [{ recipe: 'r1' }], kind: 'recipe' },
      remove: [],
    });
  });

  it('takes a dish out, the rest kept; the last one out of a slot without words empties it', () => {
    const two = { ...stored, dishes: [{ recipe: 'r1' }, { recipe: 'r2' }], words: 'leftovers' };
    expect(removeDishFrom(two, 'r1')).toEqual({
      set: { dishes: [{ recipe: 'r2' }] },
      remove: [],
      changed: true,
    });
    expect(removeDishFrom(stored, 'r1')).toEqual({
      set: { dishes: [] },
      remove: ['kind'],
      changed: true,
    });
    expect(removeDishFrom(stored, 'r9')).toEqual({ refused: 'missing' });
  });

  it('ticks made and unticks it, merging only that field', () => {
    const open = { ...stored, made: false };
    expect(slotMerge('Mon-dinner', open, markMade(open, true))).toEqual({
      slot: { made: true },
      remove: [],
    });
    expect(slotMerge('Mon-dinner', stored, markMade(stored, false))).toEqual({
      slot: {},
      remove: ['slots.Mon-dinner.made'],
    });
    expect(markMade(stored, true)).toMatchObject({ changed: false });
  });

  it('adds a note after those there, to its cap', () => {
    expect(addNoteTo(stored, '  really\n good ')).toEqual({
      set: { notes: ['good', 'really good'] },
      remove: [],
      changed: true,
    });
    expect(addNoteTo({ notes: ['a', 'b', 'c'] }, 'd')).toEqual({ refused: 'full' });
    expect(addNoteTo(stored, '   ')).toEqual({ refused: 'empty' });
  });

  it('merges two devices’ changes slot by slot (design 2.2)', () => {
    // Each device writes only its own slot's key; applied in either
    // order, the week holds both.
    const phone = slotMerge('Mon-dinner', undefined, addDishTo(undefined, { recipe: 'r1' }))!;
    const laptop = slotMerge('Tue-dinner', undefined, addDishTo(undefined, { recipe: 'r2' }))!;
    const week = { 'Mon-dinner': phone.slot, 'Tue-dinner': laptop.slot };
    const again = { 'Tue-dinner': laptop.slot, 'Mon-dinner': phone.slot };
    const keys = (w: object) => weekSlots(W, w as never, []).map((s) => s.key);
    expect(keys(week)).toEqual(['Mon-dinner', 'Tue-dinner']);
    expect(keys(again)).toEqual(keys(week));
  });
});

describe('planWeekMove: an old plan note as its week’s slots', () => {
  const body = [
    '## Week of Oct 19',
    '',
    '- [x] Mon dinner: [[Shakshuka]] (half recipe)',
    '  - the eggs were perfect',
    '- [ ] Tue dinner: [[Chili, Texan-ish]] + [[Cornbread]]',
    '- [ ] Wed dinner: delivery, Thai',
    '- [ ] Thu dinner: [[Fish nobody wrote]]',
    '- [ ] Fri dinner:',
    '- [ ] Sat lunch: leftovers',
    '',
  ].join('\n');

  it('carries this week’s slots whole: dishes by id, words, kinds, made and notes', () => {
    const { slots, counts } = planWeekMove(body, W, idOf);
    expect(slots).toEqual({
      'Mon-dinner': {
        dishes: [{ recipe: 'r1', ratio: 0.5 }],
        kind: 'recipe',
        made: true,
        notes: ['the eggs were perfect'],
      },
      'Tue-dinner': { dishes: [{ recipe: 'r3' }, { recipe: 'r2' }], kind: 'recipe' },
      'Wed-dinner': { dishes: [], words: 'delivery, Thai', kind: 'delivery' },
      'Thu-dinner': { dishes: [], words: 'Fish nobody wrote', kind: 'recipe' },
      'Sat-lunch': { dishes: [], words: 'leftovers', kind: 'other' },
    });
    expect(counts).toMatchObject({
      slots: 5,
      dishes: 3,
      words: 1,
      notes: 1,
      wordsCut: 0,
      notesLong: 0,
      notesPast: 0,
      lines: 0,
      ratios: 0,
    });
  });

  it('carries an earlier week as what was made, dates only (decision 6)', () => {
    const { slots, counts } = planWeekMove(body.replace('- [ ] Thu', '- [x] Thu'), W, idOf, {
      madeOnly: true,
    });
    expect(slots).toEqual({ 'Mon-dinner': { dishes: [{ recipe: 'r1', ratio: 0.5 }], made: true } });
    expect(counts).toMatchObject({ made: 1, madeDropped: 1, slots: 0 });
  });

  it('leaves in the old note what a slot cannot hold, each kind counted apart', () => {
    const many = [
      '- [ ] Mon dinner: [[Shakshuka]]',
      '  - one',
      '  - two',
      '  - three',
      '  - four',
      `  - ${'long '.repeat(50)}`,
    ].join('\n');
    const { slots, counts } = planWeekMove(many, W, idOf);
    expect(slots['Mon-dinner'].notes).toEqual(['one', 'two', 'three']);
    expect(counts).toMatchObject({ notesPast: 1, notesLong: 1, wordsCut: 0 });
  });

  // Review of #400 (2026-12-06): nothing of a slot's line is dropped uncounted.
  it('cuts words too long for a slot short, never an empty slot, counted', () => {
    const long = 'leftovers and '.repeat(40).trim();
    const { slots, counts } = planWeekMove(`- [ ] Tue dinner: ${long}`, W, idOf);
    const words = slots['Tue-dinner'].words!;
    expect(words.length).toBeLessThanOrEqual(300);
    expect(words.endsWith('…')).toBe(true);
    expect(long.startsWith(words.slice(0, -1))).toBe(true);
    expect(counts).toMatchObject({ slots: 1, wordsCut: 1 });
  });

  // Review of #400 (2026-12-06): cut at a character, never mid-pair.
  it('cuts words short at a character: never inside a surrogate pair or off its marks', () => {
    expect(cutShort('short', 10)).toBe('short');
    // 'ab' then an emoji (two units): a cut at 3 would split it.
    expect(cutShort('ab\u{1F955}cd', 4)).toBe('ab…');
    expect(cutShort('abcdef', 4)).toBe('abc…');
    // 'e' and its combining acute stay together or go together.
    expect(cutShort('abe\u0301xyz', 4)).toBe('ab…');
    const cut = cutShort('🥕'.repeat(200), 300);
    expect(cut.length).toBeLessThanOrEqual(300);
    // A lone surrogate throws here.
    expect(() => encodeURIComponent(cut)).not.toThrow();
    expect(
      planWeekMove(`- [ ] Tue dinner: ${'🥕'.repeat(200)}`, W, idOf).slots['Tue-dinner'].words,
    ).toBe(cut);
  });

  it('keeps the words after a dish, and a ratio too big as words, counted', () => {
    const note = [
      '- [ ] Mon dinner: [[Shakshuka]] with extra chili',
      '- [ ] Tue dinner: [[Cornbread]] (half recipe), served cold',
      '- [ ] Wed dinner: [[Shakshuka]] x1000',
    ].join('\n');
    const { slots, counts } = planWeekMove(note, W, idOf);
    expect(slots['Mon-dinner']).toMatchObject({
      dishes: [{ recipe: 'r1' }],
      words: 'with extra chili',
    });
    expect(slots['Tue-dinner']).toMatchObject({
      dishes: [{ recipe: 'r2', ratio: 0.5 }],
      words: 'served cold',
    });
    expect(slots['Wed-dinner']).toMatchObject({ dishes: [], words: 'Shakshuka x1000' });
    expect(counts).toMatchObject({ slots: 3, dishes: 2, ratios: 1 });
  });

  it('counts the lines that are neither a slot nor a note under one', () => {
    const note = [
      '## Week of Oct 19',
      '',
      'Busy week, keep it simple.',
      '- [ ] Mon dinner: [[Shakshuka]]',
      '  - good',
      '',
      '### Ideas',
      '- try the new dal',
    ].join('\n');
    expect(planWeekMove(note, W, idOf).counts.lines).toBe(3);
    // An earlier week carries only what was made: its lines are not counted.
    expect(planWeekMove(note, W, idOf, { madeOnly: true }).counts.lines).toBe(0);
  });

  it('carries every word of every slot line, but what it counts', () => {
    // Every character of each slot line's text, brackets and joiners
    // aside, is in the record: a dish's name by its id, its ratio, or
    // the slot's words.
    const lines = [
      '[[Shakshuka]] with extra chili + [[Mystery stew]] (x2) + leftovers',
      '[[Cornbread]] (half recipe), served cold + [[Shakshuka]]',
      'delivery, Thai + [[Chili, Texan-ish]] double, no beans',
    ];
    const strip = (t: string) =>
      t
        .replace(/\[\[|\]\]/g, '')
        .replace(/\((?:half recipe|double|x\d+)\)|\bx\d+\b|\bdouble\b/gi, '')
        .replace(/[\s,+()]+/g, ' ')
        .trim()
        .toLowerCase()
        .split(' ')
        .filter(Boolean);
    for (const line of lines) {
      const read = readSlotText(line, idOf);
      const kept = [...read.dishes.map((d) => titles[d.recipe]), read.words ?? ''].join(' ');
      const have = new Set(strip(kept));
      for (const word of strip(line)) expect(have, `${word} of ${line}`).toContain(word);
    }
  });

  it('writes a week back out as text the plan grammar reads the same', () => {
    const { slots } = planWeekMove(body, W, idOf);
    const drawn = weekSlots(W, slots, ['dinner']);
    const out = weekOutBody(W, drawn, titleOf);
    const again = planWeekMove(out, W, idOf).slots;
    expect(again['Mon-dinner']).toEqual(slots['Mon-dinner']);
    expect(again['Tue-dinner']).toEqual(slots['Tue-dinner']);
    expect(planSlots(out, W).find((s) => s.day === 'Sat')?.text).toBe('leftovers');
  });
});

describe('made history and the list, from the weeks', () => {
  const weeks = [
    { start: '2026-10-12', slots: { 'Fri-dinner': { dishes: [{ recipe: 'r1' }], made: true } } },
    {
      start: W,
      slots: {
        'Mon-dinner': { dishes: [{ recipe: 'r1' }, { recipe: 'r2' }], made: true },
        'Tue-dinner': { dishes: [{ recipe: 'r3' }] },
      },
    },
  ];

  it('dates each recipe made, by id, a slot’s every dish', () => {
    const made = weekMadeHistory(weeks);
    expect(made.get('r1')).toEqual(['2026-10-16', W]);
    expect(made.get('r2')).toEqual([W]);
    expect(made.has('r3')).toBe(false);
  });

  // Design 2.2's failures, as regressions: the list reads each dish's
  // recipe by id, as it is now.
  const ings: ListIngredient[] = [
    { id: 'i-onion', names: ['onion', 'onions'], section: 'Produce' },
    { id: 'i-egg', names: ['egg'], section: 'Dairy' },
  ];
  const listOf = (slots: object, recipes: Record<string, TitledRecipe>) => {
    const missed: string[] = [];
    const dishes = recordWeekDishes(weekSlots(W, slots as never, []), (id) => recipes[id], missed);
    const list = weekNeeds({ dishes, ingredients: ings, list: {}, idOf: (n) => `i-${n}` });
    return { list, missed, dishes };
  };
  const recipe = (id: string, title: string, lines: string[]): TitledRecipe => ({
    id,
    title,
    body: `## Ingredients\n\n${lines.map((l) => `- ${l}`).join('\n')}\n\n## Method\n`,
  });

  it('follows an ingredient edited or written after planning, and a rename', () => {
    const slots = { 'Mon-dinner': { dishes: [{ recipe: 'r1' }] } };
    const before = listOf(slots, { r1: recipe('r1', 'Shakshuka', ['2 onions']) });
    expect(before.list.rows.map((r) => r.words)).toEqual(['2 onions']);
    // Edited, a line added after it was planned, and renamed: the same dish.
    const after = listOf(slots, { r1: recipe('r1', 'Eggs in purgatory', ['3 onions', '6 eggs']) });
    expect(after.list.rows.map((r) => r.words).sort()).toEqual(['3 onions', '6 eggs']);
    expect(after.dishes[0].label).toBe('Eggs in purgatory (Mon)');
  });

  it('scales by a typed ratio and gathers two dishes of one slot', () => {
    const { list } = listOf(
      { 'Mon-dinner': { dishes: [{ recipe: 'r1', ratio: 2 }, { recipe: 'r2' }] } },
      {
        r1: recipe('r1', 'Shakshuka', ['2 onions']),
        r2: recipe('r2', 'Cornbread', ['1 onion']),
      },
    );
    expect(list.rows).toHaveLength(1);
    expect(list.rows[0]).toMatchObject({ words: '5 onions' });
    expect(list.rows[0].dishes).toEqual(['Shakshuka (Mon)', 'Cornbread (Mon)']);
  });

  it('shops for no made slot, and names a slot whose recipe is gone', () => {
    const { list, missed } = listOf(
      {
        'Mon-dinner': { dishes: [{ recipe: 'r1' }], made: true },
        'Tue-prep': { dishes: [{ recipe: 'gone' }] },
      },
      { r1: recipe('r1', 'Shakshuka', ['2 onions']) },
    );
    expect(list.rows).toEqual([]);
    expect(missed).toEqual(['Tue prep']);
  });
});
