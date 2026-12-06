import { Component, Injector, computed, effect, inject, untracked } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { isIsoDate, localDate, planStartFor } from '@mossgoblin/schema';
import { map } from 'rxjs';
import { ModulesService } from '../modules/modules.service';
import { NotesService } from '../notes/notes.service';
import { NOW } from '../platform/platform';
import { GroceryService } from './grocery.service';
import { KitchenTabs } from './kitchen-tabs';
import { WeekPlan } from './week-plan';
import { WeekService } from './week.service';

/**
 * /kitchen and /kitchen/<a day> (#129): opens the meal plan for the week
 * holding that day (today by default), making it first if no device has
 * yet. The plan is a note, so it opens on the note page, under Kitchen's
 * header and tabs (#220), its week the screen and its text behind Edit
 * as text (#288). A plan in Trash is never made again over it
 * (2026-12-02, #364): the page then stays on its opening line, as
 * before the notes are here (the notice with Restore was cut, Eric,
 * 2026-12-02).
 *
 * Once the plan is on the weeks (#392 stage 4b, 2026-12-06) the week is
 * its record, drawn here (WeekPlan), and no note is made or opened;
 * while this device does not know yet where the plan is, the page stays
 * on its opening line and nothing is made.
 */
@Component({
  selector: 'app-kitchen-week',
  imports: [KitchenTabs, RouterLink, WeekPlan],
  template: `
    <main class="page">
      <app-kitchen-tabs active="meals" heading />
      @if (!modules.kitchen()) {
        <p>
          The meal plan is part of Kitchen, which is switched off.
          <a routerLink="/settings/modules">Switch it on in Settings, Modules</a>.
        </p>
      } @else if (grocery.planWhere() === 'record') {
        <app-week-plan [start]="recordStart()" />
      } @else {
        <p role="status">Opening the week…</p>
      }
    </main>
  `,
})
export class KitchenWeek {
  protected readonly modules = inject(ModulesService);
  protected readonly grocery = inject(GroceryService);
  private readonly notes = inject(NotesService);
  private readonly router = inject(Router);
  private readonly now = inject(NOW);
  private readonly day = toSignal(
    inject(ActivatedRoute).paramMap.pipe(map((p) => p.get('day') ?? '')),
    { initialValue: '' },
  );

  /** The week shown once the plan is on the weeks: the one holding the day. */
  protected readonly recordStart = computed(() => {
    const day = isIsoDate(this.day()) ? this.day() : localDate(this.now());
    const weeks = this.injector.get(WeekService);
    return weeks.startFor(day);
  });
  private readonly injector = inject(Injector);

  constructor() {
    effect(() => {
      // Only a plan that is notes (#392 stage 4b): never made for a
      // gardener whose plan has moved, nor while that is unknown.
      if (this.grocery.planWhere() !== 'note') return;
      // The plan is made to the stored configuration, once it is read,
      // and once the notes are here, so another device's plan is found.
      if (!this.modules.kitchen() || !this.modules.loaded() || !this.notes.loaded()) return;
      const day = isIsoDate(this.day()) ? this.day() : localDate(this.now());
      const config = this.modules.kitchenConfig();
      untracked(() => {
        const plans = this.notes
          .notes()
          .filter((n) => n.kind === 'mealplan' && !n.archived && n.periodStart)
          .map((n) => n.periodStart!);
        const id = this.notes.ensurePlan(planStartFor(day, config.weekStart, plans), config);
        if (id) void this.router.navigate(['/n', id], { replaceUrl: true });
      });
    });
  }
}
