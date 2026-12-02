import { Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { PANTRY_ID } from '@mossgoblin/schema';
import { Router, RouterLink } from '@angular/router';
import { ModulesService } from '../modules/modules.service';
import { NotesService } from '../notes/notes.service';
import { KitchenTabs } from './kitchen-tabs';

/**
 * Kitchen's On hand tab (`/kitchen/pantry`, #220): opens the pantry note
 * (#131), made first if no device has yet, as /kitchen opens the week.
 * One in Trash is never made again over it (2026-12-02, #364): the page
 * says so, with Restore, and opens it once it is back.
 */
@Component({
  selector: 'app-kitchen-pantry',
  imports: [KitchenTabs, RouterLink],
  template: `
    <main class="page">
      <app-kitchen-tabs active="pantry" heading />
      @if (!modules.kitchen()) {
        <p>
          What is on hand is part of Kitchen, which is switched off.
          <a routerLink="/settings/modules">Switch it on in Settings, Modules</a>.
        </p>
      } @else if (trashed()) {
        <p role="status" id="pantry-trashed">The pantry is in Trash.</p>
        <!-- As Trash's own Restore (#217): through the cache, offline too. -->
        <button type="button" aria-describedby="pantry-trashed" (click)="restore()">Restore</button>
      } @else {
        <p role="status">Opening what is on hand…</p>
      }
    </main>
  `,
})
export class KitchenPantry {
  protected readonly modules = inject(ModulesService);
  private readonly notes = inject(NotesService);
  private readonly router = inject(Router);

  /** The pantry is in Trash (#364). */
  protected readonly trashed = signal(false);
  /** Whether Trash holds it, changing only when that does. */
  private readonly inTrash = computed(() => this.notes.trashed(PANTRY_ID) !== undefined);

  constructor() {
    effect(() => {
      if (!this.modules.kitchen() || !this.notes.loaded()) return;
      // Read again when it leaves Trash: the pantry restored opens then.
      this.inTrash();
      untracked(() => {
        const id = this.notes.ensurePantry();
        if (id) void this.router.navigate(['/n', id], { replaceUrl: true });
        this.trashed.set(!id && this.notes.trashed(PANTRY_ID) !== undefined);
      });
    });
  }

  /** Out of Trash, as Trash's Restore does it; it opens when it is back. */
  protected restore(): void {
    this.notes.setDeleted(PANTRY_ID, false);
  }
}
