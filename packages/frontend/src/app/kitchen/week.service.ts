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
  addDishTo,
  addNoteTo,
  isIsoDate,
  madeByTitle,
  markMade,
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
import { type RecordQuery, type RecordWrite, RecordStores } from '../data/records';
import { ModulesService } from '../modules/modules.service';
import { NotesService } from '../notes/notes.service';
import { GroceryService, type OnHandOutcome } from './grocery.service';
import { IngredientsService } from './ingredients.service';

/** Why a change to the week was not made, in words; undefined when it was. */
export type Refusal = string | undefined;

/** What a slot change said, for the week's status line. */
const REFUSED: Record<string, string> = {
  already: 'That recipe is in this meal already.',
  missing: 'That recipe is not in this meal.',
  full: 'This meal holds as much as it can.',
  'too-long': 'That is too long for a meal: 200 characters at most.',
  empty: 'Write a few words first.',
};

/**
 * The week as a record (#392 stage 4b, 2026-12-06; DESIGN.md, Kitchen,
 * The week as a record): for a gardener whose plan has moved (the mark
 * `kitchenMoves/plan`), every week's slots are on its `KitchenWeek`
 * record, dishes by recipe id. One live read of the weeks while moved,
 * through the record store and the persistent cache; each change is one
 * slot's merge (`slots.Mon-dinner`), never awaited, so two devices
 * change two slots, or two fields of one, and both stay. While the mark
 * is not known, nothing is written and the week says it is opening.
 * Made history (Made 4 times, Made lately, suggestions) is the weeks'
 * made slots, by recipe id, said under each recipe's title now.
 */
@Injectable({ providedIn: 'root' })
export class WeekService {
  private readonly stores = inject(RecordStores);
  private readonly ingredients = inject(IngredientsService);
  private readonly notes = inject(NotesService);
  private readonly modules = inject(ModulesService);
  private readonly grocery = inject(GroceryService);
  private readonly weeks = this.stores.of(KitchenWeekDef);
  private readonly live = signal<RecordQuery<unknown> | undefined>(undefined);

  /** Whether the plan is on the weeks: undefined until the mark has answered. */
  readonly moved = computed(() => this.ingredients.planMoved());

  constructor() {
    effect((onCleanup) => {
      const uid = this.ingredients.uid();
      if (!uid || this.moved() !== true) return;
      const query = untracked(() => this.weeks.listen(uid));
      this.live.set(query);
      onCleanup(() => {
        query.stop();
        this.live.set(undefined);
      });
    });
  }

  /** The weeks have answered, from the cache or the server. */
  readonly heard = computed(() => this.moved() === true && !!this.live()?.heard());

  /** Each week's slots as read, by first day, a held write laid over them. */
  readonly records = computed(() => {
    const out = new Map<string, Readonly<Record<string, unknown>>>();
    for (const r of this.live()?.reads() ?? []) {
      const v = r.value as { start?: string; slots?: Record<string, unknown> } | undefined;
      if (v?.start && isIsoDate(v.start) && v.slots) out.set(v.start, v.slots);
    }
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

  /** When each recipe was made, by its note's id, dates oldest first. */
  readonly madeById = computed(() =>
    weekMadeHistory([...this.records()].map(([start, slots]) => ({ start, slots }))),
  );

  /** Made history under each recipe's title now, as `notes.made()` keys it. */
  readonly made = computed(() => madeByTitle(this.madeById(), this.titleOf));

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
    return this.change(start, s, addNoteTo(s.stored ? s : undefined, text));
  }

  /**
   * Made, or not: one box per slot. Made, what its recipes used comes
   * off what is on hand (#131), held as Done shopping is; the outcome
   * says what, or `undefined` when unticked or refused.
   */
  setMade(start: string, s: PlanSlot, made: boolean): { refused: Refusal; used?: OnHandOutcome } {
    const refused = this.change(start, s, markMade(s.stored ? s : undefined, made));
    if (refused || !made || s.made) return { refused };
    return { refused, used: this.grocery.made(this.asSlot(s)) };
  }

  /** An empty slot the week offers once a meal is added: breakfast, lunch or prep on a day. */
  addMeal(start: string, s: { day: PlanSlot['day']; meal: SlotMeal; date: string }): Refusal {
    const key = slotKeyOf(s.day, s.meal);
    const there = this.slotsOf(start).find((x) => x.key === key);
    if (there?.stored) return undefined;
    return this.write(start, key, { slot: { dishes: [] }, remove: [] });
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
    if (this.moved() !== true) return 'One moment: your week is still opening.';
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
   * A record slot as the use-up reads a plan's slot: its dishes named by
   * each recipe's title now, so `GroceryService.made` finds them.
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
 * Made history as the readers key it (Made 4 times, Made lately,
 * suggestions): the weeks' once the plan has moved, the plan notes'
 * before (#392 stage 4b). The weeks' service is reached only once
 * moved, so a screen of a gardener not moved never listens to them.
 */
export function madeHistory(
  ingredients: Pick<IngredientsService, 'planMoved'>,
  injector: Injector,
  notes: Pick<NotesService, 'made'>,
): ReadonlyMap<string, readonly string[]> {
  return ingredients.planMoved() === true ? injector.get(WeekService).made() : notes.made();
}
