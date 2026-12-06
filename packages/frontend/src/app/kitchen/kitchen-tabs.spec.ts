import { type CheckEnoughRow, matchKey, FISH_ID, PANTRY_ID } from '@mossgoblin/schema';
import { FakeIngredients, FakeModules, FakeNotes, noteRecord } from '../testing/fakes';
import { type IngredientRow, IngredientsService } from './ingredients.service';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { ModulesService } from '../modules/modules.service';
import { NotesService, type NoteRecord } from '../notes/notes.service';
import { GroceryService } from './grocery.service';
import { NOW } from '../platform/platform';
import { KitchenPantry } from './kitchen-pantry';
import { KitchenRecipes } from './kitchen-recipes';
import { KitchenShopping } from './kitchen-shopping';
import { KitchenWeek } from './kitchen-week';
import { kitchenTabOf } from './kitchen-tabs';

const LIST = 'Shopping list\n\n## Produce\n- [ ] limes\n- [x] onions\n\n## Dry goods\n- [ ] rice';

function setup(notes: NoteRecord[], listId?: string) {
  const fake = new FakeNotes();
  fake.signIn(notes);
  const modules = new FakeModules();
  modules.set('kitchen', true);
  const grocery = {
    listId: signal(listId),
    listWhere: signal('note'),
    planWhere: signal('note'),
    makeList: vi.fn(() => 'made'),
    remember: vi.fn(),
    bought: vi.fn(() => ({ done: [] as string[] })),
    onHandStatus: signal(''),
    onHandRefused: signal<string | undefined>(undefined),
    onHandHeld: signal<unknown[]>([]),
    retryOnHand: vi.fn(),
    itemKey: signal(matchKey),
    checkEnough: vi.fn((): CheckEnoughRow[] => []),
    putOn: vi.fn((body: string, row: CheckEnoughRow) => `${body}\n- [ ] ${row.name}`),
  };
  const ingredients = new FakeIngredients();
  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      { provide: NotesService, useValue: fake },
      { provide: ModulesService, useValue: modules },
      { provide: GroceryService, useValue: grocery },
      { provide: IngredientsService, useValue: ingredients },
    ],
  });
  return { fake, grocery, ingredients };
}

const text = (el: Element | null) => el?.textContent?.replace(/\s+/g, ' ').trim();

describe('Kitchen tabs (#220)', () => {
  it('shops from the grocery list in List view, with what is left to buy on its tab', () => {
    const { fake, grocery } = setup(
      [{ ...noteRecord('list', LIST), title: 'Week of Nov 9' }],
      'list',
    );
    const fixture = TestBed.createComponent(KitchenShopping);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const tabs = el.querySelector('nav[aria-label="Kitchen screens"]')!;
    const current = tabs.querySelector('a[aria-current="page"]');
    expect(text(current)).toBe('Shopping 2 to buy');
    expect(current!.getAttribute('href')).toBe('/kitchen/shopping');
    expect([...tabs.querySelectorAll('a')].map((a) => a.getAttribute('href'))).toEqual([
      '/kitchen',
      '/kitchen/shopping',
      '/kitchen/recipes',
      '/kitchen/pantry',
    ]);
    expect(el.querySelector('h1')!.textContent).toBe('Kitchen');
    expect(el.querySelector('a[aria-label="Home"]')).not.toBeNull();
    // A tick is the note's own write, over the text it was made from.
    el.querySelector<HTMLInputElement>('section[aria-label="List"] input[type=checkbox]')!.click();
    expect(fake.save).toHaveBeenCalledWith('list', expect.stringContaining('- [x] limes'), {
      base: LIST,
      keep: false,
    });
    expect(grocery.bought).not.toHaveBeenCalled();
  });

  it('offers to make the grocery list while there is none', () => {
    const { grocery } = setup([]);
    const fixture = TestBed.createComponent(KitchenShopping);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    expect(text(el.querySelector('nav a[aria-current]'))).toBe('Shopping');
    const make = [...el.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'Make the grocery list',
    )!;
    make.click();
    expect(grocery.makeList).toHaveBeenCalled();
  });

  const recipe = (id: string, title: string, createdAt: number): NoteRecord => ({
    ...noteRecord(id, `${title}\n\n## Ingredients\n\n## Method\n\n## Notes`),
    kind: 'recipe',
    title,
    createdAt,
  });
  const plan: NoteRecord = {
    ...noteRecord('meals-2026-10-19', 'Meals, week of Oct 19\n\n- [x] Mon dinner: [[Dal]]'),
    kind: 'mealplan',
    periodStart: '2026-10-19',
  };

  it('lists the recipes A to Z, saying made only on one that was (#288)', () => {
    // The fish placeholder is no dish, by its id whatever its name (#220).
    setup([
      recipe('d', 'Dal', 1),
      recipe('s', 'Shakshuka', 2),
      recipe('a', 'Aloo gobi', 3),
      recipe(FISH_ID, 'Miso cod', 4),
      plan,
    ]);
    const fixture = TestBed.createComponent(KitchenRecipes);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const rows = () => [...el.querySelectorAll('ul[aria-label="Recipes"] a')];
    expect(rows().map(text)).toEqual(['Aloo gobi', 'Dal made 1×, last Oct 19', 'Shakshuka']);
    expect(rows()[1].getAttribute('href')).toBe('/n/d');
    expect(text(el.querySelector('nav a[aria-current="page"]'))).toBe('Recipes');
    // Made lately: the made one first, then the rest by name.
    const order = [...el.querySelectorAll('[role="group"][aria-label="Order"] button')];
    expect(order.map((b) => [text(b), b.getAttribute('aria-pressed')])).toEqual([
      ['A to Z', 'true'],
      ['Made lately', 'false'],
    ]);
    (order[1] as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(rows().map(text)).toEqual(['Dal made 1×, last Oct 19', 'Aloo gobi', 'Shakshuka']);
    // The search narrows as it is typed.
    const search = el.querySelector<HTMLInputElement>('input[type="search"]')!;
    search.value = 'SHAK';
    search.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(rows().map(text)).toEqual(['Shakshuka']);
    search.value = 'paella';
    search.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(rows()).toEqual([]);
    expect(el.textContent).toContain('No recipe is called “paella”.');
  });

  it('adds a recipe as Browse does, and opens it (#288)', async () => {
    const { fake } = setup([recipe('d', 'Dal', 1)]);
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    const fixture = TestBed.createComponent(KitchenRecipes);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const button = (name: string) =>
      [...el.querySelectorAll('button')].find((b) => text(b) === name)!;
    // The sentence that sent you to Browse is gone.
    expect(el.textContent).not.toContain('in Browse');
    expect(button('Add recipe').classList).toContain('primary');
    button('Add recipe').click();
    fixture.detectChanges();
    const name = el.querySelector<HTMLInputElement>('form input[name="name"]')!;
    // A name already taken is refused, as in Browse.
    name.value = 'Dal';
    el.querySelector('form')!.dispatchEvent(new Event('submit'));
    fixture.detectChanges();
    expect(text(el.querySelector('[role="status"]'))).toBe('“Dal” already names a note.');
    name.value = '  Miso soup ';
    el.querySelector('form')!.dispatchEvent(new Event('submit'));
    fixture.detectChanges();
    expect(fake.createRecipe).toHaveBeenLastCalledWith('Miso soup');
    expect(navigate).toHaveBeenCalledWith(['/n', expect.any(String)]);
    expect(el.querySelector('form')).toBeNull();
  });
});

// Wednesday, Nov 11, 2026: its week starts Monday the 9th.
const WED = Date.parse('2026-11-11T12:00:00Z');

function trashed(notes: NoteRecord[]) {
  const fake = new FakeNotes();
  const ingredients = new FakeIngredients();
  const modules = new FakeModules();
  modules.set('kitchen', true);
  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      { provide: NotesService, useValue: fake },
      { provide: ModulesService, useValue: modules },
      { provide: NOW, useValue: () => WED },
      { provide: IngredientsService, useValue: ingredients },
    ],
  });
  const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
  fake.trash.set(notes.map((n) => ({ ...n, deletedAt: WED })));
  fake.signIn([]);
  return { fake, navigate, ingredients };
}

// A plan or the pantry in Trash is never made again over it (2026-12-02,
// #364). The tab then stays on its opening line, as before the notes are
// here: the notice with Restore was cut (Eric, 2026-12-02).
describe('Kitchen with its note in Trash (#364)', () => {
  it('stays on Opening the week while this week’s plan is in Trash, writing nothing', async () => {
    const plan: NoteRecord = {
      ...noteRecord('meals-2026-11-09', '## Week of Nov 9\n\n- [ ] Mon dinner: [[Dal]]'),
      kind: 'mealplan',
      periodStart: '2026-11-09',
    };
    const { fake, navigate } = trashed([plan]);
    const fixture = TestBed.createComponent(KitchenWeek);
    await fixture.whenStable();
    const el = fixture.nativeElement as HTMLElement;
    // Asked once: nothing loops, and nothing is opened.
    expect(fake.ensurePlan.mock.calls).toEqual([['2026-11-09', expect.anything()]]);
    expect(navigate).not.toHaveBeenCalled();
    expect(text(el.querySelector('[role="status"]'))).toBe('Opening the week…');
    expect(el.querySelectorAll('main > button')).toHaveLength(0);
  });

  it('stays on Opening what is on hand while the pantry is in Trash, writing nothing', async () => {
    const pantry: NoteRecord = {
      ...noteRecord(PANTRY_ID, '## Produce\n\n- 3 lemons'),
      kind: 'pantry',
      title: 'On hand',
    };
    const { fake, navigate } = trashed([pantry]);
    const fixture = TestBed.createComponent(KitchenPantry);
    await fixture.whenStable();
    const el = fixture.nativeElement as HTMLElement;
    expect(fake.ensurePantry).toHaveBeenCalledTimes(1);
    expect(fake.written.has(PANTRY_ID)).toBe(false);
    expect(navigate).not.toHaveBeenCalled();
    expect(text(el.querySelector('main > [role="status"]'))).toBe('Opening what is on hand…');
    expect(el.querySelectorAll('main > button')).toHaveLength(0);
  });

  it('opens the pantry at once when it is not in Trash', async () => {
    const { navigate } = trashed([]);
    const fixture = TestBed.createComponent(KitchenPantry);
    await fixture.whenStable();
    expect(navigate).toHaveBeenCalledWith(['/n', PANTRY_ID], { replaceUrl: true });
  });
});

// Once the pantry has moved (#392 stage 3, 2026-12-06): On hand is the
// ingredients' stock, drawn on the tab; the old note is a note like any;
// Shopping says what is had that the week wants.
describe('Kitchen once the pantry has moved (#392 stage 3)', () => {
  it('draws On hand from stock, and never opens or makes the note', async () => {
    const { ingredients } = trashed([]);
    ingredients.pantryMoved.set(true);
    ingredients.list.set([
      { id: 'i-rice', names: ['rice'], stock: 'have', section: 'Dry goods', held: false },
    ] as IngredientRow[]);
    const fixture = TestBed.createComponent(KitchenPantry);
    await fixture.whenStable();
    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('app-on-hand')).not.toBeNull();
    expect(text(el.querySelector('ul[aria-label="Dry goods"]'))).toBe('rice');
    expect(TestBed.inject(NotesService).ensurePantry).not.toHaveBeenCalled();
  });

  it('waits, opening nothing, until it knows whether the pantry has moved', async () => {
    const { ingredients, navigate } = trashed([]);
    ingredients.pantryMoved.set(undefined);
    const fixture = TestBed.createComponent(KitchenPantry);
    await fixture.whenStable();
    const el = fixture.nativeElement as HTMLElement;
    expect(navigate).not.toHaveBeenCalled();
    expect(text(el.querySelector('main > [role="status"]'))).toBe('Opening what is on hand…');
  });

  // Review of #398 (2026-12-06): Done shopping held while this device
  // cannot tell where on hand is, said on On hand, then applied.
  it('says a held Done shopping on On hand, and applies it once the mark answers', async () => {
    const { ingredients } = trashed([]);
    ingredients.pantryMoved.set(undefined);
    const grocery = TestBed.inject(GroceryService);
    expect(grocery.bought('- [x] limes\n')).toEqual({
      held: 'Held: On hand changes once this device has opened your data.',
    });
    const fixture = TestBed.createComponent(KitchenPantry);
    await fixture.whenStable();
    const el = fixture.nativeElement as HTMLElement;
    expect(text(el.querySelector('app-on-hand-held [role="status"]'))).toBe(
      '1 change to On hand is held until this device has opened your data.',
    );
    ingredients.pantryMoved.set(true);
    await fixture.whenStable();
    expect(text(el.querySelector('app-on-hand-held [role="status"]'))).toBe(
      'On hand is up to date: 1 held change done (limes).',
    );
    expect(text(el.querySelector('ul[aria-label="Other"]'))).toBe('limes');
  });

  it('offers Try again when a held change was refused', async () => {
    const { ingredients } = trashed([]);
    ingredients.pantryMoved.set(true);
    ingredients.applyStock.mockReturnValueOnce('Not saved: try again in a moment.');
    const grocery = TestBed.inject(GroceryService);
    grocery.bought('- [x] limes\n');
    const fixture = TestBed.createComponent(KitchenPantry);
    await fixture.whenStable();
    const el = fixture.nativeElement as HTMLElement;
    const line = el.querySelector('app-on-hand-held [role="status"]')!;
    expect(text(line)).toBe(
      // Try again, then Discard (#392 stage 4a), side by side.
      'Not saved: try again in a moment. 1 change to On hand is held: try again. Try againDiscard',
    );
    line.querySelector('button')!.click();
    await fixture.whenStable();
    expect(grocery.onHandHeld()).toEqual([]);
    expect(text(el.querySelector('ul[aria-label="Other"]'))).toBe('limes');
  });

  it('says, by count, when this device changed the old note after the move', async () => {
    const { fake, ingredients } = trashed([]);
    ingredients.pantryMoved.set(true);
    ingredients.movedAt.set(WED - 1000);
    fake.pantryEditTimes.set([WED - 5000, WED - 10, WED]);
    const fixture = TestBed.createComponent(KitchenPantry);
    await fixture.whenStable();
    const el = fixture.nativeElement as HTMLElement;
    const notice = el.querySelector('main > p.notice');
    expect(text(notice)).toContain('This device changed the old On hand note 2 times after');
    expect(notice!.querySelector('a')!.getAttribute('href')).toBe('/n/pantry');
    notice!.querySelector('button')!.click();
    await fixture.whenStable();
    expect(fake.forgetPantryEdits).toHaveBeenCalled();
    expect(el.querySelector('main > p.notice')).toBeNull();
  });

  it('makes the old pantry note no Kitchen tab once moved', () => {
    const pantry: NoteRecord = { ...noteRecord(PANTRY_ID, ''), kind: 'pantry' };
    expect(kitchenTabOf(pantry, true, () => false)).toBe('pantry');
    expect(kitchenTabOf(pantry, true, () => false, true)).toBeUndefined();
  });

  it('lists what to check you have enough of, and puts one on the list', () => {
    const { fake, grocery } = setup(
      [{ ...noteRecord('list', LIST), title: 'Week of Nov 9' }],
      'list',
    );
    grocery.checkEnough.mockImplementation(() => [
      {
        id: 'i-milk',
        name: 'buttermilk',
        section: 'Dairy',
        wants: ['500 ml buttermilk (Waffles)'],
      },
    ]);
    const fixture = TestBed.createComponent(KitchenShopping);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const group = el.querySelector('section[aria-labelledby="enough-head"]')!;
    expect(text(group.querySelector('h2'))).toBe('Check you have enough');
    expect(text(group.querySelector('li'))).toContain('500 ml buttermilk (Waffles)');
    group
      .querySelector<HTMLButtonElement>('button[aria-label="Put buttermilk on the list"]')!
      .click();
    expect(grocery.putOn).toHaveBeenCalledWith(
      LIST,
      expect.objectContaining({ name: 'buttermilk' }),
    );
    expect(fake.save).toHaveBeenCalledWith('list', `${LIST}\n- [ ] buttermilk`, { base: LIST });
  });
});
