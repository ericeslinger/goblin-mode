import {
  Injectable,
  type Injector,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import {
  KitchenWeekDef,
  type Meal,
  type PlanDish,
  type PlanSlot,
  type Slot,
  type SlotChange,
  type SlotKind,
  type SlotMeal,
  WEEK_TEXT_MAX,
  WEEK_WORDS_MAX,
  addDays,
  addDishTo,
  addNoteTo,
  isIsoDate,
  type MadeOf,
  localDate,
  madeByIdOf,
  madeByTitleOf,
  markMade,
  periodStartFor,
  planStartFor,
  recipeIdOfNames,
  removeDishFrom,
  replaceSlot,
  slotKeyOf,
  slotMerge,
  slotText,
  weekMadeHistory,
  weekSlots,
} from '@mossgoblin/schema';
import {
  type RecordDocQuery,
  type RecordQuery,
  type RecordWrite,
  RecordStores,
} from '../data/records';
import { ModulesService } from '../modules/modules.service';
import { NotesService } from '../notes/notes.service';
import { NOW } from '../platform/platform';
import { GroceryService, type OnHandOutcome } from './grocery.service';
import { IngredientsService } from './ingredients.service';

/** Why a change to the week was not made, in words; undefined when it was. */
export type Refusal = string | undefined;

/** What a slot change said, for the week's status line. */
const REFUSED: Record<string, string> = {
  already: 'That recipe is in this meal already.',
  missing: 'That recipe is not in this meal.',
  full: 'This meal holds as much as it can.',
  'too-long': `That is too long for a meal: ${WEEK_WORDS_MAX} characters at most.`,
  ratio: 'A recipe’s amount is at most 100 times over.',
  empty: 'Write a few words first.',
};

/** A note's own refusal: notes are shorter than a meal's words. */
const NOTE_TOO_LONG = `That is too long for a note: ${WEEK_TEXT_MAX} characters at most.`;

/**
 * The week as a record (#392 stage 4b, 2026-12-06; DESIGN.md, Kitchen,
 * The week as a record): for a gardener whose plan has moved (the mark
 * `kitchenMoves/plan`), every week's slots are on its `KitchenWeek`
 * record, dishes by recipe id. While moved, the weeks from last week on
 * are read live (design 5.3, review of #400: this week and those
 * planned ahead, and last week for a Sunday evening), a week further
 * back live while it is open, and every week once, through the cache,
 * when made history is wanted. Each change is one slot's merge
 * (`slots.Mon-dinner`), never awaited, so two devices change two slots,
 * or two fields of one, and both stay; within `dishes` or `notes`, whole
 * arrays, the last write wins. While the mark is not known, or the
 * week has not answered yet (an older one on its own first answer,
 * review of #400), nothing is written and the week says it is opening.
 * Made history (Made 4 times, Made lately, suggestions) is the weeks'
 * made slots, matched to each recipe by its id.
 */
@Injectable({ providedIn: 'root' })
export class WeekService {
  private readonly stores = inject(RecordStores);
  private readonly ingredients = inject(IngredientsService);
  private readonly notes = inject(NotesService);
  private readonly modules = inject(ModulesService);
  private readonly grocery = inject(GroceryService);
  private readonly weeks = this.stores.of(KitchenWeekDef);
  private readonly now = inject(NOW);
  private readonly live = signal<RecordQuery<unknown> | undefined>(undefined);
  /** Weeks before the live ones, open while a screen shows them, by first day. */
  private readonly opened = signal<ReadonlyMap<string, RecordDocQuery<unknown>>>(new Map());
  /** Every week as read once for made history; undefined until read. */
  private readonly older = signal<ReadonlyMap<string, Readonly<Record<string, unknown>>>>(
    new Map(),
  );
  /** The gardener whose weeks were read once, so they are read once only. */
  private olderFor: string | undefined;

  /** Whether the plan is on the weeks: undefined until the mark has answered. */
  readonly moved = computed(() => this.ingredients.planMoved());

  /** The first week read live: last week's first day. */
  private readonly liveFrom = computed(() =>
    addDays(periodStartFor(localDate(this.now()), this.modules.kitchenConfig().weekStart), -7),
  );

  constructor() {
    effect((onCleanup) => {
      const uid = this.ingredients.uid();
      if (!uid || this.moved() !== true) return;
      const from = this.liveFrom();
      const query = untracked(() =>
        this.weeks.listen(uid, { where: [['start', '>=', from]] }, { held: (id) => id >= from }),
      );
      this.live.set(query);
      onCleanup(() => {
        query.stop();
        this.live.set(undefined);
        for (const q of untracked(this.opened).values()) q.stop();
        this.opened.set(new Map());
        this.older.set(new Map());
        this.olderFor = undefined;
      });
    });
  }

  /**
   * A week before the live ones, read live while a screen shows it
   * (Previous week); a live one is already. Returns how to let it go.
   */
  open(start: string): () => void {
    const uid = this.ingredients.uid();
    if (!uid || this.moved() !== true || start >= this.liveFrom() || !isIsoDate(start)) {
      return () => undefined;
    }
    const had = this.opened().get(start);
    if (had) return () => undefined;
    const query = this.weeks.listenDoc(uid, start);
    this.opened.update((m) => new Map([...m, [start, query]]));
    return () => {
      query.stop();
      this.opened.update((m) => {
        const next = new Map(m);
        next.delete(start);
        return next;
      });
    };
  }

  /**
   * Every week read once, through the cache, for made history (review
   * of #400): asked for by the first reader of it, never again for the
   * same gardener, the live and open weeks laid over it as they change.
   */
  private readOlder(): void {
    const uid = this.ingredients.uid();
    if (!uid || this.moved() !== true || this.olderFor === uid) return;
    this.olderFor = uid;
    void this.weeks
      .readOnce(uid)
      .then((reads) => {
        if (this.olderFor !== uid) return;
        const out = new Map<string, Readonly<Record<string, unknown>>>();
        for (const r of reads) {
          const v = r.value as { start?: string; slots?: Record<string, unknown> } | undefined;
          if (v?.start && isIsoDate(v.start) && v.slots) out.set(v.start, v.slots);
        }
        this.older.set(out);
      })
      .catch((err: unknown) => {
        console.warn('weeks not read for made history', String(err));
        if (this.olderFor === uid) this.olderFor = undefined;
      });
  }

  /** The live weeks have answered, from the cache or the server. */
  readonly heard = computed(() => this.moved() === true && !!this.live()?.heard());

  /**
   * The week starting `start` has answered, from the cache or the
   * server (review of #400, 2026-12-06): a live one with the live
   * weeks, an older one on its own first answer while open. Until then
   * the week says it is opening and takes no change, so nothing is
   * planned over a week not yet read (an Add would otherwise replace
   * its dishes with the one new dish). The cache answers first, so
   * this waits on the network only for a week this device never held.
   */
  heardWeek(start: string): boolean {
    if (this.moved() !== true || !isIsoDate(start)) return false;
    if (start >= this.liveFrom()) return !!this.live()?.heard();
    return !!this.opened().get(start)?.heard();
  }

  /**
   * Each week's slots as read live, by first day, a held write laid over
   * them: the live weeks and any open earlier one.
   */
  readonly records = computed(() => {
    const out = new Map<string, Readonly<Record<string, unknown>>>();
    const add = (value: unknown) => {
      const v = value as { start?: string; slots?: Record<string, unknown> } | undefined;
      if (v?.start && isIsoDate(v.start) && v.slots) out.set(v.start, v.slots);
    };
    for (const q of this.opened().values()) add(q.read()?.value);
    for (const r of this.live()?.reads() ?? []) add(r.value);
    return out;
  });

  /** The week holding `date`: its first day. */
  startFor(date: string): string {
    return planStartFor(date, this.modules.kitchenConfig().weekStart, [...this.records().keys()]);
  }

  /** A week's slots in day then meal order: Kitchen's meals every day, and every one stored. */
  slotsOf(start: string): PlanSlot[] {
    return weekSlots(start, this.records().get(start), this.modules.kitchenConfig().meals);
  }

  /** A recipe's title by its note's id, when it is a recipe here. */
  readonly titleOf = (id: string): string | undefined => {
    const note = this.notes.find(id);
    return note?.kind === 'recipe' && note.title ? note.title : undefined;
  };

  /** A recipe's note id by any name it answers to, among recipes only. */
  readonly recipeIdOf = (name: string): string | undefined =>
    recipeIdOfNames(this.notes.names(), (id) => this.notes.find(id)?.kind === 'recipe')(name);

  /** A slot in the plan's own words: `[[Chili]] + [[Cornbread]] (half recipe)`. */
  text(s: PlanSlot): string {
    return slotText(s, this.titleOf);
  }

  /**
   * When each recipe was made, by its note's id, dates oldest first: the
   * weeks read once, the live and open ones over them.
   */
  readonly madeById = computed(() => {
    untracked(() => this.readOlder());
    const all = new Map([...this.older(), ...this.records()]);
    return weekMadeHistory([...all].map(([start, slots]) => ({ start, slots })));
  });

  /** Made history for each recipe, by its id (review of #400, 2026-12-06). */
  readonly made = computed(() => madeByIdOf(this.madeById()));

  /** The slot replaced: its dishes, words and kind; a change unticks it. */
  set(start: string, s: PlanSlot, next: { dishes: PlanDish[]; words?: string; kind?: SlotKind }) {
    return this.change(start, s, replaceSlot(s.stored ? s : undefined, next));
  }

  /** One recipe more in the slot, after what it holds. */
  add(start: string, s: PlanSlot, dish: PlanDish): Refusal {
    return this.change(start, s, addDishTo(s.stored ? s : undefined, dish));
  }

  /** One recipe out of the slot; the rest stays. */
  remove(start: string, s: PlanSlot, recipe: string): Refusal {
    return this.change(start, s, removeDishFrom(s.stored ? s : undefined, recipe));
  }

  /** A note under the slot: How did it go. */
  note(start: string, s: PlanSlot, text: string): Refusal {
    const change = addNoteTo(s.stored ? s : undefined, text);
    if ('refused' in change && change.refused === 'too-long') return NOTE_TOO_LONG;
    return this.change(start, s, change);
  }

  /**
   * Made, or not: one box per slot. Made, what its recipes used comes
   * off what is on hand (#131), held as Done shopping is; the outcome
   * says what, or `undefined` when unticked or refused.
   */
  setMade(start: string, s: PlanSlot, made: boolean): { refused: Refusal; used?: OnHandOutcome } {
    const refused = this.change(start, s, markMade(s.stored ? s : undefined, made));
    if (refused || !made || s.made) return { refused };
    // By recipe id (review of #400, 2026-12-06), never by title.
    const ids = s.dishes.map((d) => d.recipe);
    return { refused, used: this.grocery.made(this.asSlot(s), ids) };
  }

  /** An empty slot the week offers once a meal is added: breakfast, lunch or prep on a day. */
  addMeal(start: string, s: { day: PlanSlot['day']; meal: SlotMeal; date: string }): Refusal {
    const key = slotKeyOf(s.day, s.meal);
    const there = this.slotsOf(start).find((x) => x.key === key);
    if (there?.stored) return undefined;
    // Shown, planning nothing: never `dishes: []` over another device's
    // dishes for a slot read as empty (review of #400).
    return this.write(start, key, { slot: { shown: true }, remove: [] });
  }

  /** One slot's merge, or why not. */
  private change(start: string, s: PlanSlot, change: SlotChange): Refusal {
    if ('refused' in change) return REFUSED[change.refused];
    const merge = slotMerge(s.key, s.stored ? s : undefined, change);
    if (!merge) return undefined;
    return this.write(start, s.key, merge);
  }

  private write(
    start: string,
    key: string,
    merge: { slot: Record<string, unknown>; remove: string[] },
  ): Refusal {
    const uid = this.ingredients.uid();
    if (!uid) return 'One moment: you are not signed in yet.';
    if (this.moved() !== true || !this.heardWeek(start)) {
      return 'One moment: your week is still opening.';
    }
    return this.report(() =>
      this.weeks.write(
        uid,
        start,
        { start, slots: { [key]: merge.slot }, updatedAt: new Date() },
        merge.remove.length ? { remove: merge.remove } : {},
      ),
    );
  }

  private report(write: () => RecordWrite): Refusal {
    try {
      const w = write();
      if (!w.held) w.done.catch((err) => console.warn('week not saved', err));
    } catch (err) {
      console.warn('week not saved', err);
      return 'Not saved: try again in a moment.';
    }
    return undefined;
  }

  /**
   * A record slot as a held act shows a plan's slot: its dishes named by
   * each recipe's title now. The use-up finds them by id, given beside.
   */
  private asSlot(s: PlanSlot): Slot {
    const dishes = s.dishes.flatMap((d) => {
      const title = this.titleOf(d.recipe);
      return title ? [{ recipe: title, ...(d.ratio !== undefined ? { ratio: d.ratio } : {}) }] : [];
    });
    return {
      line: -1,
      day: s.day,
      date: s.date,
      meal: s.meal as Meal,
      made: true,
      text: this.text(s),
      kind: s.kind ?? (dishes.length ? 'recipe' : 'other'),
      dishes,
      notes: s.notes,
    } as Slot;
  }
}

/**
 * Made history as the readers ask it (Made 4 times, Made lately,
 * suggestions): the weeks' once the plan has moved, matched by recipe
 * id (review of #400, 2026-12-06); the plan notes' before, by title, as
 * they name dishes (#392 stage 4b). The weeks' service is reached only
 * once moved, so a screen of a gardener not moved never listens to them.
 */
export function madeHistory(
  ingredients: Pick<IngredientsService, 'planMoved'>,
  injector: Injector,
  notes: Pick<NotesService, 'made'>,
): MadeOf {
  return ingredients.planMoved() === true
    ? injector.get(WeekService).made()
    : madeByTitleOf(notes.made());
}
