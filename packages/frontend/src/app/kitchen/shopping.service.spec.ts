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
import { type IngredientRow, IngredientsService } from './ingredients.service';
import { ShoppingService } from './shopping.service';

// The computed grocery list (#392 stage 4a, 2026-12-06): worked out from
// the week's dishes and the ingredients each time; only Eric's acts on
// it are stored, merged into the week's record through the cache.

const W = '2026-10-19';
const SHAKSHUKA =
  '## Ingredients\n\n- 2 onions\n- 6 eggs\n- 1 tbsp cumin\n\n## Method\n\n1. Cook.\n';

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

const row = (i: Partial<IngredientRow> & { id: string; names: string[] }) =>
  ({ held: false, ...i }) as IngredientRow;

function setup(stock: IngredientRow[] = []) {
  const db = new FakeDb();
  const notes = new FakeNotes();
  const plan: NoteRecord = {
    ...noteRecord('meals-2026-10-19', '- [ ] Mon dinner: [[Shakshuka]]\n'),
    kind: 'mealplan',
    periodStart: W,
  };
  const recipe: NoteRecord = { ...noteRecord('r1', SHAKSHUKA), kind: 'recipe', title: 'Shakshuka' };
  notes.signIn([plan, recipe]);
  const modules = new FakeModules();
  modules.set('kitchen', true);
  const ingredients = new FakeIngredients();
  ingredients.listMoved.set(true);
  ingredients.list.set(stock);
  const grocery = { boughtItems: vi.fn(() => ({ done: ['onions'] })) };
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
      // Wednesday, Oct 21: the week of Oct 19.
      { provide: NOW, useValue: () => new Date(2026, 9, 21, 12).getTime() },
    ],
  });
  const shopping = TestBed.inject(ShoppingService);
  TestBed.tick();
  return { db, notes, ingredients, grocery, shopping };
}

const settle = async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve();
  TestBed.tick();
};

const STOCK = [
  row({ id: 'i-onions', names: ['onions'], section: 'Produce' }),
  row({ id: 'i-eggs', names: ['eggs'], section: 'Dairy', stock: 'have' }),
  row({ id: 'i-cumin', names: ['cumin'], section: 'Spices', stock: 'always' }),
];

const week = (db: FakeDb) =>
  db.server.get(`users/u1/kitchenWeeks/${W}`) as
    { list?: Record<string, Record<string, unknown>>; start?: string } | undefined;

describe('ShoppingService (#392 stage 4a)', () => {
  it('reads nothing until the list has moved', () => {
    const db = new FakeDb();
    TestBed.configureTestingModule({
      providers: [
        ...provideFakeDb(db),
        {
          provide: NoteKeyService,
          useValue: { key: signal(TEST_NOTE_KEY), unconfigured: signal(false) },
        },
        { provide: AuthService, useValue: { user: signal({ uid: 'u1' } as User) } },
        { provide: STORAGE, useValue: memoryStorage() },
        { provide: NotesService, useValue: new FakeNotes() },
        { provide: ModulesService, useValue: new FakeModules() },
        { provide: IngredientsService, useValue: new FakeIngredients() },
        { provide: GroceryService, useValue: {} },
      ],
    });
    const shopping = TestBed.inject(ShoppingService);
    TestBed.tick();
    expect(shopping.list()).toBeUndefined();
    expect(db.listenDocs).not.toHaveBeenCalled();
  });

  it('works the week’s list out from the plan: on the list, on hand, and never', async () => {
    const { shopping } = setup(STOCK);
    await settle();
    const list = shopping.list()!;
    expect(list.sections.map((s) => s.name)).toEqual(['Produce']);
    expect(list.rows.map((r) => [r.words, r.dishes])).toEqual([['2 onions', ['Shakshuka (Mon)']]]);
    // Eggs are had: Check you have enough, with the week's total. Cumin is always.
    expect(list.enough.map((r) => r.words)).toEqual(['6 eggs']);
    expect(shopping.toBuy()).toBe(1);
  });

  it('ticks a row bought for the dishes that want it, and unticks it', async () => {
    const { db, shopping } = setup(STOCK);
    await settle();
    expect(shopping.tick(shopping.list()!.rows[0], true)).toBeUndefined();
    await settle();
    expect(week(db)?.start).toBe(W);
    expect(week(db)?.list?.['i-onions']).toMatchObject({
      state: 'bought',
      for: [expect.any(String)],
    });
    expect(shopping.list()!.rows[0].state).toBe('bought');
    expect(shopping.toBuy()).toBe(0);
    shopping.tick(shopping.list()!.rows[0], false);
    await settle();
    expect(week(db)?.list?.['i-onions']).toBeUndefined();
    expect(shopping.list()!.rows[0].state).toBe('open');
  });

  it('skips a row, dropping what bought said, and puts an on-hand one on the list', async () => {
    const { db, shopping } = setup(STOCK);
    await settle();
    shopping.tick(shopping.list()!.rows[0], true);
    await settle();
    shopping.skip(shopping.list()!.rows[0], true);
    await settle();
    expect(week(db)?.list?.['i-onions']).toEqual({ state: 'skipped', at: expect.anything() });
    shopping.want(shopping.list()!.enough[0]);
    await settle();
    expect(shopping.list()!.enough).toEqual([]);
    expect(shopping.list()!.rows.map((r) => r.words)).toContain('6 eggs');
  });

  it('adds his own item sealed, under its section, and refuses an empty one', async () => {
    const { db, shopping } = setup(STOCK);
    await settle();
    expect(shopping.addOwn('  ')).toBe('Say what to add.');
    expect(shopping.addOwn('birthday candles', 'Party')).toBeUndefined();
    await settle();
    expect(JSON.stringify(week(db))).not.toContain('birthday');
    expect(JSON.stringify(week(db))).not.toContain('Party');
    const own = shopping.list()!.sections.find((s) => s.name === 'Party')!.rows[0];
    expect(own).toMatchObject({ words: 'birthday candles', kind: 'own', state: 'open' });
  });

  it('Done shopping puts what was bought on hand, clears it, and Undo brings it back', async () => {
    const { db, grocery, shopping } = setup(STOCK);
    await settle();
    shopping.addOwn('candles');
    await settle();
    for (const r of shopping.list()!.rows) shopping.tick(r, true);
    await settle();
    const done = shopping.done();
    expect('cleared' in done && Object.keys(done.cleared).sort()).toEqual(
      expect.arrayContaining(['i-onions']),
    );
    expect(grocery.boughtItems).toHaveBeenCalledWith([
      { text: 'onions', section: 'Produce' },
      { text: 'candles', section: '' },
    ]);
    await settle();
    expect(Object.keys(week(db)?.list ?? {})).toEqual([]);
    expect(shopping.list()!.rows.every((r) => r.state === 'open')).toBe(true);
    if (!('cleared' in done)) throw new Error('not done');
    shopping.undo(done.cleared);
    await settle();
    expect(shopping.list()!.rows.map((r) => [r.words, r.state])).toEqual([
      ['2 onions', 'bought'],
      ['candles', 'bought'],
    ]);
    expect(shopping.done()).toMatchObject({ cleared: expect.any(Object) });
  });

  it('says so when nothing is ticked', async () => {
    const { shopping } = setup(STOCK);
    await settle();
    expect(shopping.done()).toEqual({ refused: 'Nothing is ticked yet.' });
  });

  it('moves a section in Eric’s order, kept sealed in Kitchen’s settings', async () => {
    const { db, shopping } = setup([
      ...STOCK,
      row({ id: 'i-bread', names: ['bread'], section: 'Bakery', weekly: true }),
    ]);
    await settle();
    expect(shopping.list()!.sections.map((s) => s.name)).toEqual(['Bakery', 'Produce']);
    expect(shopping.moveSection('Produce', -1, ['Bakery', 'Produce'])).toBeUndefined();
    await settle();
    expect(shopping.list()!.sections.map((s) => s.name)).toEqual(['Produce', 'Bakery']);
    const stored = db.server.get('users/u1/kitchenSettings/kitchen');
    expect(stored).toBeDefined();
    expect(JSON.stringify(stored)).not.toContain('Bakery');
  });

  // Review of #399 (2026-12-06).
  it('records what a tick covered, and drops it on untick', async () => {
    const { db, shopping } = setup(STOCK);
    await settle();
    shopping.tick(shopping.list()!.rows[0], true);
    await settle();
    expect(week(db)?.list?.['i-onions']).toMatchObject({ state: 'bought', got: { n: 2 } });
    shopping.skip(shopping.list()!.rows[0], true);
    await settle();
    expect(week(db)?.list?.['i-onions']).toEqual({ state: 'skipped', at: expect.anything() });
  });

  it('says which slots hold a dish whose recipe could not be read', async () => {
    const { notes, shopping } = setup(STOCK);
    await settle();
    expect(shopping.missed()).toEqual([]);
    notes.signIn([
      {
        ...noteRecord(
          'meals-2026-10-19',
          '- [ ] Mon dinner: [[Shakshuka]]\n- [ ] Tue lunch: [[Gone]]\n',
        ),
        kind: 'mealplan',
        periodStart: W,
      },
      { ...noteRecord('r1', SHAKSHUKA), kind: 'recipe', title: 'Shakshuka' },
    ]);
    await settle();
    expect(shopping.missed()).toEqual(['Tue lunch']);
  });

  it('puts a row on every week, and makes his own item an ingredient every week', async () => {
    const { db, ingredients, shopping } = setup(STOCK);
    await settle();
    const onions = shopping.list()!.rows[0];
    expect(shopping.everyWeek(onions, true)).toBeUndefined();
    expect(ingredients.update).toHaveBeenCalledWith('i-onions', { weekly: true });
    shopping.addOwn('oat milk', 'Dairy');
    await settle();
    const own = shopping.list()!.rows.find((r) => r.kind === 'own')!;
    expect(shopping.everyWeek(own, true)).toBeUndefined();
    expect(ingredients.add).toHaveBeenCalledWith('oat milk');
    const made = ingredients.add.mock.results.at(-1)!.value as { id: string };
    expect(ingredients.update).toHaveBeenCalledWith(made.id, { weekly: true, section: 'Dairy' });
    await settle();
    expect(Object.keys(week(db)?.list ?? {}).filter((k) => k.startsWith('o-'))).toEqual([]);
  });
});
