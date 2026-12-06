import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { recipeItemKey } from '@mossgoblin/schema';
import { ModulesService } from '../modules/modules.service';
import { NoteKeyService } from '../notes/note-key.service';
import { NotesService, type NoteRecord } from '../notes/notes.service';
import {
  FakeIngredients,
  FakeModules,
  FakeNoteKeys,
  FakeNotes,
  noteRecord,
} from '../testing/fakes';
import { TEST_NOTE_KEY } from '../testing/sealed';
import { type IngredientRow, IngredientsService } from './ingredients.service';
import { RecipeIngredients } from './recipe-ingredients';

// A recipe's Ingredients to check (#392 stage 2b, 2026-12-05).

const basil = 'i-' + 'B'.repeat(22);
const oil = 'i-' + 'O'.repeat(22);
const garlic = 'i-' + 'G'.repeat(22);
const BODY = '## Ingredients\n\n- 2 tbsp EVOO\n- 1 bunch fresh basil\n- 3 cloves garlic\n';

async function render(note: NoteRecord, kitchen = true, empty = false, more: IngredientRow[] = []) {
  const notes = new FakeNotes();
  notes.signIn([note]);
  const ingredients = new FakeIngredients();
  if (!empty) {
    ingredients.list.set([
      { id: oil, names: ['olive oil', 'EVOO'], held: false } as IngredientRow,
      { id: basil, names: ['basil'], held: false } as IngredientRow,
      ...more,
    ]);
  }
  const modules = new FakeModules();
  modules.set('kitchen', kitchen);
  const keys = new FakeNoteKeys();
  keys.key.set(TEST_NOTE_KEY);
  TestBed.configureTestingModule({
    imports: [RecipeIngredients],
    providers: [
      provideRouter([]),
      { provide: NotesService, useValue: notes },
      { provide: IngredientsService, useValue: ingredients },
      { provide: ModulesService, useValue: modules },
      { provide: NoteKeyService, useValue: keys },
    ],
  });
  const fixture = TestBed.createComponent(RecipeIngredients);
  fixture.componentRef.setInput('note', note);
  await fixture.whenStable();
  return { el: fixture.nativeElement as HTMLElement, fixture, notes, ingredients };
}

const text = (el: Element | null) => el?.textContent?.replace(/\s+/g, ' ').trim();
const recipe = (more: Partial<NoteRecord> = {}): NoteRecord => ({
  ...noteRecord('r1', BODY),
  kind: 'recipe',
  ...more,
});

describe('RecipeIngredients (#392 stage 2b)', () => {
  it('lists only the items not tied for sure: probable and new', async () => {
    const { el } = await render(recipe());
    expect([...el.querySelectorAll('li .what')].map(text)).toEqual([
      'fresh basil: probably basil',
      'garlic: new',
    ]);
  });

  it('pins a probable item to the ingredient chosen', async () => {
    const { el, fixture, notes } = await render(recipe());
    const [first] = el.querySelectorAll('li');
    expect(first.querySelector('select')!.getAttribute('aria-label')).toBe(
      'Which ingredient is fresh basil',
    );
    first.querySelector<HTMLButtonElement>('button')!.click();
    await fixture.whenStable();
    expect(notes.pinRecipeItem).toHaveBeenCalledWith('r1', '1 bunch fresh basil', basil);
    expect(text(el.querySelector('[role="status"]'))).toBe('fresh basil is basil in this recipe.');
  });

  it('adds a new item to Kitchen and pins it', async () => {
    const { el, fixture, notes, ingredients } = await render(recipe());
    const add = [...el.querySelectorAll('button')].find((b) => text(b) === 'Add to Kitchen')!;
    add.click();
    await fixture.whenStable();
    expect(ingredients.add).toHaveBeenCalledWith('garlic');
    const made = ingredients.named('garlic')!;
    expect(notes.pinRecipeItem).toHaveBeenCalledWith('r1', '3 cloves garlic', made.id);
  });

  it('says nothing of an item once pinned, in the map or #396 list, or tied by the migration', async () => {
    const k = recipeItemKey(TEST_NOTE_KEY, '1 bunch fresh basil');
    const g = recipeItemKey(TEST_NOTE_KEY, '3 cloves garlic');
    const { el } = await render(
      recipe({ recipeMeta: { v: 1, items: { [k]: basil }, pins: { [k]: true } } }),
    );
    expect([...el.querySelectorAll('li .what')].map(text)).toEqual(['garlic: new']);
    TestBed.resetTestingModule();
    const old = await render(
      recipe({
        recipeMeta: { v: 1, items: { [k]: basil, [g]: garlic }, pinned: [k] },
      }),
      true,
      false,
      [{ id: garlic, names: ['garlic'], held: false } as IngredientRow],
    );
    expect(old.el.querySelector('section')).toBeNull();
  });

  // Review of #397 (2026-12-06): a tie stands only while the names say it.
  it('lists again a line whose tie the names no longer make, or a name two claim', async () => {
    const g = recipeItemKey(TEST_NOTE_KEY, '3 cloves garlic');
    const e = recipeItemKey(TEST_NOTE_KEY, '2 tbsp EVOO');
    const { el } = await render(recipe({ recipeMeta: { v: 1, items: { [g]: oil, [e]: oil } } }));
    // Garlic tied to olive oil by a name it no longer has: new again.
    expect([...el.querySelectorAll('li .what')].map(text)).toEqual([
      'fresh basil: probably basil',
      'garlic: new',
    ]);
    TestBed.resetTestingModule();
    const both = await render(recipe({ recipeMeta: { v: 1, items: { [e]: oil } } }));
    both.ingredients.list.update((l) => [
      ...l,
      { id: 'i-' + 'A'.repeat(22), names: ['oil', 'EVOO'], held: false } as IngredientRow,
    ]);
    await both.fixture.whenStable();
    expect([...both.el.querySelectorAll('li .what')].map(text)[0]).toMatch(/^EVOO: probably/);
  });

  // Carried from the review of #396 (#392 stage 2c, 2026-12-05).
  it('names each Pin and Add button by its line', async () => {
    const { el } = await render(recipe());
    const names = [...el.querySelectorAll('li button')].map((b) => b.getAttribute('aria-label'));
    expect(names).toEqual([
      'Pin 1 bunch fresh basil',
      'Pin 3 cloves garlic',
      'Add to Kitchen: garlic',
    ]);
  });

  it('says once that Kitchen has no ingredients yet, with the way to make them', async () => {
    const { el } = await render(recipe(), true, true);
    expect(el.querySelector('section')).toBeNull();
    expect(el.querySelectorAll('p')).toHaveLength(1);
    expect(text(el.querySelector('p'))).toBe(
      "Kitchen has no ingredients yet, so this recipe's lines are not checked. Move Kitchen to its new data in Settings, Kitchen.",
    );
    expect(el.querySelector('a')!.getAttribute('href')).toBe('/settings/modules#kitchen');
  });

  it('shows nothing while Kitchen is off, or on a locked recipe', async () => {
    expect((await render(recipe(), false)).el.querySelector('section')).toBeNull();
    TestBed.resetTestingModule();
    expect((await render(recipe({ locked: true }))).el.querySelector('section')).toBeNull();
  });
});
