import { Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { ModulesService } from '../modules/modules.service';
import { NotesService } from '../notes/notes.service';
import { IngredientsService } from './ingredients.service';
import { KitchenTabs } from './kitchen-tabs';
import { OnHand } from './on-hand';
import { OnHandHeld } from './on-hand-held';

/**
 * Kitchen's On hand tab (`/kitchen/pantry`, #220): opens the pantry note
 * (#131), made first if no device has yet, as /kitchen opens the week.
 * One in Trash is never made again over it (2026-12-02, #364): the tab
 * then stays on its opening line, as before the notes are here (the
 * notice with Restore was cut, Eric, 2026-12-02).
 *
 * Once the pantry has moved (#392 stage 3, 2026-12-06) On hand is the
 * ingredients' stock, shown here (`OnHand`), and the note is never
 * opened or made; until this device has heard whether it has moved,
 * the tab stays on its opening line.
 *
 * Since 2026-12-06 (review of #398) it says, by count only, when this
 * device saved the old note after the move (an old build, or offline
 * before it heard the mark): those changes are in the archived note,
 * not On hand. The rules refuse such a save once the mark exists.
 */
@Component({
  selector: 'app-kitchen-pantry',
  imports: [KitchenTabs, OnHand, OnHandHeld, RouterLink],
  template: `
    <main class="page">
      <app-kitchen-tabs active="pantry" heading />
      @if (!modules.kitchen()) {
        <p>
          What is on hand is part of Kitchen, which is switched off.
          <a routerLink="/settings/modules">Switch it on in Settings, Modules</a>.
        </p>
      } @else {
        <!-- Done shopping and made dinners this device held (review of #398). -->
        <app-on-hand-held />
        @if (ingredients.pantryMoved()) {
          @if (lateEdits(); as n) {
            <p class="notice" role="status">
              This device changed the old On hand note
              {{ n === 1 ? 'once' : n + ' times' }} after On hand moved. On hand does not hold those
              changes: the note is archived, to read.
              <a routerLink="/n/pantry">Open the note</a>
              <button type="button" (click)="seen()">Got it</button>
            </p>
          }
          <app-on-hand />
        } @else {
          <p role="status">Opening what is on hand…</p>
        }
      }
    </main>
  `,
})
export class KitchenPantry {
  protected readonly modules = inject(ModulesService);
  protected readonly ingredients = inject(IngredientsService);
  private readonly notes = inject(NotesService);
  private readonly router = inject(Router);
  /** This device's saves of the pantry note, read once when the tab opens. */
  private readonly edits = signal(this.notes.pantryEdits());
  /** How many came after the move. */
  protected readonly lateEdits = computed(() => {
    const at = this.ingredients.movedAt();
    return at === undefined ? 0 : this.edits().filter((t) => t > at).length;
  });

  protected seen(): void {
    this.notes.forgetPantryEdits();
    this.edits.set([]);
  }

  constructor() {
    effect(() => {
      if (!this.modules.kitchen() || !this.notes.loaded()) return;
      // The note only for a gardener whose pantry has not moved.
      if (this.ingredients.pantryMoved() !== false) return;
      untracked(() => {
        const id = this.notes.ensurePantry();
        if (id) void this.router.navigate(['/n', id], { replaceUrl: true });
      });
    });
  }
}
