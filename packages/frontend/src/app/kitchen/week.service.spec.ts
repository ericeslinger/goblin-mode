import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import type { User } from 'firebase/auth';
import { AuthService } from '../auth.service';
import { ModulesService } from '../modules/modules.service';
import { NoteKeyService } from '../notes/note-key.service';
import { NotesService, type NoteRecord } from '../notes/notes.service';
import { NOW, STORAGE } from '../platform/platform';
import { FakeDb, provideFakeDb } from '../testing/fake-db';
import { FakeIngredients, FakeModules, FakeNotes, noteRecord } from '../testing/fakes';
import { TEST_NOTE_KEY } from '../testing/sealed';
import { GroceryService } from './grocery.service';
import { IngredientsService } from './ingredients.service';
import { ShoppingService } from './shopping.service';
import { WeekService } from './week.service';

// The week as a record (#392 stage 4b, 2026-12-06): once the plan has
// moved, every change is one slot's merge into the week's record through
// the cache, dishes by recipe id; made history is the weeks' made slots,
// under each recipe's title now.

const W = '2026-10-19';
const SHAKSHUKA = '## Ingredients\n\n- 2 onions\n- 6 eggs\n\n## Method\n\n1. Cook.\n';

function memoryStorage(): Storage {
  const m = new Map<string, string>();
  return {
    get length() {
      return m.size;
    },
    clear: () => m.clear(),
    getItem: (k) => m.get(k) ?? null,
    key: (i) => [...m.keys()][i] ?? null,
    removeItem: (k) => void m.delete(k),
    setItem: (k, v) => void m.set(k, String(v)),
  };
}

function setup(
  mark: 'moved' | 'unknown' = 'moved',
  seed: Record<string, Record<string, unknown>> = {},
  dbOpts: ConstructorParameters<typeof FakeDb>[0] = {},
) {
  const db = new FakeDb(dbOpts);
  for (const [path, data] of Object.entries(seed)) db.server.set(path, data);
  const notes = new FakeNotes();
  const recipe = (id: string, title: string): NoteRecord => ({
    ...noteRecord(id, SHAKSHUKA),
    kind: 'recipe',
    title,
  });
  notes.signIn([recipe('r1', 'Shakshuka'), recipe('r2', 'Cornbread')]);
  const modules = new FakeModules();
  modules.set('kitchen', true);
  const ingredients = new FakeIngredients();
  ingredients.listMoved.set(true);
  ingredients.planMoved.set(mark === 'moved' ? true : undefined);
  const grocery = { made: vi.fn(() => ({ done: ['eggs'] })), boughtItems: vi.fn() };
  TestBed.configureTestingModule({
    providers: [
      ...provideFakeDb(db),
      {
        provide: NoteKeyService,
        useValue: { key: signal(TEST_NOTE_KEY), unconfigured: signal(false) },
      },
      { provide: AuthService, useValue: { user: signal({ uid: 'u1' } as User) } },
      { provide: STORAGE, useValue: memoryStorage() },
      { provide: NotesService, useValue: notes },
      { provide: ModulesService, useValue: modules },
      { provide: IngredientsService, useValue: ingredients },
      { provide: GroceryService, useValue: grocery },
      { provide: NOW, useValue: () => new Date(2026, 9, 21, 12).getTime() },
    ],
  });
  const weeks = TestBed.inject(WeekService);
  TestBed.tick();
  return { db, notes, ingredients, grocery, weeks };
}

const settle = async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve();
  TestBed.tick();
};

const stored = (db: FakeDb) =>
  db.server.get(`users/u1/kitchenWeeks/${W}`) as
    { slots?: Record<string, Record<string, unknown>>; start?: string } | undefined;

const slot = (weeks: WeekService, key: string) => weeks.slotsOf(W).find((s) => s.key === key)!;

describe('WeekService (#392 stage 4b)', () => {
  it('reads nothing and writes nothing until the plan has moved', async () => {
    const { db, weeks } = setup('unknown');
    await settle();
    expect(db.listenDocs).not.toHaveBeenCalled();
    expect(weeks.heard()).toBe(false);
    const mon = weeks.slotsOf(W)[0];
    expect(weeks.set(W, mon, { dishes: [{ recipe: 'r1' }], kind: 'recipe' })).toBe(
      'One moment: your week is still opening.',
    );
    expect(stored(db)).toBeUndefined();
  });

  it('draws the week’s dinners empty, then plans one by its recipe’s id', async () => {
    const { db, weeks } = setup();
    await settle();
    expect(weeks.heard()).toBe(true);
    expect(weeks.slotsOf(W).map((s) => s.key)).toEqual([
      'Mon-dinner',
      'Tue-dinner',
      'Wed-dinner',
      'Thu-dinner',
      'Fri-dinner',
      'Sat-dinner',
      'Sun-dinner',
    ]);
    expect(
      weeks.set(W, slot(weeks, 'Mon-dinner'), { dishes: [{ recipe: 'r1' }], kind: 'recipe' }),
    ).toBeUndefined();
    await settle();
    expect(stored(db)).toMatchObject({
      start: W,
      slots: { 'Mon-dinner': { dishes: [{ recipe: 'r1' }], kind: 'recipe' } },
    });
    expect(weeks.text(slot(weeks, 'Mon-dinner'))).toBe('[[Shakshuka]]');
  });

  it('adds a side, refuses one there, takes it out, and keeps his words sealed', async () => {
    const { db, weeks } = setup();
    await settle();
    weeks.set(W, slot(weeks, 'Mon-dinner'), { dishes: [{ recipe: 'r1' }], kind: 'recipe' });
    await settle();
    expect(weeks.add(W, slot(weeks, 'Mon-dinner'), { recipe: 'r2', ratio: 0.5 })).toBeUndefined();
    await settle();
    expect(weeks.add(W, slot(weeks, 'Mon-dinner'), { recipe: 'r2' })).toBe(
      'That recipe is in this meal already.',
    );
    expect(weeks.text(slot(weeks, 'Mon-dinner'))).toBe(
      '[[Shakshuka]] + [[Cornbread]] (half recipe)',
    );
    weeks.remove(W, slot(weeks, 'Mon-dinner'), 'r1');
    await settle();
    expect(slot(weeks, 'Mon-dinner').dishes).toEqual([{ recipe: 'r2', ratio: 0.5 }]);
    weeks.set(W, slot(weeks, 'Tue-dinner'), { dishes: [], words: 'leftovers', kind: 'other' });
    await settle();
    expect(slot(weeks, 'Tue-dinner').words).toBe('leftovers');
    expect(JSON.stringify(stored(db))).not.toContain('leftovers');
  });

  it('ticks a slot made, using up what it used, and notes how it went', async () => {
    const { db, grocery, weeks } = setup();
    await settle();
    weeks.set(W, slot(weeks, 'Mon-dinner'), { dishes: [{ recipe: 'r1' }], kind: 'recipe' });
    await settle();
    const made = weeks.setMade(W, slot(weeks, 'Mon-dinner'), true);
    expect(made).toEqual({ refused: undefined, used: { done: ['eggs'] } });
    expect(grocery.made).toHaveBeenCalledWith(
      expect.objectContaining({ day: 'Mon', dishes: [{ recipe: 'Shakshuka' }] }),
      ['r1'],
    );
    await settle();
    expect(slot(weeks, 'Mon-dinner').made).toBe(true);
    expect(weeks.note(W, slot(weeks, 'Mon-dinner'), 'the eggs were perfect')).toBeUndefined();
    await settle();
    expect(slot(weeks, 'Mon-dinner').notes).toEqual(['the eggs were perfect']);
    expect(JSON.stringify(stored(db))).not.toContain('perfect');
    // Unticked: the field goes, nothing comes back on hand.
    weeks.setMade(W, slot(weeks, 'Mon-dinner'), false);
    await settle();
    expect(stored(db)!.slots!['Mon-dinner']).not.toHaveProperty('made');
    expect(grocery.made).toHaveBeenCalledTimes(1);
  });

  // Review of #400 (2026-12-06): matched by id, never by title.
  it('keeps made history by recipe id: a rename keeps it, a namesake gets none', async () => {
    const { grocery, weeks } = setup();
    await settle();
    weeks.set(W, slot(weeks, 'Wed-dinner'), { dishes: [{ recipe: 'r1' }], kind: 'recipe' });
    await settle();
    weeks.setMade(W, slot(weeks, 'Wed-dinner'), true);
    await settle();
    // What it used comes off by id too.
    expect(grocery.made).toHaveBeenCalledWith(expect.anything(), ['r1']);
    const made = weeks.made();
    expect(made({ id: 'r1', title: 'Shakshuka' })).toEqual(['2026-10-21']);
    expect(made({ id: 'r1', title: 'Eggs in purgatory' })).toEqual(['2026-10-21']);
    expect(made({ id: 'r9', title: 'Shakshuka' })).toBeUndefined();
  });

  it('adds a breakfast or a made-ahead slot to one day, shown once added', async () => {
    const { db, weeks } = setup();
    await settle();
    expect(weeks.addMeal(W, { day: 'Sun', meal: 'prep', date: '2026-10-25' })).toBeUndefined();
    await settle();
    expect(weeks.slotsOf(W).map((s) => s.key)).toContain('Sun-prep');
    expect(weeks.slotsOf(W).filter((s) => s.meal === 'prep')).toHaveLength(1);
    // Shown, planning nothing: no dishes written over another device's.
    expect(stored(db)!.slots!['Sun-prep']).toEqual({ shown: true });
  });

  // Review of #400 (2026-12-06): a slot read as empty never gets `dishes: []`.
  it('writes no dishes for a slot read as empty: a note, made, or words alone', async () => {
    const { db, weeks } = setup();
    await settle();
    weeks.note(W, slot(weeks, 'Thu-dinner'), 'quiet night');
    weeks.set(W, slot(weeks, 'Fri-dinner'), { dishes: [], words: 'pizza', kind: 'other' });
    weeks.set(W, slot(weeks, 'Sat-dinner'), { dishes: [] });
    await settle();
    const slots = stored(db)!.slots!;
    expect(slots['Thu-dinner']).not.toHaveProperty('dishes');
    expect(slots['Fri-dinner']).not.toHaveProperty('dishes');
    expect(slots).not.toHaveProperty('Sat-dinner');
    expect(weeks.note(W, slot(weeks, 'Thu-dinner'), 'x'.repeat(201))).toBe(
      'That is too long for a note: 200 characters at most.',
    );
  });

  it('reads from last week on live, an older week while open, and all once for history', async () => {
    const OLD = '2026-09-28';
    const old = {
      v: 1,
      start: OLD,
      slots: { 'Tue-dinner': { dishes: [{ recipe: 'r2' }], made: true } },
      updatedAt: { seconds: 1, nanoseconds: 0 },
    };
    const { db, weeks } = setup('moved', { [`users/u1/kitchenWeeks/${OLD}`]: old });
    await settle();
    expect(db.listenDocs).toHaveBeenCalledWith(
      'users/u1/kitchenWeeks',
      { where: [['start', '>=', '2026-10-12']] },
      expect.anything(),
      expect.any(Function),
      expect.any(Function),
    );
    expect(weeks.records().has(OLD)).toBe(false);
    // Made history reads every week once, through the cache.
    expect(weeks.madeById().size).toBe(0);
    await settle();
    expect(db.getDocs).toHaveBeenCalledTimes(1);
    expect(weeks.made()({ id: 'r2', title: 'Cornbread' })).toEqual(['2026-09-29']);
    weeks.made();
    expect(db.getDocs).toHaveBeenCalledTimes(1);
    // Previous week, and the one before: live while shown.
    const close = weeks.open(OLD);
    await settle();
    expect(slot(weeks, 'Mon-dinner')).toBeDefined();
    expect(weeks.slotsOf(OLD).find((s) => s.key === 'Tue-dinner')!.made).toBe(true);
    close();
    TestBed.tick();
    expect(weeks.records().has(OLD)).toBe(false);
  });

  // Review of #400 (2026-12-06): an older week opened takes no change
  // until it has answered itself, so an Add never replaces dishes unread.
  it('takes no change to an older week until it has answered, then adds after its dishes', async () => {
    const OLD = '2026-09-28';
    const old = {
      v: 1,
      start: OLD,
      slots: { 'Tue-dinner': { dishes: [{ recipe: 'r1' }], kind: 'recipe' } },
      updatedAt: { seconds: 1, nanoseconds: 0 },
    };
    const { db, weeks } = setup('moved', { [`users/u1/kitchenWeeks/${OLD}`]: old }, { held: true });
    db.serve('users/u1/kitchenWeeks');
    await settle();
    expect(weeks.heardWeek(W)).toBe(true);
    const close = weeks.open(OLD);
    await settle();
    expect(weeks.heardWeek(OLD)).toBe(false);
    const tue = weeks.slotsOf(OLD).find((s) => s.key === 'Tue-dinner')!;
    expect(tue.dishes).toEqual([]);
    expect(weeks.add(OLD, tue, { recipe: 'r2' })).toBe('One moment: your week is still opening.');
    expect(db.writes).toHaveLength(0);
    db.serve(`users/u1/kitchenWeeks/${OLD}`);
    await settle();
    expect(weeks.heardWeek(OLD)).toBe(true);
    const read = weeks.slotsOf(OLD).find((s) => s.key === 'Tue-dinner')!;
    expect(weeks.add(OLD, read, { recipe: 'r2' })).toBeUndefined();
    await settle();
    const slots = (db.server.get(`users/u1/kitchenWeeks/${OLD}`) as typeof old).slots;
    expect(slots['Tue-dinner'].dishes).toEqual([{ recipe: 'r1' }, { recipe: 'r2' }]);
    close();
    TestBed.tick();
    // Let go, it is not read: no change until opened again.
    expect(weeks.heardWeek(OLD)).toBe(false);
  });

  it('feeds the computed list from the week’s record, by recipe id', async () => {
    const { weeks } = setup();
    await settle();
    weeks.set(W, slot(weeks, 'Mon-dinner'), { dishes: [{ recipe: 'r1' }], kind: 'recipe' });
    await settle();
    const shopping = TestBed.inject(ShoppingService);
    TestBed.tick();
    await settle();
    expect(shopping.dishes().map((d) => [d.recipe.id, d.label])).toEqual([
      ['r1', 'Shakshuka (Mon)'],
    ]);
  });
});
