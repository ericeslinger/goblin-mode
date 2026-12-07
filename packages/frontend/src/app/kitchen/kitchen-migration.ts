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
import { type PlanMoveCounts, planLeftWords, stockBody } from '@mossgoblin/schema';
import { httpsCallable } from 'firebase/functions';
import { FIREBASE } from '../firebase';
import { NotesService } from '../notes/notes.service';
import { ONLINE } from '../platform/platform';
import { IngredientsService } from './ingredients.service';

/** What the plan's move would do or did: the server's counts (#392 stage 4b). */
export type { PlanMoveCounts };

/** How a run's recipe lines resolved, by how (the server's MigrationItemCounts). */
export interface MigrationItems {
  exact: number;
  otherName: number;
  probably: number;
  none: number;
  pinned: number;
}

/** What the pantry's move would do or did (the server's PantryMoveCounts, #392 stage 3). */
export interface PantryMoveCounts {
  items: number;
  matched: number;
  created: number;
  near: number;
  left: number;
  /** Of those left, the ones too long for an ingredient (review of #398); absent from an older server. */
  long?: number;
  /** Other notes of kind pantry, not moved (only the note at id pantry is); absent from an older server. */
  otherNotes?: number;
  notItems: { headings: number; checkboxes: number; other: number };
}

/** The pantry's part of an answer (the server's PantryMoveResult): counts, never a name. */
export interface PantryMove {
  state: 'moved' | 'todo' | 'now' | 'waiting' | 'refused';
  note: boolean;
  counts: PantryMoveCounts;
  refused?: string;
}

/** What the list's move would do or did (the server's ListMoveCounts, #392 stage 4a). */
export interface ListMoveCounts {
  lines: number;
  bought: number;
  own: number;
  planned: number;
  left: number;
  /** ★ lines whose ingredient goes on every week's list (review of #399). */
  staples?: number;
  /** ★ lines Kitchen could not tell, kept as his items, not every week. */
  staplesUnsure?: number;
}

/** What the staples do, in plain words; empty when there are none. */
function stapleWords(c: ListMoveCounts, would: boolean): string {
  const sure = c.staples ?? 0;
  const unsure = c.staplesUnsure ?? 0;
  const parts: string[] = [];
  if (sure) {
    parts.push(`${plural(sure, 'staple')} (★) ${would ? 'would go' : 'went'} on every week's list`);
  }
  if (unsure) {
    parts.push(
      `${plural(unsure, 'staple')} Kitchen cannot tell ${would ? 'would stay' : 'stayed'} ` +
        `on this week's list as ${unsure === 1 ? 'an item' : 'items'} of yours, not every week yet`,
    );
  }
  return parts.length ? ` ${parts.join('; ')}.` : '';
}

/** The list's part of an answer (the server's ListMoveResult): counts, never a line. */
export interface ListMove {
  state: 'moved' | 'todo' | 'now' | 'waiting' | 'refused';
  note: boolean;
  counts: ListMoveCounts;
  refused?: string;
}

/** The plan's part of an answer (the server's PlanMoveResult): counts, never a word. */
export interface PlanMove {
  state: 'moved' | 'todo' | 'now' | 'waiting' | 'refused';
  counts: PlanMoveCounts;
  refused?: string;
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
  /** Absent from a server older than stage 3. */
  pantry?: PantryMove;
  /** Absent from a server older than stage 4a. */
  list?: ListMove;
  /** Absent from a server older than stage 4b. */
  plan?: PlanMove;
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

/** Lines in the pantry note that are not items, in words, or undefined for none. */
function notItemWords(n: PantryMoveCounts['notItems']): string | undefined {
  const parts = [
    n.headings ? plural(n.headings, 'empty heading') : '',
    n.checkboxes ? plural(n.checkboxes, 'checkbox line') : '',
    n.other ? plural(n.other, 'other line') : '',
  ].filter(Boolean);
  return parts.length ? parts.join(', ') : undefined;
}

/** The pantry's part of the dry run, in plain words (#392 stage 3). */
export function pantryDryWords(p: PantryMove | undefined): string[] {
  if (!p) return [];
  switch (p.state) {
    case 'moved':
      return ['On hand is moved already.'];
    case 'waiting':
      return ['On hand moves once every recipe has.'];
    case 'refused':
      return [refusedWords(p, 'would be left as it is')];
    default:
      break;
  }
  if (!p.note) {
    return ['There is no On hand note: moving would keep On hand on Kitchen’s ingredients.'];
  }
  const c = p.counts;
  const out = [
    `On hand: ${plural(c.items, 'item')} to move, ${c.matched} into ingredients Kitchen has, ` +
      `adding ${plural(c.created, 'new ingredient')}` +
      (c.near ? ` (${c.near} only near another’s name).` : '.'),
  ];
  if (c.left) {
    out.push(
      `${plural(c.left, 'item')} would stay in the note: a name two ingredients share, ` +
        (c.long
          ? `one Kitchen cannot tell apart, or a line too long for an ingredient (${c.long}).`
          : 'or one Kitchen cannot tell apart.'),
    );
  }
  if (c.otherNotes) out.push(otherNotesWords(c.otherNotes));
  const not = notItemWords(c.notItems);
  if (not) out.push(`Lines that are not items stay in the note: ${not}.`);
  out.push('The On hand note is archived as it is; its text does not change.');
  return out;
}

/** What the run did to the pantry, in plain words. */
export function pantryRunWords(p: PantryMove | undefined): string[] {
  if (!p) return [];
  switch (p.state) {
    case 'moved':
      return ['On hand was moved already.'];
    case 'waiting':
      return ['On hand moves once every recipe has: press Move Kitchen to its new data again.'];
    case 'refused':
      return [refusedWords(p, 'was left as it was')];
    case 'todo':
      return [];
    default:
      break;
  }
  if (!p.note) return ['On hand is kept on Kitchen’s ingredients from now on.'];
  const c = p.counts;
  return [
    `Moved On hand: ${plural(c.items - c.left, 'item')}, ${plural(c.created, 'ingredient')} added; ` +
      'the note is archived.',
    ...(c.left ? [`${plural(c.left, 'item')} stayed in the archived note.`] : []),
    ...(c.otherNotes ? [otherNotesWords(c.otherNotes)] : []),
  ];
}

/**
 * Why the pantry's move is refused: the note, or (review of #398) an
 * ingredient that does not read here, named by id, never by name.
 */
function refusedWords(p: PantryMove, then: string): string {
  const ing = /^ingredient (\S+) does not read here$/.exec(p.refused ?? '');
  if (ing) return `An ingredient (${ing[1]}) does not read here, so On hand ${then}.`;
  return `Your On hand note could not be read here and ${then}.`;
}

/** Other notes of kind pantry: only the note at id pantry ever moves (review of #398). */
const otherNotesWords = (n: number) =>
  `${plural(n, 'other pantry note')} ${n === 1 ? 'is' : 'are'} not On hand and ` +
  `${n === 1 ? 'stays' : 'stay'} as ${n === 1 ? 'it is' : 'they are'}.`;

/**
 * The list's part of the dry run, in plain words (#392 stage 4a,
 * 2026-12-06): it follows On hand, so it says nothing while On hand
 * waits on the recipes.
 */
export function listDryWords(l: ListMove | undefined): string[] {
  if (!l) return [];
  switch (l.state) {
    case 'moved':
      return ['The grocery list is worked out from the plan already.'];
    case 'waiting':
      return [];
    case 'refused':
      return ['Your grocery list note could not be read here and would be left as it is.'];
    default:
      break;
  }
  const then = 'Then the grocery list is worked out from the plan each time, on Shopping.';
  if (!l.note) return [then];
  const c = l.counts;
  return [
    then,
    `From the grocery list note: ${plural(c.bought, 'item')} ticked would stay bought, ` +
      `${plural(c.own, 'item')} of yours would carry over.` +
      stapleWords(c, true) +
      (c.left ? ` ${plural(c.left, 'line')} would be left in the note.` : ''),
    'The list note stays as it is; its text does not change.',
  ];
}

/** What the run did to the list, in plain words. */
export function listRunWords(l: ListMove | undefined): string[] {
  if (!l) return [];
  switch (l.state) {
    case 'now':
      break;
    case 'refused':
      return ['Your grocery list note could not be read here and was left as it was.'];
    default:
      return [];
  }
  const c = l.counts;
  return [
    'The grocery list is worked out from the plan from now on, on Shopping.' +
      (l.note
        ? ` Kept ${plural(c.bought, 'item')} bought and ${plural(c.own, 'item')} of yours.` +
          stapleWords(c, false)
        : ''),
  ];
}

/**
 * The plan's part of the dry run, in plain words (#392 stage 4b,
 * 2026-12-06): it follows the list, so it says nothing while the list
 * waits.
 */
export function planDryWords(p: PlanMove | undefined): string[] {
  if (!p) return [];
  switch (p.state) {
    case 'moved':
      return ['The meal plan is on Kitchen’s weeks already.'];
    case 'waiting':
      return [];
    case 'refused':
      return ['A meal plan note could not be read here, so the plan would stay as it is.'];
    default:
      break;
  }
  const c = p.counts;
  const out = ['Then the meal plan is kept on Kitchen’s weeks, not in a note a week.'];
  if (c.weeks || c.earlier) {
    out.push(
      `${plural(c.weeks, 'week')} from last week on would move whole, ` +
        `${plural(c.slots, 'meal')} planned; ` +
        `${plural(c.earlier, 'earlier week')} would keep what was made, ` +
        `${plural(c.made, 'dish', 'dishes')}, for Made lately.` +
        (c.words ? ` ${plural(c.words, 'link')} to no recipe would stay as words.` : '') +
        leftWords(c),
    );
    out.push('The plan notes stay as they are, to read; their text does not change.');
  }
  return out;
}

/** What the run did to the plan, in plain words. */
export function planRunWords(p: PlanMove | undefined): string[] {
  if (!p) return [];
  switch (p.state) {
    case 'now':
      break;
    case 'refused':
      return ['A meal plan note could not be read here, so the plan was left as it was.'];
    default:
      return [];
  }
  const c = p.counts;
  return [
    'The meal plan is kept on Kitchen’s weeks from now on.' +
      (c.weeks || c.earlier
        ? ` Moved ${plural(c.weeks, 'week')} whole and what was made in ` +
          `${plural(c.earlier, 'earlier week')}; the old notes are kept, read only.` +
          leftWords(c)
        : ''),
  ];
}

/**
 * What the plan's move keeps only in the old notes, or in another form
 * (review of #400, 2026-12-06), as a sentence; empty when nothing.
 */
function leftWords(c: PlanMoveCounts): string {
  const said = planLeftWords(c);
  if (!said.length) return '';
  const all = said.length > 1 ? `${said.slice(0, -1).join('; ')}; and ${said.at(-1)}` : said[0];
  return ` Not carried as written: ${all}.`;
}

/** Whether a dry run found anything to move. */
export const hasWork = (r: KitchenMigrationResult) =>
  !!r.todo || r.pantry?.state === 'todo' || r.list?.state === 'todo' || r.plan?.state === 'todo';

/** The dry run's counts, in plain words. */
export function dryRunWords(r: KitchenMigrationResult): string[] {
  const out: string[] = [];
  if (!r.recipes) {
    return [
      'There are no recipes to move.',
      ...pantryDryWords(r.pantry),
      ...listDryWords(r.list),
      ...planDryWords(r.plan),
    ];
  }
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
  out.push(...pantryDryWords(r.pantry));
  out.push(...listDryWords(r.list));
  out.push(...planDryWords(r.plan));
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
  out.push(...pantryRunWords(r.pantry));
  out.push(...listRunWords(r.list));
  out.push(...planRunWords(r.plan));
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
 *
 * Since #392 stage 3 (2026-12-06) the move also moves On hand, once
 * every recipe has: each item of the pantry note becomes its
 * ingredient's stock and the note is archived, its text as it was; the
 * counts say how many of each. Once moved, Write On hand out as a note
 * makes a plain note of what is on hand, by section, the way back.
 * Since #392 stage 4a (2026-12-06) it then makes the grocery list
 * worked out from the plan, keeping what this week's list note had
 * ticked and Eric's own items; the note is left as it is. Since #392
 * stage 4b (2026-12-06) it then moves the meal plan onto Kitchen's
 * weeks, the plan notes kept as they are, read only.
 */
@Component({
  selector: 'app-kitchen-migration',
  imports: [RouterLink],
  template: `
    <p class="muted" id="kitchen-migration-about">
      Moves Kitchen to its new data in four parts: ties each recipe's ingredient lines to Kitchen's
      ingredients, adding those it lacks; moves On hand onto them; works the grocery list out from
      the plan; and moves the meal plan. You see what it would do first.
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
    @if (ingredients.pantryMoved()) {
      <button type="button" aria-describedby="kitchen-pantry-out-about" (click)="writeOut()">
        Write On hand out as a note
      </button>
      <p class="muted" id="kitchen-pantry-out-about">
        Writes what is on hand now, by section, into a new note to keep. It does not move On hand
        back: Kitchen keeps it on the ingredients.
        @if (written(); as id) {
          <a [routerLink]="['/n', id]">Open it</a>.
        }
      </p>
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
  protected readonly ingredients = inject(IngredientsService);
  private readonly injector = inject(Injector);
  private readonly start = viewChild<ElementRef<HTMLButtonElement>>('start');
  private readonly confirm = viewChild<ElementRef<HTMLButtonElement>>('confirm');

  protected readonly stage = signal<Stage>('idle');
  protected readonly said = signal<string[]>([]);
  protected readonly refused = signal<{ id: string; title: string }[]>([]);
  /** The note Write On hand out as a note made last. */
  protected readonly written = signal<string | undefined>(undefined);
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
      this.stage.set(hasWork(r) ? 'counted' : 'ran');
      if (hasWork(r)) this.focus('confirm');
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

  /**
   * Write On hand out as a note: a plain note, Eric's own, of what is on
   * hand by section, made through the cache like any note.
   */
  protected writeOut(): void {
    const id = this.notes.newId();
    this.notes.create(id, stockBody(this.ingredients.all()), {
      title: 'On hand',
      titleSource: 'user',
    });
    this.written.set(id);
    this.said.set(['On hand is written out as a note.']);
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
