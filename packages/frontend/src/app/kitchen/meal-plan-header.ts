import {
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { plainText } from '@mossgoblin/editor/grammar';
import {
  type Slot,
  addDays,
  addDish,
  addSlotNote,
  localDate,
  type Suggestion,
  suggestRecipes,
  mealLabel,
  normalizeName,
  planSlots,
  removeDish,
  setMade,
  setSlot,
  shortDate,
  slotParts,
} from '@mossgoblin/schema';
import { Icon } from '../home/icon';
import { NOW } from '../platform/platform';
import { readPlan, weekLabel, wordlessLine } from './kitchen-lines';
import { GroceryService, type ReplanOutcome } from './grocery.service';
import { OnHandHeld } from './on-hand-held';
import { IngredientsService } from './ingredients.service';
import { RemindersService } from '../reminders/reminders.service';
import { NotesService, type NoteRecord } from '../notes/notes.service';

/** What planning did to the grocery list, said under the week. */
function groceryNote(changed: ReplanOutcome): string {
  if (!changed || 'computed' in changed) return '';
  if ('held' in changed) return changed.held;
  const { added, removed } = changed;
  const lines = (n: number) => `${n} ${n === 1 ? 'line' : 'lines'}`;
  if (added && removed) return `Grocery list: ${lines(added)} on, ${lines(removed)} off.`;
  if (added) return `Added ${lines(added)} to the grocery list.`;
  if (removed) return `Took ${lines(removed)} off the grocery list.`;
  return '';
}

/** An hour, for "ask me later". */
const LATER_MS = 60 * 60 * 1000;

/**
 * A meal plan's week (#129), which since #288 (2026-11-15) is the
 * Meals tab's screen, the plan's text behind Edit as text: the week
 * between Previous and Next week, then the slots. Tap one to plan a
 * recipe, delivery or out, or to clear it; tick it made. Once a dinner
 * is made it asks how it went (for a delivery, what it was and from
 * where), and the answer goes under the slot, and for a recipe in its
 * Notes too; "Later" asks again in an hour through a reminder. The text
 * stays the source of truth: every change is an edit of it, emitted to
 * the editor, so typing there is kept.
 */
@Component({
  selector: 'app-meal-plan-header',
  imports: [Icon, OnHandHeld, RouterLink],
  template: `
    <section class="plan" aria-label="Meal plan">
      <!-- A plan with no first day has no week to draw: all it holds
           shows under Also in this plan (2026-11-16). -->
      @if (start()) {
        <!-- One row (#288, 2026-11-15): the week between its neighbours. -->
        <nav class="weeks" aria-label="Weeks">
          <a class="step" [routerLink]="['/kitchen', previous()]" aria-label="Previous week"
            ><app-icon name="chevron-left" [size]="22"
          /></a>
          <h2 class="week">{{ week() }}</h2>
          <a class="step" [routerLink]="['/kitchen', next()]" aria-label="Next week"
            ><app-icon name="chevron" [size]="22"
          /></a>
        </nav>
      }
      <div class="week-links">
        @if (grocery.listWhere() === 'computed') {
          <!-- Computed (#392 stage 4a): the list is the Shopping screen. -->
          <a class="secondary" routerLink="/kitchen/shopping">Grocery list</a>
        } @else if (grocery.listId(); as list) {
          <a class="secondary" [routerLink]="['/n', list]">Grocery list</a>
        } @else {
          <button type="button" class="secondary" (click)="makeList()">
            Make the grocery list
          </button>
        }
        <button type="button" class="secondary" (click)="openPantry()">On hand</button>
      </div>
      <datalist id="recipe-names">
        @for (r of recipes(); track r.id) {
          <option [value]="r.title"></option>
        }
      </datalist>
      @if (start()) {
        <ul class="slots" aria-label="Meals">
          @for (s of slots(); track s.line) {
            <li
              [class.today]="s.date === today()"
              [attr.aria-current]="s.date === today() ? 'date' : null"
            >
              <div class="row">
                <!-- Its tap area on a touch screen (2026-11-15). -->
                <label class="tick">
                  <input
                    type="checkbox"
                    [checked]="s.made"
                    [attr.aria-label]="'Made ' + label(s)"
                    (change)="tick(s, $any($event.target).checked)"
                  />
                </label>
                <!-- Separators in the text, so the day, Today and the dinner
                   never read run together; the comma is not drawn. -->
                <span class="when">{{ label(s) }}</span>
                @if (s.date === today()) {
                  <span class="visually-hidden">{{ ', ' }}</span>
                  <span class="today-word">Today</span>
                }
                <span class="visually-hidden">{{ ': ' }}</span>
                @if (editing() === s.line) {
                  <span class="edit">
                    <input
                      #pick
                      list="recipe-names"
                      placeholder="A recipe"
                      [attr.aria-label]="'Recipe for ' + label(s)"
                      [value]="s.recipe ?? ''"
                      (keydown.enter)="choose(s, pick.value)"
                    />
                    <button
                      type="button"
                      [attr.aria-describedby]="replaces(s) ? 'replaces-' + s.line : null"
                      (click)="choose(s, pick.value)"
                    >
                      Plan it
                    </button>
                    <!-- One dish more, the rest kept (#389, 2026-12-05):
                         beside Plan it, which replaces. -->
                    @if (s.kind !== 'empty') {
                      <!-- How much of the one added, as the line's own words,
                           which the grocery list reads (#389). -->
                      <label class="much">
                        How much
                        <select #much>
                          <option value="">Whole recipe</option>
                          <option value="(half recipe)">Half recipe</option>
                          <option value="(double)">Double</option>
                        </select>
                      </label>
                      <button type="button" class="add" (click)="add(s, pick.value, much.value)">
                        Add to {{ meal(s) }}
                      </button>
                    }
                    <button type="button" (click)="set(s, 'delivery')">Delivery</button>
                    <button type="button" (click)="set(s, 'out')">Out</button>
                    <button type="button" (click)="set(s, '')">Clear</button>
                    <button type="button" (click)="editing.set(undefined)">Cancel</button>
                  </span>
                  @if (replaces(s)) {
                    <!-- A slot of several parts (#389, 2026-12-05): planning
                         takes the place of all of them, said before it is
                         picked, so no dish goes unseen; Add keeps them, and
                         each dish can be taken out alone. -->
                    <p class="muted replaces" [id]="'replaces-' + s.line">
                      Planning replaces the whole slot: {{ sentence(plain(s.text)) }} Add to
                      {{ meal(s) }} keeps it.
                    </p>
                    <span class="remove">
                      @for (d of s.dishes; track $index) {
                        <button
                          type="button"
                          [attr.aria-label]="'Remove ' + d.recipe + ' from ' + meal(s)"
                          (click)="remove(s, d.recipe)"
                        >
                          Remove {{ d.recipe }}
                        </button>
                      }
                    </span>
                  }
                  @if (suggestionsFor(s); as ideas) {
                    @if (ideas.length) {
                      <ul class="ideas" [attr.aria-label]="'Suggestions for ' + label(s)">
                        @for (idea of ideas; track idea.id) {
                          <li>
                            <button
                              type="button"
                              class="link"
                              [attr.aria-label]="'Plan ' + idea.title"
                              [attr.aria-describedby]="replaces(s) ? 'replaces-' + s.line : null"
                              (click)="set(s, '[[' + idea.title + ']]')"
                            >
                              {{ idea.title }}
                            </button>
                            <span class="muted">{{
                              idea.missing.length
                                ? 'needs ' + idea.missing.join(', ')
                                : 'all on hand'
                            }}</span>
                          </li>
                        }
                      </ul>
                    }
                  }
                } @else if (shown(s); as parts) {
                  <!-- A planned recipe links to it (Eric, 2026-11-26);
                     changing the slot is its own button then. Each
                     dish links to its own recipe (#389, 2026-12-05). -->
                  <span class="dishes">
                    @for (p of parts; track $index) {
                      @if (!$first) {
                        <span class="plus">{{ ' + ' }}</span>
                      }
                      @if (p.id) {
                        <a class="recipe" [routerLink]="['/n', p.id]">{{ plain(p.text) }}</a>
                      } @else {
                        <span>{{ plain(p.text) }}</span>
                      }
                    }
                  </span>
                  <button
                    type="button"
                    class="change"
                    [attr.data-slot]="s.line"
                    [attr.aria-label]="'Change ' + label(s) + ': ' + plain(s.text)"
                    (click)="editing.set(s.line); refused.set('')"
                  >
                    Change
                  </button>
                } @else {
                  <!-- The slot's plain words (#285): [[Dal]] reads Dal. -->
                  <button
                    type="button"
                    class="what"
                    [attr.data-slot]="s.line"
                    [attr.aria-label]="
                      'Change ' + label(s) + ': ' + (plain(s.text) || 'nothing planned')
                    "
                    (click)="editing.set(s.line); refused.set('')"
                  >
                    {{ plain(s.text) || 'Nothing planned' }}
                  </button>
                }
              </div>
              @for (n of s.notes; track $index) {
                <p class="note">{{ plain(n) }}</p>
              }
              @if (asking(s)) {
                <div class="ask">
                  <label>
                    {{ question(s) }}
                    <input #answer [attr.aria-label]="question(s)" />
                  </label>
                  <button type="button" (click)="log(s, answer.value)">Save</button>
                  <button type="button" (click)="later(s)">Ask me later</button>
                </div>
              }
            </li>
          }
        </ul>
      }
      @if (refused()) {
        <p class="muted" role="status">{{ refused() }}</p>
      }
      <app-on-hand-held />
      @if (extras().length || wordless()) {
        <!-- What the week cannot draw stays in sight (#288): plain words,
             and a count of the lines with none (2026-11-16). -->
        <section class="extras" aria-labelledby="plan-extras">
          <h3 id="plan-extras">Also in this plan</h3>
          @if (extras().length) {
            <ul aria-labelledby="plan-extras">
              @for (x of extras(); track x.line) {
                <li>{{ x.words }}</li>
              }
            </ul>
          }
          <p class="more-lines">
            @if (wordless()) {
              {{ wordless() }}
              <span aria-hidden="true">{{ ' · ' }}</span>
            }
            <button type="button" class="link" (click)="editText.emit()">Edit as text</button>
          </p>
        </section>
      }
    </section>
  `,
  styles: `
    .plan {
      padding: var(--space-2) var(--space-3);
      border-bottom: 1px solid var(--rule);
      font-size: 14px;
    }
    /* The week between its neighbours, one row, centred (#288). */
    .weeks {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: var(--space-2);
    }
    .step {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex: none;
      width: 44px;
      height: 44px;
      border-radius: var(--radius-control);
      color: var(--ink);
    }
    .step:hover {
      background: var(--chip-bg);
    }
    .week {
      margin: 0;
      min-width: 0;
      font-size: 17px;
      text-align: center;
    }
    .week-links {
      display: flex;
      justify-content: center;
      gap: var(--space-2);
      margin: var(--space-1) 0 var(--space-2);
    }
    a {
      color: var(--accent);
    }
    /* Secondary: the outline kind, a link drawn the same (#288). */
    .week-links .secondary {
      display: inline-flex;
      align-items: center;
      font: inherit;
      padding: 6px 12px;
      color: var(--ink);
      background: var(--surface);
      border: var(--border) solid var(--rule);
      border-radius: var(--radius-control);
      text-decoration: none;
      white-space: nowrap;
    }
    @media (pointer: coarse) {
      .week-links .secondary {
        min-height: 44px;
      }
    }
    /* Today, tinted, and said in words as well (#288). */
    li.today {
      margin: 0 calc(-1 * var(--space-2));
      padding-left: var(--space-2);
      padding-right: var(--space-2);
      background: var(--chip-bg);
      border-radius: var(--radius-control);
    }
    .today-word {
      padding: 0 6px;
      font-size: 12px;
      font-weight: 600;
      color: var(--ink);
      border: 1px solid var(--rule);
      border-radius: var(--radius-pill);
    }
    .extras {
      margin-top: var(--space-3);
    }
    .extras h3 {
      margin: 0 0 var(--space-1);
      font-size: 14px;
      color: var(--quiet);
    }
    .extras li {
      color: var(--quiet);
    }
    .more-lines {
      margin: var(--space-2) 0 0;
      color: var(--quiet);
    }
    ul {
      list-style: none;
      margin: 0;
      padding: 0;
    }
    li {
      padding: var(--space-1) 0;
      border-bottom: 1px solid var(--rule);
    }
    li.today .when {
      font-weight: 600;
    }
    .row,
    .edit,
    .ask {
      display: flex;
      flex-wrap: wrap;
      gap: var(--space-2);
      align-items: center;
    }
    .when {
      min-width: 6.5em;
      color: var(--quiet);
    }
    /* The text kind is global (styles.css); here it is underlined. */
    .link {
      text-decoration: underline;
    }
    .tick {
      display: contents;
    }
    /* A 22 px box in a 44 px tap area that takes no more room than the
       box does (2026-11-15). */
    @media (pointer: coarse) {
      .tick {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 44px;
        height: 44px;
        /* Short of the gap on the right, so the day's name does not
           cover the area's edge. */
        margin: -11px -8px -11px -11px;
        cursor: pointer;
      }
      .tick input {
        width: 22px;
        height: 22px;
        margin: 0;
      }
    }
    .what {
      font: inherit;
      color: var(--ink);
      background: none;
      border: 0;
      padding: var(--space-1) 0;
      text-align: left;
      cursor: pointer;
      flex: 1;
    }
    /* The slot's dishes, each its own link (#389), wrapping as words do. */
    .dishes {
      flex: 1;
      padding: var(--space-1) 0;
    }
    /* In the ink, underlined: the accent on Today's tint falls short
       of 4.5 to 1 in three light themes (review of #342). */
    .recipe {
      color: var(--ink);
      text-decoration: underline;
    }
    .replaces {
      flex-basis: 100%;
      margin: 0 0 0 2em;
    }
    /* A button a dish (#389), wrapping on a phone. */
    .remove {
      flex-basis: 100%;
      display: flex;
      flex-wrap: wrap;
      gap: var(--space-2);
      margin: 0 0 0 2em;
    }
    .ideas {
      flex-basis: 100%;
      display: grid;
      gap: var(--space-1);
      margin: var(--space-1) 0 0 2em;
    }
    .note {
      margin: 0 0 0 2em;
      color: var(--quiet);
    }
    .ask {
      margin: var(--space-1) 0 0 2em;
    }
    .ask label {
      display: flex;
      flex-wrap: wrap;
      gap: var(--space-2);
      align-items: center;
    }
    .much {
      display: inline-flex;
      align-items: center;
      gap: var(--space-1);
    }
    input:not([type='checkbox']),
    select,
    button:not(.what):not(.link):not(.secondary) {
      font: inherit;
      color: var(--ink);
      background: var(--surface);
      border: var(--border) solid var(--rule);
      border-radius: var(--radius-control);
      padding: var(--space-1) var(--space-2);
    }
    .muted {
      color: var(--quiet);
    }
    /* Suggestions part by what their tap areas add (2026-11-15). */
    @media (pointer: coarse) {
      .ideas {
        row-gap: 24px;
      }
      .dishes {
        display: inline-flex;
        flex-wrap: wrap;
        align-items: center;
        column-gap: 0.25em;
        padding: 0;
      }
      .recipe {
        display: inline-flex;
        align-items: center;
        min-height: 44px;
      }
      .change,
      .add,
      .much select,
      .remove button {
        min-height: 44px;
      }
    }
  `,
})
export class MealPlanHeader {
  readonly note = input.required<NoteRecord>();
  /** The plan's text as the editor has it, typing included. */
  readonly body = input.required<string>();
  /** The plan's new text, for the editor to show and save. */
  readonly edited = output<string>();
  /** Edit as text (#288), from the lines the week shows as plain words. */
  readonly editText = output<void>();

  private readonly notes = inject(NotesService);
  protected readonly grocery = inject(GroceryService);
  private readonly ingredients = inject(IngredientsService);
  private readonly router = inject(Router);
  private readonly reminders = inject(RemindersService);
  private readonly now = inject(NOW);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);

  /**
   * A slot's plain words, shown, never stored: the text stays as typed
   * (#285). Kept per text: the header redraws with every keystroke in a
   * plan note, and a week's slots rarely change.
   */
  protected readonly plain = (text: string): string => {
    let known = this.plainOf.get(text);
    if (known === undefined) {
      if (this.plainOf.size >= 200) this.plainOf.clear();
      known = plainText(text);
      this.plainOf.set(text, known);
    }
    return known;
  };
  private readonly plainOf = new Map<string, string>();
  protected readonly editing = signal<number | undefined>(undefined);
  protected readonly refused = signal('');
  /** Slots asked about later on this device, so the question waits. */
  private readonly deferred = signal<ReadonlySet<string>>(new Set());

  private readonly start = computed(() => this.note().periodStart ?? '');
  protected readonly slots = computed(() =>
    this.start() ? planSlots(this.body(), this.start()) : [],
  );
  /** "Week of Nov 16" (#288). */
  protected readonly week = computed(() => (this.start() ? weekLabel(this.start()) : ''));
  /** The plan's lines the week cannot draw, as plain words (#288). */
  /** How the week accounts for the plan's lines (#288, 2026-11-16). */
  private readonly reading = computed(() => readPlan(this.body(), this.start()));
  /** The plan's lines the week cannot draw, as plain words. */
  protected readonly extras = computed(() => this.reading().extras);
  /** "1 more line without words", or ''. */
  protected readonly wordless = computed(() => wordlessLine(this.reading().wordless.length));
  protected readonly previous = computed(() => addDays(this.start(), -7));
  protected readonly next = computed(() => addDays(this.start(), 7));
  protected readonly today = computed(() => localDate(this.now()));
  protected readonly recipes = computed(() =>
    this.notes
      .notes()
      .filter((n) => n.kind === 'recipe' && !n.archived)
      .sort((a, b) => a.title.localeCompare(b.title)),
  );

  /**
   * What is on hand, for suggestions (#132): the pantry's items, or the
   * ingredients' stock once the pantry has moved (#392 stage 3), and
   * what is never bought.
   */
  private readonly have = computed(() => this.grocery.notShopped());

  /** The top three recipes to cook on a slot's day (#132), keyed as the list keys. */
  protected suggestionsFor(s: Slot): Suggestion[] {
    const key = this.grocery.itemKey();
    return suggestRecipes(this.recipes(), this.notes.made(), this.have(), s.date, 3, key);
  }

  protected label(s: Slot): string {
    return `${s.day} ${s.meal}, ${shortDate(s.date)}`;
  }

  /** Words ending a sentence: a full stop after them, unless they end in one. */
  protected sentence(words: string): string {
    return /[.!?…]$/.test(words) ? words : `${words}.`;
  }

  /** "Sun dinner": the slot, as Add and Remove name it (#389). */
  protected meal(s: Slot): string {
    return `${s.day} ${s.meal}`;
  }

  protected question(s: Slot): string {
    if (s.kind === 'delivery') return `What was it, and from where?`;
    // Every dish (#389): "How did Chili and Cornbread go?"
    const names = s.dishes.map((d) => d.recipe);
    const named =
      names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0];
    return `How did ${named ?? 'it'} go?`;
  }

  /** A made dinner with nothing noted under it yet, not put off. */
  protected asking(s: Slot): boolean {
    return (
      s.made &&
      (s.kind === 'recipe' || s.kind === 'delivery') &&
      s.notes.length === 0 &&
      !this.deferred().has(this.key(s))
    );
  }

  protected tick(s: Slot, made: boolean): void {
    this.edited.emit(setMade(this.body(), this.start(), s.day, s.meal, made));
    // Made: what it used is no longer on hand (#131). Unticking puts nothing back.
    if (made && !s.made) {
      // Held, never dropped, while this device cannot yet tell where on
      // hand is (review of #398); the held line below says so.
      const used = this.grocery.made(s);
      this.refused.set(
        'done' in used && used.done.length ? `Used up: ${used.done.join(', ')}.` : '',
      );
    }
  }

  protected set(s: Slot, text: string): void {
    this.change(s, setSlot(this.body(), this.start(), s.day, s.meal, text));
  }

  /**
   * The plan with one slot changed: emitted to the editor, and the
   * grocery list follows (#130), dish by dish (#389): a dish gone takes
   * its untouched lines off, a new one's go on, one kept is left alone.
   * `said` comes before what the list did, in the status line.
   */
  private change(s: Slot, body: string, said = ''): void {
    this.editing.set(undefined);
    this.edited.emit(body);
    const slots = planSlots(body, this.start());
    const after = slots.find((x) => x.day === s.day && x.meal === s.meal);
    // Dinners already made need nothing more from the shop.
    const others = slots.filter((x) => x !== after && !x.made);
    const changed = this.grocery.replan(this.start(), s, after, mealLabel(s.day, s.meal), others);
    this.refused.set([said, groceryNote(changed)].filter(Boolean).join(' '));
  }

  /**
   * One recipe more in a slot (#389, 2026-12-05), after what it holds,
   * which stays as written, at the ratio picked ("(half recipe)",
   * "(double)", or none for a whole one); a recipe already there is
   * refused in words.
   * Focus goes back to the slot, as after Cancel.
   */
  protected add(s: Slot, name: string, much = ''): void {
    const recipe = this.recipeNamed(name);
    if (!recipe) return;
    const dish = `[[${recipe.title}]] ${much}`.trim();
    const next = addDish(this.body(), this.start(), s.day, s.meal, dish);
    if ('refused' in next) {
      this.refused.set(`${recipe.title} is in ${this.meal(s)} already.`);
      return;
    }
    this.change(s, next.body, `Added ${recipe.title} to ${this.meal(s)}.`);
    this.focusSlot(s);
  }

  /**
   * One dish out of a slot (#389, 2026-12-05), with its " + ": the rest
   * of the slot stays as written, words included.
   */
  protected remove(s: Slot, recipe: string): void {
    const next = removeDish(this.body(), this.start(), s.day, s.meal, recipe);
    if ('refused' in next) return;
    this.change(s, next.body, `Took ${recipe} out of ${this.meal(s)}.`);
    this.focusSlot(s);
  }

  /** Focus on the slot's own button once the week is drawn again. */
  private focusSlot(s: Slot): void {
    afterNextRender(
      () =>
        this.host.nativeElement
          .querySelector<HTMLButtonElement>(`button[data-slot="${s.line}"]`)
          ?.focus(),
      { injector: this.injector },
    );
  }

  /**
   * What is on hand (#131), made the first time. While it cannot be
   * opened (#364), On hand's tab instead: before the notes are here, it
   * opens the pantry once they are; with the pantry in Trash, it stays
   * on its opening line.
   */
  protected openPantry(): void {
    // Moved (#392 stage 3), or not heard yet: the tab, never the old note.
    if (this.ingredients.pantryMoved() !== false) {
      void this.router.navigate(['/kitchen/pantry']);
      return;
    }
    const id = this.notes.ensurePantry();
    void this.router.navigate(id ? ['/n', id] : ['/kitchen/pantry']);
  }

  protected makeList(): void {
    void this.router.navigate(['/n', this.grocery.makeList(this.start() || undefined)]);
  }

  /** A recipe by name: one that exists, or refused with a way to make it. */
  protected choose(s: Slot, name: string): void {
    const recipe = this.recipeNamed(name);
    if (recipe) this.set(s, `[[${recipe.title}]]`);
  }

  /** The recipe a name picks, or none, said in the status line when there is none. */
  private recipeNamed(name: string): NoteRecord | undefined {
    const wanted = name.trim();
    if (!wanted) return undefined;
    const id = this.notes.names().get(normalizeName(wanted));
    const recipe = id === undefined ? undefined : this.notes.find(id);
    if (recipe?.kind !== 'recipe') {
      this.refused.set(`No recipe is called “${wanted}”. Add it in Kitchen, Recipes first.`);
      return undefined;
    }
    this.refused.set('');
    return recipe;
  }

  protected log(s: Slot, answer: string): void {
    const text = answer.trim();
    if (!text) return;
    this.edited.emit(addSlotNote(this.body(), this.start(), s.day, s.meal, text));
    // Into every dish's Notes (#389), as log_meal does.
    const ids = new Set(s.dishes.map((d) => this.recipeId(d.recipe)));
    for (const id of ids) if (id) this.notes.addRecipeNote(id, `- ${shortDate(s.date)}: ${text}`);
  }

  /** The note of a recipe a slot names, when one exists. */
  private recipeId(name: string): string | undefined {
    const id = this.notes.names().get(normalizeName(name));
    return id && this.notes.find(id)?.kind === 'recipe' ? id : undefined;
  }

  /**
   * A slot's parts as the week draws them (#389), each dish with its
   * recipe's id when it exists; undefined when no part names one, so
   * the slot is tapped to plan as before.
   */
  protected shown(s: Slot): { text: string; id?: string }[] | undefined {
    if (!s.dishes.length) return undefined;
    const parts = slotParts(s.text).map((p) => ({
      text: p.text,
      id: p.recipe ? this.recipeId(p.recipe) : undefined,
    }));
    return parts.some((p) => p.id) ? parts : undefined;
  }

  /** Whether planning a slot replaces more than one part of it (#389). */
  protected replaces(s: Slot): boolean {
    return slotParts(s.text).length > 1;
  }

  /** Asks again in an hour, as a reminder that opens this plan. */
  protected later(s: Slot): void {
    this.reminders.add({
      text: `${this.question(s)} (${this.label(s)})`,
      dueAt: this.now() + LATER_MS,
      noteId: this.note().id,
    });
    this.deferred.update((d) => new Set([...d, this.key(s)]));
  }

  private key(s: Slot): string {
    return `${s.day} ${s.meal}`;
  }
}
