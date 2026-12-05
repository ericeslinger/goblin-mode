import { describe, expect, it } from 'vitest';
import {
  FISH_NAME,
  addSlotNote,
  isIsoDate,
  kitchenConfig,
  madeHistory,
  madeLine,
  periodStartFor,
  planBody,
  planId,
  planStartFor,
  planSlots,
  planTitle,
  ratioOf,
  setMade,
  setSlot,
  slotDishes,
  slotParts,
} from './mealplan';

const START = '2026-10-19'; // a Monday

describe('weeks (#129)', () => {
  it('finds the week a day is in, from the configured first day', () => {
    expect(periodStartFor('2026-10-22', 'Mon')).toBe(START);
    expect(periodStartFor(START, 'Mon')).toBe(START);
    expect(periodStartFor('2026-10-25', 'Mon')).toBe(START);
    expect(periodStartFor('2026-10-22', 'Sun')).toBe('2026-10-18');
    expect(planId(START)).toBe('meals-2026-10-19');
    expect(planTitle(START)).toBe('Meals, week of Oct 19');
    expect(isIsoDate('2026-02-30')).toBe(false);
    expect(isIsoDate('2026-02-28')).toBe(true);
  });

  it('opens an existing plan holding the day, whatever the week now starts on', () => {
    expect(planStartFor('2026-10-22', 'Sun', [START])).toBe(START);
    expect(planStartFor('2026-10-26', 'Sun', [START])).toBe('2026-10-25');
    expect(planStartFor('2026-10-22', 'Mon', [])).toBe(START);
  });

  it('reads a configuration, falling back to the defaults', () => {
    expect(kitchenConfig(undefined)).toEqual({
      weekStart: 'Mon',
      meals: ['dinner'],
      fishDay: 'Thu',
      sections: {},
      wrote: {},
    });
    expect(kitchenConfig({ weekStart: 'Sun', meals: ['lunch', 'dinner'], fishDay: 'bad' })).toEqual(
      { weekStart: 'Sun', meals: ['lunch', 'dinner'], fishDay: 'Thu', sections: {}, wrote: {} },
    );
    expect(kitchenConfig({ groceryList: 'g1', sections: { onion: 'Produce' } })).toMatchObject({
      groceryList: 'g1',
      sections: { onion: 'Produce' },
    });
    // What dinners wrote on the list (#207); anything malformed reads as none.
    expect(kitchenConfig({ wrote: { '2026-10-19/Mon/dinner': ['- [ ] limes'] } }).wrote).toEqual({
      '2026-10-19/Mon/dinner': ['- [ ] limes'],
    });
    expect(kitchenConfig({ wrote: 'bad' }).wrote).toEqual({});
  });
});

describe('a plan’s text (#129)', () => {
  it('starts with a line a day, the fish on Thursday', () => {
    const body = planBody(START, kitchenConfig({}));
    expect(body.split('\n').slice(0, 6)).toEqual([
      '## Week of Oct 19',
      '',
      '- [ ] Mon dinner:',
      '- [ ] Tue dinner:',
      '- [ ] Wed dinner:',
      `- [ ] Thu dinner: [[${FISH_NAME}]]`,
    ]);
    const sunday = planBody('2026-10-18', kitchenConfig({ weekStart: 'Sun', fishDay: 'Fri' }));
    expect(planSlots(sunday, '2026-10-18').map((s) => `${s.day} ${s.date}`)[0]).toBe(
      'Sun 2026-10-18',
    );
    expect(sunday).toContain('- [ ] Fri dinner: [[Fish of the week]]');
  });

  it('reads slots: recipes, delivery, out, ratios, and the notes under them', () => {
    const body = [
      '## Week of Oct 19',
      '- [x] Mon dinner: [[Shakshuka]] (half recipe)',
      '  - lovely, more chili next time',
      '- [ ] tue Dinner: delivery, Thai',
      '- [ ] Wed dinner: out',
      '- [ ] Thu dinner:',
      '- [ ] Fri dinner: leftovers',
      'not a slot',
    ].join('\n');
    const slots = planSlots(body, START);
    expect(slots.map((s) => [s.day, s.date, s.kind, s.made])).toEqual([
      ['Mon', '2026-10-19', 'recipe', true],
      ['Tue', '2026-10-20', 'delivery', false],
      ['Wed', '2026-10-21', 'out', false],
      ['Thu', '2026-10-22', 'empty', false],
      ['Fri', '2026-10-23', 'other', false],
    ]);
    expect(slots[0]).toMatchObject({
      recipe: 'Shakshuka',
      ratio: 0.5,
      notes: ['lovely, more chili next time'],
      meal: 'dinner',
    });
    expect(slots[1].meal).toBe('dinner');
  });

  it('reads ratios as called out', () => {
    expect(ratioOf('(half recipe)')).toBe(0.5);
    expect(ratioOf('x2')).toBe(2);
    expect(ratioOf('(1.5x)')).toBe(1.5);
    expect(ratioOf('1/3 recipe')).toBeCloseTo(1 / 3);
    expect(ratioOf('for 6 people')).toBeUndefined();
  });

  it('sets a slot, unticking a change and keeping its notes', () => {
    const body = '## Week\n- [x] Mon dinner: [[Dal]]\n  - good\n- [ ] Tue dinner:\n';
    expect(setSlot(body, START, 'Tue', 'dinner', 'delivery')).toBe(
      '## Week\n- [x] Mon dinner: [[Dal]]\n  - good\n- [ ] Tue dinner: delivery\n',
    );
    expect(setSlot(body, START, 'Mon', 'dinner', '[[Soup]]')).toBe(
      '## Week\n- [ ] Mon dinner: [[Soup]]\n  - good\n- [ ] Tue dinner:\n',
    );
    expect(setSlot(body, START, 'Mon', 'dinner', '[[Dal]]')).toBe(body);
    expect(setSlot(body, START, 'Wed', 'lunch', 'out')).toBe(
      '## Week\n- [x] Mon dinner: [[Dal]]\n  - good\n- [ ] Tue dinner:\n- [ ] Wed lunch: out\n',
    );
    expect(setMade(body, START, 'Tue', 'dinner', true)).toContain('- [x] Tue dinner:');
  });

  it('adds a note under a slot, after the ones it has', () => {
    const body = '- [x] Mon dinner: [[Dal]]\n  - good\n- [ ] Tue dinner:';
    expect(addSlotNote(body, START, 'Mon', 'dinner', 'a second\nthought')).toBe(
      '- [x] Mon dinner: [[Dal]]\n  - good\n  - a second thought\n- [ ] Tue dinner:',
    );
  });
});

describe('several recipes in a slot (#389, 2026-12-05)', () => {
  const read = (text: string) => {
    const s = planSlots(`- [ ] Sun dinner: ${text}`, START)[0];
    return { kind: s.kind, recipe: s.recipe, ratio: s.ratio, dishes: s.dishes };
  };

  it('reads every line form from before as it did: the same kind, recipe and ratio', () => {
    // [text, kind, recipe, ratio], each as the parser read it before #389.
    const before: [string, string, string | undefined, number | undefined][] = [
      ['', 'empty', undefined, undefined],
      ['[[Shakshuka]]', 'recipe', 'Shakshuka', undefined],
      ['[[Shakshuka]] (half recipe)', 'recipe', 'Shakshuka', 0.5],
      ['[[Dal]] x2', 'recipe', 'Dal', 2],
      ['[[Dal]] (1.5x)', 'recipe', 'Dal', 1.5],
      ['[[Dal]] 1/3 recipe', 'recipe', 'Dal', 1 / 3],
      ['[[Dal|the lentil one]] (double)', 'recipe', 'Dal', 2],
      ['[[Chili, Texan-ish]]', 'recipe', 'Chili, Texan-ish', undefined],
      ['[[Fish of the week]] (*half*)', 'recipe', 'Fish of the week', 0.5],
      ['[[Dal]] with rice', 'recipe', 'Dal', undefined],
      ['[[Dal]] and [[Rice]]', 'recipe', 'Dal', undefined],
      ['[[Dal]]+[[Rice]]', 'recipe', 'Dal', undefined],
      ['[[Dal]], [[Rice]]', 'recipe', 'Dal', undefined],
      ['delivery, Thai', 'delivery', undefined, undefined],
      ['delivered x2', 'delivery', undefined, 2],
      ['out', 'out', undefined, undefined],
      ['out with friends', 'out', undefined, undefined],
      ['leftovers', 'other', undefined, undefined],
      ['leftovers, half', 'other', undefined, 0.5],
      ['soup from [[Ma’s]]', 'other', undefined, undefined],
    ];
    for (const [text, kind, recipe, ratio] of before) {
      expect(read(text), text).toMatchObject({ kind, recipe, ratio });
    }
    // One dish for one link at the start; none without one.
    expect(read('[[Shakshuka]] (half recipe)').dishes).toEqual([
      { recipe: 'Shakshuka', ratio: 0.5 },
    ]);
    expect(read('[[Dal]] and [[Rice]]').dishes).toEqual([{ recipe: 'Dal' }]);
    expect(read('delivery, Thai').dishes).toEqual([]);
    expect(read('').dishes).toEqual([]);
  });

  it('reads " + " as joining dishes, each with its own ratio', () => {
    expect(read('[[Chili, Texan-ish]] + [[Golden Northern Cornbread]]')).toEqual({
      kind: 'recipe',
      recipe: 'Chili, Texan-ish',
      ratio: undefined,
      dishes: [{ recipe: 'Chili, Texan-ish' }, { recipe: 'Golden Northern Cornbread' }],
    });
    expect(read('[[Chili]] (x2) + [[Cornbread]] (half recipe) + [[Slaw]]')).toEqual({
      kind: 'recipe',
      recipe: 'Chili',
      ratio: 2,
      dishes: [
        { recipe: 'Chili', ratio: 2 },
        { recipe: 'Cornbread', ratio: 0.5 },
        { recipe: 'Slaw' },
      ],
    });
    // Words between are kept, not dishes; a dish after them still is.
    expect(read('leftovers + [[Cornbread]]')).toMatchObject({
      kind: 'other',
      recipe: undefined,
      dishes: [{ recipe: 'Cornbread' }],
    });
    expect(read('[[Dal]] + rice from the market + [[Slaw]] half').dishes).toEqual([
      { recipe: 'Dal' },
      { recipe: 'Slaw', ratio: 0.5 },
    ]);
    // A plus inside a link's name is the name's; the same recipe twice is one dish.
    expect(read('[[Salt + Pepper Shrimp]] + [[Rice]]').dishes).toEqual([
      { recipe: 'Salt + Pepper Shrimp' },
      { recipe: 'Rice' },
    ]);
    expect(read('[[Dal]] + [[dal]] (half)').dishes).toEqual([{ recipe: 'Dal', ratio: 1.5 }]);
    expect(slotDishes('[[Dal]] (quarter) + [[Dal]] (x0.75)')).toEqual([{ recipe: 'Dal' }]);
    // An empty part is none.
    expect(slotParts('[[Chili]] (x2) + leftovers + ')).toEqual([
      { text: '[[Chili]] (x2)', recipe: 'Chili', ratio: 2 },
      { text: 'leftovers' },
    ]);
  });

  it('reads a ratio only from the first dish’s own words: the lines whose meaning changed', () => {
    // Before #389 the ratio was read from all the text after the first
    // link, later links' names included. Each of these read otherwise.
    // Was 2: the x2 is the cornbread's.
    expect(read('[[Chili]] + [[Cornbread]] (x2)')).toMatchObject({
      ratio: undefined,
      dishes: [{ recipe: 'Chili' }, { recipe: 'Cornbread', ratio: 2 }],
    });
    // Was 0.5: "Half" is in a name.
    expect(read('[[A]] + [[Half-moon pies]]').ratio).toBeUndefined();
    expect(read('[[A]] with [[Half-moon pies]]').ratio).toBeUndefined();
    expect(read('delivery from [[Half Moon Cafe]]').ratio).toBeUndefined();
    // Was 0.5: a word ratio anywhere won over the first dish's x2.
    expect(read('[[Chili]] (x2) + [[Cornbread]] (half recipe)').ratio).toBe(2);
    // Was none: the same recipe twice is twice over.
    expect(read('[[Dal]] + [[Dal]]').ratio).toBe(2);
    // Was 0.5: the half is the cornbread's, and there is no first dish.
    expect(read('leftovers + [[Cornbread]] (half)')).toMatchObject({
      ratio: undefined,
      dishes: [{ recipe: 'Cornbread', ratio: 0.5 }],
    });
  });
});

describe('made history (#129)', () => {
  it('collects the days each recipe was made, from ticked slots', () => {
    const history = madeHistory([
      { periodStart: START, body: '- [x] Mon dinner: [[Dal]]\n- [ ] Tue dinner: [[Dal]]' },
      { periodStart: '2026-10-12', body: '- [x] Fri dinner: [[dal]]' },
      // An overlapping plan (the week's first day changed) counts a day once.
      { periodStart: '2026-10-18', body: '- [x] Mon dinner: [[Dal]]' },
      { body: '- [x] Mon dinner: [[Dal]]' },
    ]);
    expect(history.get('dal')).toEqual(['2026-10-16', '2026-10-19']);
    expect(madeLine(history.get('dal'))).toBe('Made 2 times, last Oct 19');
    expect(madeLine(['2026-10-02'])).toBe('Made once, last Oct 2');
    expect(madeLine(undefined)).toBe('');
  });

  it('counts every dish of a made slot (#389)', () => {
    const history = madeHistory([
      {
        periodStart: START,
        body: '- [x] Sun dinner: [[Chili]] + [[Cornbread]] (half)\n- [ ] Mon dinner: [[Slaw]]',
      },
    ]);
    expect(history.get('chili')).toEqual(['2026-10-25']);
    expect(history.get('cornbread')).toEqual(['2026-10-25']);
    expect(history.has('slaw')).toBe(false);
  });
});
