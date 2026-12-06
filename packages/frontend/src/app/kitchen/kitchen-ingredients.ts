import { Component, computed, inject, signal } from '@angular/core';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { UNIT_NAMES, alsoCalled, unlinkedName } from '@mossgoblin/schema';
import { ModulesService } from '../modules/modules.service';
import { type IngredientRow, IngredientsService } from './ingredients.service';
import { KitchenTabs } from './kitchen-tabs';

/** Where an ingredient with no section is listed. */
const NO_SECTION = 'No section';

/** A form control's value by name, '' when there is none. */
function valueOf(form: HTMLFormElement, name: string): string {
  const el = form.elements.namedItem(name) as HTMLInputElement | HTMLSelectElement | null;
  return el?.value.trim() ?? '';
}

/** A checkbox's state by name. */
function checked(form: HTMLFormElement, name: string): boolean {
  return (form.elements.namedItem(name) as HTMLInputElement | null)?.checked === true;
}

/** A positive number typed, undefined when blank; NaN when it is not one. */
function numberOf(form: HTMLFormElement, name: string): number | undefined {
  const text = valueOf(form, name).replace(',', '.');
  return text ? Number(text) : undefined;
}

/**
 * Kitchen's ingredients (`/kitchen/ingredients`, #392 stage 2b, Eric,
 * 2026-12-05), a screen the Recipes tab leads to: every ingredient by
 * its section, and one opened to edit its other names (Also called),
 * its section, how it is sold (the word the list will say, how much
 * one holds, in which unit), what it is bought as (lemon juice as
 * lemons), never bought, and always on hand. Each change is a merge of
 * the fields it changes (IngredientsService), written through the
 * persistent cache and never waited on. A change made before this
 * device has the key waits on it, said here; one the server refused is
 * set aside and named here with Try again and Discard, never dropped
 * unseen.
 */
@Component({
  selector: 'app-kitchen-ingredients',
  imports: [KitchenTabs, RouterLink],
  template: `
    <main class="page">
      <app-kitchen-tabs active="recipes" current="true" heading />
      <h2 class="title">Ingredients</h2>
      @if (!modules.kitchen()) {
        <p>
          Ingredients are part of Kitchen, which is switched off.
          <a routerLink="/settings/modules">Switch it on in Settings, Modules</a>.
        </p>
      } @else {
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
        <form class="add" (submit)="$event.preventDefault(); add(name)">
          <label>
            New ingredient
            <input
              #name
              name="name"
              autocomplete="off"
              enterkeyhint="done"
              placeholder="lemons"
              [value]="adding"
            />
          </label>
          <button type="submit" class="primary">Add</button>
        </form>
        @if (said()) {
          <p class="muted" role="status">{{ said() }}</p>
        }
        @if (ingredients.unreadable()) {
          <p class="muted">
            {{ ingredients.unreadable() }} more could not be read on this device yet.
          </p>
        }
        @if (ingredients.heard() && !ingredients.all().length) {
          <p class="muted">
            No ingredients yet. Add one here, or from a recipe's Ingredients to check.
          </p>
        }
        <datalist id="ingredient-sections">
          @for (s of sectionNames(); track s) {
            <option [value]="s"></option>
          }
        </datalist>
        @for (s of bySection(); track s.name) {
          <h3>{{ s.name }}</h3>
          <ul [attr.aria-label]="s.name">
            @for (i of s.items; track i.id) {
              <li>
                <button
                  type="button"
                  class="row"
                  [attr.aria-expanded]="open() === i.id"
                  [attr.aria-controls]="'ing-' + i.id"
                  (click)="toggle(i.id)"
                >
                  <span class="name">{{ i.names[0] }}</span>
                  @if (facts(i)) {
                    <!-- A space between, for the button's name; it does not show. -->
                    <span class="muted">{{ ' ' + facts(i) }}</span>
                  }
                </button>
                @if (keeper(i); as k) {
                  <!-- Two claiming one name (review of #396): the one that
                       loses it says so, with Merge, confirmed first. -->
                  <div class="clash">
                    @if (merging() === i.id) {
                      <span [id]="'merge-' + i.id">
                        Merge {{ i.names[0] }} into {{ k.names[0] }}? Its names and facts move
                        there, and {{ i.names[0] }} is removed.
                      </span>
                      <button
                        type="button"
                        class="primary"
                        [attr.aria-describedby]="'merge-' + i.id"
                        (click)="merge(k, i)"
                      >
                        Merge
                      </button>
                      <button type="button" (click)="merging.set(undefined)">Cancel</button>
                    } @else {
                      <span class="muted">also on {{ k.names[0] }}</span>
                      <button
                        type="button"
                        [attr.aria-label]="'Merge ' + i.names[0] + ' into ' + k.names[0]"
                        (click)="merging.set(i.id)"
                      >
                        Merge
                      </button>
                    }
                  </div>
                }
                @if (open() === i.id) {
                  <div class="edit" [id]="'ing-' + i.id">
                    <h4>Also called</h4>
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

                    <form #form class="facts" (submit)="$event.preventDefault(); save(i, form)">
                      <label>
                        Section
                        <input
                          name="section"
                          autocomplete="off"
                          list="ingredient-sections"
                          [value]="i.section ?? ''"
                        />
                      </label>
                      <fieldset>
                        <legend>How it is sold</legend>
                        <label>
                          Sold as
                          <input
                            name="word"
                            autocomplete="off"
                            placeholder="dozen"
                            [value]="i.sold?.word ?? ''"
                          />
                        </label>
                        <label>
                          How much one holds
                          <input
                            name="size"
                            inputmode="decimal"
                            autocomplete="off"
                            placeholder="12"
                            [value]="i.sold?.size ?? ''"
                          />
                        </label>
                        <label>
                          Unit
                          <select name="unit">
                            <option value="" [selected]="!i.sold?.unit">By the count</option>
                            @for (u of units; track u) {
                              <option [value]="u" [selected]="i.sold?.unit === u">{{ u }}</option>
                            }
                          </select>
                        </label>
                      </fieldset>
                      <fieldset>
                        <legend>Bought as</legend>
                        <label>
                          Another ingredient
                          <select name="from">
                            <option value="" [selected]="!i.from">Itself</option>
                            @for (o of others(i); track o.id) {
                              <option [value]="o.id" [selected]="i.from?.id === o.id">
                                {{ o.names[0] }}
                              </option>
                            }
                          </select>
                        </label>
                        <label>
                          How much one gives
                          <input
                            name="per"
                            inputmode="decimal"
                            autocomplete="off"
                            placeholder="3"
                            [value]="i.from?.per ?? ''"
                          />
                        </label>
                        <label>
                          Unit
                          <select name="perUnit">
                            <option value="" [selected]="!i.from?.unit">By the count</option>
                            @for (u of units; track u) {
                              <option [value]="u" [selected]="i.from?.unit === u">{{ u }}</option>
                            }
                          </select>
                        </label>
                      </fieldset>
                      <label class="check">
                        <input type="checkbox" name="never" [checked]="!!i.never" />
                        Never bought
                      </label>
                      <label class="check">
                        <input type="checkbox" name="always" [checked]="i.stock === 'always'" />
                        Always on hand
                      </label>
                      <label class="check">
                        <input type="checkbox" name="weekly" [checked]="!!i.weekly" />
                        On every week's list
                      </label>
                      <button type="submit" class="primary">Save</button>
                    </form>
                  </div>
                }
              </li>
            }
          </ul>
        }
      }
    </main>
  `,
  styles: `
    .title {
      margin: var(--space-3) 0 0;
      font-size: 18px;
    }
    h3 {
      margin: var(--space-3) 0 var(--space-1);
      font-size: 15px;
      color: var(--quiet);
    }
    h4 {
      margin: var(--space-2) 0 var(--space-1);
      font-size: 14px;
    }
    ul {
      list-style: none;
      margin: 0;
      padding: 0;
      border-top: 1px solid var(--rule);
    }
    li {
      border-bottom: 1px solid var(--rule);
    }
    .row {
      display: grid;
      gap: 2px;
      width: 100%;
      min-height: 44px;
      padding: 8px 4px;
      text-align: left;
      font: inherit;
      color: var(--ink);
      background: none;
      border: 0;
      border-radius: 0;
      cursor: pointer;
    }
    .name {
      font-weight: 600;
      overflow-wrap: anywhere;
    }
    .muted {
      color: var(--quiet);
      font-size: 14px;
    }
    .notice {
      margin: var(--space-3) 0 0;
    }
    .clash {
      display: flex;
      flex-wrap: wrap;
      gap: var(--space-2);
      align-items: center;
      padding: 0 4px var(--space-2);
    }
    .clash button {
      min-height: 44px;
    }
    .notice button {
      margin-left: var(--space-2);
    }
    .edit {
      padding: 0 4px var(--space-3);
    }
    .names {
      border-top: 0;
    }
    .names li {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: var(--space-2);
      border-bottom: 0;
      min-height: 44px;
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
      margin-top: var(--space-1);
    }
    .facts {
      display: grid;
      gap: var(--space-2);
      margin-top: var(--space-3);
      justify-items: start;
    }
    fieldset {
      display: flex;
      flex-wrap: wrap;
      gap: var(--space-2);
      margin: 0;
      padding: var(--space-1) var(--space-2) var(--space-2);
      border: var(--border) solid var(--rule);
      border-radius: var(--radius-control);
    }
    legend {
      font-size: 14px;
      padding: 0 4px;
    }
    label {
      display: grid;
      gap: 2px;
      font-size: 14px;
      color: var(--quiet);
    }
    label.check {
      display: flex;
      align-items: center;
      gap: var(--space-1);
      min-height: 44px;
      color: var(--ink);
    }
    input:not([type='checkbox']),
    select {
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
    input[type='checkbox'] {
      width: 20px;
      height: 20px;
    }
    @media (pointer: coarse) {
      input:not([type='checkbox']),
      select {
        min-height: 44px;
      }
    }
  `,
})
export class KitchenIngredients {
  protected readonly modules = inject(ModulesService);
  protected readonly ingredients = inject(IngredientsService);
  protected readonly said = signal('');
  /** The ingredient opened to edit, if any. */
  protected readonly open = signal<string | undefined>(
    inject(ActivatedRoute, { optional: true })?.snapshot.queryParamMap.get('open') ?? undefined,
  );
  /**
   * A name to add, from a row under the Shopping screen's To sort that
   * no ingredient is yet (#392 stage 4a, 2026-12-06); `?open=` opens one
   * that is, to give it a section.
   */
  protected readonly adding =
    inject(ActivatedRoute, { optional: true })?.snapshot.queryParamMap.get('add') ?? '';
  protected readonly units = UNIT_NAMES;

  /** The ingredients by section, sections A to Z and those with none last. */
  protected readonly bySection = computed(() => {
    const groups = new Map<string, IngredientRow[]>();
    for (const i of this.ingredients.all()) {
      const name = i.section?.trim() || NO_SECTION;
      groups.set(name, [...(groups.get(name) ?? []), i]);
    }
    return [...groups.entries()]
      .sort(([a], [b]) =>
        a === NO_SECTION ? 1 : b === NO_SECTION ? -1 : a.localeCompare(b, undefined),
      )
      .map(([name, items]) => ({ name, items }));
  });

  /** Every section an ingredient has, to offer when filing another. */
  protected readonly sectionNames = computed(() =>
    [...new Set(this.ingredients.all().flatMap((i) => (i.section ? [i.section] : [])))].sort(),
  );

  /** The ingredient merging into another, while its Merge is confirmed. */
  protected readonly merging = signal<string | undefined>(undefined);

  /** The ingredient that keeps a name `i` also claims, if any. */
  protected keeper(i: IngredientRow): IngredientRow | undefined {
    const keep = this.ingredients.losers().get(i.id);
    return keep === undefined ? undefined : this.ingredients.find(keep);
  }

  /** Merges `gone` into `keep`, once confirmed. */
  protected merge(keep: IngredientRow, gone: IngredientRow): void {
    const refused = this.ingredients.merge(keep.id, gone.id);
    this.merging.set(undefined);
    if (this.open() === gone.id) this.open.set(undefined);
    this.said.set(refused ?? `Merged ${gone.names[0]} into ${keep.names[0]}.`);
  }

  protected toggle(id: string): void {
    this.open.set(this.open() === id ? undefined : id);
    this.said.set('');
  }

  /** The other ingredients, to be bought as. */
  protected others(i: IngredientRow): IngredientRow[] {
    return this.ingredients.all().filter((o) => o.id !== i.id);
  }

  /** What the row says beside the name: other names, how it is bought. */
  protected facts(i: IngredientRow): string {
    const sold = i.sold
      ? [
          i.sold.word,
          i.sold.size !== undefined ? `${i.sold.size}${i.sold.unit ? ` ${i.sold.unit}` : ''}` : '',
        ]
          .filter(Boolean)
          .join(', ')
      : '';
    const from = i.from ? this.ingredients.find(i.from.id)?.names[0] : undefined;
    return [
      this.otherNames(i).length
        ? `also ${this.otherNames(i)
            .map((n) => n.shown)
            .join(', ')}`
        : '',
      sold ? `sold by the ${sold}` : '',
      from ? `bought as ${from}` : '',
      i.never ? 'never bought' : '',
      i.stock === 'always' ? 'always on hand' : '',
      i.weekly ? 'every week' : '',
      i.held ? 'waiting on this device' : '',
    ]
      .filter(Boolean)
      .join(' · ');
  }

  protected add(input: HTMLInputElement): void {
    const name = input.value.trim();
    if (!name) return;
    const made = this.ingredients.add(name);
    if ('refused' in made) {
      this.said.set(made.refused);
      return;
    }
    input.value = '';
    this.open.set(made.id);
    this.said.set(`Added ${name}.`);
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

  /**
   * Section, how it is sold, what it is bought as, and the switches
   * (never bought, always on hand, and on every week's list since the
   * review of #399), as the form has them.
   */
  protected save(i: IngredientRow, form: HTMLFormElement): void {
    const size = numberOf(form, 'size');
    const per = numberOf(form, 'per');
    const from = valueOf(form, 'from');
    const refused = this.ingredients.update(i.id, {
      section: valueOf(form, 'section') || null,
      sold: {
        word: valueOf(form, 'word') || undefined,
        size,
        unit: valueOf(form, 'unit') || undefined,
      },
      from: from ? { id: from, per, unit: valueOf(form, 'perUnit') || undefined } : null,
      never: checked(form, 'never'),
      always: checked(form, 'always'),
      weekly: checked(form, 'weekly'),
    });
    this.said.set(refused ?? `Saved ${i.names[0]}.`);
  }
}
