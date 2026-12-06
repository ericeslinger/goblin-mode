import {
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
} from '@angular/core';
import { RouterLink } from '@angular/router';
import {
  type PlanSlot,
  SLOT_MEALS,
  type SlotMeal,
  type Suggestion,
  addDays,
  localDate,
  ratioWords,
  shortDate,
  suggestRecipes,
  weekOutBody,
  weekdayOf,
} from '@mossgoblin/schema';
import { Icon } from '../home/icon';
import { NotesService, type NoteRecord } from '../notes/notes.service';
import { NOW } from '../platform/platform';
import { RemindersService } from '../reminders/reminders.service';
import { GroceryService } from './grocery.service';
import { weekLabel } from './kitchen-lines';
import { OnHandHeld } from './on-hand-held';
import { WeekService } from './week.service';

/** An hour, for "ask me later". */
const LATER_MS = 60 * 60 * 1000;

/** How much of a recipe Add puts in: its ratio, or a whole one. */
const MUCH: readonly { label: string; ratio?: number }[] = [
  { label: 'Whole recipe' },
  { label: 'Half recipe', ratio: 0.5 },
  { label: 'Double', ratio: 2 },
];

/**
 * A week of the meal plan as its record (#392 stage 4b, 2026-12-06;
 * DESIGN.md, Kitchen, The week as a record): the Meals tab once the plan
 * has moved. The week between Previous and Next week, then its slots in
 * day then meal order, each with its made box. Change a slot to plan a
 * recipe (by name, from the recipes), add one more or take one out,
 * write a few words instead, or mark it delivery or out; once made,
 * How did it go goes under the slot and into each recipe's Notes. Add a
 * meal puts a breakfast, lunch or made-ahead slot on a day. Every
 * change is one slot's merge through the weeks' service, never waiting
 * on the network. The week can be written out as a note to keep.
 */
@Component({
  selector: 'app-week-plan',
  imports: [Icon, OnHandHeld, RouterLink],
  template: `
    <section class="plan" aria-label="Meal plan">
      <nav class="weeks" aria-label="Weeks">
        <a class="step" [routerLink]="['/kitchen', previous()]" aria-label="Previous week"
          ><app-icon name="chevron-left" [size]="22"
        /></a>
        <h2 class="week">{{ week() }}</h2>
        <a class="step" [routerLink]="['/kitchen', next()]" aria-label="Next week"
          ><app-icon name="chevron" [size]="22"
        /></a>
      </nav>
      <div class="week-links">
        <a class="secondary" routerLink="/kitchen/shopping">Grocery list</a>
        <a class="secondary" routerLink="/kitchen/pantry">On hand</a>
      </div>
      <datalist id="week-recipe-names">
        @for (r of recipes(); track r.id) {
          <option [value]="r.title"></option>
        }
      </datalist>
      @if (!weeks.heardWeek(start())) {
        <p role="status">Opening the week…</p>
      } @else {
        <ul class="slots" aria-label="Meals">
          @for (s of slots(); track s.key) {
            <li
              [class.today]="s.date === today()"
              [attr.aria-current]="s.date === today() ? 'date' : null"
            >
              <div class="row">
                <label class="tick">
                  <input
                    type="checkbox"
                    [checked]="s.made"
                    [attr.aria-label]="'Made ' + label(s)"
                    (change)="tick(s, $any($event.target).checked)"
                  />
                </label>
                <span class="when">{{ label(s) }}</span>
                @if (s.date === today()) {
                  <span class="visually-hidden">{{ ', ' }}</span>
                  <span class="today-word">Today</span>
                }
                <span class="visually-hidden">{{ ': ' }}</span>
                @if (editing() === s.key) {
                  <span class="edit">
                    <input
                      #pick
                      list="week-recipe-names"
                      placeholder="A recipe, or a few words"
                      [attr.aria-label]="'Recipe for ' + label(s)"
                      (keydown.enter)="choose(s, pick.value)"
                    />
                    <button type="button" (click)="choose(s, pick.value)">Plan it</button>
                    @if (s.dishes.length || s.words) {
                      <label class="much">
                        How much
                        <select #muchPick>
                          @for (m of amounts; track m.label) {
                            <option [value]="$index">{{ m.label }}</option>
                          }
                        </select>
                      </label>
                      <button type="button" (click)="add(s, pick.value, +muchPick.value)">
                        Add to {{ meal(s) }}
                      </button>
                    }
                    <button type="button" (click)="words(s, pick.value)">Write as words</button>
                    <button type="button" (click)="kind(s, 'delivery')">Delivery</button>
                    <button type="button" (click)="kind(s, 'out')">Out</button>
                    <button type="button" (click)="clear(s)">Clear</button>
                    <button type="button" (click)="editing.set(undefined)">Cancel</button>
                  </span>
                  @if (s.dishes.length) {
                    <span class="remove">
                      @for (d of s.dishes; track d.recipe) {
                        <button
                          type="button"
                          [attr.aria-label]="'Remove ' + title(d.recipe) + ' from ' + meal(s)"
                          (click)="remove(s, d.recipe)"
                        >
                          Remove {{ title(d.recipe) }}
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
                              (click)="plan(s, idea.id)"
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
                } @else {
                  @if (s.dishes.length) {
                    <span class="dishes">
                      @for (d of s.dishes; track d.recipe) {
                        @if (!$first) {
                          <span class="plus">{{ ' + ' }}</span>
                        }
                        @if (titleOrNone(d.recipe); as t) {
                          <a class="recipe" [routerLink]="['/n', d.recipe]">{{ t }}</a>
                        } @else {
                          <span class="muted">a recipe not found</span>
                        }
                        @if (d.ratio !== undefined && d.ratio !== 1) {
                          <span class="muted">{{ ' ' + ratio(d.ratio) }}</span>
                        }
                      }
                      @if (s.words) {
                        <span>{{ ' + ' + s.words }}</span>
                      }
                    </span>
                  }
                  <button
                    type="button"
                    [class.what]="!s.dishes.length"
                    [class.change]="!!s.dishes.length"
                    [attr.data-slot]="s.key"
                    [attr.aria-label]="
                      'Change ' + label(s) + ': ' + (shown(s) || 'nothing planned')
                    "
                    (click)="editing.set(s.key); said.set('')"
                  >
                    {{ s.dishes.length ? 'Change' : s.words || 'Nothing planned' }}
                  </button>
                }
              </div>
              @for (n of s.notes; track $index) {
                <p class="note">{{ n }}</p>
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
        <!-- Breakfast, lunch or made ahead on one day (design 8): no
             setting, the slot is there once added. -->
        <div class="add-meal" role="group" aria-label="Add a meal">
          <label>
            Day
            <select #dayPick>
              @for (d of days(); track d.date) {
                <option [value]="d.date">{{ d.label }}</option>
              }
            </select>
          </label>
          <label>
            Meal
            <select #mealPick>
              @for (m of extraMeals(); track m) {
                <option [value]="m">{{ mealWord(m) }}</option>
              }
            </select>
          </label>
          <button type="button" (click)="addMeal(dayPick.value, $any(mealPick.value))">
            Add a meal
          </button>
        </div>
      }
      @if (said()) {
        <p class="muted" role="status">{{ said() }}</p>
      }
      <app-on-hand-held />
      @if (weeks.heardWeek(start())) {
        <p class="out">
          <button type="button" class="link" (click)="writeOut()">
            Write the week out as a plan note
          </button>
          @if (written(); as id) {
            <a [routerLink]="['/n', id]">Open it</a>
          }
        </p>
      }
    </section>
  `,
  styles: `
    .plan {
      padding: var(--space-2) var(--space-3);
      font-size: 14px;
    }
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
    .week {
      margin: 0;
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
    .week-links .secondary {
      display: inline-flex;
      align-items: center;
      padding: 6px 12px;
      color: var(--ink);
      background: var(--surface);
      border: var(--border) solid var(--rule);
      border-radius: var(--radius-control);
      text-decoration: none;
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
      border: 1px solid var(--rule);
      border-radius: var(--radius-pill);
    }
    .row,
    .edit,
    .ask,
    .add-meal,
    .remove {
      display: flex;
      flex-wrap: wrap;
      gap: var(--space-2);
      align-items: center;
    }
    .add-meal {
      margin-top: var(--space-2);
    }
    .when {
      min-width: 6.5em;
      color: var(--quiet);
    }
    .tick {
      display: contents;
    }
    .note {
      margin: 0 0 0 2em;
      color: var(--quiet);
    }
    .ask {
      margin: var(--space-1) 0 0 2em;
    }
    .link {
      text-decoration: underline;
    }
    .muted {
      color: var(--quiet);
    }
    input:not([type='checkbox']),
    select,
    button:not(.what):not(.link) {
      font: inherit;
      color: var(--ink);
      background: var(--surface);
      border: var(--border) solid var(--rule);
      border-radius: var(--radius-control);
      padding: var(--space-1) var(--space-2);
    }
    @media (pointer: coarse) {
      .tick input {
        width: 22px;
        height: 22px;
        margin: 11px;
      }
      button,
      select,
      .recipe {
        min-height: 44px;
      }
    }
  `,
})
export class WeekPlan {
  /** The week's first day. */
  readonly start = input.required<string>();
  protected readonly weeks = inject(WeekService);
  private readonly notes = inject(NotesService);
  private readonly grocery = inject(GroceryService);
  private readonly reminders = inject(RemindersService);
  private readonly now = inject(NOW);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  protected readonly amounts = MUCH;
  protected readonly editing = signal<string | undefined>(undefined);
  protected readonly said = signal('');
  protected readonly written = signal<string | undefined>(undefined);
  /** Slots asked about later on this device, so the question waits. */
  private readonly deferred = signal<ReadonlySet<string>>(new Set());

  constructor() {
    // A week before the live ones is read live while it is shown.
    effect((onCleanup) => {
      const start = this.start();
      this.weeks.moved();
      onCleanup(untracked(() => this.weeks.open(start)));
    });
  }

  protected readonly slots = computed(() => this.weeks.slotsOf(this.start()));
  protected readonly week = computed(() => weekLabel(this.start()));
  protected readonly previous = computed(() => addDays(this.start(), -7));
  protected readonly next = computed(() => addDays(this.start(), 7));
  protected readonly today = computed(() => localDate(this.now()));
  protected readonly recipes = computed<NoteRecord[]>(() =>
    this.notes
      .notes()
      .filter((n) => n.kind === 'recipe' && !n.archived && !n.locked)
      .sort((a, b) => a.title.localeCompare(b.title)),
  );
  /** The week's days, for Add a meal. */
  protected readonly days = computed(() =>
    Array.from({ length: 7 }, (_, i) => {
      const date = addDays(this.start(), i);
      return { date, label: `${weekdayOf(date)}, ${shortDate(date)}` };
    }),
  );
  /** The meals Add a meal offers: those not shown every day already. */
  protected readonly extraMeals = computed(() => {
    const every = this.weeks.slotsOf(this.start()).filter((s) => !s.stored);
    const daily = new Set(every.map((s) => s.meal));
    return SLOT_MEALS.filter((m) => !daily.has(m) || m === 'prep');
  });

  protected label(s: PlanSlot): string {
    return `${s.day} ${this.mealWord(s.meal)}, ${shortDate(s.date)}`;
  }
  protected meal(s: PlanSlot): string {
    return `${s.day} ${this.mealWord(s.meal)}`;
  }
  protected mealWord(m: SlotMeal): string {
    return m === 'prep' ? 'made ahead' : m;
  }
  protected title(id: string): string {
    return this.weeks.titleOf(id) ?? 'a recipe not found';
  }
  protected titleOrNone(id: string): string | undefined {
    return this.weeks.titleOf(id);
  }
  protected ratio(r: number): string {
    return ratioWords(r);
  }
  /** The slot in plain words: "Chili + Cornbread (half recipe)". */
  protected shown(s: PlanSlot): string {
    return this.weeks.text(s).replace(/\[\[|\]\]/g, '');
  }

  protected suggestionsFor(s: PlanSlot): Suggestion[] {
    return suggestRecipes(
      this.recipes(),
      this.weeks.made(),
      this.grocery.notShopped(),
      s.date,
      3,
      this.grocery.itemKey(),
    );
  }

  protected question(s: PlanSlot): string {
    if (s.kind === 'delivery') return 'What was it, and from where?';
    const names = s.dishes.map((d) => this.title(d.recipe));
    const named =
      names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0];
    return `How did ${named ?? 'it'} go?`;
  }

  /** A made dinner with nothing noted under it yet, not put off. */
  protected asking(s: PlanSlot): boolean {
    return (
      s.made &&
      (s.dishes.length > 0 || s.kind === 'delivery') &&
      s.notes.length === 0 &&
      !this.deferred().has(s.key)
    );
  }

  protected tick(s: PlanSlot, made: boolean): void {
    const { refused, used } = this.weeks.setMade(this.start(), s, made);
    if (refused) {
      this.said.set(refused);
      return;
    }
    this.said.set(
      used && 'done' in used && used.done.length ? `Used up: ${used.done.join(', ')}.` : '',
    );
  }

  /** A recipe by name planned in place of what the slot holds. */
  protected choose(s: PlanSlot, name: string): void {
    const id = this.recipeNamed(name);
    if (id) this.plan(s, id);
  }

  protected plan(s: PlanSlot, id: string): void {
    this.done(s, this.weeks.set(this.start(), s, { dishes: [{ recipe: id }], kind: 'recipe' }));
  }

  /** One recipe more, after what the slot holds, at the ratio picked. */
  protected add(s: PlanSlot, name: string, much: number): void {
    const id = this.recipeNamed(name);
    if (!id) return;
    const ratio = MUCH[much]?.ratio;
    const refused = this.weeks.add(this.start(), s, {
      recipe: id,
      ...(ratio !== undefined ? { ratio } : {}),
    });
    this.done(s, refused, `Added ${this.title(id)} to ${this.meal(s)}.`);
  }

  protected remove(s: PlanSlot, id: string): void {
    const title = this.title(id);
    this.done(s, this.weeks.remove(this.start(), s, id), `Took ${title} out of ${this.meal(s)}.`);
  }

  /** What Eric typed, kept as the slot's words: leftovers, at Sam's. */
  protected words(s: PlanSlot, text: string): void {
    const words = text.replace(/\s+/g, ' ').trim();
    if (!words) {
      this.said.set('Write a few words first.');
      return;
    }
    this.done(s, this.weeks.set(this.start(), s, { dishes: [], words, kind: 'other' }));
  }

  protected kind(s: PlanSlot, kind: 'delivery' | 'out'): void {
    this.done(s, this.weeks.set(this.start(), s, { dishes: [], words: kind, kind }));
  }

  protected clear(s: PlanSlot): void {
    this.done(s, this.weeks.set(this.start(), s, { dishes: [] }));
  }

  protected addMeal(date: string, meal: SlotMeal): void {
    const refused = this.weeks.addMeal(this.start(), { day: weekdayOf(date), meal, date });
    this.said.set(refused ?? `Added ${weekdayOf(date)} ${this.mealWord(meal)}.`);
  }

  protected log(s: PlanSlot, answer: string): void {
    const text = answer.trim();
    if (!text) return;
    const refused = this.weeks.note(this.start(), s, text);
    if (refused) {
      this.said.set(refused);
      return;
    }
    // Into every dish's Notes (#389), as log_meal does.
    for (const id of new Set(s.dishes.map((d) => d.recipe))) {
      if (this.weeks.titleOf(id)) this.notes.addRecipeNote(id, `- ${shortDate(s.date)}: ${text}`);
    }
  }

  /** Asks again in an hour, as a reminder. */
  protected later(s: PlanSlot): void {
    this.reminders.add({
      text: `${this.question(s)} (${this.label(s)})`,
      dueAt: this.now() + LATER_MS,
    });
    this.deferred.update((d) => new Set([...d, s.key]));
  }

  /** The week as a plan-like note, to keep; Kitchen keeps the week on its record. */
  protected writeOut(): void {
    const id = this.notes.newId();
    this.notes.create(id, weekOutBody(this.start(), this.slots(), this.weeks.titleOf), {
      title: `Meal plan, week of ${shortDate(this.start())}`,
      titleSource: 'user',
    });
    this.written.set(id);
    this.said.set('The week is written out as a note.');
  }

  /** The recipe a name picks, or none, said in the status line when there is none. */
  private recipeNamed(name: string): string | undefined {
    const wanted = name.trim();
    if (!wanted) return undefined;
    const id = this.weeks.recipeIdOf(wanted);
    if (!id) {
      this.said.set(
        `No recipe is called “${wanted}”. Add it in Kitchen, Recipes first, or Write as words.`,
      );
      return undefined;
    }
    this.said.set('');
    return id;
  }

  private done(s: PlanSlot, refused: string | undefined, said = ''): void {
    if (refused) {
      this.said.set(refused);
      return;
    }
    this.editing.set(undefined);
    this.said.set(said);
    afterNextRender(
      () =>
        this.host.nativeElement
          .querySelector<HTMLButtonElement>(`button[data-slot="${s.key}"]`)
          ?.focus(),
      { injector: this.injector },
    );
  }
}
