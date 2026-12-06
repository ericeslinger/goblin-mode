import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { type NeedRow, TO_SORT, type WeekList } from '@mossgoblin/schema';
import { ComputedList } from './computed-list';
import { ShoppingService } from './shopping.service';

// The computed list's screen (#392 stage 4a, 2026-12-06), over a stand-in
// ShoppingService: what it draws and which act each control makes.

const need = (r: Partial<NeedRow> & { key: string; words: string; section: string }): NeedRow => ({
  kind: 'need',
  dishes: ['Shakshuka (Mon)'],
  dishKeys: ['Mon-dinner-x'],
  lines: [`${r.words} (Shakshuka (Mon))`],
  state: 'open',
  ...r,
});

function weekList(rows: NeedRow[], enough: NeedRow[] = []): WeekList {
  const names = [...new Set(rows.map((r) => r.section))];
  const sections = names.map((name) => ({ name, rows: rows.filter((r) => r.section === name) }));
  return { sections, enough, rows: sections.flatMap((s) => s.rows) };
}

function setup(list: WeekList | undefined, missed: string[] = []) {
  const shopping = {
    list: signal(list),
    missed: signal(missed),
    weekly: vi.fn(() => false),
    everyWeek: vi.fn((): string | undefined => undefined),
    tick: vi.fn(() => undefined),
    skip: vi.fn(() => undefined),
    want: vi.fn(() => undefined),
    addOwn: vi.fn((): string | undefined => undefined),
    moveSection: vi.fn(() => undefined),
    done: vi.fn(() => ({ cleared: { 'i-onions': { state: 'bought' } }, outcome: { done: [] } })),
    undo: vi.fn(() => undefined),
  };
  TestBed.configureTestingModule({
    imports: [ComputedList],
    providers: [provideRouter([]), { provide: ShoppingService, useValue: shopping }],
  });
  const fixture = TestBed.createComponent(ComputedList);
  document.body.appendChild(fixture.nativeElement);
  fixture.detectChanges();
  const el = fixture.nativeElement as HTMLElement;
  return { fixture, el, shopping };
}

const button = (el: HTMLElement, name: string) =>
  [...el.querySelectorAll('button')].find(
    (b) => (b.getAttribute('aria-label') ?? b.textContent!.trim()) === name,
  ) as HTMLButtonElement | undefined;

describe('ComputedList (#392 stage 4a)', () => {
  const onions = need({ key: 'i-onions', words: '2 onions', section: 'Produce' });
  const milk = need({ key: 'i-milk', words: 'quart milk', measure: '3 cups', section: 'Dairy' });
  const zaatar = need({ key: 'i-x', words: "1 tbsp za'atar", section: TO_SORT, item: "za'atar" });
  const eggs = need({ key: 'i-eggs', words: '6 eggs', section: 'Dairy', have: true });

  it('says the list is opening until it has', () => {
    const { el } = setup(undefined);
    expect(el.querySelector('[role="status"]')?.textContent).toContain('Opening the list');
  });

  it('draws each section’s rows, the measure small, To sort last with a link', () => {
    const { el } = setup(weekList([milk, onions, zaatar]));
    expect([...el.querySelectorAll('h2')].map((h) => h.textContent!.trim())).toEqual([
      'Dairy',
      'Produce',
      TO_SORT,
    ]);
    const labels = [...el.querySelectorAll('label.tick')].map((l) => l.textContent!.trim());
    expect(labels.map((l) => l.replace(/\s+/g, ' '))).toEqual([
      'quart milk 3 cups',
      '2 onions',
      "1 tbsp za'atar",
    ]);
    const sort = el.querySelector('a[aria-label^="Sort"]') as HTMLAnchorElement;
    expect(sort.getAttribute('href')).toContain('/kitchen/ingredients?add=za');
    // To sort does not move; the others do, never past either end.
    expect(button(el, `Move ${TO_SORT} up`)).toBeUndefined();
    expect(button(el, 'Move Dairy up')!.disabled).toBe(true);
    expect(button(el, 'Move Produce down')!.disabled).toBe(true);
  });

  it('ticks a row with its whole row, skips it, and shows its dishes when asked', () => {
    const { el, fixture, shopping } = setup(weekList([onions]));
    const box = el.querySelector('input[type="checkbox"]') as HTMLInputElement;
    box.click();
    expect(shopping.tick).toHaveBeenCalledWith(onions, true);
    button(el, "Don't need 2 onions")!.click();
    expect(shopping.skip).toHaveBeenCalledWith(onions, true);
    const dishes = button(el, 'Which dishes want 2 onions')!;
    expect(dishes.getAttribute('aria-expanded')).toBe('false');
    // What it controls is there, hidden, before it opens (review of #399).
    const lines = el.querySelector<HTMLElement>(`#${dishes.getAttribute('aria-controls')}`)!;
    expect(lines.hidden).toBe(true);
    dishes.click();
    fixture.detectChanges();
    expect(dishes.getAttribute('aria-expanded')).toBe('true');
    expect(lines.hidden).toBe(false);
    expect(el.querySelector('.lines')?.textContent).toContain('2 onions (Shakshuka (Mon))');
  });

  it('sinks what is bought to Got it, with Done shopping and Undo', () => {
    const { el, fixture, shopping } = setup(weekList([{ ...onions, state: 'bought' }, milk]));
    expect(el.querySelector('#computed-got-it')).not.toBeNull();
    const got = el.querySelector('.got input') as HTMLInputElement;
    expect(got.checked).toBe(true);
    got.click();
    expect(shopping.tick).toHaveBeenCalledWith({ ...onions, state: 'bought' }, false);
    button(el, 'Done shopping')!.click();
    fixture.detectChanges();
    expect(shopping.done).toHaveBeenCalled();
    button(el, 'Undo')!.click();
    expect(shopping.undo).toHaveBeenCalledWith({ 'i-onions': { state: 'bought' } });
  });

  it('lists Check you have enough with Put on the list', () => {
    const { el, shopping } = setup(weekList([onions], [eggs]));
    expect(el.querySelector('#computed-enough-head')?.textContent).toBe('Check you have enough');
    button(el, 'Put 6 eggs on the list')!.click();
    expect(shopping.want).toHaveBeenCalledWith(eggs);
  });

  it('adds his own item with its section, and says a refusal', () => {
    const { el, fixture, shopping } = setup(weekList([onions]));
    const [text, section] = [...el.querySelectorAll('form.add input')] as HTMLInputElement[];
    text.value = 'candles';
    section.value = 'Party';
    button(el, 'Add')!.click();
    expect(shopping.addOwn).toHaveBeenCalledWith('candles', 'Party');
    expect(text.value).toBe('');
    shopping.addOwn.mockReturnValueOnce('Say what to add.');
    button(el, 'Add')!.click();
    fixture.detectChanges();
    expect(el.textContent).toContain('Say what to add.');
  });

  it('moves a section with its buttons', () => {
    const { el, shopping } = setup(weekList([milk, onions]));
    button(el, 'Move Produce up')!.click();
    expect(shopping.moveSection).toHaveBeenCalledWith('Produce', -1, ['Dairy', 'Produce']);
  });

  // Review of #399 (2026-12-06): focus never falls to the page, the
  // status line is there from the start, and what is short is said.
  describe('focus and what it says', () => {
    const garlic = need({ key: 'i-garlic', words: '3 cloves garlic', section: 'Produce' });

    it('has its status line from the start, empty', () => {
      const { el } = setup(weekList([onions]));
      const status = el.querySelector('[role="status"]')!;
      expect(status.textContent!.trim()).toBe('');
    });

    it('moves focus after a tick to the next row, else the next heading, else the add field', async () => {
      const { el, fixture, shopping } = setup(weekList([milk, onions, garlic]));
      const box = (key: string) => el.querySelector<HTMLInputElement>(`[id="tick-${key}"]`)!;
      box('i-garlic').click();
      shopping.list.set(weekList([milk, onions, { ...garlic, state: 'bought' }]));
      await fixture.whenStable();
      expect(document.activeElement).toBe(box('i-onions'));
      box('i-onions').click();
      shopping.list.set(
        weekList([milk, { ...onions, state: 'bought' }, { ...garlic, state: 'bought' }]),
      );
      await fixture.whenStable();
      // Produce is gone: the heading of the section before it, Dairy.
      expect(document.activeElement?.textContent?.trim()).toBe('Dairy');
      box('i-milk').click();
      shopping.list.set(
        weekList([
          { ...milk, state: 'bought' },
          { ...onions, state: 'bought' },
          { ...garlic, state: 'bought' },
        ]),
      );
      await fixture.whenStable();
      expect(document.activeElement?.id).toBe('computed-add');
    });

    it("keeps focus on Don't need as its label changes", async () => {
      const { el, fixture, shopping } = setup(weekList([onions]));
      const toggle = button(el, "Don't need 2 onions")!;
      toggle.focus();
      toggle.click();
      shopping.list.set(weekList([{ ...onions, state: 'skipped' }]));
      await fixture.whenStable();
      expect(button(el, 'Need 2 onions after all')).toBe(toggle);
      expect(document.activeElement).toBe(toggle);
    });

    it('moves focus to Undo after Done shopping, and says the list is cleared', async () => {
      const { el, fixture } = setup(weekList([{ ...onions, state: 'bought' }]));
      button(el, 'Done shopping')!.click();
      await fixture.whenStable();
      expect(document.activeElement).toBe(button(el, 'Undo'));
      expect(el.querySelector('[role="status"]')!.textContent).toContain('List cleared.');
    });

    it('says which slots could not be read, and the bought rows the week wants more of', () => {
      const { el } = setup(
        weekList([
          { ...onions, more: true },
          { ...milk, kind: 'own', notWeekly: true, lines: [] },
        ]),
        ['Tue lunch', 'Wed dinner'],
      );
      expect(el.textContent).toContain('2 dishes could not be read (Tue lunch, Wed dinner)');
      expect(el.textContent).toContain('Bought, and more is wanted now.');
      expect(el.textContent).toContain('not every week yet');
    });

    it("puts a row on every week's list", () => {
      const { el, shopping } = setup(weekList([onions]));
      button(el, 'Every week: 2 onions')!.click();
      expect(shopping.everyWeek).toHaveBeenCalledWith(onions, true);
    });
  });
});
