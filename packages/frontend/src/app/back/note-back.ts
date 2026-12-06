import { DOCUMENT, NgTemplateOutlet } from '@angular/common';
import {
  Component,
  booleanAttribute,
  DestroyRef,
  type ElementRef,
  Injector,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { RouterLink } from '@angular/router';
import {
  MODES,
  MODE_IDS,
  NoteMode,
  RUN_STALE_MS,
  TRASH_DAYS,
  effectiveMode,
  madeLine,
  namedBy,
  normalizeName,
  paths,
  shareKindOf,
  shortDate,
  takesInstructions,
  templateParts,
} from '@mossgoblin/schema';
import { RunsService, type RunView, SEALED_OUTCOME } from '../agent/runs.service';
import { AuthService } from '../auth.service';
import { KeysService } from '../keys/keys.service';
import { ACTIVITY_QUERY, putBackState, toRun, type RunRecord } from '../claude/activity';
import { PutBack } from '../claude/put-back';
import { DB } from '../data/db';
import { GroceryService } from '../kitchen/grocery.service';
import { IngredientsService } from '../kitchen/ingredients.service';
import { madeHistory } from '../kitchen/week.service';
import { ConceptHeader } from '../links/concept-header';
import { NoteLinks } from '../links/note-links';
import { ModulesService } from '../modules/modules.service';
import { SAVE_DELAY_MS } from '../capture/capture.service';
import { ONLINE } from '../platform/platform';
import { NotesService, type NoteRecord } from '../notes/notes.service';
import { ShareControls } from '../public-copy/share-controls';

/** "Oct 17, 9:05 PM", in the device's own words. */
function stamp(ms: number | undefined): string {
  if (ms === undefined) return '';
  return new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    year: new Date(ms).getFullYear() === new Date().getFullYear() ? undefined : 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(ms);
}

/**
 * The back of a note (#112, Eric 2026-10-17): what is about the note
 * rather than in it. When it was made and last edited, and by whom; what
 * Claude changed on it; the notes linking here; a concept's or a
 * template's settings; how the note takes new material and its
 * Instructions for Claude (a template's since #111, any note's that
 * takes them since #231); a plain note's name, and who gave it
 * (2026-12-05); for a grocery list, which dinners want each
 * item (#207); its tags, History and Map, Archive, and Delete (#217),
 * which puts it in Trash after a one-line confirm, and its public copy
 * (Share a copy, 2026-11-26). The front keeps the
 * text. From the context column's breakpoint (2026-11-16, #289) the
 * note screen keeps it open beside the text, `column`, in a column's
 * order; under it, it is flipped to as before.
 */
@Component({
  selector: 'app-note-back',
  host: { '[class.column]': 'column()' },
  imports: [ConceptHeader, NgTemplateOutlet, NoteLinks, PutBack, RouterLink, ShareControls],
  template: `
    <ng-template #headPart>
      <h2 class="title">{{ note().title || 'Untitled' }}</h2>
      <p class="times">
        @if (note().createdAt !== undefined) {
          <span>Made {{ madeAt() }}</span>
        }
        @if (note().updatedAt !== undefined) {
          <span>Edited {{ edited() }} {{ by() }}</span>
        }
      </p>
    </ng-template>
    <ng-template #kindPart>
      @if (note().kind === 'recipe' && modules.kitchen()) {
        <div class="settings">
          <p class="made">{{ made() || 'Not made from a meal plan yet.' }}</p>
          <label class="inline">
            Serves
            <input
              #servings
              type="number"
              min="1"
              inputmode="numeric"
              [value]="note().servings ?? ''"
              (change)="setServings(servings.value)"
            />
          </label>
          <label class="instructions">
            Source
            <input
              #url
              type="url"
              placeholder="A link to the recipe"
              [value]="note().source?.url ?? ''"
              (change)="notes.updateRecipe(note().id, { url: url.value })"
            />
          </label>
          @if (note().source?.url; as link) {
            <a [href]="link" target="_blank" rel="noopener noreferrer">Open the source</a>
          }
          @if (note().source?.text; as original) {
            <details>
              <summary>The original text</summary>
              <p class="original">{{ original }}</p>
            </details>
          }
        </div>
      } @else if (note().kind === 'concept') {
        <app-concept-header side="back" [note]="note()" />
      } @else if (note().kind === 'text' && !note().locked) {
        <!--
          A plain note's name (2026-12-05): its heading's, its first
          words', the titler's, or Eric's own, saved here. The field shows
          the stored name except while it has focus.
        -->
        <form class="settings" (submit)="saveName($event, name)">
          <div class="name-row">
            <label class="instructions">
              Name
              <input #name type="text" aria-describedby="named-by" />
            </label>
            <button type="submit">Save name</button>
          </div>
          <p class="hint" id="named-by">{{ namedByLine() }}</p>
          @if (note().titleSource === 'user') {
            <p class="hint">
              <button type="button" class="link" (click)="nameFromText()">
                Name it from its text
              </button>
            </p>
          }
          @if (nameStatus()) {
            <p class="hint" role="status">{{ nameStatus() }}</p>
          }
        </form>
      } @else if (note().kind === 'template') {
        <div class="settings">
          <label>
            Each use
            <select #mode (change)="setMode(mode.value)">
              <option value="entry" [selected]="note().templateMode !== 'living'">
                makes a new note
              </option>
              <option value="living" [selected]="note().templateMode === 'living'">
                opens the same note
              </option>
            </select>
          </label>
        </div>
      }
    </ng-template>
    <ng-template #takesPart>
      @if (takes() && !shut()) {
        <div class="settings">
          <label>
            Takes new material as
            <select #takesMode aria-describedby="takes-hint" (change)="setTakes(takesMode.value)">
              <option value="" [selected]="!note().mode">None</option>
              @for (m of modeIds; track m) {
                <option [value]="m" [selected]="note().mode === m">{{ modes[m].label }}</option>
              }
            </select>
          </label>
          <p class="hint" id="takes-hint">{{ takesHint() }}</p>
          <label class="instructions">
            Instructions for Claude
            <!--
                Kept on the device as typed, written after a pause, and at once
                on leaving the field or the page (#200). Its value is set by
                the class, never over typing.
              -->
            <textarea
              #instructions
              rows="5"
              (input)="typeInstructions(instructions.value)"
              (change)="leaveInstructions(instructions.value)"
            ></textarea>
          </label>
          <p class="hint">
            @if (note().kind === 'template') {
              How Claude fills in or tidies notes made from this template. Notes start from the
              front's text, without these.
            } @else {
              How Claude adds to or tidies this note, beside how it takes new material.
              @if (inherited()?.instructions && !note().instructions?.trim()) {
                With none here, its template's apply.
              }
            }
          </p>
        </div>
      }
    </ng-template>
    <ng-template #sourcesPart>
      @if (listSources(); as list) {
        <h3 id="list-for">For the week of {{ week(list.start) }}</h3>
        @if (list.items.length) {
          <ul aria-labelledby="list-for" class="sources">
            @for (s of list.items; track $index) {
              <li>{{ s.item }}: {{ s.dinners.join(', ') }}</li>
            }
          </ul>
        } @else {
          <p class="muted">No planned dinner needs what is on the list.</p>
        }
      }
    </ng-template>
    <ng-template #sendPart>
      @if (!shut()) {
        <h3 id="send-to">Send to an assistant</h3>
        @if (note().sendState && note().sentOnArrival) {
          <p class="arrival">Sent on arrival {{ sentAt() }}, with no ask, to be filed.</p>
        }
        @if (note().sendState === 'queued') {
          @if (run(); as r) {
            <p role="status" class="run">
              @switch (r.status) {
                @case ('working') {
                  @if (stale()) {
                    The run seems lost after {{ r.steps }} {{ r.steps === 1 ? 'step' : 'steps' }};
                    try again.
                  } @else {
                    Doing it now: {{ r.steps }} {{ r.steps === 1 ? 'step' : 'steps' }} so far.
                  }
                }
                @case ('failed') {
                  Could not do it now: {{ r.error || r.outcome || (r.sealed ? sealedOutcome : '') }}
                }
                @case ('done') {
                  Done: {{ r.sealed ? sealedOutcome : r.outcome }}
                }
                @default {
                  Starting…
                }
              }
            </p>
          } @else {
            <p role="status">
              Waiting for your assistant since {{ sentAt() }}
              @if (note().sendAsk; as ask) {
                : “{{ ask }}”
              }
              .
            </p>
          }
          <div class="actions">
            @if (canRunNow()) {
              <button type="button" [disabled]="starting()" (click)="doItNow()">Do it now</button>
            }
            <button type="button" class="link" (click)="notes.unsend(note().id)">
              Take it back
            </button>
          </div>
          @if (runStatus()) {
            <p role="status">{{ runStatus() }}</p>
          }
        } @else {
          @if (note().sendState === 'done') {
            <p role="status" class="done">
              Done: {{ note().sendOutcome }}
              <button type="button" class="link" (click)="notes.unsend(note().id)">Clear</button>
            </p>
          }
          <form class="send" (submit)="send($event, ask)">
            <label class="instructions">
              What should it do?
              <input
                #ask
                type="text"
                maxlength="500"
                placeholder="Optional: with nothing, it files the note"
              />
            </label>
            <button type="submit">Send</button>
          </form>
          <p class="hint">
            Your assistant picks it up the next time it checks; Settings, AI assistants, says how to
            set that up.
          </p>
        }
      }

      @if (canHold()) {
        <label class="hold">
          <input
            type="checkbox"
            role="switch"
            [checked]="note().gardenHold === true"
            (change)="notes.setGardenHold(note().id, $any($event.target).checked)"
          />
          Leave this note alone
        </label>
        <p class="hint">
          Never gardened on arrival; an assistant may read it but leaves its words and filing as
          they are. You can still send it with an ask.
        </p>
      }
    </ng-template>
    <ng-template #sharePart>
      @if (shareable()) {
        <app-share-controls [note]="note()" />
      }
    </ng-template>
    <ng-template #changesPart>
      <h3 id="claude-changes">What assistants changed</h3>
      @if (!loaded()) {
        <p class="muted" role="status">Loading…</p>
      } @else if (changes().length === 0) {
        <p class="muted">No assistant changed this note lately.</p>
      } @else {
        <ul aria-labelledby="claude-changes" class="changes">
          @for (run of changes(); track run.id) {
            <li>
              <span class="when">{{ when(run) }}</span> {{ run.summary }}
              @let state = putBack()(run);
              @if (state !== 'none') {
                <app-put-back [run]="run" [done]="state === 'done'" />
              }
            </li>
          }
        </ul>
      }
      <a routerLink="/activity" class="quiet-link">All assistants’ changes</a>
    </ng-template>
    <ng-template #linksPart>
      <app-note-links
        [noteId]="note().id"
        [concept]="note().kind === 'concept'"
        empty="Nothing links here yet."
      />
    </ng-template>
    <ng-template #tagsPart>
      @if (note().tags?.length && !shut()) {
        <h3 id="note-tags">Tags</h3>
        <ul aria-labelledby="note-tags" class="chips">
          @for (t of note().tags; track t) {
            <li>{{ t }}</li>
          }
        </ul>
      }
    </ng-template>
    <ng-template #placesPart>
      <a routerLink="/history" [queryParams]="{ note: note().id }">History</a>
      <a [routerLink]="['/map/n', note().id]">Map</a>
    </ng-template>
    <ng-template #keepPart>
      <button type="button" class="link" (click)="archive(!note().archived)">
        {{ note().archived ? 'Restore' : 'Archive' }}
      </button>
      @if (deletable() && !confirmingDelete()) {
        <button type="button" class="link" (click)="confirmingDelete.set(true)">Delete</button>
      }
    </ng-template>
    <ng-template #afterPart>
      @if (confirmingDelete()) {
        <p class="confirm">
          <span id="delete-note"
            >Delete this note? It stays in Trash for {{ trashDays }} days.
            @if (note().shareId) {
              Its shared copy stops too{{ online() ? '' : ', once this device is back online' }}.
            }
          </span>
          <button type="button" class="primary" aria-describedby="delete-note" (click)="delete()">
            Yes
          </button>
          <button type="button" (click)="confirmingDelete.set(false)">No</button>
        </p>
      }
      @if (archiveStatus()) {
        <p class="muted" role="status">{{ archiveStatus() }}</p>
      }
    </ng-template>
    <!--
      One back, two presentations (2026-11-16, #289): flipped to under
      the breakpoint, in the order it always had; kept open as the note
      screen's context column above it, in a column's order, what links
      here and the note's places first and its settings last. Each part
      is written once, above.
    -->
    <section class="back" [attr.aria-label]="column() ? null : 'Back of the note'">
      @if (column()) {
        <ng-container *ngTemplateOutlet="headPart" />
        <ng-container *ngTemplateOutlet="linksPart" />
        <ng-container *ngTemplateOutlet="sourcesPart" />
        <ng-container *ngTemplateOutlet="tagsPart" />
        <p class="more-links">
          <ng-container *ngTemplateOutlet="placesPart" />
        </p>
        <ng-container *ngTemplateOutlet="sharePart" />
        <ng-container *ngTemplateOutlet="changesPart" />
        <ng-container *ngTemplateOutlet="sendPart" />
        <ng-container *ngTemplateOutlet="kindPart" />
        <ng-container *ngTemplateOutlet="takesPart" />
        <p class="more-links">
          <ng-container *ngTemplateOutlet="keepPart" />
        </p>
        <ng-container *ngTemplateOutlet="afterPart" />
      } @else {
        <ng-container *ngTemplateOutlet="headPart" />
        <ng-container *ngTemplateOutlet="kindPart" />
        <ng-container *ngTemplateOutlet="takesPart" />
        <ng-container *ngTemplateOutlet="sourcesPart" />
        <ng-container *ngTemplateOutlet="sharePart" />
        <ng-container *ngTemplateOutlet="sendPart" />
        <ng-container *ngTemplateOutlet="changesPart" />
        <ng-container *ngTemplateOutlet="linksPart" />
        <ng-container *ngTemplateOutlet="tagsPart" />
        <p class="more-links">
          <ng-container *ngTemplateOutlet="placesPart" />
          <ng-container *ngTemplateOutlet="keepPart" />
        </p>
        <ng-container *ngTemplateOutlet="afterPart" />
      }
    </section>
  `,
  styles: `
    :host {
      display: block;
      overflow: auto;
    }
    .back {
      padding: var(--space-2) var(--space-3) var(--space-3);
      font-size: 14px;
    }
    .title {
      margin: var(--space-1) 0;
      font-family: var(--font-heading);
      font-size: 1.4em;
    }
    .times {
      display: flex;
      flex-wrap: wrap;
      gap: 0 var(--space-3);
      margin: 0 0 var(--space-2);
      color: var(--quiet);
    }
    h3 {
      margin: var(--space-3) 0 var(--space-1);
      font-size: 14px;
      font-weight: 600;
      color: var(--quiet);
    }
    ul {
      list-style: none;
      margin: 0;
      padding: 0;
    }
    .changes li,
    .sources li {
      padding: var(--space-1) 0;
      border-bottom: 1px solid var(--rule);
    }
    .when,
    .muted,
    .hint {
      color: var(--quiet);
    }
    .hint {
      margin: var(--space-1) 0 0;
      font-size: 13px;
    }
    .settings {
      display: grid;
      gap: var(--space-2);
      padding: var(--space-1) 0;
    }
    .instructions {
      display: grid;
      gap: var(--space-1);
    }
    .inline {
      display: flex;
      gap: var(--space-2);
      align-items: center;
    }
    .inline input {
      width: 5em;
    }
    .send,
    .name-row {
      display: flex;
      flex-wrap: wrap;
      gap: var(--space-2);
      align-items: end;
    }
    .send label,
    .name-row label {
      flex: 1 1 12em;
    }
    .hold {
      display: flex;
      gap: var(--space-2);
      align-items: center;
      margin-top: var(--space-2);
    }
    .actions {
      display: flex;
      gap: var(--space-3);
      align-items: center;
    }
    .original {
      white-space: pre-wrap;
      color: var(--quiet);
    }
    input,
    select,
    textarea {
      font: inherit;
      color: var(--ink);
      background: var(--surface);
      border: var(--border) solid var(--rule);
      border-radius: var(--radius-control);
      padding: var(--space-1) var(--space-2);
    }
    textarea {
      resize: vertical;
    }
    .chips {
      display: flex;
      flex-wrap: wrap;
      gap: var(--space-1);
    }
    .chips li {
      padding: 2px var(--space-2);
      border-radius: var(--radius-pill);
      background: var(--chip-bg);
    }
    a {
      color: var(--accent);
    }
    .quiet-link {
      display: inline-block;
      margin-top: var(--space-1);
    }
    .more-links {
      display: flex;
      gap: var(--space-3);
      margin: var(--space-3) 0 0;
    }
    /* In the context column (#289), 280 px: what is wider wraps or
       shrinks to it rather than reaching past the column's edge. */
    :host(.column) .more-links {
      flex-wrap: wrap;
      row-gap: var(--space-1);
    }
    :host(.column) :is(input, select, textarea) {
      box-sizing: border-box;
      max-width: 100%;
    }
    .confirm {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: var(--space-2);
      margin: var(--space-2) 0 0;
    }
    .confirm button {
      font: inherit;
      font-size: 14px;
      padding: 2px 12px;
      border-radius: var(--radius-pill);
      border: var(--border) solid var(--rule);
      color: var(--ink);
      background: var(--surface);
      cursor: pointer;
    }
    .confirm .primary {
      border-color: var(--accent);
      color: var(--on-accent);
      background: var(--accent);
    }
    app-note-links {
      padding: 0;
    }
  `,
})
export class NoteBack {
  readonly note = input.required<NoteRecord>();
  /**
   * Kept open as the note screen's context column (2026-11-16, #289):
   * the column's `aside` names it, and its parts come in a column's
   * order. Without, the flipped back, as it always was.
   */
  readonly column = input(false, { transform: booleanAttribute });
  protected readonly notes = inject(NotesService);
  private readonly injector = inject(Injector);
  /** Kitchen off, a recipe is a plain note (review on #135). */
  protected readonly modules = inject(ModulesService);
  private readonly db = inject(DB);
  private readonly auth = inject(AuthService);

  /** The latest runs (the last hundred, as What assistants changed shows). */
  private readonly runs = signal<RunRecord[]>([]);
  protected readonly loaded = signal(false);
  /** The runs that touched this note, newest first. */
  protected readonly changes = computed(() =>
    this.runs().filter((r) => r.notes.some((n) => n.id === this.note().id)),
  );
  /** Put back (#154 step 1), judged against every run listed, not only this note's. */
  protected readonly putBack = computed(() => putBackState(this.runs()));

  protected readonly madeAt = computed(() => stamp(this.note().createdAt));
  /** "Made 4 times, last Oct 2", from the meal plans' ticked dinners (#129). */
  protected readonly made = computed(() =>
    madeLine(
      // From the weeks once the plan has moved (#392 stage 4b).
      madeHistory(this.injector.get(IngredientsService), this.injector, this.notes).get(
        normalizeName(this.note().title),
      ),
    ),
  );
  protected readonly edited = computed(() => stamp(this.note().updatedAt));
  private readonly grocery = inject(GroceryService);
  /** A grocery list's week and which dinners want each item (#207), never stored. */
  protected readonly listSources = computed(() =>
    this.modules.kitchen() && this.grocery.isList(this.note())
      ? this.grocery.sources(this.note())
      : undefined,
  );
  protected readonly week = shortDate;
  /** What Archive or Restore just did, said once. */
  protected readonly archiveStatus = signal('');
  /** Delete asked, waiting for Yes or No (#217). */
  protected readonly confirmingDelete = signal(false);
  protected readonly trashDays = TRASH_DAYS;
  /** The note went to Trash: the page leaves it (#217). */
  readonly deleted = output<void>();
  /**
   * Any note can be deleted but the ones Kitchen and Claude keep and
   * never empty (#217): the pantry, the meal plans, the context note
   * and the current grocery list. Those are archived instead.
   */
  protected readonly deletable = computed(() => {
    const note = this.note();
    if (['pantry', 'mealplan', 'context'].includes(note.kind)) return false;
    return note.id !== this.grocery.listId();
  });
  protected readonly sentAt = computed(() => stamp(this.note().sentAt));
  /** Whether this device is online, read when Delete is asked (2026-11-26). */
  private readonly isOnline = inject(ONLINE);
  protected readonly online = computed(() => (this.confirmingDelete(), this.isOnline()));
  /**
   * Share a copy (2026-11-26): a plain note or a recipe, or any note
   * already shared, so its link can always be seen and stopped.
   */
  protected readonly shareable = computed(
    () => !!this.note().shareId || !!shareKindOf(this.note().kind),
  );

  /** Do it now (#144 step 3): the garden's own agent, on Eric's Anthropic key. */
  private readonly keys = inject(KeysService);
  private readonly agentRuns = inject(RunsService);
  /** With an Anthropic key kept, and no run already going. */
  protected readonly canRunNow = computed(() => {
    const run = this.run();
    const going = run && (run.status === 'working' || run.status === 'requested') && !this.stale();
    return !!this.keys.keys()?.anthropic && !going;
  });
  /**
   * Leave this note alone (#229): a plain text note, with an Anthropic
   * key kept; a note already held shows it with no key too, so the hold
   * can be seen and cleared (review on #232).
   */
  protected readonly canHold = computed(
    () =>
      this.note().kind === 'text' &&
      (!!this.keys.keys()?.anthropic || this.note().gardenHold === true),
  );
  /** Ticks while a run is watched, so a lost run reads as lost in time (review on #152). */
  private readonly tick = signal(Date.now());
  protected readonly stale = computed(() => {
    const run = this.run();
    if (!run || (run.status !== 'working' && run.status !== 'requested')) return false;
    return run.since !== undefined && this.tick() - run.since > RUN_STALE_MS;
  });
  protected readonly starting = signal(false);
  protected readonly runStatus = signal('');
  private readonly watched = signal<RunView | undefined>(undefined);
  /** What a run outcome that is sealed and did not open here says (step 3e). */
  protected readonly sealedOutcome = SEALED_OUTCOME;
  protected readonly run = computed(() => (this.note().sendRun ? this.watched() : undefined));

  protected async doItNow(): Promise<void> {
    this.starting.set(true);
    this.runStatus.set('');
    try {
      await this.agentRuns.start(this.note().id);
    } catch (err) {
      this.runStatus.set(`Could not start: ${(err as Error).message}`);
    } finally {
      this.starting.set(false);
    }
  }

  /** Sends the note to Eric's assistant with what he asked (#143). */
  protected send(event: Event, ask: HTMLInputElement): void {
    event.preventDefault();
    this.notes.sendToAssistant(this.note().id, ask.value);
    ask.value = '';
  }
  /** Who wrote last: an assistant, this device, or another of Eric's. */
  protected readonly by = computed(() => {
    const note = this.note();
    if (note.updatedBy === 'claude') return `by ${note.agent ?? 'Claude'}`;
    if (!note.deviceId) return '';
    return note.deviceId.startsWith(this.notes.deviceId()) ? 'on this device' : 'on another device';
  });
  /**
   * A template's field, or the section a template from before #111
   * still holds; any other note's field (#231), never a section.
   */
  protected readonly instructionsText = computed(() => {
    const note = this.note();
    return note.kind === 'template'
      ? templateParts(note.body, note.instructions).instructions
      : (note.instructions ?? '');
  });
  /** Whether the note carries a mode and Instructions for Claude (#231). */
  protected readonly takes = computed(() => takesInstructions(this.note().kind));
  /**
   * A note its move shut (the pantry's, 2026-12-06, #392 stage 4a, from
   * the review of #398): what the rules would refuse to change on it,
   * its tags, what it takes and Send, is hidden, not offered and then
   * refused. Archive, Trash, Share and Leave this note alone stay.
   */
  protected readonly shut = computed(() => !!this.note().pantryMoved);
  protected readonly modes = MODES;
  protected readonly modeIds = MODE_IDS;
  /** What a living note takes from its template, when it sets nothing itself (#231). */
  protected readonly inherited = computed(() => {
    const note = this.note();
    if (!note.fromTemplate) return undefined;
    const template = this.notes.find(note.fromTemplate);
    const takes =
      template && effectiveMode({ ...note, mode: undefined, instructions: '' }, template);
    return takes?.inherited ? takes : undefined;
  });
  /** The line under the select: the mode's hint, or the template's mode it inherits. */
  protected readonly takesHint = computed(() => {
    const mode = this.note().mode;
    if (mode) return MODES[mode].hint;
    const from = this.inherited()?.mode;
    if (from) return `From its template: ${MODES[from].label}. ${MODES[from].hint}`;
    return 'Claude adds new material as it sees fit.';
  });
  private readonly instructionsBox = viewChild<ElementRef<HTMLTextAreaElement>>('instructions');
  private readonly nameBox = viewChild<ElementRef<HTMLInputElement>>('name');
  /** Which note's name the Name field shows. */
  private nameShown?: string;
  /** What Save name or Name it from its text just did, said once. */
  protected readonly nameStatus = signal('');
  /** Who named a plain note, said under its Name (2026-12-05). */
  protected readonly namedByLine = computed(() => {
    switch (namedBy(this.note())) {
      case 'user':
        return 'Named by you.';
      case 'heading':
        return 'Named by its heading.';
      case 'llm':
        return 'Named by Mossgoblin from its text.';
      default:
        return 'Named by its first words.';
    }
  });
  /** Instructions typed and kept on the device, waiting for the pause to write. */
  private typed?: { id: string; text: string; timer: ReturnType<typeof setTimeout> };
  /** Which template's instructions the field shows. */
  private shown?: string;

  constructor() {
    // Another note opened here starts with nothing said about archiving,
    // and no Delete asked.
    const id = computed(() => this.note().id);
    effect(() => {
      id();
      untracked(() => {
        this.archiveStatus.set('');
        this.confirmingDelete.set(false);
        this.nameStatus.set('');
      });
    });
    // Watch the note's run while it has one (#144 step 3).
    effect((onCleanup) => {
      const runId = this.note().sendRun;
      untracked(() => this.watched.set(undefined));
      if (!runId) return;
      onCleanup(this.agentRuns.watch(runId, (run) => this.watched.set(run)));
      this.tick.set(Date.now());
      const timer = setInterval(() => this.tick.set(Date.now()), 30_000);
      onCleanup(() => clearInterval(timer));
    });
    let stop: (() => void) | undefined;
    effect(() => {
      const uid = this.auth.user()?.uid;
      stop?.();
      stop = undefined;
      if (!uid) return;
      stop = this.db.listenDocs(
        paths.activity(uid),
        ACTIVITY_QUERY,
        {},
        (docs) => {
          this.runs.set(docs.map((d) => toRun(d.id, d.data)));
          this.loaded.set(true);
        },
        (err) => console.error('activity listener', err),
      );
    });
    // The field shows the stored instructions, except while it has focus:
    // a snapshot of an earlier write must never land on later typing.
    const doc = inject(DOCUMENT);
    effect(() => {
      const box = this.instructionsBox()?.nativeElement;
      const text = this.instructionsText();
      const id = this.note().id;
      if (!box || (box === doc.activeElement && this.shown === id)) return;
      box.value = text;
      this.shown = id;
    });
    // The Name field likewise: a name arriving (its heading's, the
    // titler's) never lands on a name being typed.
    effect(() => {
      const box = this.nameBox()?.nativeElement;
      const { id, title } = this.note();
      if (!box || (box === doc.activeElement && this.nameShown === id)) return;
      box.value = title;
      this.nameShown = id;
    });
    // A page closed with the field focused never fires change (#200).
    const onPageHide = () => this.writeInstructions();
    doc.defaultView?.addEventListener('pagehide', onPageHide);
    inject(DestroyRef).onDestroy(() => {
      stop?.();
      doc.defaultView?.removeEventListener('pagehide', onPageHide);
      this.writeInstructions();
    });
  }

  /**
   * Every keystroke in Instructions for Claude: kept on the device at
   * once, so a page closed now keeps it, and written after a pause.
   */
  protected typeInstructions(value: string): void {
    const id = this.note().id;
    const text = value.trim();
    // Typed into another template's field: that one is written first.
    if (this.typed && this.typed.id !== id) this.writeInstructions();
    clearTimeout(this.typed?.timer);
    this.notes.holdInstructions(id, text);
    this.typed = { id, text, timer: setTimeout(() => this.writeInstructions(), SAVE_DELAY_MS) };
  }

  /** Writes the instructions waiting for a pause, now. */
  protected writeInstructions(): void {
    const typed = this.typed;
    if (!typed) return;
    clearTimeout(typed.timer);
    this.typed = undefined;
    this.notes.setInstructions(typed.id, typed.text);
  }

  /**
   * Leaving the field (change): what waits is written now. With nothing
   * waiting, the words are written only if the note does not hold them,
   * as when a change comes without input events.
   */
  protected leaveInstructions(value: string): void {
    if (!this.typed && value.trim() === (this.note().instructions ?? '')) return;
    this.typeInstructions(value);
    this.writeInstructions();
  }

  /**
   * Save name (2026-12-05): the name as Eric's own, through the same
   * kept rename as a recipe's (#205). An empty one is refused, in words,
   * and so is one a concept or a recipe answers to; one another plain
   * note has is saved, with a word that a link may open either.
   */
  protected saveName(event: Event, input: HTMLInputElement): void {
    event.preventDefault();
    const name = input.value.trim();
    if (!name) {
      this.nameStatus.set('A note needs a name; type one, or keep the one it has.');
      input.value = this.note().title;
      return;
    }
    const id = this.note().id;
    if (this.notes.rename(id, name).length) {
      // A concept's or a recipe's name (2026-12-05): its links go there.
      const owner = this.notes.find(this.notes.names().get(normalizeName(name)) ?? '');
      const what = owner?.kind === 'recipe' ? 'a recipe' : 'a concept';
      this.nameStatus.set(
        `“${name}” already names ${what}, and a [[${name}]] link opens that, not this note. ` +
          'Choose another name.',
      );
      return;
    }
    input.value = name;
    // Another plain note of the name: which one a link opens can change.
    const twin = this.notes
      .notes()
      .some(
        (n) =>
          n.id !== id &&
          !n.archived &&
          n.kind !== 'concept' &&
          n.kind !== 'recipe' &&
          normalizeName(n.title) === normalizeName(name),
      );
    this.nameStatus.set(
      twin
        ? `Name saved. Another note is named “${name}” too, so a [[${name}]] link may open either.`
        : 'Name saved.',
    );
  }

  /** Name it from its text (2026-12-05): Eric's name dropped. */
  protected nameFromText(): void {
    this.notes.nameFromText(this.note().id);
    this.nameStatus.set('Named from its text again.');
    // The line holding the button goes: the keyboard goes to the field,
    // which shows the name the text gives as it arrives.
    this.nameShown = undefined;
    this.nameBox()?.nativeElement.focus();
  }

  protected setServings(value: string): void {
    const n = Number(value);
    this.notes.updateRecipe(this.note().id, {
      servings: value.trim() && Number.isFinite(n) && n > 0 ? Math.round(n) : null,
    });
  }

  /** Archives the note, or restores it (#207); the page stays. */
  protected archive(archived: boolean): void {
    this.notes.setArchived(this.note().id, archived);
    this.archiveStatus.set(archived ? 'Archived' : 'Restored');
  }

  /** Yes to Delete (#217): the note goes to Trash, and the page leaves it. */
  protected delete(): void {
    this.confirmingDelete.set(false);
    this.notes.setDeleted(this.note().id, true);
    this.deleted.emit();
  }

  /** How the note takes new material (#231), or None. */
  protected setTakes(value: string): void {
    const mode = NoteMode.safeParse(value);
    this.notes.setNoteMode(this.note().id, mode.success ? mode.data : undefined);
  }

  protected setMode(mode: string): void {
    this.notes.setTemplateMode(this.note().id, mode === 'living' ? 'living' : 'entry');
  }

  protected when(run: RunRecord): string {
    return stamp(run.at);
  }
}
