import { Component, computed, inject, input, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { plainText } from '@mossgoblin/editor/grammar';
import { ingredients, recipeItemKey, resolveItem } from '@mossgoblin/schema';
import { ModulesService } from '../modules/modules.service';
import { NoteKeyService } from '../notes/note-key.service';
import { type NoteRecord, NotesService } from '../notes/notes.service';
import { IngredientsService } from './ingredients.service';

/** One item of the recipe Kitchen is unsure of. */
interface ToCheck {
  /** Its line, for tracking and pinning. */
  line: number;
  text: string;
  /** The item as written, to name a new ingredient. */
  item: string;
  /** The ingredient it is probably, if any. */
  probably?: { id: string; name: string };
}

/**
 * On a recipe's front, under its summary (#392 stage 2b, 2026-12-05;
 * design 6): the items Kitchen cannot tie to an ingredient for sure,
 * each with a way to say which it is. An item that matches no
 * ingredient says "New" with Add to Kitchen (an ingredient named as the
 * item, pinned); one that matches only probably ("fresh basil" for
 * basil) names the ingredient. Either can be pinned to any ingredient
 * from the list. A pin is written to the recipe's meta with the note
 * (NotesService.pinRecipeItem); the recipe's text is never changed.
 * Shown only while Kitchen is on and there is something to check.
 */
@Component({
  selector: 'app-recipe-ingredients',
  imports: [RouterLink],
  template: `
    @if (none()) {
      <!-- No ingredients at all yet (review of #396): one line, not every
           line marked new. -->
      <p class="muted said">
        Kitchen has no ingredients yet, so this recipe's lines are not checked.
        <a routerLink="/settings/modules" fragment="kitchen">Move Kitchen to its new data</a>
        in Settings, Kitchen.
      </p>
    } @else if (shown().length) {
      <section class="check" aria-labelledby="check-heading">
        <h2 id="check-heading">Ingredients to check</h2>
        <ul>
          @for (c of shown(); track c.line) {
            <li>
              <p class="what">
                <span class="item">{{ plain(c.item || c.text) }}</span>
                @if (c.probably) {
                  <span class="muted">{{ ': probably ' + c.probably.name }}</span>
                } @else {
                  <span class="muted">{{ ': new' }}</span>
                }
              </p>
              <div class="acts">
                <select #pick [attr.aria-label]="'Which ingredient is ' + plain(c.item || c.text)">
                  @if (!c.probably) {
                    <option value="">Choose one</option>
                  }
                  @for (i of choices(); track i.id) {
                    <option [value]="i.id" [selected]="i.id === c.probably?.id">
                      {{ i.names[0] }}
                    </option>
                  }
                </select>
                <!-- Each named by its line (review of #396); the name
                     starts with the words shown (WCAG 2.5.3). -->
                <button
                  type="button"
                  [attr.aria-label]="'Pin ' + plain(c.text)"
                  (click)="pin(c, pick.value)"
                >
                  Pin
                </button>
                @if (!c.probably) {
                  <button
                    type="button"
                    [attr.aria-label]="'Add to Kitchen: ' + plain(c.item || c.text)"
                    (click)="addAndPin(c)"
                  >
                    Add to Kitchen
                  </button>
                }
              </div>
            </li>
          }
        </ul>
        @if (said()) {
          <p class="muted" role="status">{{ said() }}</p>
        }
      </section>
    } @else if (said()) {
      <p class="muted said" role="status">{{ said() }}</p>
    }
  `,
  styles: `
    .check {
      padding-bottom: var(--space-2);
    }
    h2 {
      margin: 0 0 var(--space-1);
      font-size: 15px;
      color: var(--quiet);
    }
    ul {
      list-style: none;
      margin: 0;
      padding: 0;
    }
    li {
      padding: 6px 0;
      border-top: 1px solid var(--rule);
    }
    .what {
      margin: 0 0 4px;
      overflow-wrap: anywhere;
    }
    .acts {
      display: flex;
      flex-wrap: wrap;
      gap: var(--space-2);
      align-items: center;
    }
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
    }
    @media (pointer: coarse) {
      select {
        min-height: 44px;
      }
    }
    .muted {
      color: var(--quiet);
      font-size: 14px;
    }
    .said {
      margin: 0 0 var(--space-2);
    }
  `,
})
export class RecipeIngredients {
  readonly note = input.required<NoteRecord>();
  private readonly notes = inject(NotesService);
  private readonly modules = inject(ModulesService);
  private readonly keys = inject(NoteKeyService);
  protected readonly ingredients = inject(IngredientsService);
  protected readonly said = signal('');

  /** Every ingredient, to pin to. */
  protected readonly choices = this.ingredients.all;

  /**
   * Kitchen has no ingredients at all and this recipe has lines: said
   * once, with the way to make them, rather than every line marked new
   * (review of #396).
   */
  protected readonly none = computed(() => {
    const note = this.note();
    if (!this.modules.kitchen() || note.locked || !this.ingredients.heard()) return false;
    if (this.ingredients.all().length || this.ingredients.unreadable()) return false;
    return ingredients(note.body).length > 0;
  });

  /**
   * The items with no ingredient, or only a probable one. Pinned ones
   * are settled, and so are those the migration tied (#392 stage 2c).
   */
  protected readonly shown = computed<ToCheck[]>(() => {
    const note = this.note();
    if (!this.modules.kitchen() || note.locked || !this.ingredients.heard() || this.none()) {
      return [];
    }
    const key = this.keys.key();
    const index = this.ingredients.index();
    return ingredients(note.body).flatMap((ing) => {
      const pinKey = key ? recipeItemKey(key, ing.text) : undefined;
      const r = resolveItem(ing.text, index, note.recipeMeta, pinKey);
      if (r.how && r.how !== 'probably') return [];
      const probable = r.ingredient ? this.ingredients.find(r.ingredient) : undefined;
      return [
        {
          line: ing.line,
          text: ing.text,
          item: ing.item || r.item,
          ...(probable ? { probably: { id: probable.id, name: probable.names[0] } } : {}),
        },
      ];
    });
  });

  protected plain(text: string): string {
    return plainText(text) || text;
  }

  /** Pins the item to the ingredient chosen. */
  protected pin(c: ToCheck, id: string): void {
    const chosen = id ? this.ingredients.find(id) : undefined;
    if (!chosen) {
      this.said.set(`Choose which ingredient ${this.plain(c.item)} is first.`);
      return;
    }
    const done = this.notes.pinRecipeItem(this.note().id, c.text, chosen.id);
    this.said.set(
      done
        ? `${this.plain(c.item)} is ${chosen.names[0]} in this recipe.`
        : 'Not pinned: this device is still opening your data.',
    );
  }

  /** A new ingredient named as the item, and the item pinned to it. */
  protected addAndPin(c: ToCheck): void {
    const name = this.plain(c.item).trim();
    const made = this.ingredients.add(name);
    if ('refused' in made) {
      this.said.set(made.refused);
      return;
    }
    this.notes.pinRecipeItem(this.note().id, c.text, made.id);
    this.said.set(`Added ${name} to Kitchen's ingredients.`);
  }
}
