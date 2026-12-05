import { TestBed } from '@angular/core/testing';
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
const BODY = '## Ingredients\n\n- 2 tbsp EVOO\n- 1 bunch fresh basil\n- 3 cloves garlic\n';

async function render(note: NoteRecord, kitchen = true) {
  const notes = new FakeNotes();
  notes.signIn([note]);
  const ingredients = new FakeIngredients();
  ingredients.list.set([
    { id: oil, names: ['olive oil', 'EVOO'], held: false } as IngredientRow,
    { id: basil, names: ['basil'], held: false } as IngredientRow,
  ]);
  const modules = new FakeModules();
  modules.set('kitchen', kitchen);
  const keys = new FakeNoteKeys();
  keys.key.set(TEST_NOTE_KEY);
  TestBed.configureTestingModule({
    imports: [RecipeIngredients],
    providers: [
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

  it('says nothing of an item once pinned', async () => {
    const k = recipeItemKey(TEST_NOTE_KEY, '1 bunch fresh basil');
    const { el } = await render(
      recipe({ recipeMeta: { v: 1, items: { [k]: basil }, pinned: [k] } }),
    );
    expect([...el.querySelectorAll('li .what')].map(text)).toEqual(['garlic: new']);
  });

  it('shows nothing while Kitchen is off, or on a locked recipe', async () => {
    expect((await render(recipe(), false)).el.querySelector('section')).toBeNull();
    TestBed.resetTestingModule();
    expect((await render(recipe({ locked: true }))).el.querySelector('section')).toBeNull();
  });
});
