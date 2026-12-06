import { Component, computed, inject, signal } from '@angular/core';
import { OTHER, alsoCalled, editStock, itemText, isOnHand, unlinkedName } from '@mossgoblin/schema';
import { type IngredientRow, IngredientsService } from './ingredients.service';

/** One section of On hand: its name and the ingredients on hand in it. */
interface Shelf {
  name: string;
  items: IngredientRow[];
}

/**
 * On hand once the pantry has moved (#392 stage 3, Eric, 2026-12-05;
 * DESIGN.md, Kitchen, On hand as stock): Kitchen's ingredients that are
 * on hand (`have` or `always`), by section, those with none under
 * Other, and those out after them. The acts are On hand's: Add (an
 * item, "rice: half a bag" or "salt: always", to a section), and on an
 * item opened, its amount, Out, Always on hand or not, and Also called.
 * Each writes the ingredient through the records store, a merge of what
 * it changes, never waited on; a change made before this device has
 * the key waits on it, said here, and one the server refused is set
 * aside and named here with Try again and Discard, as on Ingredients.
 */
@Component({
  selector: 'app-on-hand',
  template: `
    <section class="on-hand" aria-label="On hand">
      @for (f of ingredients.failed(); track f.key) {
        <p class="notice" role="alert">
          A change to an ingredient was not saved ({{ f.failed }}). It is kept on this device.
          <button type="button" (click)="ingredients.retry(f.key)">Try again</button>
          <button type="button" (click)="ingredients.discard(f.key)">Discard it</button>
        </p>
      }
      @if (ingredients.waiting()) {
        <p class="muted" role="status">
          Some changes wait on this device until it can seal them; they show as made.
        </p>
      }
      @for (s of shelves(); track s.name) {
        <h2>{{ s.name }}</h2>
        <ul [attr.aria-label]="s.name">
          @for (i of s.items; track i.id) {
            <li>
              <button
                type="button"
                class="row"
                [attr.aria-expanded]="open() === i.id"
                [attr.aria-controls]="'hand-' + i.id"
                (click)="toggle(i.id)"
              >
                <span class="item">{{ i.names[0] }}</span>
                @if (i.stock === 'always') {
                  <span class="muted">{{ ': always' }}</span>
                } @else if (i.amount) {
                  <span class="muted">{{ ': ' + i.amount }}</span>
                }
              </button>
              @if (open() === i.id) {
                <div class="edit" [id]="'hand-' + i.id">
                  <div class="acts">
                    <button
                      type="button"
                      [attr.aria-label]="'Mark ' + i.names[0] + ' out'"
                      (click)="out(i)"
                    >
                      Out
                    </button>
                    <button
                      type="button"
                      [attr.aria-pressed]="i.stock === 'always'"
                      [attr.aria-label]="'Always on hand: ' + i.names[0]"
                      (click)="always(i)"
                    >
                      Always on hand
                    </button>
                  </div>
                  @if (i.stock !== 'always') {
                    <form class="inline" (submit)="$event.preventDefault(); setAmount(i, amount)">
                      <label>
                        How much is left
                        <input
                          #amount
                          name="amount"
                          autocomplete="off"
                          placeholder="half a bag"
                          [value]="i.amount ?? ''"
                        />
                      </label>
                      <button type="submit">Save amount</button>
                    </form>
                  }
                  <h3>Also called</h3>
                  @let alsoNames = otherNames(i);
                  @if (alsoNames.length) {
                    <ul class="names" [attr.aria-label]="'Other names of ' + i.names[0]">
                      @for (n of alsoNames; track n.name) {
                        <li>
                          <span>{{ n.shown }}</span>
                          <button
                            type="button"
                            class="link"
                            [attr.aria-label]="'Remove the name ' + n.shown"
                            (click)="removeName(i, n.name)"
                          >
                            Remove
                          </button>
                        </li>
                      }
                    </ul>
                  } @else {
                    <p class="muted">No other names.</p>
                  }
                  <form class="inline" (submit)="$event.preventDefault(); addName(i, also)">
                    <label>
                      Add a name
                      <input #also name="also" autocomplete="off" placeholder="EVOO" />
                    </label>
                    <button type="submit">Add name</button>
                  </form>
                </div>
              }
            </li>
          }
        </ul>
      } @empty {
        @if (ingredients.heard()) {
          <p class="muted">Nothing on hand yet.</p>
        }
      }
      @if (gone().length) {
        <h2>Out</h2>
        <ul aria-label="Out">
          @for (i of gone(); track i.id) {
            <li class="out">
              <span class="item">{{ i.names[0] }}</span>
              <button
                type="button"
                [attr.aria-label]="'Have ' + i.names[0] + ' again'"
                (click)="have(i)"
              >
                Have it
              </button>
            </li>
          }
        </ul>
      }
      <datalist id="on-hand-sections">
        @for (s of sectionNames(); track s) {
          <option [value]="s"></option>
        }
      </datalist>
      <form class="add" (submit)="$event.preventDefault(); add(item, section)">
        <label>
          New item
          <input #item name="item" autocomplete="off" enterkeyhint="done" placeholder="limes" />
        </label>
        <label>
          Section
          <input #section name="section" autocomplete="off" list="on-hand-sections" />
        </label>
        <button type="submit">Add</button>
      </form>
      <p class="muted" role="status">{{ said() }}</p>
    </section>
  `,
  styles: `
    .on-hand {
      padding: var(--space-2) var(--space-3) var(--space-3);
    }
    h2 {
      margin: var(--space-3) 0 var(--space-1);
      font-size: 15px;
      color: var(--quiet);
    }
    h3 {
      margin: var(--space-2) 0 var(--space-1);
      font-size: 14px;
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
      display: block;
      width: 100%;
      min-height: 44px;
      padding: 6px 0;
      text-align: left;
      font: inherit;
      color: var(--ink);
      background: none;
      border: 0;
      border-radius: 0;
      cursor: pointer;
    }
    .item {
      overflow-wrap: anywhere;
    }
    .muted {
      color: var(--quiet);
      font-size: 14px;
    }
    .notice {
      margin: var(--space-3) 0 0;
    }
    .notice button {
      margin-left: var(--space-2);
    }
    .edit {
      padding: 0 0 var(--space-3);
    }
    .acts {
      display: flex;
      flex-wrap: wrap;
      gap: var(--space-2);
    }
    .acts button,
    .out button {
      min-height: 44px;
    }
    [aria-pressed='true'] {
      font-weight: 600;
    }
    .names li,
    .out {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: var(--space-2);
      min-height: 44px;
    }
    .names li {
      border-bottom: 0;
    }
    .add,
    .inline {
      display: flex;
      flex-wrap: wrap;
      gap: var(--space-2);
      align-items: flex-end;
      margin-top: var(--space-3);
    }
    .inline {
      margin-top: var(--space-2);
    }
    label {
      display: grid;
      gap: 2px;
      font-size: 14px;
      color: var(--quiet);
    }
    input {
      font: inherit;
      font-size: 16px;
      color: var(--ink);
      background: var(--surface);
      border: var(--border) solid var(--rule);
      border-radius: var(--radius-control);
      padding: var(--space-1) var(--space-2);
      min-height: 36px;
      max-width: 100%;
      box-sizing: border-box;
    }
    @media (pointer: coarse) {
      input {
        min-height: 44px;
      }
    }
  `,
})
export class OnHand {
  protected readonly ingredients = inject(IngredientsService);
  protected readonly said = signal('');
  /** The item opened, if any. */
  protected readonly open = signal<string | undefined>(undefined);

  /** What is on hand, by section A to Z, those with none last under Other. */
  protected readonly shelves = computed<Shelf[]>(() => {
    const groups = new Map<string, IngredientRow[]>();
    for (const i of this.ingredients.all()) {
      if (!isOnHand(i.stock) || i.never) continue;
      const name = i.section?.trim() || OTHER;
      groups.set(name, [...(groups.get(name) ?? []), i]);
    }
    return [...groups.entries()]
      .sort(([a], [b]) => (a === OTHER ? 1 : b === OTHER ? -1 : a.localeCompare(b)))
      .map(([name, items]) => ({ name, items }));
  });

  /** What has run out, by name. */
  protected readonly gone = computed(() =>
    this.ingredients.all().filter((i) => i.stock === 'out' && !i.never),
  );

  /** Every section an ingredient has, to offer when adding. */
  protected readonly sectionNames = computed(() =>
    [...new Set(this.ingredients.all().flatMap((i) => (i.section ? [i.section] : [])))].sort(),
  );

  protected toggle(id: string): void {
    this.open.set(this.open() === id ? undefined : id);
    this.said.set('');
  }

  /** "limes", "rice: half a bag" or "salt: always", to the section typed (none for Other). */
  protected add(input: HTMLInputElement, section: HTMLInputElement): void {
    const typed = input.value.trim();
    if (!typed) return;
    // Split as the pantry read a line, at the last colon (`itemText`).
    const parts = itemText(typed);
    const item = parts.item.replace(/:/g, ' ').replace(/\s+/g, ' ').trim();
    if (!item) return;
    const idOf = this.ingredients.idOf();
    if (!idOf || !this.ingredients.heard()) {
      this.said.set('One moment: this device is still opening your data.');
      return;
    }
    const had = this.ingredients.named(item);
    if (had && isOnHand(had.stock) && !parts.always && !parts.amount) {
      this.said.set(`${had.names[0]} is on hand already.`);
      return;
    }
    const where = section.value.trim();
    const plan = editStock(
      {
        add: [
          {
            item,
            ...(parts.always ? { always: true } : parts.amount ? { amount: parts.amount } : {}),
            ...(where && where.toLowerCase() !== OTHER.toLowerCase() ? { section: where } : {}),
          },
        ],
      },
      this.ingredients.all(),
      idOf,
    );
    if ('refused' in plan) {
      this.said.set(plan.refused);
      return;
    }
    const refused = this.ingredients.applyStock(plan.writes);
    if (refused) {
      this.said.set(refused);
      return;
    }
    input.value = '';
    this.said.set(`Added ${item}${where ? ` to ${where}` : ''}.`);
  }

  protected out(i: IngredientRow): void {
    this.write(i, { stock: 'out', ...(i.amount !== undefined ? { amount: null } : {}) });
    this.open.set(undefined);
    this.said.set(`${i.names[0]} is out.`);
  }

  protected have(i: IngredientRow): void {
    this.write(i, { stock: 'have' });
    this.said.set(`${i.names[0]} is on hand.`);
  }

  protected always(i: IngredientRow): void {
    const always = i.stock !== 'always';
    this.write(i, {
      stock: always ? 'always' : 'have',
      ...(always && i.amount !== undefined ? { amount: null } : {}),
    });
    this.said.set(
      always ? `${i.names[0]} is always on hand.` : `${i.names[0]} is no longer always on hand.`,
    );
  }

  protected setAmount(i: IngredientRow, input: HTMLInputElement): void {
    const amount = input.value.replace(/\s+/g, ' ').trim();
    this.write(i, { amount: amount || (i.amount !== undefined ? null : undefined) });
    this.said.set(amount ? `${i.names[0]}: ${amount}.` : `${i.names[0]}: no amount.`);
  }

  protected addName(i: IngredientRow, input: HTMLInputElement): void {
    const name = input.value.trim();
    if (!name) return;
    const other = this.ingredients.named(name);
    if (other && other.id !== i.id) {
      this.said.set(`${name} already names ${other.names[0]}.`);
      return;
    }
    const refused = this.ingredients.update(i.id, { names: [...i.names, name] });
    if (refused) {
      this.said.set(refused);
      return;
    }
    input.value = '';
    this.said.set(`${i.names[0]} is also called ${name}.`);
  }

  protected removeName(i: IngredientRow, name: string): void {
    const refused = this.ingredients.update(i.id, { names: i.names.filter((n) => n !== name) });
    this.said.set(refused ?? `${i.names[0]} is no longer called ${unlinkedName(name)}.`);
  }

  /** Its other names as Also called shows them: no brackets (review of #400, 2026-12-06). */
  protected otherNames(i: IngredientRow): { name: string; shown: string }[] {
    return alsoCalled(i.names);
  }

  private write(
    i: IngredientRow,
    change: { stock?: 'have' | 'always' | 'out'; amount?: string | null },
  ): void {
    const refused = this.ingredients.applyStock([{ id: i.id, ...change }]);
    if (refused) this.said.set(refused);
  }
}
