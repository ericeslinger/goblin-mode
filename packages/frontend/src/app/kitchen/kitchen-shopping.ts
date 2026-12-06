import { Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { RouterLink } from '@angular/router';
import { type CheckEnoughRow, listSections } from '@mossgoblin/schema';
import { ModulesService } from '../modules/modules.service';
import { NotesService, type NoteRecord } from '../notes/notes.service';
import { ListView } from '../shopping/list-view';
import { GroceryService } from './grocery.service';
import { KitchenTabs } from './kitchen-tabs';
import { ComputedList } from './computed-list';
import { IngredientsService } from './ingredients.service';
import { OnHandHeld } from './on-hand-held';

/**
 * Kitchen's Shopping tab (`/kitchen/shopping`, #220): the grocery list,
 * found as GroceryService finds it, to shop from in List view, as its
 * note shows it; Make the grocery list while there is none. Ticks and
 * Done shopping are written through the persistent cache like any
 * note, and Done shopping keeps the list's sections and puts what was
 * bought on hand, as on the note page (#130, #131).
 *
 * Once the pantry has moved (#392 stage 3, 2026-12-06), Check you have
 * enough follows the list: each ingredient on hand (`have`, never
 * `always` or never bought) that this week's dinners not yet made want,
 * with what each wants, and Put on the list, which adds it to the list
 * unticked as a line Eric typed. Computed each time, nothing stored.
 *
 * Once the list has moved (#392 stage 4a, 2026-12-06) the tab is the
 * computed list (ComputedList) instead, and the list note is not shown
 * here; while this device cannot yet tell, it says the list is opening,
 * so a tick never lands on a note nothing reads.
 */
@Component({
  selector: 'app-kitchen-shopping',
  imports: [ComputedList, KitchenTabs, ListView, OnHandHeld, RouterLink],
  template: `
    <main class="page">
      <app-kitchen-tabs active="shopping" heading />
      @if (!modules.kitchen()) {
        <p>
          The grocery list is part of Kitchen, which is switched off.
          <a routerLink="/settings/modules">Switch it on in Settings, Modules</a>.
        </p>
      } @else if (ingredients.listMoved() === true) {
        <app-computed-list />
        <app-on-hand-held />
      } @else if (ingredients.listMoved() === undefined) {
        <p class="muted" role="status">Opening the list…</p>
      } @else if (list(); as note) {
        <div class="head">
          <h2>{{ note.title }}</h2>
          <a [routerLink]="['/n', note.id]">Edit the list</a>
        </div>
        <app-list-view [body]="body()" (edited)="change(note, $event)" />
        <app-on-hand-held />
        @if (enough().length) {
          <section class="enough" aria-labelledby="enough-head">
            <h2 id="enough-head">Check you have enough</h2>
            <p class="muted">On hand, and this week's dinners want them.</p>
            <ul aria-label="Check you have enough">
              @for (r of enough(); track r.id) {
                <li>
                  <div class="what">
                    <span class="item">{{ r.name }}</span>
                    <span class="muted">{{ r.wants.join('; ') }}</span>
                  </div>
                  <button
                    type="button"
                    [attr.aria-label]="'Put ' + r.name + ' on the list'"
                    (click)="putOn(note, r)"
                  >
                    Put on the list
                  </button>
                </li>
              }
            </ul>
          </section>
        }
      } @else if (notes.loaded()) {
        <p class="none">
          No grocery list yet.
          <button type="button" class="primary" (click)="grocery.makeList()">
            Make the grocery list
          </button>
        </p>
      }
    </main>
  `,
  styles: `
    .head {
      display: flex;
      flex-wrap: wrap;
      align-items: baseline;
      gap: var(--space-2);
      margin-top: var(--space-3);
    }
    h2 {
      flex: 1;
      margin: 0;
      font-size: 17px;
    }
    .head a {
      font-size: 14px;
    }
    .enough {
      margin-top: var(--space-4);
    }
    .enough ul {
      list-style: none;
      margin: 0;
      padding: 0;
    }
    .enough li {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: var(--space-2);
      min-height: 44px;
      border-bottom: 1px solid var(--rule);
    }
    .enough .what {
      display: grid;
      min-width: 0;
    }
    .enough .item {
      overflow-wrap: anywhere;
    }
    .enough button {
      min-height: 44px;
      flex: none;
    }
    .muted {
      color: var(--quiet);
      font-size: 14px;
      overflow-wrap: anywhere;
    }
    .none {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: var(--space-2);
      margin-top: var(--space-3);
    }
  `,
})
export class KitchenShopping {
  protected readonly modules = inject(ModulesService);
  protected readonly notes = inject(NotesService);
  protected readonly grocery = inject(GroceryService);
  protected readonly ingredients = inject(IngredientsService);

  protected readonly list = computed(() => {
    const id = this.grocery.listId();
    return id ? this.notes.find(id) : undefined;
  });
  /** The text last written here, until the list's next snapshot, so quick ticks build on each other. */
  private readonly written = signal<string | undefined>(undefined);
  protected readonly body = computed(() => this.written() ?? this.list()?.body ?? '');
  /** Check you have enough, against the list as last written here. */
  protected readonly enough = computed(() => {
    const note = this.list();
    return note ? this.grocery.checkEnough(note, this.body()) : [];
  });

  constructor() {
    effect(() => {
      this.list()?.body;
      untracked(() => this.written.set(undefined));
    });
  }

  protected change(note: NoteRecord, change: { body: string; keep: boolean }): void {
    const before = this.body();
    // Done shopping: where items were filed is kept, and what was bought is on hand.
    if (change.keep) {
      this.grocery.remember(listSections(before, this.grocery.itemKey()));
      this.grocery.bought(before);
    }
    this.written.set(change.body);
    this.notes.save(note.id, change.body, { base: before, keep: change.keep });
  }

  /** Put on the list: `row`'s ingredient as an unticked line, Eric's act. */
  protected putOn(note: NoteRecord, row: CheckEnoughRow): void {
    const before = this.body();
    const after = this.grocery.putOn(before, row);
    this.written.set(after);
    this.notes.save(note.id, after, { base: before });
  }
}
