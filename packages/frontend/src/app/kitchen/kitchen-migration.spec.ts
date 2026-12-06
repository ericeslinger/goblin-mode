import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { noPlanCounts } from '@mossgoblin/schema';
import { NotesService } from '../notes/notes.service';
import { ONLINE } from '../platform/platform';
import { FakeIngredients, FakeNotes, noteRecord } from '../testing/fakes';
import { type IngredientRow, IngredientsService } from './ingredients.service';
import {
  KITCHEN_MIGRATION_API,
  KitchenMigration,
  type KitchenMigrationResult,
  type PantryMove,
  dryRunWords,
  planDryWords,
  planRunWords,
  runWords,
} from './kitchen-migration';

const result = (over: Partial<KitchenMigrationResult> = {}): KitchenMigrationResult => ({
  dryRun: true,
  recipes: 3,
  done: 1,
  todo: 2,
  items: { exact: 2, otherName: 1, probably: 1, none: 3, pinned: 0 },
  created: 2,
  refused: { count: 0, ids: [] },
  left: 0,
  ...over,
});

async function render(
  opts: { online?: boolean; refused?: string[]; pantry?: PantryMove; moved?: boolean } = {},
) {
  let online = opts.online ?? true;
  const refused = { count: opts.refused?.length ?? 0, ids: opts.refused ?? [] };
  const api = {
    count: vi.fn(async () => result({ refused, ...(opts.pantry ? { pantry: opts.pantry } : {}) })),
    run: vi.fn(async () =>
      result({
        dryRun: false,
        runId: 'run1',
        refused,
        ...(opts.pantry ? { pantry: { ...opts.pantry, state: 'now' as const } } : {}),
      }),
    ),
  };
  const notes = new FakeNotes();
  notes.signIn([{ ...noteRecord('r9', 'Stew'), kind: 'recipe' }]);
  const ingredients = new FakeIngredients();
  ingredients.pantryMoved.set(opts.moved ?? false);
  ingredients.list.set([
    { id: 'i-rice', names: ['rice'], stock: 'have', amount: 'a bag', section: 'Dry goods' },
    { id: 'i-salt', names: ['salt'], stock: 'always' },
    { id: 'i-limes', names: ['limes'], stock: 'out' },
  ] as IngredientRow[]);
  await TestBed.configureTestingModule({
    imports: [KitchenMigration],
    providers: [
      provideRouter([]),
      { provide: KITCHEN_MIGRATION_API, useValue: api },
      { provide: ONLINE, useValue: () => online },
      { provide: NotesService, useValue: notes },
      { provide: IngredientsService, useValue: ingredients },
    ],
  }).compileComponents();
  const fixture = TestBed.createComponent(KitchenMigration);
  await fixture.whenStable();
  const el = fixture.nativeElement as HTMLElement;
  const button = (name: string) =>
    [...el.querySelectorAll('button')].find((b) => b.textContent!.trim() === name);
  const status = () => el.querySelector('[role="status"]')?.textContent?.replace(/\s+/g, ' ');
  return {
    el,
    api,
    notes,
    button,
    status,
    goOffline: () => (online = false),
    async click(name: string) {
      button(name)!.click();
      await fixture.whenStable();
    },
  };
}

describe('KitchenMigration', () => {
  it('counts first, in plain words, and moves only once confirmed', async () => {
    const r = await render();
    await r.click('Move Kitchen to its new data');
    expect(r.api.count).toHaveBeenCalledTimes(1);
    expect(r.api.run).not.toHaveBeenCalled();
    expect(r.status()).toContain('2 recipes to move, and 1 recipe moved already.');
    expect(r.status()).toContain(
      "Moving would tie 6 ingredient lines to Kitchen's ingredients, adding 2 new ingredients.",
    );
    expect(r.status()).toContain('1 line Kitchen is only probably sure of');
    expect(r.button('Move it')!.getAttribute('aria-describedby')).toBe('kitchen-migration-said');
    expect(r.el.querySelector('a[href="/kitchen/ingredients"]')).toBeNull();

    await r.click('Move it');
    expect(r.api.run).toHaveBeenCalledTimes(1);
    expect(r.status()).toContain('Moved 2 recipes: 6 lines tied, 2 ingredients added.');
    expect(r.status()).toContain('1 line left to check');
    expect(r.el.querySelector('a[href="/kitchen/ingredients"]')!.textContent).toBe('Ingredients');
    // Safe to press again: it counts afresh.
    expect(r.button('Move Kitchen to its new data')).toBeDefined();
  });

  it('lets the count go without moving', async () => {
    const r = await render();
    await r.click('Move Kitchen to its new data');
    await r.click('Not now');
    expect(r.api.run).not.toHaveBeenCalled();
    expect(r.status()!.trim()).toBe('');
    expect(document.activeElement).toBe(r.button('Move Kitchen to its new data'));
  });

  // Review of #397 (2026-12-06): announced, and focus never lost.
  it('has its status region from the start, and moves focus to the button in place', async () => {
    const r = await render();
    expect(r.el.querySelector('[role="status"]')).not.toBeNull();
    expect(r.status()!.trim()).toBe('');
    r.button('Move Kitchen to its new data')!.focus();
    await r.click('Move Kitchen to its new data');
    expect(document.activeElement).toBe(r.button('Move it'));
    await r.click('Move it');
    expect(document.activeElement).toBe(r.button('Move Kitchen to its new data'));
  });

  it('keeps a pressed button focusable while it waits, and ignores another press', async () => {
    let answer!: (v: KitchenMigrationResult) => void;
    const r = await render();
    r.api.count.mockReturnValueOnce(new Promise((res) => (answer = res)));
    await r.click('Move Kitchen to its new data');
    const start = r.button('Move Kitchen to its new data')!;
    expect(start.disabled).toBe(false);
    expect(start.getAttribute('aria-disabled')).toBe('true');
    await r.click('Move Kitchen to its new data');
    expect(r.api.count).toHaveBeenCalledTimes(1);
    answer(result());
  });

  it('says it needs the network offline, and calls nothing', async () => {
    const r = await render({ online: false });
    await r.click('Move Kitchen to its new data');
    expect(r.api.count).not.toHaveBeenCalled();
    expect(r.status()).toContain('Moving Kitchen needs the network');
  });

  it('links each recipe it could not read, by its title', async () => {
    const r = await render({ refused: ['r9', 'gone'] });
    await r.click('Move Kitchen to its new data');
    const links = [...r.el.querySelectorAll('ul a')].map((a) => [
      a.textContent,
      a.getAttribute('href'),
    ]);
    expect(links).toEqual([
      ['Stew', '/n/r9'],
      ['Untitled recipe', '/n/gone'],
    ]);
    expect(r.status()).toContain('2 recipes could not be read here');
  });

  it('says why when the server refuses', async () => {
    const r = await render();
    r.api.count.mockRejectedValueOnce(new Error('your data key is not available here yet'));
    await r.click('Move Kitchen to its new data');
    expect(r.status()).toContain('Could not move Kitchen: your data key is not available here yet');
    expect(r.button('Move Kitchen to its new data')!.disabled).toBe(false);
  });
});

describe('the words', () => {
  it('says when every recipe is moved, and when a run stopped for time', () => {
    expect(dryRunWords(result({ recipes: 4, done: 4, todo: 0 }))[0]).toBe(
      'All 4 recipes are moved already.',
    );
    expect(dryRunWords(result({ recipes: 0, done: 0, todo: 0 }))).toEqual([
      'There are no recipes to move.',
    ]);
    const stopped = runWords(result({ left: 5, items: { ...result().items, probably: 0 } }));
    expect(stopped).toContain('No lines left to check.');
    expect(stopped).toContain(
      'Stopped for time with 5 recipes to go: press Move Kitchen to its new data again to go on.',
    );
    expect(runWords(result({ todo: 0 }))[0]).toBe('Nothing needed moving.');
  });
});

// The pantry's part (#392 stage 3, 2026-12-06).
describe('KitchenMigration, the pantry', () => {
  const counts = {
    items: 5,
    matched: 2,
    created: 2,
    near: 1,
    left: 1,
    notItems: { headings: 1, checkboxes: 2, other: 0 },
  };

  it('counts the pantry beside the recipes, and moves it with them', async () => {
    const r = await render({ pantry: { state: 'todo', note: true, counts } });
    await r.click('Move Kitchen to its new data');
    expect(r.status()).toContain(
      'On hand: 5 items to move, 2 into ingredients Kitchen has, adding 2 new ingredients (1 only near another’s name).',
    );
    expect(r.status()).toContain('1 item would stay in the note');
    expect(r.status()).toContain(
      'Lines that are not items stay in the note: 1 empty heading, 2 checkbox lines.',
    );
    expect(r.status()).toContain('its text does not change');
    await r.click('Move it');
    expect(r.status()).toContain(
      'Moved On hand: 4 items, 2 ingredients added; the note is archived.',
    );
  });

  it('offers the move when only the pantry is left to move', async () => {
    const r = await render({ pantry: { state: 'todo', note: true, counts } });
    r.api.count.mockResolvedValueOnce(
      result({ recipes: 2, done: 2, todo: 0, pantry: { state: 'todo', note: true, counts } }),
    );
    await r.click('Move Kitchen to its new data');
    expect(r.button('Move it')).toBeDefined();
  });

  it('writes On hand out as a note, by section, once moved', async () => {
    const hidden = await render();
    expect(hidden.button('Write On hand out as a note')).toBeUndefined();
    TestBed.resetTestingModule();
    const r = await render({ moved: true });
    await r.click('Write On hand out as a note');
    const [id, body, fields] = r.notes.create.mock.calls.at(-1)!;
    expect(body).toBe('## Dry goods\n\n- rice: a bag\n\n## Other\n\n- salt: always\n');
    expect(fields).toEqual({ title: 'On hand', titleSource: 'user' });
    expect(r.el.querySelector(`a[href="/n/${id}"]`)!.textContent).toBe('Open it');
  });

  it('says plainly when the pantry is moved already, or waits for the recipes', () => {
    const none = { ...counts, items: 0 };
    expect(
      dryRunWords(result({ pantry: { state: 'moved', note: false, counts: none } })),
    ).toContain('On hand is moved already.');
    expect(runWords(result({ pantry: { state: 'waiting', note: true, counts: none } }))).toContain(
      'On hand moves once every recipe has: press Move Kitchen to its new data again.',
    );
    expect(dryRunWords(result({ pantry: { state: 'todo', note: false, counts: none } }))).toContain(
      'There is no On hand note: moving would keep On hand on Kitchen’s ingredients.',
    );
  });

  // Review of #398 (2026-12-06): the dry run says what the run would.
  it('names an unreadable ingredient, lines too long, and other pantry notes', () => {
    const none = { ...counts, items: 0 };
    const unread = 'ingredient i-0000000000000000000001 does not read here';
    expect(
      dryRunWords(
        result({ pantry: { state: 'refused', note: true, counts: none, refused: unread } }),
      ),
    ).toContain(
      'An ingredient (i-0000000000000000000001) does not read here, so On hand would be left as it is.',
    );
    expect(
      dryRunWords(
        result({
          pantry: { state: 'refused', note: true, counts: none, refused: 'pantry will not open' },
        }),
      ),
    ).toContain('Your On hand note could not be read here and would be left as it is.');
    const words = dryRunWords(
      result({
        pantry: { state: 'todo', note: true, counts: { ...counts, long: 1, otherNotes: 2 } },
      }),
    );
    expect(words).toContain(
      '1 item would stay in the note: a name two ingredients share, one Kitchen cannot tell ' +
        'apart, or a line too long for an ingredient (1).',
    );
    expect(words).toContain('2 other pantry notes are not On hand and stay as they are.');
  });

  it('says Write On hand out makes a note to keep, not a way back', async () => {
    const r = await render({ moved: true });
    expect(r.el.textContent?.replace(/\s+/g, ' ')).toContain(
      'Writes what is on hand now, by section, into a new note to keep. It does not move On ' +
        'hand back: Kitchen keeps it on the ingredients.',
    );
  });
});

// The list's part (#392 stage 4a, 2026-12-06): after On hand, counts only.
describe('KitchenMigration, the list', () => {
  const counts = { lines: 6, bought: 2, own: 1, planned: 2, left: 1 };

  it('says what the list note would keep, and what the run kept', () => {
    const dry = dryRunWords(result({ list: { state: 'todo', note: true, counts } }));
    expect(dry).toContain(
      'Then the grocery list is worked out from the plan each time, on Shopping.',
    );
    expect(dry).toContain(
      'From the grocery list note: 2 items ticked would stay bought, 1 item of yours would ' +
        'carry over. 1 line would be left in the note.',
    );
    expect(dry).toContain('The list note stays as it is; its text does not change.');
    expect(runWords(result({ list: { state: 'now', note: true, counts } }))).toContain(
      'The grocery list is worked out from the plan from now on, on Shopping. Kept 2 items ' +
        'bought and 1 item of yours.',
    );
  });

  // Review of #399 (2026-12-06): the ★ staples are counted, sure and not.
  it('counts the staples, those going on every week and those it cannot tell', () => {
    const c = { ...counts, staples: 2, staplesUnsure: 1 };
    expect(dryRunWords(result({ list: { state: 'todo', note: true, counts: c } }))).toContain(
      'From the grocery list note: 2 items ticked would stay bought, 1 item of yours would ' +
        "carry over. 2 staples (★) would go on every week's list; 1 staple Kitchen cannot " +
        "tell would stay on this week's list as an item of yours, not every week yet. 1 line " +
        'would be left in the note.',
    );
    expect(runWords(result({ list: { state: 'now', note: true, counts: c } }))).toContain(
      'The grocery list is worked out from the plan from now on, on Shopping. Kept 2 items ' +
        "bought and 1 item of yours. 2 staples (★) went on every week's list; 1 staple " +
        "Kitchen cannot tell stayed on this week's list as an item of yours, not every week yet.",
    );
  });

  it('says nothing while On hand waits, and plainly when moved or refused', () => {
    const none = { lines: 0, bought: 0, own: 0, planned: 0, left: 0 };
    const waiting = dryRunWords(result({ list: { state: 'waiting', note: false, counts: none } }));
    expect(waiting.join(' ')).not.toContain('grocery list');
    expect(dryRunWords(result({ list: { state: 'moved', note: false, counts: none } }))).toContain(
      'The grocery list is worked out from the plan already.',
    );
    expect(
      runWords(
        result({ list: { state: 'refused', note: true, counts: none, refused: 'list note' } }),
      ),
    ).toContain('Your grocery list note could not be read here and was left as it was.');
    expect(runWords(result({ list: { state: 'now', note: false, counts: none } }))).toContain(
      'The grocery list is worked out from the plan from now on, on Shopping.',
    );
  });
});

// The plan's part (#392 stage 4b, 2026-12-06): counts in words, never a
// recipe or a slot's words.
describe('KitchenMigration, the plan', () => {
  const counts = {
    ...noPlanCounts(),
    weeks: 1,
    slots: 4,
    dishes: 3,
    words: 1,
    notes: 1,
    notesLong: 1,
    earlier: 2,
    made: 5,
  };

  it('says what the move would carry, and that the notes stay', () => {
    expect(planDryWords({ state: 'todo', counts })).toEqual([
      'Then the meal plan is kept on Kitchen’s weeks, not in a note a week.',
      '1 week from last week on would move whole, 4 meals planned; 2 earlier weeks would ' +
        'keep what was made, 5 dishes, for Made lately. 1 link to no recipe would stay as ' +
        'words. Not carried as written: 1 note under a meal too long to carry, left in the ' +
        'old note.',
      'The plan notes stay as they are, to read; their text does not change.',
    ]);
    expect(planDryWords({ state: 'waiting', counts })).toEqual([]);
    expect(planDryWords({ state: 'moved', counts })).toEqual([
      'The meal plan is on Kitchen’s weeks already.',
    ]);
  });

  // Review of #400 (2026-12-06): each kind said apart, and lines not carried.
  it('says each kind of thing left apart, naming nothing', () => {
    const more = { ...counts, notesLong: 0, wordsCut: 1, ratios: 2, notesPast: 1, lines: 3 };
    expect(planDryWords({ state: 'todo', counts: more })[1]).toContain(
      'Not carried as written: the words of 1 meal, longer than a meal holds, carried cut ' +
        'short, whole in the old note; 2 recipes at more than x100, carried as words; 1 note ' +
        'past a meal’s third, left in the old note; and 3 other lines, neither a meal nor a ' +
        'note under one, left in the old notes.',
    );
  });

  it('says what the run did, and a refusal plainly', () => {
    expect(planRunWords({ state: 'now', counts })).toEqual([
      'The meal plan is kept on Kitchen’s weeks from now on. Moved 1 week whole and what ' +
        'was made in 2 earlier weeks; the old notes are kept, read only. Not carried as ' +
        'written: 1 note under a meal too long to carry, left in the old note.',
    ]);
    expect(planRunWords({ state: 'refused', counts, refused: 'meals-x will not open' })).toEqual([
      'A meal plan note could not be read here, so the plan was left as it was.',
    ]);
  });
});
