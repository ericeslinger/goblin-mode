import {
  Component,
  type ElementRef,
  InjectionToken,
  Injector,
  afterNextRender,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { RouterLink } from '@angular/router';
import { httpsCallable } from 'firebase/functions';
import { FIREBASE } from '../firebase';
import { NotesService } from '../notes/notes.service';
import { ONLINE } from '../platform/platform';

/** How a run's recipe lines resolved, by how (the server's MigrationItemCounts). */
export interface MigrationItems {
  exact: number;
  otherName: number;
  probably: number;
  none: number;
  pinned: number;
}

/** What the migrateKitchen callable answers: counts and recipe ids, never a name or a line. */
export interface KitchenMigrationResult {
  dryRun: boolean;
  runId?: string;
  recipes: number;
  done: number;
  todo: number;
  items: MigrationItems;
  created: number;
  refused: { count: number; ids: string[] };
  left: number;
}

/** The dry run and the run (onCall), as a seam for unit specs. */
export interface KitchenMigrationApi {
  count(): Promise<KitchenMigrationResult>;
  run(): Promise<KitchenMigrationResult>;
}

export const KITCHEN_MIGRATION_API = new InjectionToken<KitchenMigrationApi>(
  'kitchen-migration-api',
  {
    providedIn: 'root',
    factory: () => {
      const { functions } = inject(FIREBASE);
      // The function stops itself at seven minutes and answers what is
      // left; it is allowed nine.
      const call = httpsCallable<unknown, KitchenMigrationResult>(functions, 'migrateKitchen', {
        timeout: 560_000,
      });
      return {
        count: async () => (await call({ run: false })).data,
        run: async () => (await call({ run: true })).data,
      };
    },
  },
);

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Lines tied to an ingredient: those Kitchen knew, and those it makes one for. */
const tied = (i: MigrationItems) => i.exact + i.otherName + i.none;

/** The dry run's counts, in plain words. */
export function dryRunWords(r: KitchenMigrationResult): string[] {
  const out: string[] = [];
  if (!r.recipes) return ['There are no recipes to move.'];
  if (!r.todo) {
    out.push(
      r.done === 1
        ? 'Your one recipe is moved already.'
        : `All ${r.recipes} recipes are moved already.`,
    );
  } else {
    out.push(
      `${plural(r.todo, 'recipe')} to move` +
        (r.done ? `, and ${plural(r.done, 'recipe')} moved already.` : '.'),
    );
    out.push(
      `Moving would tie ${plural(tied(r.items), 'ingredient line')} to Kitchen's ingredients, ` +
        `adding ${plural(r.created, 'new ingredient')}.`,
    );
    if (r.items.probably) {
      out.push(
        `${plural(r.items.probably, 'line')} Kitchen is only probably sure of would be left ` +
          'for you to check on the recipe.',
      );
    }
    if (r.items.pinned) out.push(`${plural(r.items.pinned, 'line')} you pinned stay as they are.`);
  }
  if (r.refused.count) {
    out.push(
      `${plural(r.refused.count, 'recipe')} could not be read here and would be left as ` +
        `${r.refused.count === 1 ? 'it is' : 'they are'}.`,
    );
  }
  out.push('Nothing in a recipe’s text changes.');
  return out;
}

/** What a run did, in plain words. */
export function runWords(r: KitchenMigrationResult): string[] {
  const out: string[] = [];
  out.push(
    r.todo
      ? `Moved ${plural(r.todo, 'recipe')}: ${plural(tied(r.items), 'line')} tied, ` +
          `${plural(r.created, 'ingredient')} added.`
      : 'Nothing needed moving.',
  );
  out.push(
    r.items.probably
      ? `${plural(r.items.probably, 'line')} left to check, under Ingredients to check on ` +
          'each recipe.'
      : 'No lines left to check.',
  );
  if (r.left) {
    out.push(
      `Stopped for time with ${plural(r.left, 'recipe')} to go: press Move Kitchen to its new data again to go on.`,
    );
  }
  if (r.refused.count) {
    out.push(`${plural(r.refused.count, 'recipe')} could not be read and were left as they were.`);
  }
  return out;
}

type Stage = 'idle' | 'counting' | 'counted' | 'running' | 'ran';

/**
 * Settings, Kitchen: Move Kitchen to its new data (#392 stage 2c,
 * 2026-12-05). A press counts on the server what the move would do (the
 * dry run, which writes nothing), says it in plain words, and offers
 * the move; the move ties each recipe's lines to Kitchen's ingredients,
 * making those it lacks, and says what is left to check. Safe to press
 * again: a recipe moved already is skipped. It needs the network, unlike
 * everything else here, and says so offline; nothing else waits on it.
 *
 * Its status region is there from the start, empty, so what it says is
 * announced; and when the button pressed gives way to another, focus
 * goes to the one in its place (review of #397, 2026-12-06): Move it
 * after the count, the first button again after the move or Not now.
 * A button stays focusable while it waits (`aria-disabled`).
 */
@Component({
  selector: 'app-kitchen-migration',
  imports: [RouterLink],
  template: `
    <p class="muted" id="kitchen-migration-about">
      Ties each recipe's ingredient lines to Kitchen's ingredients, adding those it lacks. You see
      what it would do first.
    </p>
    @if (stage() === 'counted' || stage() === 'running') {
      <div class="actions">
        <button
          #confirm
          type="button"
          class="primary"
          aria-describedby="kitchen-migration-said"
          [attr.aria-disabled]="busy() ? 'true' : null"
          (click)="move()"
        >
          Move it
        </button>
        @if (!busy()) {
          <button type="button" (click)="reset()">Not now</button>
        }
      </div>
    } @else {
      <button
        #start
        type="button"
        aria-describedby="kitchen-migration-about"
        [attr.aria-disabled]="busy() ? 'true' : null"
        (click)="count()"
      >
        Move Kitchen to its new data
      </button>
    }
    <div role="status" id="kitchen-migration-said">
      @for (line of said(); track $index) {
        <p>{{ line }}</p>
      }
    </div>
    @if (refused().length) {
      <ul class="refused" aria-label="Recipes left as they were">
        @for (r of refused(); track r.id) {
          <li>
            <a [routerLink]="['/n', r.id]">{{ r.title }}</a>
          </li>
        }
      </ul>
    }
    @if (stage() === 'ran') {
      <a routerLink="/kitchen/ingredients">Ingredients</a>
    }
  `,
  styles: `
    :host {
      display: grid;
      gap: var(--space-2);
      justify-items: start;
    }
    p {
      margin: 0;
    }
    [role='status'] {
      display: grid;
      gap: var(--space-1);
    }
    [aria-disabled='true'] {
      opacity: 0.6;
      cursor: default;
    }
    .actions {
      display: flex;
      flex-wrap: wrap;
      gap: var(--space-2);
    }
    .muted {
      color: var(--quiet);
      font-size: 14px;
    }
    .refused {
      margin: 0;
      padding-left: var(--space-3);
    }
  `,
})
export class KitchenMigration {
  private readonly api = inject(KITCHEN_MIGRATION_API);
  private readonly online = inject(ONLINE);
  private readonly notes = inject(NotesService);
  private readonly injector = inject(Injector);
  private readonly start = viewChild<ElementRef<HTMLButtonElement>>('start');
  private readonly confirm = viewChild<ElementRef<HTMLButtonElement>>('confirm');

  protected readonly stage = signal<Stage>('idle');
  protected readonly said = signal<string[]>([]);
  protected readonly refused = signal<{ id: string; title: string }[]>([]);
  protected readonly busy = () => this.stage() === 'counting' || this.stage() === 'running';

  /** Moves focus, once drawn, to the button now in the place of the one pressed. */
  private focus(which: 'start' | 'confirm'): void {
    afterNextRender(
      () => (which === 'start' ? this.start() : this.confirm())?.nativeElement.focus(),
      {
        injector: this.injector,
      },
    );
  }

  /** Back to the first button, focus on it if the one pressed is gone. */
  private toStart(stage: Stage): void {
    const moved = this.stage() === 'counted' || this.stage() === 'running';
    this.stage.set(stage);
    if (moved) this.focus('start');
  }

  private offline(): boolean {
    if (this.online()) return false;
    this.toStart('idle');
    this.refused.set([]);
    this.said.set(['Moving Kitchen needs the network; try again when you are online.']);
    return true;
  }

  /** The dry run. */
  protected async count(): Promise<void> {
    if (this.busy() || this.offline()) return;
    this.stage.set('counting');
    this.refused.set([]);
    this.said.set(['Counting what would change…']);
    try {
      const r = await this.api.count();
      this.said.set(dryRunWords(r));
      this.showRefused(r);
      this.stage.set(r.todo ? 'counted' : 'ran');
      if (r.todo) this.focus('confirm');
    } catch (err) {
      this.failed(err);
    }
  }

  /** The run, after the dry run. */
  protected async move(): Promise<void> {
    if (this.busy() || this.offline()) return;
    this.stage.set('running');
    this.refused.set([]);
    this.said.set(['Moving Kitchen to its new data…']);
    try {
      const r = await this.api.run();
      this.said.set(runWords(r));
      this.showRefused(r);
      this.toStart('ran');
    } catch (err) {
      this.failed(err);
    }
  }

  protected reset(): void {
    this.toStart('idle');
    this.said.set([]);
    this.refused.set([]);
  }

  private showRefused(r: KitchenMigrationResult): void {
    this.refused.set(
      r.refused.ids.map((id) => ({ id, title: this.notes.find(id)?.title || 'Untitled recipe' })),
    );
  }

  private failed(err: unknown): void {
    this.toStart('idle');
    this.said.set([`Could not move Kitchen: ${(err as Error).message}`]);
  }
}
