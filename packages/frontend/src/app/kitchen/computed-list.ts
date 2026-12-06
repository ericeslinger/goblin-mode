import { Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { LIST_TEXT_MAX, type NeedRow, TO_SORT } from '@mossgoblin/schema';
import { UNDO_MS } from '../shopping/list-view';
import { ShoppingService } from './shopping.service';

/**
 * The computed grocery list (#392 stage 4a, 2026-12-06), for a gardener
 * whose list has moved: the week's rows by section in his order, each
 * row a whole-row tap target to tick it bought, with Don't need and,
 * asked, the dishes that want it; what is ticked sinks to Got it, as on
 * the list note (#39), and Done shopping puts it on hand and clears it,
 * with Undo. Check you have enough lists what is on hand that the week
 * wants, with Put on the list; To sort, what no ingredient surely is or
 * one with no section, each with a link to sort it. Sections move up
 * and down with buttons. His own items are added here, with a section
 * if he likes. Every act is a merge through the persistent cache
 * (ShoppingService), never awaited.
 */
@Component({
  selector: 'app-computed-list',
  imports: [RouterLink],
  template: `
    @if (shopping.list(); as list) {
      <form class="add" (submit)="$event.preventDefault(); addOwn(text, section)">
        <label>
          Add an item
          <input
            #text
            name="text"
            autocomplete="off"
            enterkeyhint="done"
            [attr.maxlength]="textMax"
            placeholder="birthday candles"
          />
        </label>
        <label>
          Section, if you like
          <input #section name="section" autocomplete="off" list="computed-list-sections" />
        </label>
        <button type="submit" class="primary">Add</button>
      </form>
      <datalist id="computed-list-sections">
        @for (s of order(); track s) {
          <option [value]="s"></option>
        }
      </datalist>
      @if (said()) {
        <p class="muted" role="status">{{ said() }}</p>
      }
      <section class="list" aria-label="List">
        @for (section of open(); track section.name; let i = $index) {
          <div class="section-head">
            <h2 [id]="'computed-' + i">{{ section.name }}</h2>
            @if (section.name !== toSort) {
              <button
                type="button"
                class="move"
                [attr.aria-label]="'Move ' + section.name + ' up'"
                [disabled]="order().indexOf(section.name) <= 0"
                (click)="move(section.name, -1)"
              >
                ↑
              </button>
              <button
                type="button"
                class="move"
                [attr.aria-label]="'Move ' + section.name + ' down'"
                [disabled]="order().indexOf(section.name) >= order().length - 1"
                (click)="move(section.name, 1)"
              >
                ↓
              </button>
            }
          </div>
          @if (section.name === toSort) {
            <p class="muted">
              Not sure which ingredient these are, or not yet filed. Sort one and it files itself.
            </p>
          }
          <ul [attr.aria-labelledby]="'computed-' + i">
            @for (row of section.rows; track row.key) {
              <li [class.skipped]="row.state === 'skipped'">
                <div class="row">
                  <label class="tick">
                    <input
                      type="checkbox"
                      [checked]="false"
                      [disabled]="row.state === 'skipped'"
                      (change)="tick(row, true)"
                    />
                    <span class="words">{{ row.words }}</span>
                    @if (row.measure) {
                      <small class="measure">{{ ' ' + row.measure }}</small>
                    }
                  </label>
                  @if (row.state === 'skipped') {
                    <button
                      type="button"
                      [attr.aria-label]="'Need ' + row.words + ' after all'"
                      (click)="skip(row, false)"
                    >
                      Need it
                    </button>
                  } @else {
                    <button
                      type="button"
                      [attr.aria-label]="'Don\\'t need ' + row.words"
                      (click)="skip(row, true)"
                    >
                      Don't need
                    </button>
                  }
                  @if (row.lines.length) {
                    <button
                      type="button"
                      [attr.aria-label]="'Which dishes want ' + row.words"
                      [attr.aria-expanded]="shown() === row.key"
                      [attr.aria-controls]="'dishes-' + row.key"
                      (click)="shown.set(shown() === row.key ? undefined : row.key)"
                    >
                      Dishes
                    </button>
                  }
                  @if (section.name === toSort && row.kind !== 'own') {
                    <a
                      routerLink="/kitchen/ingredients"
                      [queryParams]="
                        row.ingredient ? { open: row.ingredient } : { add: row.item ?? row.words }
                      "
                      [attr.aria-label]="'Sort ' + row.words + ' in Ingredients'"
                      >Sort it</a
                    >
                  }
                </div>
                @if (row.reopened?.length) {
                  <p class="muted">Bought, and wanted again for {{ row.reopened!.join(', ') }}.</p>
                }
                @if (shown() === row.key) {
                  <ul class="lines" [id]="'dishes-' + row.key">
                    @for (line of row.lines; track $index) {
                      <li>{{ line }}</li>
                    }
                  </ul>
                }
              </li>
            }
          </ul>
        }
        @if (got().length) {
          <h2 id="computed-got-it">Got it</h2>
          <ul aria-labelledby="computed-got-it" class="got">
            @for (row of got(); track row.key) {
              <li>
                <label class="tick">
                  <input type="checkbox" checked (change)="tick(row, false)" />
                  <span class="words">{{ row.words }}</span>
                </label>
              </li>
            }
          </ul>
          <button type="button" class="done" (click)="done()">Done shopping</button>
        }
        @if (cleared()) {
          <p class="cleared" role="status">
            List cleared.
            <button type="button" (click)="undo()">Undo</button>
          </p>
        }
        @if (!open().length && !got().length) {
          <p class="muted">Nothing to buy yet. Plan a dinner, or add an item here.</p>
        }
      </section>
      @if (list.enough.length) {
        <section class="enough" aria-labelledby="computed-enough-head">
          <h2 id="computed-enough-head">Check you have enough</h2>
          <p class="muted">On hand, and this week's dishes want them.</p>
          <ul aria-label="Check you have enough">
            @for (r of list.enough; track r.key) {
              <li>
                <div class="what">
                  <span class="item">{{ r.words }}</span>
                  <span class="muted">{{ wants(r) }}</span>
                </div>
                <button
                  type="button"
                  [attr.aria-label]="'Put ' + r.words + ' on the list'"
                  (click)="want(r)"
                >
                  Put on the list
                </button>
              </li>
            }
          </ul>
        </section>
      }
    } @else {
      <p class="muted" role="status">Opening the list…</p>
    }
  `,
  styles: `
    .add {
      display: flex;
      flex-wrap: wrap;
      align-items: end;
      gap: var(--space-2);
      margin-top: var(--space-3);
    }
    .add label {
      display: grid;
      gap: 2px;
      font-size: 14px;
    }
    .add input {
      min-height: 44px;
      font: inherit;
    }
    .add button,
    .row button,
    .move,
    .enough button,
    .cleared button {
      min-height: 44px;
      min-width: 44px;
      flex: none;
    }
    .list {
      padding: var(--space-2) 0;
    }
    .section-head {
      display: flex;
      align-items: center;
      gap: var(--space-1);
      margin: var(--space-3) 0 var(--space-1);
    }
    h2 {
      flex: 1;
      font-size: 16px;
      margin: 0;
    }
    ul {
      list-style: none;
      margin: 0;
      padding: 0;
    }
    li {
      border-bottom: 1px solid var(--rule);
    }
    .row {
      display: flex;
      align-items: center;
      gap: var(--space-2);
    }
    .row a {
      display: inline-flex;
      align-items: center;
      min-height: 44px;
      flex: none;
    }
    .tick {
      flex: 1;
      display: flex;
      align-items: center;
      gap: var(--space-2);
      min-height: 44px;
      min-width: 0;
      cursor: pointer;
    }
    .tick input {
      width: 22px;
      height: 22px;
      flex: none;
      accent-color: var(--accent);
    }
    .words {
      overflow-wrap: anywhere;
    }
    .measure {
      color: var(--quiet);
      font-size: 13px;
    }
    .skipped .words {
      color: var(--quiet);
      text-decoration: line-through;
    }
    .got .tick {
      color: var(--quiet);
      text-decoration: line-through;
    }
    .lines {
      padding: 0 0 var(--space-2) var(--space-4);
      font-size: 14px;
    }
    .lines li {
      border: 0;
    }
    .done {
      margin-top: var(--space-3);
      font: inherit;
      padding: 8px 18px;
      min-height: 44px;
      border: 0;
      border-radius: var(--radius-pill);
      color: var(--on-accent);
      background: var(--accent);
      cursor: pointer;
    }
    .cleared {
      display: flex;
      align-items: center;
      gap: var(--space-2);
      margin-top: var(--space-3);
    }
    .enough {
      margin-top: var(--space-4);
    }
    .enough li {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: var(--space-2);
      min-height: 44px;
    }
    .enough .what {
      display: grid;
      min-width: 0;
    }
    .enough .item {
      overflow-wrap: anywhere;
    }
    .muted {
      color: var(--quiet);
      font-size: 14px;
      overflow-wrap: anywhere;
    }
  `,
})
export class ComputedList {
  protected readonly shopping = inject(ShoppingService);
  protected readonly toSort = TO_SORT;
  protected readonly textMax = LIST_TEXT_MAX;
  /** What the last act said: a refusal, or what Done shopping did. */
  protected readonly said = signal('');
  /** The row whose dishes are shown, if any. */
  protected readonly shown = signal<string | undefined>(undefined);
  /** What Done shopping took off, while Undo is offered. */
  protected readonly cleared = signal<Record<string, object> | undefined>(undefined);
  private timer?: ReturnType<typeof setTimeout>;

  /** Each section's rows not yet bought; sections with none left out. */
  protected readonly open = computed(() =>
    (this.shopping.list()?.sections ?? [])
      .map((s) => ({ name: s.name, rows: s.rows.filter((r) => r.state !== 'bought') }))
      .filter((s) => s.rows.length),
  );
  /** Every row ticked bought, sunk to Got it. */
  protected readonly got = computed(() =>
    (this.shopping.list()?.rows ?? []).filter((r) => r.state === 'bought'),
  );
  /** The sections that move, in order. */
  protected readonly order = computed(() =>
    this.open()
      .map((s) => s.name)
      .filter((n) => n !== TO_SORT),
  );

  constructor() {
    inject(DestroyRef).onDestroy(() => clearTimeout(this.timer));
  }

  protected tick(row: NeedRow, bought: boolean): void {
    this.said.set(this.shopping.tick(row, bought) ?? '');
  }

  protected skip(row: NeedRow, skipped: boolean): void {
    this.said.set(this.shopping.skip(row, skipped) ?? '');
  }

  protected want(row: NeedRow): void {
    this.said.set(this.shopping.want(row) ?? '');
  }

  protected move(name: string, by: -1 | 1): void {
    this.said.set(this.shopping.moveSection(name, by, this.order()) ?? '');
  }

  /** What each dish wants of an on-hand row, for Check you have enough. */
  protected wants(row: NeedRow): string {
    return row.lines.join('; ');
  }

  protected addOwn(text: HTMLInputElement, section: HTMLInputElement): void {
    const refused = this.shopping.addOwn(text.value, section.value);
    this.said.set(refused ?? '');
    if (refused) return;
    text.value = '';
    section.value = '';
    text.focus();
  }

  protected done(): void {
    const r = this.shopping.done();
    if ('refused' in r) {
      this.said.set(r.refused);
      return;
    }
    const outcome = r.outcome;
    this.said.set(
      'done' in outcome
        ? outcome.done.length
          ? `On hand: ${outcome.done.join(', ')}.`
          : ''
        : outcome.held,
    );
    this.cleared.set(r.cleared);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.cleared.set(undefined), UNDO_MS);
  }

  /** Puts back what Done shopping took off the list; what went on hand stays, as before. */
  protected undo(): void {
    const cleared = this.cleared();
    if (!cleared) return;
    this.said.set(this.shopping.undo(cleared) ?? '');
    this.cleared.set(undefined);
  }
}
