import { Component, computed, inject, signal } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import {
  MEALS,
  MODULES,
  type Meal,
  WEEKDAYS,
  addDays,
  localDate,
  weekdayOf,
} from '@mossgoblin/schema';
import { AuthService } from '../../auth.service';
import { GroceryService } from '../../kitchen/grocery.service';
import { ModulesService } from '../../modules/modules.service';
import { NOW } from '../../platform/platform';
import { ReaderService } from '../../reader/reader.service';
import { RemindersService } from '../../reminders/reminders.service';

/** The weekly reminder to plan the meals (#129). */
export const PLAN_REMINDER = 'Plan next week’s meals';

@Component({
  selector: 'app-settings-modules',
  imports: [RouterLink],
  template: `
    @if (auth.user()) {
      <p>
        Parts of Mossgoblin you can switch on or off. Off hides a module's screens; its notes stay
        as they are.
      </p>
      <!-- Busy, and its switches disabled, until the stored switches
           are read: until then they draw off, and a tap would write
           over the other modules' stored choices (review on #302). -->
      <ul aria-label="Modules" class="modules" [attr.aria-busy]="modules.loaded() ? null : 'true'">
        @for (m of moduleList; track m.id) {
          <li>
            <label>
              <input
                type="checkbox"
                role="switch"
                [checked]="modules.on(m.id)"
                [disabled]="!modules.loaded()"
                (change)="modules.set(m.id, $any($event.target).checked)"
              />
              {{ m.label }}
            </label>
            <span class="muted">{{ m.about }}</span>
          </li>
        }
      </ul>
      @if (modules.kitchen()) {
        <h2 id="kitchen">Kitchen</h2>
        <div class="kitchen">
          <label>
            Weeks start on
            <select #start (change)="modules.configureKitchen({ weekStart: $any(start.value) })">
              @for (d of weekdays; track d) {
                <option [value]="d" [selected]="modules.kitchenConfig().weekStart === d">
                  {{ d }}
                </option>
              }
            </select>
          </label>
          <fieldset>
            <legend>Meals to plan</legend>
            @for (m of meals; track m) {
              <label>
                <input
                  type="checkbox"
                  [checked]="modules.kitchenConfig().meals.includes(m)"
                  (change)="toggleMeal(m, $any($event.target).checked)"
                />
                {{ m }}
              </label>
            }
          </fieldset>
          <label>
            Fish of the week on
            <select #fish (change)="modules.configureKitchen({ fishDay: $any(fish.value) })">
              @for (d of fishDays; track d.value) {
                <option [value]="d.value" [selected]="modules.kitchenConfig().fishDay === d.value">
                  {{ d.label }}
                </option>
              }
            </select>
          </label>
          <p class="muted">Changes apply to weeks not planned yet.</p>
          @if (planningReminder()) {
            <p>Each week you are reminded to plan: {{ planningReminder()!.text }}.</p>
          } @else {
            <button type="button" (click)="remindToPlan()">
              Remind me each week, the day before it starts, at 4 pm
            </button>
          }
          @if (grocery.listId(); as list) {
            <p>
              <a [routerLink]="['/n', list]">Grocery list</a>: planned dinners add their ingredients
              to it.
            </p>
          } @else {
            <button type="button" (click)="makeGroceryList()">Make the grocery list</button>
          }
          <a routerLink="/kitchen">This week’s meals</a>
        </div>
      }
      @if (modules.reader()) {
        <h2 id="reader">Reader</h2>
        <div class="kitchen">
          <label>
            <input
              type="checkbox"
              role="switch"
              [checked]="readerSettings.images()"
              (change)="readerSettings.setImages($any($event.target).checked)"
            />
            Show images in articles
          </label>
          <label>
            <input
              type="checkbox"
              role="switch"
              [checked]="readerSettings.readOnScroll()"
              (change)="readerSettings.setReadOnScroll($any($event.target).checked)"
            />
            Mark articles read as I scroll past them
          </label>
          <label>
            Keep articles for
            <select #keep (change)="keepArticles(keep.value)" [disabled]="tidying()">
              <option value="" [selected]="!readerSettings.keepMonths()">as long as I like</option>
              @for (m of keepChoices; track m) {
                <option [value]="m" [selected]="readerSettings.keepMonths() === m">
                  {{ m }} months
                </option>
              }
            </select>
          </label>
          <p class="muted">
            Saved and filed articles are always kept; unsaved ones go after that long.
          </p>
          <button type="button" [disabled]="tidying()" (click)="sweepArticles()">
            Remove unread articles older than three months
          </button>
          @if (retentionStatus()) {
            <p role="status">{{ retentionStatus() }}</p>
          }
          <button type="button" [disabled]="indexing()" (click)="indexArticles()">
            Index articles for search
          </button>
          <p class="muted">
            New articles are indexed as they arrive; this indexes the ones stored before, once a
            day.
          </p>
          @if (indexStatus()) {
            <p role="status">{{ indexStatus() }}</p>
          }
          <p class="muted">
            <a routerLink="/reader">Reader</a> · <a routerLink="/reader/feeds">Manage feeds</a>
          </p>
        </div>
      }
      @if (modules.habits()) {
        <!-- Habits' own week start (step 5 of #324, 2026-11-22), as
             Kitchen's is offered above. -->
        <h2 id="habits">Habits</h2>
        <div class="kitchen">
          <label>
            Weeks start on
            <!-- Its own name, so it is not taken for Kitchen's
                 (review of #331, 2026-11-22). -->
            <select
              #habitsStart
              aria-label="Habits: weeks start on"
              (change)="modules.configureHabits({ weekStart: $any(habitsStart.value) })"
            >
              @for (d of weekdays; track d) {
                <option [value]="d" [selected]="modules.habitsConfig().weekStart === d">
                  {{ d }}
                </option>
              }
            </select>
          </label>
          <p class="muted">
            A weekly habit is due once in each week from this day; past weeks, and their streaks,
            are read from it too.
          </p>
          <a routerLink="/habits">Habits</a>
        </div>
      }
    } @else {
      <p>Not signed in.</p>
    }
  `,
  styleUrl: '../settings-page.css',
  styles: `
    .modules {
      list-style: none;
      padding: 0;
    }
    .modules li {
      display: grid;
      gap: 2px;
      padding: var(--space-1) 0;
    }
    .modules label {
      display: flex;
      gap: var(--space-2);
      align-items: center;
      min-height: 32px;
    }
  `,
})
export class SettingsModules {
  protected readonly auth = inject(AuthService);
  protected readonly modules = inject(ModulesService);
  protected readonly readerSettings = inject(ReaderService);
  protected readonly grocery = inject(GroceryService);
  private readonly reminders = inject(RemindersService);
  private readonly now = inject(NOW);
  private readonly router = inject(Router);

  protected readonly moduleList = MODULES;
  protected readonly weekdays = WEEKDAYS;
  protected readonly meals = MEALS;
  protected readonly fishDays = [
    { value: 'Thu', label: 'Thursday' },
    { value: 'Fri', label: 'Friday' },
    { value: 'none', label: 'No fish' },
  ] as const;
  protected readonly keepChoices = [3, 6, 12];
  protected readonly tidying = signal(false);
  protected readonly retentionStatus = signal('');
  protected readonly indexing = signal(false);
  protected readonly indexStatus = signal('');

  /** The weekly reminder to plan the meals, once made (#129). */
  protected readonly planningReminder = computed(() =>
    this.reminders
      .reminders()
      .find((r) => r.text === PLAN_REMINDER && r.status !== 'done' && !!r.recurrence),
  );

  protected toggleMeal(meal: Meal, on: boolean): void {
    const current = this.modules.kitchenConfig().meals;
    const meals = MEALS.filter((m) => (m === meal ? on : current.includes(m)));
    // At least one meal is planned; the last one stays.
    if (meals.length) this.modules.configureKitchen({ meals });
  }

  /** A weekly reminder at 4 pm the day before the week starts. */
  protected remindToPlan(): void {
    const before = WEEKDAYS[(WEEKDAYS.indexOf(this.modules.kitchenConfig().weekStart) + 6) % 7];
    let day = localDate(this.now());
    while (weekdayOf(day) !== before) day = addDays(day, 1);
    const [y, m, d] = day.split('-').map(Number);
    let dueAt = new Date(y, m - 1, d, 16).getTime();
    if (dueAt <= this.now()) dueAt = new Date(y, m - 1, d + 7, 16).getTime();
    this.reminders.add({ text: PLAN_REMINDER, dueAt, repeat: 'weekly' });
  }

  /**
   * The grocery list, made from the Shopping list template, which now
   * lives in Kitchen (#130), and opened to look over.
   */
  protected makeGroceryList(): void {
    void this.router.navigate(['/n', this.grocery.makeList()]);
  }

  /** Keep articles for (#171): the setting, then applied to what is stored. */
  protected async keepArticles(value: string): Promise<void> {
    this.tidying.set(true);
    try {
      this.retentionStatus.set(
        await this.readerSettings.setKeepMonths(value ? Number(value) : undefined),
      );
    } finally {
      this.tidying.set(false);
    }
  }

  /** Index articles for search (#175): the word index on the articles stored before it. */
  protected async indexArticles(): Promise<void> {
    this.indexing.set(true);
    this.indexStatus.set('');
    try {
      this.indexStatus.set(await this.readerSettings.indexArticles());
    } finally {
      this.indexing.set(false);
    }
  }

  /** The sweep (#171): old unread, unsaved, unfiled articles removed now. */
  protected async sweepArticles(): Promise<void> {
    this.tidying.set(true);
    try {
      this.retentionStatus.set(await this.readerSettings.sweep());
    } finally {
      this.tidying.set(false);
    }
  }
}
