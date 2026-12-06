import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import type { User } from 'firebase/auth';
import { matchKey } from '@mossgoblin/schema';
import { AuthService } from '../auth.service';
import { ModulesService } from '../modules/modules.service';
import { NoteKeyService } from '../notes/note-key.service';
import { NotesService, type NoteRecord } from '../notes/notes.service';
import { NOW, STORAGE } from '../platform/platform';
import { RemindersService } from '../reminders/reminders.service';
import { FakeDb, provideFakeDb } from '../testing/fake-db';
import { FakeIngredients, FakeModules, FakeNotes, noteRecord } from '../testing/fakes';
import { TEST_NOTE_KEY } from '../testing/sealed';
import { GroceryService } from './grocery.service';
import { IngredientsService } from './ingredients.service';
import { WeekPlan } from './week-plan';

// The Meals tab once the plan is on the weeks (#392 stage 4b,
// 2026-12-06): the week drawn from its record, each change one slot's
// merge, How did it go under the slot and in the recipe's Notes, Add a
// meal, and the week written out as a note.

const W = '2026-10-19';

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

async function setup() {
  const db = new FakeDb();
  const notes = new FakeNotes();
  const recipe: NoteRecord = {
    ...noteRecord('r1', '## Ingredients\n\n- 6 eggs\n'),
    kind: 'recipe',
    title: 'Shakshuka',
  };
  notes.signIn([recipe]);
  const modules = new FakeModules();
  modules.set('kitchen', true);
  const ingredients = new FakeIngredients();
  ingredients.listMoved.set(true);
  ingredients.planMoved.set(true);
  const grocery = {
    made: vi.fn(() => ({ done: ['eggs'] })),
    notShopped: signal(new Set<string>()),
    itemKey: signal(matchKey),
    onHandStatus: signal(''),
    onHandRefused: signal<string | undefined>(undefined),
    onHandHeld: signal<unknown[]>([]),
    retryOnHand: vi.fn(),
    discardOnHand: vi.fn(),
  };
  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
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
      { provide: RemindersService, useValue: { add: vi.fn() } },
      { provide: NOW, useValue: () => new Date(2026, 9, 21, 12).getTime() },
    ],
  });
  const fixture = TestBed.createComponent(WeekPlan);
  fixture.componentRef.setInput('start', W);
  await settle(fixture);
  return { db, notes, grocery, fixture, el: fixture.nativeElement as HTMLElement };
}

async function settle(fixture: { detectChanges(): void; whenStable(): Promise<unknown> }) {
  for (let i = 0; i < 6; i++) await Promise.resolve();
  TestBed.tick();
  fixture.detectChanges();
  await fixture.whenStable();
}

const stored = (db: FakeDb) =>
  db.server.get(`users/u1/kitchenWeeks/${W}`) as
    { slots?: Record<string, Record<string, unknown>> } | undefined;

const button = (el: HTMLElement, label: string) =>
  [...el.querySelectorAll('button')].find(
    (b) => b.getAttribute('aria-label') === label || b.textContent?.trim() === label,
  ) as HTMLButtonElement;

describe('WeekPlan (#392 stage 4b)', () => {
  it('plans a recipe by name, ticks it made, and asks how it went', async () => {
    const { db, notes, grocery, fixture, el } = await setup();
    expect(el.querySelector('h2')!.textContent).toBe('Week of Oct 19');
    button(el, 'Change Mon dinner, Oct 19: nothing planned').click();
    await settle(fixture);
    const pick = el.querySelector<HTMLInputElement>(
      'input[aria-label="Recipe for Mon dinner, Oct 19"]',
    )!;
    expect(pick.getAttribute('list')).toBe('week-recipe-names');
    pick.value = 'shakshuka';
    button(el, 'Plan it').click();
    await settle(fixture);
    expect(stored(db)!.slots!['Mon-dinner']).toMatchObject({
      dishes: [{ recipe: 'r1' }],
      kind: 'recipe',
    });
    expect(el.querySelector('a.recipe')!.textContent).toBe('Shakshuka');

    el.querySelector<HTMLInputElement>('input[aria-label="Made Mon dinner, Oct 19"]')!.click();
    await settle(fixture);
    expect(grocery.made).toHaveBeenCalled();
    expect(el.textContent).toContain('Used up: eggs.');
    const answer = el.querySelector<HTMLInputElement>('input[aria-label="How did Shakshuka go?"]')!;
    answer.value = 'great';
    button(el, 'Save').click();
    await settle(fixture);
    expect(el.querySelector('p.note')!.textContent).toBe('great');
    expect(notes.addRecipeNote).toHaveBeenCalledWith('r1', '- Oct 19: great');
  });

  it('refuses a name no recipe has, and keeps typed words instead', async () => {
    const { db, fixture, el } = await setup();
    button(el, 'Change Tue dinner, Oct 20: nothing planned').click();
    await settle(fixture);
    const pick = el.querySelector<HTMLInputElement>('input[list="week-recipe-names"]')!;
    pick.value = 'leftovers';
    button(el, 'Plan it').click();
    await settle(fixture);
    expect(el.querySelector('[role="status"]')!.textContent).toContain(
      'No recipe is called “leftovers”',
    );
    button(el, 'Write as words').click();
    await settle(fixture);
    expect(button(el, 'Change Tue dinner, Oct 20: leftovers').textContent!.trim()).toBe(
      'leftovers',
    );
    expect(JSON.stringify(stored(db))).not.toContain('leftovers');
  });

  it('adds a made-ahead slot to a day, and writes the week out as a note', async () => {
    const { notes, fixture, el } = await setup();
    const group = el.querySelector('[role="group"][aria-label="Add a meal"]')!;
    const [day, meal] = [...group.querySelectorAll('select')];
    day.value = '2026-10-25';
    meal.value = 'prep';
    button(el, 'Add a meal').click();
    await settle(fixture);
    expect(el.textContent).toContain('Sun made ahead, Oct 25');
    button(el, 'Write the week out as a plan note').click();
    await settle(fixture);
    expect(notes.create).toHaveBeenCalledWith(
      expect.any(String),
      expect.stringContaining('## Week of Oct 19'),
      { title: 'Meal plan, week of Oct 19', titleSource: 'user' },
    );
  });
});
