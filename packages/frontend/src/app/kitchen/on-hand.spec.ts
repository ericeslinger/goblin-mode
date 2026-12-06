import { TestBed } from '@angular/core/testing';
import { FakeIngredients } from '../testing/fakes';
import { type IngredientRow, IngredientsService } from './ingredients.service';
import { OnHand } from './on-hand';

// On hand once the pantry has moved (#392 stage 3, 2026-12-06): the
// ingredients' stock by section, and its acts, each a stock write.

const rows = (list: Partial<IngredientRow>[]) =>
  list.map((i) => ({ held: false, ...i }) as IngredientRow);

async function render(list: Partial<IngredientRow>[]) {
  const ingredients = new FakeIngredients();
  ingredients.pantryMoved.set(true);
  ingredients.list.set(rows(list));
  TestBed.configureTestingModule({
    imports: [OnHand],
    providers: [{ provide: IngredientsService, useValue: ingredients }],
  });
  const fixture = TestBed.createComponent(OnHand);
  await fixture.whenStable();
  const el = fixture.nativeElement as HTMLElement;
  const text = (sel: string) =>
    [...el.querySelectorAll(sel)].map((e) => e.textContent!.replace(/\s+/g, ' ').trim());
  const click = async (label: string) => {
    el.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!.click();
    await fixture.whenStable();
  };
  const open = async (name: string) => {
    [...el.querySelectorAll<HTMLButtonElement>('button.row')]
      .find((b) => b.textContent!.includes(name))!
      .click();
    await fixture.whenStable();
  };
  const status = () => el.querySelector('[role="status"]:last-of-type')?.textContent?.trim();
  return { el, fixture, ingredients, text, click, open, status };
}

const KITCHEN: Partial<IngredientRow>[] = [
  { id: 'i-rice', names: ['rice'], stock: 'have', amount: 'half a bag', section: 'Dry goods' },
  { id: 'i-oil', names: ['olive oil', 'EVOO'], stock: 'always', section: 'Dry goods' },
  { id: 'i-milk', names: ['buttermilk'], stock: 'have', section: 'Dairy' },
  { id: 'i-salt', names: ['salt'], stock: 'always' },
  { id: 'i-limes', names: ['limes'], stock: 'out' },
  { id: 'i-water', names: ['water'], stock: 'always', never: true },
  { id: 'i-dill', names: ['dill'] },
];

describe('On hand, from stock', () => {
  it('shows what is on hand by section, Other last, then what is out', async () => {
    const r = await render(KITCHEN);
    expect(r.text('h2')).toEqual(['Dairy', 'Dry goods', 'Other', 'Out']);
    expect(r.text('ul[aria-label="Dry goods"] > li')).toEqual([
      'olive oil: always',
      'rice: half a bag',
    ]);
    expect(r.text('ul[aria-label="Other"] > li')).toEqual(['salt: always']);
    expect(r.text('ul[aria-label="Out"] > li')).toEqual(['limes Have it']);
    // Never bought, and an ingredient with no stock, are not on hand.
    expect(r.el.textContent).not.toMatch(/water|dill/);
  });

  it('marks an item out, and has it again', async () => {
    const r = await render(KITCHEN);
    await r.open('rice');
    await r.click('Mark rice out');
    expect(r.ingredients.applyStock).toHaveBeenCalledWith([
      { id: 'i-rice', stock: 'out', amount: null },
    ]);
    expect(r.text('ul[aria-label="Out"] > li')).toContain('rice Have it');
    await r.click('Have rice again');
    expect(r.ingredients.applyStock).toHaveBeenLastCalledWith([{ id: 'i-rice', stock: 'have' }]);
  });

  it('marks an item always on hand, and not', async () => {
    const r = await render(KITCHEN);
    await r.open('rice');
    await r.click('Always on hand: rice');
    expect(r.ingredients.applyStock).toHaveBeenLastCalledWith([
      { id: 'i-rice', stock: 'always', amount: null },
    ]);
    await r.click('Always on hand: rice');
    expect(r.ingredients.applyStock).toHaveBeenLastCalledWith([{ id: 'i-rice', stock: 'have' }]);
  });

  it('sets how much is left', async () => {
    const r = await render(KITCHEN);
    await r.open('buttermilk');
    const input = r.el.querySelector<HTMLInputElement>('input[name="amount"]')!;
    input.value = 'a cup';
    input.form!.requestSubmit();
    await r.fixture.whenStable();
    expect(r.ingredients.applyStock).toHaveBeenLastCalledWith([{ id: 'i-milk', amount: 'a cup' }]);
  });

  it('adds an item to a section, making the ingredient, and one by another name', async () => {
    const r = await render(KITCHEN);
    const item = r.el.querySelector<HTMLInputElement>('input[name="item"]')!;
    const section = r.el.querySelector<HTMLInputElement>('input[name="section"]')!;
    expect(section.getAttribute('list')).toBe('on-hand-sections');
    item.value = 'eggs: 6';
    section.value = 'Dairy';
    item.form!.requestSubmit();
    await r.fixture.whenStable();
    const eggs = r.ingredients.idOf()!('eggs');
    expect(r.ingredients.applyStock).toHaveBeenLastCalledWith([
      { id: eggs, create: { names: ['eggs'], section: 'Dairy' }, stock: 'have', amount: '6' },
    ]);
    expect(item.value).toBe('');
    expect(r.text('ul[aria-label="Dairy"] > li')).toContain('eggs: 6');
    // Limes are out: added again, they are had, under their own name.
    item.value = 'limes';
    section.value = '';
    item.form!.requestSubmit();
    await r.fixture.whenStable();
    expect(r.ingredients.applyStock).toHaveBeenLastCalledWith([{ id: 'i-limes', stock: 'have' }]);
  });

  it('says an item is on hand already, writing nothing', async () => {
    const r = await render(KITCHEN);
    const item = r.el.querySelector<HTMLInputElement>('input[name="item"]')!;
    item.value = 'EVOO';
    item.form!.requestSubmit();
    await r.fixture.whenStable();
    expect(r.ingredients.applyStock).not.toHaveBeenCalled();
    expect(r.status()).toBe('olive oil is on hand already.');
  });

  it('gives an item another name, and takes one off', async () => {
    const r = await render(KITCHEN);
    await r.open('olive oil');
    expect(r.text('ul[aria-label="Other names of olive oil"] > li')).toEqual(['EVOO Remove']);
    const also = r.el.querySelector<HTMLInputElement>('input[name="also"]')!;
    also.value = 'oil';
    also.form!.requestSubmit();
    await r.fixture.whenStable();
    expect(r.ingredients.update).toHaveBeenLastCalledWith('i-oil', {
      names: ['olive oil', 'EVOO', 'oil'],
    });
    await r.click('Remove the name EVOO');
    expect(r.ingredients.update).toHaveBeenLastCalledWith('i-oil', { names: ['olive oil', 'oil'] });
  });
});
