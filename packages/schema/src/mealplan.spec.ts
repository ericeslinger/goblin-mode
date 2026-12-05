import { describe, expect, it } from 'vitest';
import {
  FISH_NAME,
  addDish,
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
  removeDish,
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

  it('takes a run of pluses with space before it as one joiner (review of #390)', () => {
    const ab = [{ recipe: 'A' }, { recipe: 'B' }];
    for (const text of [
      '[[A]] + [[B]]',
      '[[A]] + + [[B]]',
      '[[A]] ++ [[B]]',
      '[[A]] +[[B]]',
      '[[A]]  +++  [[B]]',
      '[[A]]\t+\t[[B]]',
    ]) {
      expect(read(text).dishes, text).toEqual(ab);
    }
    // No space before the plus: a word's, as before.
    expect(read('[[Dal]]+[[Rice]]').dishes).toEqual([{ recipe: 'Dal' }]);
    expect(read('[[Dal]]+ [[Rice]]').dishes).toEqual([{ recipe: 'Dal' }]);
    expect(read('[[Dal]] with C++ code').dishes).toEqual([{ recipe: 'Dal' }]);
    // A plus left at the end, or a run inside a name, joins nothing.
    expect(slotParts('leftovers +')).toEqual([{ text: 'leftovers' }]);
    expect(read('[[Salt ++ Pepper]] + [[Rice]]').dishes).toEqual([
      { recipe: 'Salt ++ Pepper' },
      { recipe: 'Rice' },
    ]);
    // Was 0.5 for A, the "++ half" read as A's words: now words of their own.
    expect(read('[[A]] ++ half').ratio).toBeUndefined();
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
    // Found in review of #390. Was 0.5 and 2: a ratio in a words part
    // after a " + " is no dish's.
    expect(read('[[Dal]] + half')).toMatchObject({ ratio: undefined, dishes: [{ recipe: 'Dal' }] });
    expect(read('[[Dal]] + x2')).toMatchObject({ ratio: undefined, dishes: [{ recipe: 'Dal' }] });
    // Was 0.5: a later link's label counted; now it is a name, and Dal twice is 2.
    expect(read('[[Dal]] + [[Dal|half]]')).toMatchObject({
      ratio: 2,
      dishes: [{ recipe: 'Dal', ratio: 2 }],
    });
    // Was none: a later link's name now reads as a space, so its x2 is a word.
    expect(read('[[A]] with [[B]]x2').ratio).toBe(2);
  });
});

describe('adding and removing one dish (#389, 2026-12-05)', () => {
  // A week around Sunday: a line before it, a note under it, words after.
  const week = (sunday: string, eol = '\n') =>
    [
      '## Week of Oct 19',
      '',
      '- [ ] Sat dinner: out',
      sunday,
      '  - the cornbread was dry',
      'Bread from the market',
      '',
    ].join(eol);
  const add = (body: string, dish: string) => addDish(body, START, 'Sun', 'dinner', dish);
  const remove = (body: string, recipe: string) => removeDish(body, START, 'Sun', 'dinner', recipe);
  /** Sunday's text after an add or remove, `undefined` when refused. */
  const sundayAfter = (change: ReturnType<typeof addDish>) =>
    'body' in change ? planSlots(change.body, START).find((s) => s.day === 'Sun')?.text : undefined;

  it('adds a dish after what the slot holds, changing only that line’s text', () => {
    const body = week('- [x] Sun dinner: [[Chili, Texan-ish]] (x2)');
    expect(add(body, '  [[Golden Northern Cornbread]] (half recipe) ')).toEqual({
      body: week(
        '- [x] Sun dinner: [[Chili, Texan-ish]] (x2) + [[Golden Northern Cornbread]] (half recipe)',
      ),
    });
    // Made stays made; each dish keeps its own ratio; the note stays under it.
    const change = add(body, '[[Golden Northern Cornbread]] (half recipe)');
    expect('body' in change && planSlots(change.body, START)[1]).toMatchObject({
      made: true,
      ratio: 2,
      dishes: [
        { recipe: 'Chili, Texan-ish', ratio: 2 },
        { recipe: 'Golden Northern Cornbread', ratio: 0.5 },
      ],
      notes: ['the cornbread was dry'],
    });
  });

  it('adds to an empty slot as its whole text, and to words after them', () => {
    expect(add(week('- [ ] Sun dinner:'), '[[Cornbread]]')).toEqual({
      body: week('- [ ] Sun dinner: [[Cornbread]]'),
    });
    expect(add(week('- [ ] Sun dinner:  '), '[[Cornbread]]')).toEqual({
      body: week('- [ ] Sun dinner: [[Cornbread]]'),
    });
    expect(sundayAfter(add(week('- [ ] Sun dinner: leftovers'), '[[Cornbread]]'))).toBe(
      'leftovers + [[Cornbread]]',
    );
    // A " +" left at the end is the joiner already.
    expect(sundayAfter(add(week('- [ ] Sun dinner: leftovers +'), '[[Cornbread]]'))).toBe(
      'leftovers + [[Cornbread]]',
    );
    expect(sundayAfter(add(week('- [ ] Sun dinner: delivery, Thai'), '[[Rice]]'))).toBe(
      'delivery, Thai + [[Rice]]',
    );
  });

  it('keeps the line as typed: its bullet, box, case, spacing, labels and a CRLF', () => {
    expect(add(week('* [X] sun Dinner:   [[Chili|the red one]]  '), '[[Slaw]]')).toEqual({
      body: week('* [X] sun Dinner:   [[Chili|the red one]] + [[Slaw]]  '),
    });
    const crlf = week('- [ ] Sun dinner: [[Chili]] + [[Cornbread|bread]] (half)', '\r\n');
    expect(add(crlf, '[[Slaw]]')).toEqual({
      body: week('- [ ] Sun dinner: [[Chili]] + [[Cornbread|bread]] (half) + [[Slaw]]', '\r\n'),
    });
    // A plus inside a name is the name's.
    expect(sundayAfter(add(week('- [ ] Sun dinner: [[Rice]]'), '[[Salt + Pepper Shrimp]]'))).toBe(
      '[[Rice]] + [[Salt + Pepper Shrimp]]',
    );
  });

  it('refuses a recipe the slot has, and anything that is not one dish', () => {
    const body = week('- [ ] Sun dinner: [[Chili]] + [[Golden Northern Cornbread|bread]]');
    expect(add(body, '[[golden northern cornbread]] (x2)')).toEqual({ refused: 'already' });
    expect(add(body, '[[Chili]]')).toEqual({ refused: 'already' });
    for (const notOne of [
      '',
      'Cornbread',
      'soup from [[Ma’s]]',
      '[[Slaw]] + [[Rice]]',
      'rice + [[Slaw]]',
    ]) {
      expect(add(body, notOne), notOne).toEqual({ refused: 'not-a-dish' });
    }
  });

  it('adds a slot the plan lacks, at the end, as setSlot does', () => {
    const body = week('- [ ] Sun dinner: [[Chili]]');
    expect(addDish(body, START, 'Sun', 'lunch', '[[Slaw]]')).toEqual({
      body: setSlot(body, START, 'Sun', 'lunch', '[[Slaw]]'),
    });
  });

  it('removes one dish with its joiner, every other part kept as typed', () => {
    const three =
      '- [ ] Sun dinner: [[Chili, Texan-ish]] (x2) + [[Golden Northern Cornbread]] (half recipe) + [[Slaw]]';
    expect(remove(week(three), 'Golden Northern Cornbread')).toEqual({
      body: week('- [ ] Sun dinner: [[Chili, Texan-ish]] (x2) + [[Slaw]]'),
    });
    // The first dish takes the joiner after it.
    expect(sundayAfter(remove(week(three), '[[Chili, Texan-ish]]'))).toBe(
      '[[Golden Northern Cornbread]] (half recipe) + [[Slaw]]',
    );
    expect(sundayAfter(remove(week(three), 'slaw'))).toBe(
      '[[Chili, Texan-ish]] (x2) + [[Golden Northern Cornbread]] (half recipe)',
    );
    // Joiners as typed; the words of a dish's own part go with it.
    const spaced = week('- [ ] Sun dinner: [[A]]  +  [[B]] with rice   + [[C]]');
    expect(sundayAfter(remove(spaced, 'B'))).toBe('[[A]]   + [[C]]');
    expect(sundayAfter(remove(spaced, 'A'))).toBe('[[B]] with rice   + [[C]]');
  });

  it('adds and removes across a doubled or unspaced plus, the joiners as typed', () => {
    expect(sundayAfter(remove(week('- [ ] Sun dinner: [[A]] + + [[B]]'), 'A'))).toBe('[[B]]');
    expect(sundayAfter(remove(week('- [ ] Sun dinner: [[A]] + + [[B]]'), 'B'))).toBe('[[A]]');
    expect(sundayAfter(remove(week('- [ ] Sun dinner: [[A]] +[[B]]'), 'A'))).toBe('[[B]]');
    expect(sundayAfter(remove(week('- [ ] Sun dinner: [[A]] ++ [[B]] + [[C]]'), 'B'))).toBe(
      '[[A]] + [[C]]',
    );
    expect(sundayAfter(remove(week('- [ ] Sun dinner: [[A]] + [[B]] ++ [[C]]'), 'B'))).toBe(
      '[[A]] ++ [[C]]',
    );
    expect(sundayAfter(add(week('- [ ] Sun dinner: [[A]] ++ [[B]]'), '[[B]]'))).toBeUndefined();
    expect(sundayAfter(add(week('- [ ] Sun dinner: leftovers ++'), '[[C]]'))).toBe(
      'leftovers ++ [[C]]',
    );
    // A plus with no space before it is a word's: [[Rice]] is no dish to remove.
    expect(remove(week('- [ ] Sun dinner: [[Dal]]+[[Rice]]'), 'Rice')).toEqual({
      refused: 'missing',
    });
  });

  it('leaves the words when the dishes go, and an empty slot when nothing is left', () => {
    expect(remove(week('- [ ] Sun dinner: leftovers + [[Cornbread]]'), '[[Cornbread]]')).toEqual({
      body: week('- [ ] Sun dinner: leftovers'),
    });
    expect(
      sundayAfter(remove(week('- [ ] Sun dinner: [[Dal]] + rice + [[dal]] (half)'), 'Dal')),
    ).toBe('rice');
    // The last dish: an empty slot, its box and its notes as they were.
    expect(remove(week('- [x] Sun dinner: [[Cornbread]] (half)'), 'Cornbread')).toEqual({
      body: week('- [x] Sun dinner:'),
    });
  });

  it('removes by the link’s name, not its label, keeping labels, a CRLF and a plus in a name', () => {
    const labelled = week(
      '- [ ] Sun dinner: [[Chili|the red one]] + [[Golden Northern Cornbread|cornbread]]',
      '\r\n',
    );
    expect(remove(labelled, 'golden northern cornbread')).toEqual({
      body: week('- [ ] Sun dinner: [[Chili|the red one]]', '\r\n'),
    });
    expect(remove(labelled, '[[Golden Northern Cornbread|anything]]')).toEqual({
      body: week('- [ ] Sun dinner: [[Chili|the red one]]', '\r\n'),
    });
    expect(remove(labelled, 'cornbread')).toEqual({ refused: 'missing' });
    expect(
      sundayAfter(remove(week('- [ ] Sun dinner: [[Salt + Pepper Shrimp]] + [[Rice]]'), 'Rice')),
    ).toBe('[[Salt + Pepper Shrimp]]');
  });

  it('refuses a dish the slot does not have, and a slot the plan lacks', () => {
    const body = week('- [ ] Sun dinner: leftovers from [[Ma’s]] + [[Chili]]');
    // A link inside words is no dish.
    expect(remove(body, 'Ma’s')).toEqual({ refused: 'missing' });
    expect(remove(body, 'Slaw')).toEqual({ refused: 'missing' });
    expect(remove(body, '')).toEqual({ refused: 'missing' });
    expect(removeDish(body, START, 'Sun', 'lunch', 'Chili')).toEqual({ refused: 'no-slot' });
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
