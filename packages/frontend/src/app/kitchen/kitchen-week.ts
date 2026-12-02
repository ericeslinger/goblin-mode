import { Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { addDays, isIsoDate, localDate, planId, planStartFor, shortDate } from '@mossgoblin/schema';
import { map } from 'rxjs';
import { ModulesService } from '../modules/modules.service';
import { NotesService } from '../notes/notes.service';
import { NOW } from '../platform/platform';
import { KitchenTabs } from './kitchen-tabs';

/**
 * /kitchen and /kitchen/<a day> (#129): opens the meal plan for the week
 * holding that day (today by default), making it first if no device has
 * yet. The plan is a note, so it opens on the note page, under Kitchen's
 * header and tabs (#220), its week the screen and its text behind Edit
 * as text (#288). A plan in Trash is never made again over it
 * (2026-12-02, #364): the page says so, with Restore, and the week opens
 * once it is back.
 */
@Component({
  selector: 'app-kitchen-week',
  imports: [KitchenTabs, RouterLink],
  template: `
    <main class="page">
      <app-kitchen-tabs active="meals" heading />
      @if (!modules.kitchen()) {
        <p>
          The meal plan is part of Kitchen, which is switched off.
          <a routerLink="/settings/modules">Switch it on in Settings, Modules</a>.
        </p>
      } @else if (trashed(); as plan) {
        <p role="status" id="plan-trashed">
          @if (plan.thisWeek) {
            This week’s plan is in Trash.
          } @else {
            The plan for the week of {{ plan.week }} is in Trash.
          }
        </p>
        <!-- As Trash's own Restore (#217): through the cache, offline too. -->
        <button type="button" aria-describedby="plan-trashed" (click)="restore(plan.id)">
          Restore
        </button>
      } @else {
        <p role="status">Opening the week…</p>
      }
    </main>
  `,
})
export class KitchenWeek {
  protected readonly modules = inject(ModulesService);
  private readonly notes = inject(NotesService);
  private readonly router = inject(Router);
  private readonly now = inject(NOW);
  private readonly day = toSignal(
    inject(ActivatedRoute).paramMap.pipe(map((p) => p.get('day') ?? '')),
    { initialValue: '' },
  );

  /** The week's plan when it is in Trash (#364), and how to name it. */
  protected readonly trashed = signal<{ id: string; week: string; thisWeek: boolean } | undefined>(
    undefined,
  );
  /** The ids in Trash, changing only when one goes in or comes out. */
  private readonly trashIds = computed(() =>
    this.notes
      .trash()
      .map((n) => n.id)
      .join('\n'),
  );

  constructor() {
    effect(() => {
      // The plan is made to the stored configuration, once it is read,
      // and once the notes are here, so another device's plan is found.
      if (!this.modules.kitchen() || !this.modules.loaded() || !this.notes.loaded()) return;
      const day = isIsoDate(this.day()) ? this.day() : localDate(this.now());
      const config = this.modules.kitchenConfig();
      // Read again when Trash changes: a plan restored opens then.
      this.trashIds();
      untracked(() => {
        const plans = this.notes
          .notes()
          .filter((n) => n.kind === 'mealplan' && !n.archived && n.periodStart)
          .map((n) => n.periodStart!);
        const start = planStartFor(day, config.weekStart, plans);
        const id = this.notes.ensurePlan(start, config);
        if (id) void this.router.navigate(['/n', id], { replaceUrl: true });
        const today = localDate(this.now());
        this.trashed.set(
          !id && this.notes.trashed(planId(start))
            ? {
                id: planId(start),
                week: shortDate(start),
                thisWeek: start <= today && today < addDays(start, 7),
              }
            : undefined,
        );
      });
    });
  }

  /** Out of Trash, as Trash's Restore does it; the week opens when it is back. */
  protected restore(id: string): void {
    this.notes.setDeleted(id, false);
  }
}
