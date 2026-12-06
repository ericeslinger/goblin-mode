import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { type DataKey, ingredientId, ingredientWrite, matchKey } from '@mossgoblin/schema';
import type { User } from 'firebase/auth';
import { AuthService } from '../auth.service';
import { ModulesService } from '../modules/modules.service';
import { NoteKeyService } from '../notes/note-key.service';
import { STORAGE } from '../platform/platform';
import { FakeDb, provideFakeDb } from '../testing/fake-db';
import { FakeModules } from '../testing/fakes';
import { TEST_NOTE_KEY } from '../testing/sealed';
import { IngredientsService } from './ingredients.service';

// Kitchen's ingredients (#392 stage 2b, 2026-12-05): one live read
// while Kitchen is on, the names index over it, and writes that merge
// only the fields a change names.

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
  opts: { key?: DataKey; kitchen?: boolean; seed?: Record<string, Record<string, unknown>> } = {},
) {
  const db = new FakeDb();
  for (const [path, data] of Object.entries(opts.seed ?? {})) db.server.set(path, data);
  const key = signal<DataKey | undefined>(opts.key);
  const modules = new FakeModules();
  modules.set('kitchen', opts.kitchen ?? true);
  TestBed.configureTestingModule({
    providers: [
      ...provideFakeDb(db),
      { provide: NoteKeyService, useValue: { key, unconfigured: signal(false) } },
      { provide: AuthService, useValue: { user: signal({ uid: 'u1' } as User) } },
      { provide: ModulesService, useValue: modules },
      { provide: STORAGE, useValue: memoryStorage() },
    ],
  });
  const ingredients = TestBed.inject(IngredientsService);
  TestBed.tick();
  return { db, key, modules, ingredients };
}

const settle = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
  TestBed.tick();
};

describe('IngredientsService (#392 stage 2b)', () => {
  it('reads nothing while Kitchen is off', () => {
    const { db } = setup({ key: TEST_NOTE_KEY, kitchen: false });
    expect(db.listenDocs).not.toHaveBeenCalled();
  });

  it('adds an ingredient sealed, reads it back, and keys lines by any of its names', async () => {
    const { db, ingredients } = setup({ key: TEST_NOTE_KEY });
    await settle();
    expect(ingredients.heard()).toBe(true);
    const made = ingredients.add('olive oil', ['EVOO']);
    expect(made).toEqual({ id: ingredientId(TEST_NOTE_KEY, 'olive oil') });
    await settle();
    const stored = db.server.get(
      `users/u1/ingredients/${ingredientId(TEST_NOTE_KEY, 'olive oil')}`,
    );
    expect(JSON.stringify(stored)).not.toContain('olive oil');
    expect(JSON.stringify(stored)).not.toContain('EVOO');
    expect(ingredients.all().map((i) => i.names)).toEqual([['olive oil', 'EVOO']]);
    expect(ingredients.itemKey()('2 tbsp EVOO')).toBe('olive oil');
    expect(ingredients.itemKey()('2 lemons')).toBe(matchKey('2 lemons'));
    expect(ingredients.add('evoo')).toEqual({ refused: 'olive oil is here already.' });
  });

  it('refuses a new ingredient before the key is here', async () => {
    const { ingredients } = setup();
    await settle();
    expect(ingredients.add('salt')).toEqual({
      refused: 'One moment: this device is still opening your data.',
    });
  });

  it('merges only what a change names, and files a section under the key', async () => {
    const { db, ingredients } = setup({ key: TEST_NOTE_KEY });
    await settle();
    const made = ingredients.add('eggs');
    if (!('id' in made)) throw new Error('not made');
    await settle();
    expect(
      ingredients.update(made.id, {
        section: 'Dairy',
        sold: { word: 'dozen', size: 12 },
        always: true,
      }),
    ).toBeUndefined();
    await settle();
    const last = db.writes.at(-1)!;
    expect(last.merge).toBe(true);
    expect(JSON.stringify(last.data)).not.toContain('Dairy');
    expect(JSON.stringify(last.data)).not.toContain('dozen');
    expect(ingredients.find(made.id)).toMatchObject({
      section: 'Dairy',
      sold: { word: 'dozen', size: 12 },
      stock: 'always',
    });
    expect(ingredients.sections()).toEqual({ eggs: 'Dairy' });
  });
});

describe('ingredientWrite', () => {
  const id = 'i-' + 'A'.repeat(22);

  it('sets what is given and takes off what is cleared', () => {
    expect(
      ingredientWrite({
        section: ' ',
        sold: { word: 'dozen', size: 12 },
        from: { id, per: 3, unit: 'tbsp' },
        never: false,
        always: true,
      }),
    ).toEqual({
      set: {
        sold: { word: 'dozen', size: 12 },
        from: { id, per: 3, unit: 'tbsp' },
        stock: 'always',
      },
      remove: ['section', 'sold.unit', 'never'],
    });
    expect(ingredientWrite({ sold: {}, from: null })).toEqual({
      set: {},
      remove: ['sold', 'from'],
    });
  });

  it('refuses what the stored shape would refuse, in words', () => {
    expect(ingredientWrite({ names: [' '] })).toEqual({
      refused: 'An ingredient keeps at least one name.',
    });
    expect(ingredientWrite({ sold: { unit: 'cups' } })).toEqual({
      refused: 'cups is not a unit Kitchen knows.',
    });
    expect(ingredientWrite({ sold: { size: 0 } })).toEqual({
      refused: 'How much one holds is a number above 0.',
    });
    expect(ingredientWrite({ from: { id: 'lemons' } })).toEqual({
      refused: 'That is not an ingredient here.',
    });
  });

  it('keeps one of each name, trimmed', () => {
    expect(ingredientWrite({ names: ['salt', 'salt '] })).toEqual({
      set: { names: ['salt'] },
      remove: [],
    });
  });

  // Two claiming one name (review of #396; #392 stage 2c, 2026-12-05).
  it('merges the one that loses a name into the one that keeps it, all in one batch', async () => {
    const { db, ingredients } = setup({ key: TEST_NOTE_KEY });
    await settle();
    const a = ingredients.add('salt');
    const b = ingredients.add('kosher salt', ['salt']);
    const c = ingredients.add('brine');
    await settle();
    const [one, two] = [(a as { id: string }).id, (b as { id: string }).id];
    const [keep, gone] = one < two ? [one, two] : [two, one];
    expect([...ingredients.losers()]).toEqual([[gone, keep]]);
    expect(ingredients.update(gone, { section: 'Spices' })).toBeUndefined();
    expect(
      ingredients.update((c as { id: string }).id, { from: { id: gone, per: 2 } }),
    ).toBeUndefined();
    await settle();
    const commits = db.commit.mock.calls.length;
    expect(ingredients.merge(keep, gone)).toBeUndefined();
    await settle();
    expect(db.commit.mock.calls.length).toBe(commits + 1);
    expect(db.server.has(`users/u1/ingredients/${gone}`)).toBe(false);
    const kept = ingredients.find(keep)!;
    expect(new Set(kept.names)).toEqual(new Set(['salt', 'kosher salt']));
    expect(kept.section).toBe('Spices');
    expect(kept.was).toEqual([gone]);
    expect(ingredients.find((c as { id: string }).id)!.from).toEqual({ id: keep, per: 2 });
    expect(ingredients.losers().size).toBe(0);
  });

  it('refuses a merge without the key, or of one not here', async () => {
    const { key, ingredients } = setup({ key: TEST_NOTE_KEY });
    await settle();
    const a = ingredients.add('salt') as { id: string };
    await settle();
    expect(ingredients.merge(a.id, 'i-' + 'Q'.repeat(22))).toBe('Those two are not here to merge.');
    key.set(undefined);
    expect(ingredients.merge(a.id, a.id)).toBe(
      'One moment: this device is still opening your data.',
    );
  });
});

// Whether the pantry has moved (#392 stage 3, 2026-12-06): the mark the
// move writes, heard before anything reads on hand.
describe('IngredientsService, the pantry moved', () => {
  it('says not moved when the mark is not there, and moved when it is', async () => {
    const { ingredients } = setup({ key: TEST_NOTE_KEY });
    await settle();
    expect(ingredients.pantryMoved()).toBe(false);
    TestBed.resetTestingModule();
    const mark = { v: 1, run: 'run1', movedAt: new Date(), updatedAt: new Date() };
    const again = setup({ key: TEST_NOTE_KEY, seed: { 'users/u1/kitchenMoves/pantry': mark } });
    await settle();
    expect(again.ingredients.pantryMoved()).toBe(true);
  });

  it('writes stock as one batch, making an ingredient whole', async () => {
    const { db, ingredients } = setup({ key: TEST_NOTE_KEY });
    await settle();
    const id = ingredients.idOf()!('limes');
    expect(id).toBe(ingredientId(TEST_NOTE_KEY, 'limes'));
    expect(
      ingredients.applyStock([
        { id, create: { names: ['limes'], section: 'Produce' }, stock: 'have' },
      ]),
    ).toBeUndefined();
    await settle();
    expect(ingredients.find(id)).toMatchObject({
      names: ['limes'],
      section: 'Produce',
      stock: 'have',
    });
    expect(JSON.stringify(db.server.get(`users/u1/ingredients/${id}`))).not.toContain('limes');
    expect(ingredients.onHand()).toEqual(new Set(['limes']));
    ingredients.applyStock([{ id, stock: 'out' }]);
    await settle();
    expect(ingredients.onHand()).toEqual(new Set());
  });
});
