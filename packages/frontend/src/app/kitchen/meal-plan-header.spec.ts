import { matchKey } from '@mossgoblin/schema';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { NotesService, type NoteRecord } from '../notes/notes.service';
import { NOW } from '../platform/platform';
import { RemindersService } from '../reminders/reminders.service';
import { FakeIngredients, FakeNotes, noteRecord } from '../testing/fakes';
import { IngredientsService } from './ingredients.service';
import { GroceryService } from './grocery.service';
import { MealPlanHeader } from './meal-plan-header';

const START = '2026-10-19';
const T = new Date(2026, 9, 20, 18).getTime(); // Tue Oct 20, 6 pm local

async function render(body: string, extra: NoteRecord[] = [], periodStart = START) {
  const notes = new FakeNotes();
  const plan: NoteRecord = {
    ...noteRecord('meals-2026-10-19', body),
    kind: 'mealplan',
    title: 'Meals, week of Oct 19',
    ...(periodStart ? { periodStart } : {}),
  };
  notes.signIn([plan, { ...noteRecord('r-dal', ''), kind: 'recipe', title: 'Dal' }, ...extra]);
  const reminders = { add: vi.fn() };
  const grocery = {
    listId: signal<string | undefined>('g1'),
    listWhere: signal('note'),
    planWhere: signal('note'),
    replan: vi.fn(() => ({ added: 2, removed: 0 })),
    makeList: vi.fn(() => 'g1'),
    made: vi.fn((): { done: string[] } | { held: string } => ({ done: ['onions'] })),
    onHandStatus: signal(''),
    onHandRefused: signal<string | undefined>(undefined),
    onHandHeld: signal<unknown[]>([]),
    retryOnHand: vi.fn(),
    itemKey: signal(matchKey),
    notShopped: signal(new Set<string>()),
  };
  TestBed.configureTestingModule({
    imports: [MealPlanHeader],
    providers: [
      provideRouter([]),
      { provide: NotesService, useValue: notes },
      { provide: RemindersService, useValue: reminders },
      { provide: GroceryService, useValue: grocery },
      { provide: IngredientsService, useValue: new FakeIngredients() },
      { provide: NOW, useValue: () => T },
    ],
  });
  const fixture = TestBed.createComponent(MealPlanHeader);
  fixture.componentRef.setInput('note', plan);
  fixture.componentRef.setInput('body', body);
  const edits: string[] = [];
  fixture.componentInstance.edited.subscribe((b) => {
    edits.push(b);
    fixture.componentRef.setInput('body', b);
  });
  await fixture.whenStable();
  return { el: fixture.nativeElement as HTMLElement, fixture, notes, reminders, edits, grocery };
}

const buttonNamed = (el: HTMLElement, name: string) =>
  [...el.querySelectorAll('button')].find(
    (b) => (b.getAttribute('aria-label') ?? b.textContent?.trim()) === name,
  )!;

describe('MealPlanHeader (#129)', () => {
  const body = '## Week of Oct 19\n\n- [ ] Mon dinner:\n- [x] Tue dinner: delivery\n';

  it('draws the slots and plans a recipe that exists, refusing one that does not', async () => {
    const { el, fixture, edits, grocery } = await render(body);
    const rows = [...el.querySelectorAll('li')].map((li) => li.textContent?.replace(/\s+/g, ' '));
    expect(rows[0]).toContain('Mon dinner, Oct 19');
    expect(rows[0]).toContain('Nothing planned');
    buttonNamed(el, 'Change Mon dinner, Oct 19: nothing planned').click();
    await fixture.whenStable();
    const pick = el.querySelector<HTMLInputElement>('input[list="recipe-names"]')!;
    pick.value = 'Soup';
    buttonNamed(el, 'Plan it').click();
    await fixture.whenStable();
    expect(el.querySelector('[role="status"]')?.textContent).toContain('No recipe is called');
    pick.value = 'dal';
    buttonNamed(el, 'Plan it').click();
    expect(edits.pop()).toContain('- [ ] Mon dinner: [[Dal]]');
    // The grocery list follows the plan (#130).
    expect(grocery.replan).toHaveBeenCalledWith(
      '2026-10-19',
      expect.objectContaining({ day: 'Mon', kind: 'empty' }),
      expect.objectContaining({ day: 'Mon', recipe: 'Dal' }),
      'Mon',
      // Tuesday is made: it needs nothing more from the shop.
      [],
    );
    await fixture.whenStable();
    expect(el.querySelector('[role="status"]')?.textContent).toContain(
      'Added 2 lines to the grocery list.',
    );
  });

  it('draws the week as one row between its neighbours, today marked in words (#288)', async () => {
    const { el } = await render(body);
    const weeks = el.querySelector('nav[aria-label="Weeks"]')!;
    expect(weeks.querySelector('h2')!.textContent?.trim()).toBe('Week of Oct 19');
    expect(
      [...weeks.querySelectorAll('a')].map((a) => [
        a.getAttribute('aria-label'),
        a.getAttribute('href'),
      ]),
    ).toEqual([
      ['Previous week', '/kitchen/2026-10-12'],
      ['Next week', '/kitchen/2026-10-26'],
    ]);
    const today = [...el.querySelectorAll('ul[aria-label="Meals"] > li[aria-current="date"]')];
    expect(today).toHaveLength(1);
    expect(today[0].textContent).toContain('Tue dinner, Oct 20');
    expect(today[0].querySelector('.today-word')?.textContent?.trim()).toBe('Today');
    // The day, Today and the dinner read apart, never run together.
    expect(today[0].querySelector('.row')!.textContent?.replace(/\s+/g, ' ').trim()).toBe(
      'Tue dinner, Oct 20, Today: delivery',
    );
    // The grocery list and On hand, under the week.
    expect(el.querySelector('.week-links a')?.textContent?.trim()).toBe('Grocery list');
    expect(buttonNamed(el, 'On hand')).toBeDefined();
    // Nothing the week cannot draw: no Also in this plan.
    expect(el.querySelector('section.extras')).toBeNull();
  });

  it('opens On hand, or its tab when the pantry is in Trash (#364)', async () => {
    const { el, notes } = await render(body);
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    buttonNamed(el, 'On hand').click();
    expect(navigate).toHaveBeenLastCalledWith(['/n', 'pantry']);
    // In Trash: not made over it; On hand's tab instead.
    notes.written.delete('pantry');
    notes.trash.set([{ ...noteRecord('pantry', '- 3 lemons'), kind: 'pantry', deletedAt: T }]);
    buttonNamed(el, 'On hand').click();
    expect(navigate).toHaveBeenLastCalledWith(['/kitchen/pantry']);
    expect(notes.written.has('pantry')).toBe(false);
  });

  it('shows what the week cannot draw as plain words, with the way to the text', async () => {
    const typed = '## Week of Oct 19\nGuests *Friday*\n- [ ] Mon dinner:\n  - from Ma’s\n';
    const { el, fixture, edits } = await render(typed);
    const extras = el.querySelector('section.extras')!;
    expect(extras.querySelector('h3')?.textContent).toBe('Also in this plan');
    expect([...extras.querySelectorAll('li')].map((li) => li.textContent)).toEqual([
      'Guests Friday',
    ]);
    // The note under the dinner is in the week, not in the block.
    expect(el.querySelector('.note')?.textContent).toBe('from Ma’s');
    let asked = 0;
    fixture.componentInstance.editText.subscribe(() => asked++);
    buttonNamed(extras as HTMLElement, 'Edit as text').click();
    expect(asked).toBe(1);
    expect(edits).toEqual([]);
  });

  it('counts the lines with no words, so none is shown nowhere (2026-11-16)', async () => {
    const typed = '## Week of Oct 19\n- [ ] Mon dinner:\n![](https://example.com/a.png)\n';
    const { el } = await render(typed);
    const extras = el.querySelector('section.extras')!;
    expect(extras.querySelector('ul')).toBeNull();
    expect(extras.querySelector('.more-lines')?.textContent?.replace(/\s+/g, ' ').trim()).toBe(
      '1 more line without words · Edit as text',
    );
  });

  it('draws no week for a plan with no first day, every line under Also in this plan', async () => {
    const typed = '## Week of Oct 19\n- [ ] Mon dinner: [[Dal]]\n  - more lemon\n';
    const { el } = await render(typed, [], '');
    expect(el.querySelector('nav[aria-label="Weeks"]')).toBeNull();
    expect(el.querySelector('ul[aria-label="Meals"]')).toBeNull();
    const lines = [...el.querySelectorAll('section.extras li')].map((li) => li.textContent);
    expect(lines).toEqual(['Week of Oct 19', 'Mon dinner: Dal', 'more lemon']);
  });

  it('shows a slot and its notes as plain words, the text kept as typed (#285)', async () => {
    const typed = '- [ ] Mon dinner: [[Fish of the week]] (*half*)\n  - from [[Ma’s]]\n';
    const { el, edits } = await render(typed);
    const slot = buttonNamed(el, 'Change Mon dinner, Oct 19: Fish of the week (half)');
    expect(slot.textContent?.trim()).toBe('Fish of the week (half)');
    expect(el.querySelector('.note')?.textContent).toBe('from Ma’s');
    expect(el.textContent).not.toContain('[[');
    expect(edits).toEqual([]);
  });

  it('links a planned recipe to its note, with Change beside it (Eric, 2026-11-26)', async () => {
    const { el, fixture } = await render('- [ ] Mon dinner: [[Dal]] (half recipe)\n');
    const link = el.querySelector<HTMLAnchorElement>('a.recipe')!;
    expect(link.textContent).toBe('Dal (half recipe)');
    expect(link.getAttribute('href')).toBe('/n/r-dal');
    // Changing the slot is its own button now.
    const change = buttonNamed(el, 'Change Mon dinner, Oct 19: Dal (half recipe)');
    expect(change.textContent?.trim()).toBe('Change');
    change.click();
    await fixture.whenStable();
    expect(el.querySelector('input[aria-label="Recipe for Mon dinner, Oct 19"]')).not.toBeNull();
  });

  it('links each dish of a slot to its recipe, and says Change replaces them all (#389)', async () => {
    const soup: NoteRecord = { ...noteRecord('r-soup', ''), kind: 'recipe', title: 'Soup' };
    // A recipe with its ingredients written is one to suggest.
    const stew: NoteRecord = {
      ...noteRecord('r-stew', '## Ingredients\n\n- 1 leek\n'),
      kind: 'recipe',
      title: 'Stew',
    };
    const { el, fixture, edits } = await render(
      '- [ ] Mon dinner: [[Dal]] (half recipe) + rice + [[Soup]] + [[Not a recipe yet]]\n',
      [soup, stew],
    );
    const links = [...el.querySelectorAll<HTMLAnchorElement>('a.recipe')];
    expect(links.map((a) => [a.textContent, a.getAttribute('href')])).toEqual([
      ['Dal (half recipe)', '/n/r-dal'],
      ['Soup', '/n/r-soup'],
    ]);
    expect(el.querySelector('.dishes')?.textContent).toBe(
      'Dal (half recipe) + rice + Soup + Not a recipe yet',
    );
    const change = buttonNamed(
      el,
      'Change Mon dinner, Oct 19: Dal (half recipe) + rice + Soup + Not a recipe yet',
    );
    change.click();
    await fixture.whenStable();
    // Before anything is picked, Plan it says the whole slot goes, and
    // so does each suggestion (#389): Add keeps it.
    const pick = el.querySelector<HTMLInputElement>(
      'input[aria-label="Recipe for Mon dinner, Oct 19"]',
    )!;
    const plan = buttonNamed(el, 'Plan it');
    const note = el.querySelector(`#${plan.getAttribute('aria-describedby')}`);
    expect(note?.textContent?.replace(/\s+/g, ' ').trim()).toBe(
      'Planning replaces the whole slot: Dal (half recipe) + rice + Soup + Not a recipe yet. ' +
        'Add to Mon dinner keeps it.',
    );
    // A suggestion plans, so it replaces too, and says so.
    const ideas = [...el.querySelectorAll('ul.ideas button')];
    expect(ideas.map((b) => b.getAttribute('aria-label'))).toEqual(['Plan Stew']);
    for (const idea of ideas) {
      expect(idea.getAttribute('aria-describedby')).toBe(plan.getAttribute('aria-describedby'));
    }
    pick.value = 'Soup';
    plan.click();
    expect(edits.pop()).toBe('- [ ] Mon dinner: [[Soup]]\n');
  });

  it('says nothing of replacing a slot of one part', async () => {
    const { el, fixture } = await render('- [ ] Mon dinner: [[Dal]] (half recipe)\n');
    buttonNamed(el, 'Change Mon dinner, Oct 19: Dal (half recipe)').click();
    await fixture.whenStable();
    expect(el.querySelector('.replaces')).toBeNull();
    expect(buttonNamed(el, 'Plan it').hasAttribute('aria-describedby')).toBe(false);
    // Its one dish goes with Clear: no Remove of its own.
    expect(el.querySelector('.remove')).toBeNull();
    // Add is there for a side.
    expect(buttonNamed(el, 'Add to Mon dinner')).toBeDefined();
  });

  it('ends the replace warning with one full stop, the slot’s own if it has one', async () => {
    const { el, fixture } = await render('- [ ] Mon dinner: [[Dal]] + rice from Ma’s.\n');
    buttonNamed(el, 'Change Mon dinner, Oct 19: Dal + rice from Ma’s.').click();
    await fixture.whenStable();
    expect(el.querySelector('.replaces')?.textContent?.replace(/\s+/g, ' ').trim()).toBe(
      'Planning replaces the whole slot: Dal + rice from Ma’s. Add to Mon dinner keeps it.',
    );
  });

  it('offers no Add on an empty slot, where Plan it adds', async () => {
    const { el, fixture } = await render('- [ ] Mon dinner:\n');
    buttonNamed(el, 'Change Mon dinner, Oct 19: nothing planned').click();
    await fixture.whenStable();
    expect(buttonNamed(el, 'Plan it')).toBeDefined();
    expect(buttonNamed(el, 'Add to Mon dinner')).toBeUndefined();
  });

  it('adds a side after what the slot holds, the list following, focus back on the slot (#389)', async () => {
    const cornbread: NoteRecord = {
      ...noteRecord('r-corn', ''),
      kind: 'recipe',
      title: 'Golden Northern Cornbread',
    };
    const typed = '- [x] Mon dinner: [[Dal|lentils]] (x2)\n  - more lemon\n- [ ] Tue dinner: out\n';
    const { el, fixture, edits, grocery } = await render(typed, [cornbread]);
    grocery.replan.mockReturnValue({ added: 1, removed: 0 });
    buttonNamed(el, 'Change Mon dinner, Oct 19: lentils (x2)').click();
    await fixture.whenStable();
    const pick = el.querySelector<HTMLInputElement>(
      'input[aria-label="Recipe for Mon dinner, Oct 19"]',
    )!;
    // A name that is no recipe is refused, as Plan it refuses it.
    pick.value = 'Cornbred';
    buttonNamed(el, 'Add to Mon dinner').click();
    await fixture.whenStable();
    expect(edits).toEqual([]);
    expect(el.querySelector('[role="status"]')?.textContent).toContain('No recipe is called');
    pick.value = 'golden northern cornbread';
    // Half of it: written as the line's own words, which the list reads.
    const much = el.querySelector<HTMLSelectElement>('.much select')!;
    expect([...much.options].map((o) => [o.textContent?.trim(), o.value])).toEqual([
      ['Whole recipe', ''],
      ['Half recipe', '(half recipe)'],
      ['Double', '(double)'],
    ]);
    much.value = '(half recipe)';
    buttonNamed(el, 'Add to Mon dinner').click();
    // Only the slot's text: the label, ratio, tick and note as they were.
    expect(edits.pop()).toBe(
      '- [x] Mon dinner: [[Dal|lentils]] (x2) + [[Golden Northern Cornbread]] (half recipe)\n' +
        '  - more lemon\n- [ ] Tue dinner: out\n',
    );
    expect(grocery.replan).toHaveBeenLastCalledWith(
      '2026-10-19',
      expect.objectContaining({ dishes: [{ recipe: 'Dal', ratio: 2 }] }),
      expect.objectContaining({
        dishes: [
          { recipe: 'Dal', ratio: 2 },
          { recipe: 'Golden Northern Cornbread', ratio: 0.5 },
        ],
      }),
      'Mon',
      [expect.objectContaining({ day: 'Tue' })],
    );
    await fixture.whenStable();
    expect(el.querySelector('[role="status"]')?.textContent?.trim()).toBe(
      'Added Golden Northern Cornbread to Mon dinner. Added 1 line to the grocery list.',
    );
    expect(document.activeElement).toBe(
      buttonNamed(
        el,
        'Change Mon dinner, Oct 19: lentils (x2) + Golden Northern Cornbread (half recipe)',
      ),
    );
  });

  it('refuses to add a recipe the slot has, writing nothing', async () => {
    const { el, fixture, edits, grocery } = await render('- [ ] Mon dinner: leftovers + [[Dal]]\n');
    buttonNamed(el, 'Change Mon dinner, Oct 19: leftovers + Dal').click();
    await fixture.whenStable();
    el.querySelector<HTMLInputElement>('input[list="recipe-names"]')!.value = 'dal';
    buttonNamed(el, 'Add to Mon dinner').click();
    await fixture.whenStable();
    expect(edits).toEqual([]);
    expect(grocery.replan).not.toHaveBeenCalled();
    expect(el.querySelector('[role="status"]')?.textContent?.trim()).toBe(
      'Dal is in Mon dinner already.',
    );
  });

  it('removes one dish, keeping the rest as typed, focus back on the slot (#389)', async () => {
    const soup: NoteRecord = { ...noteRecord('r-soup', ''), kind: 'recipe', title: 'Soup' };
    const typed = '- [ ] Mon dinner: [[Dal]] (half recipe) + rice + [[Soup]] (x2)\r\n';
    const { el, fixture, edits, grocery } = await render(typed, [soup]);
    grocery.replan.mockReturnValue({ added: 0, removed: 2 });
    buttonNamed(el, 'Change Mon dinner, Oct 19: Dal (half recipe) + rice + Soup (x2)').click();
    await fixture.whenStable();
    const removes = [...el.querySelectorAll<HTMLButtonElement>('.remove button')];
    expect(removes.map((b) => [b.getAttribute('aria-label'), b.textContent?.trim()])).toEqual([
      ['Remove Dal from Mon dinner', 'Remove Dal'],
      ['Remove Soup from Mon dinner', 'Remove Soup'],
    ]);
    removes[1].click();
    expect(edits.pop()).toBe('- [ ] Mon dinner: [[Dal]] (half recipe) + rice\r\n');
    expect(grocery.replan).toHaveBeenLastCalledWith(
      '2026-10-19',
      expect.objectContaining({
        dishes: [
          { recipe: 'Dal', ratio: 0.5 },
          { recipe: 'Soup', ratio: 2 },
        ],
      }),
      expect.objectContaining({ dishes: [{ recipe: 'Dal', ratio: 0.5 }] }),
      'Mon',
      [],
    );
    await fixture.whenStable();
    expect(el.querySelector('[role="status"]')?.textContent?.trim()).toBe(
      'Took Soup out of Mon dinner. Took 2 lines off the grocery list.',
    );
    expect(document.activeElement).toBe(
      buttonNamed(el, 'Change Mon dinner, Oct 19: Dal (half recipe) + rice'),
    );
    // The last dish out leaves the words.
    buttonNamed(el, 'Change Mon dinner, Oct 19: Dal (half recipe) + rice').click();
    await fixture.whenStable();
    buttonNamed(el, 'Remove Dal from Mon dinner').click();
    expect(edits.pop()).toBe('- [ ] Mon dinner: rice\r\n');
    await fixture.whenStable();
    expect(document.activeElement).toBe(buttonNamed(el, 'Change Mon dinner, Oct 19: rice'));
  });

  it('asks how every dish went, and notes the answer in each one’s Notes (#389)', async () => {
    const soup: NoteRecord = { ...noteRecord('r-soup', ''), kind: 'recipe', title: 'Soup' };
    const { el, fixture, notes, grocery } = await render('- [ ] Mon dinner: [[Dal]] + [[Soup]]\n', [
      soup,
    ]);
    const box = el.querySelector<HTMLInputElement>('input[aria-label="Made Mon dinner, Oct 19"]')!;
    box.checked = true;
    box.dispatchEvent(new Event('change'));
    await fixture.whenStable();
    expect(grocery.made).toHaveBeenCalledWith(
      expect.objectContaining({ dishes: [{ recipe: 'Dal' }, { recipe: 'Soup' }] }),
    );
    const input = el.querySelector<HTMLInputElement>(
      'input[aria-label="How did Dal and Soup go?"]',
    )!;
    input.value = 'Both good';
    buttonNamed(el, 'Save').click();
    expect(notes.addRecipeNote).toHaveBeenCalledWith('r-dal', '- Oct 19: Both good');
    expect(notes.addRecipeNote).toHaveBeenCalledWith('r-soup', '- Oct 19: Both good');
  });

  it('keeps a slot naming no recipe that exists a button, not a link', async () => {
    const { el } = await render('- [ ] Mon dinner: [[Not a recipe yet]]\n- [ ] Tue dinner: out\n');
    expect(el.querySelector('a.recipe')).toBeNull();
    expect(buttonNamed(el, 'Change Mon dinner, Oct 19: Not a recipe yet')).toBeDefined();
  });

  it('asks about a made delivery, or asks again later', async () => {
    const { el, fixture, edits, reminders } = await render(body);
    const answer = el.querySelector<HTMLInputElement>(
      'input[aria-label="What was it, and from where?"]',
    )!;
    expect(answer).not.toBeNull();
    buttonNamed(el, 'Ask me later').click();
    await fixture.whenStable();
    expect(reminders.add).toHaveBeenCalledWith({
      text: 'What was it, and from where? (Tue dinner, Oct 20)',
      dueAt: T + 60 * 60 * 1000,
      noteId: 'meals-2026-10-19',
    });
    expect(el.querySelector('input[aria-label="What was it, and from where?"]')).toBeNull();
    expect(edits).toEqual([]);
  });

  it('logs what a delivery was under its slot', async () => {
    const again = await render(body);
    const input = again.el.querySelector<HTMLInputElement>(
      'input[aria-label="What was it, and from where?"]',
    )!;
    input.value = 'dandan noodles from Ma’s';
    buttonNamed(again.el, 'Save').click();
    expect(again.edits.pop()).toContain('- [x] Tue dinner: delivery\n  - dandan noodles from Ma’s');
  });

  // Review of #398 (2026-12-06): a made dinner held, never dropped, while
  // this device cannot tell where on hand is; the held line says so.
  it('says a made dinner is held, and never that nothing was used', async () => {
    const { el, fixture, grocery } = await render('- [ ] Mon dinner: [[Dal]]\n');
    grocery.made.mockReturnValueOnce({ held: 'Held.' });
    grocery.onHandStatus.set('1 change to On hand is held until this device has opened your data.');
    const box = el.querySelector<HTMLInputElement>('input[aria-label="Made Mon dinner, Oct 19"]')!;
    box.checked = true;
    box.dispatchEvent(new Event('change'));
    await fixture.whenStable();
    expect(grocery.made).toHaveBeenCalled();
    expect(el.textContent).not.toContain('Used up');
    expect(el.querySelector('app-on-hand-held [role="status"]')?.textContent?.trim()).toBe(
      '1 change to On hand is held until this device has opened your data.',
    );
  });

  it('ticks a dinner made, and notes a recipe’s in its Notes too', async () => {
    const { el, fixture, edits, notes, grocery } = await render('- [ ] Mon dinner: [[Dal]]\n');
    const box = el.querySelector<HTMLInputElement>('input[aria-label="Made Mon dinner, Oct 19"]')!;
    box.checked = true;
    box.dispatchEvent(new Event('change'));
    await fixture.whenStable();
    expect(edits.pop()).toBe('- [x] Mon dinner: [[Dal]]\n');
    // What it used is no longer on hand (#131).
    expect(grocery.made).toHaveBeenCalledWith(expect.objectContaining({ recipe: 'Dal' }));
    expect(el.querySelector('[role="status"]')?.textContent).toContain('Used up: onions.');
    const input = el.querySelector<HTMLInputElement>('input[aria-label="How did Dal go?"]')!;
    input.value = 'Good, more lemon';
    buttonNamed(el, 'Save').click();
    expect(notes.addRecipeNote).toHaveBeenCalledWith('r-dal', '- Oct 19: Good, more lemon');
  });

  it('suggests recipes for the day, and plans one in a tap (#132)', async () => {
    const soup: NoteRecord = {
      ...noteRecord('r-soup', '## Ingredients\n\n- 2 onions\n- 1 l stock\n'),
      kind: 'recipe',
      title: 'Soup',
    };
    const { el, fixture, edits, grocery } = await render('- [ ] Mon dinner:\n', [soup]);
    // What is on hand comes from GroceryService (the pantry note, or
    // stock once moved, #392 stage 3).
    grocery.notShopped.set(new Set(['onions']));
    buttonNamed(el, 'Change Mon dinner, Oct 19: nothing planned').click();
    await fixture.whenStable();
    // Dal has no ingredients written yet, so only Soup is suggested.
    const ideas = el.querySelector('ul[aria-label="Suggestions for Mon dinner, Oct 19"]')!;
    expect(ideas.textContent?.replace(/\s+/g, ' ').trim()).toBe('Soup needs stock');
    buttonNamed(el, 'Plan Soup').click();
    expect(edits.pop()).toBe('- [ ] Mon dinner: [[Soup]]\n');
  });
});
