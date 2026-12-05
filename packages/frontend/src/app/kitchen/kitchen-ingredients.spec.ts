import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { ModulesService } from '../modules/modules.service';
import { NotesService } from '../notes/notes.service';
import { FakeIngredients, FakeModules, FakeNotes } from '../testing/fakes';
import { type IngredientRow, IngredientsService } from './ingredients.service';
import { KitchenIngredients } from './kitchen-ingredients';

// Kitchen's ingredients screen (#392 stage 2b, 2026-12-05).

const lemons = 'i-' + 'L'.repeat(22);
const juice = 'i-' + 'J'.repeat(22);

async function render(list: IngredientRow[], kitchen = true) {
  const ingredients = new FakeIngredients();
  ingredients.list.set(list);
  const modules = new FakeModules();
  modules.set('kitchen', kitchen);
  const notes = new FakeNotes();
  notes.signIn([]);
  TestBed.configureTestingModule({
    imports: [KitchenIngredients],
    providers: [
      provideRouter([]),
      { provide: IngredientsService, useValue: ingredients },
      { provide: ModulesService, useValue: modules },
      { provide: NotesService, useValue: notes },
    ],
  });
  const fixture = TestBed.createComponent(KitchenIngredients);
  await fixture.whenStable();
  return { el: fixture.nativeElement as HTMLElement, fixture, ingredients };
}

const text = (el: Element | null) => el?.textContent?.replace(/\s+/g, ' ').trim();

describe('KitchenIngredients (#392 stage 2b)', () => {
  const list: IngredientRow[] = [
    { id: lemons, names: ['lemons'], section: 'Produce', held: false } as IngredientRow,
    {
      id: juice,
      names: ['lemon juice'],
      from: { id: lemons, per: 3, unit: 'tbsp' },
      held: false,
    } as IngredientRow,
  ];

  it('lists ingredients by section, those with none last, and says how each is bought', async () => {
    const { el } = await render(list);
    expect([...el.querySelectorAll('h3')].map(text)).toEqual(['Produce', 'No section']);
    expect(text(el.querySelector('ul[aria-label="No section"] .row'))).toBe(
      'lemon juice bought as lemons',
    );
  });

  it('opens one, adds a name, and saves how it is sold', async () => {
    const { el, fixture, ingredients } = await render(list);
    const row = el.querySelector<HTMLButtonElement>('ul[aria-label="Produce"] .row')!;
    expect(row.getAttribute('aria-expanded')).toBe('false');
    row.click();
    await fixture.whenStable();
    expect(row.getAttribute('aria-expanded')).toBe('true');
    el.querySelector<HTMLInputElement>('input[name="also"]')!.value = 'lemon';
    el.querySelector<HTMLFormElement>('form.inline')!.requestSubmit();
    await fixture.whenStable();
    expect(ingredients.update).toHaveBeenCalledWith(lemons, { names: ['lemons', 'lemon'] });
    expect(text(el.querySelector('[role="status"]'))).toBe('lemons is also called lemon.');
    el.querySelector<HTMLInputElement>('input[name="word"]')!.value = 'bag';
    el.querySelector<HTMLInputElement>('input[name="size"]')!.value = '6';
    el.querySelector<HTMLFormElement>('form.facts')!.requestSubmit();
    await fixture.whenStable();
    expect(ingredients.update).toHaveBeenLastCalledWith(lemons, {
      section: 'Produce',
      sold: { word: 'bag', size: 6, unit: undefined },
      from: null,
      never: false,
      always: false,
    });
  });

  it('adds a new ingredient and opens it', async () => {
    const { el, fixture, ingredients } = await render([]);
    expect(text(el.querySelector('p.muted'))).toContain('No ingredients yet.');
    el.querySelector<HTMLInputElement>('input[name="name"]')!.value = 'eggs';
    el.querySelector<HTMLFormElement>('form.add')!.requestSubmit();
    await fixture.whenStable();
    expect(ingredients.add).toHaveBeenCalledWith('eggs');
    expect(el.querySelector('.row')!.getAttribute('aria-expanded')).toBe('true');
  });

  it('names a set-aside change with Try again and Discard it', async () => {
    const { el, fixture, ingredients } = await render(list);
    ingredients.failed.set([{ key: 'k1', collection: 'ingredients', failed: 'refused' }]);
    await fixture.whenStable();
    const notice = el.querySelector('[role="alert"]')!;
    expect(text(notice)).toContain('was not saved (refused)');
    const [again, discard] = notice.querySelectorAll('button');
    again.click();
    discard.click();
    expect(ingredients.retry).toHaveBeenCalledWith('k1');
    expect(ingredients.discard).toHaveBeenCalledWith('k1');
  });

  it('says Kitchen is off, and lists nothing', async () => {
    const { el } = await render(list, false);
    expect(text(el.querySelector('main'))).toContain('Kitchen, which is switched off');
    expect(el.querySelector('.row')).toBeNull();
  });
});
