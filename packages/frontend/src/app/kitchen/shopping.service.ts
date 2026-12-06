import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import {
  KITCHEN_SETTINGS_ID,
  KitchenSettingsDef,
  KitchenWeekDef,
  type ListEntryValue,
  type NeedRow,
  type RecordData,
  OTHER_SECTION,
  SECTION_ORDER_MAX,
  TO_SORT,
  type WeekList,
  defaultSectionOrder,
  doneShoppingOf,
  isOwnKey,
  normalizeName,
  orderSections,
  ownItemRefusal,
  ownKey,
  planSlots,
  recordWeekDishes,
  rowAct,
  shoppingWeek,
  weekDishes,
  weekNeeds,
  weekSlots,
} from '@mossgoblin/schema';
import { type RecordDocQuery, type RecordWrite, RecordStores } from '../data/records';
import { ModulesService } from '../modules/modules.service';
import { NotesService } from '../notes/notes.service';
import { NOW } from '../platform/platform';
import { GroceryService, type OnHandOutcome } from './grocery.service';
import { IngredientsService } from './ingredients.service';
import { WeekService } from './week.service';

/** An entry of the week's list as read: his item's words and section opened. */
type Entry = Partial<ListEntryValue> & { text?: string; section?: string };

/** What a list act gave: why not, or undefined. */
export type Refusal = string | undefined;

/**
 * The computed grocery list (#392 stage 4a, 2026-12-06): for a gardener
 * whose list has moved (`kitchenMoves/list`), the week's list is worked
 * out each time from the plan's dishes not made, their recipes and the
 * ingredients (`weekNeeds`); only Eric's acts on it are stored, in the
 * week's record `kitchenWeeks/{start}`: bought, not needed, wanted
 * although on hand, and his own items. Every write is a merge through
 * the persistent cache, never awaited, so a tick offline is kept. The
 * week is the latest planned from this one on, as the list note
 * followed the newest week planned (#207). The order of sections is
 * Eric's, in `kitchenSettings/kitchen`, else the learned one.
 */
@Injectable({ providedIn: 'root' })
export class ShoppingService {
  private readonly stores = inject(RecordStores);
  private readonly ingredients = inject(IngredientsService);
  private readonly notes = inject(NotesService);
  private readonly modules = inject(ModulesService);
  private readonly grocery = inject(GroceryService);
  private readonly weekPlan = inject(WeekService);
  private readonly now = inject(NOW);
  private readonly weeks = this.stores.of(KitchenWeekDef);
  private readonly settings = this.stores.of(KitchenSettingsDef);
  private readonly weekDoc = signal<RecordDocQuery<unknown> | undefined>(undefined);
  private readonly settingsDoc = signal<RecordDocQuery<unknown> | undefined>(undefined);

  /** Whether the list is computed for this gardener; false while not known too. */
  readonly moved = computed(() => this.ingredients.listMoved() === true);

  /** The plan notes, by first day, with their slots; before the plan's move. */
  private readonly plans = computed(() =>
    this.notes
      .notes()
      .filter((n) => n.kind === 'mealplan' && !n.archived && n.periodStart)
      .map((n) => ({ start: n.periodStart!, slots: planSlots(n.body, n.periodStart!) })),
  );

  /** Whether the plan is on the weeks (#392 stage 4b): undefined until known. */
  private readonly planMoved = computed(() => this.ingredients.planMoved());

  /** The weeks planned, from their records once the plan has moved, else from the notes. */
  private readonly planned = computed(() =>
    this.planMoved()
      ? [...this.weekPlan.records().keys()].map((start) => ({
          start,
          slots: weekSlots(start, this.weekPlan.records().get(start), []),
        }))
      : this.plans(),
  );

  /** The week shopped for: its first day. */
  readonly start = computed(() =>
    shoppingWeek(this.now(), this.modules.kitchenConfig().weekStart, this.planned()),
  );

  constructor() {
    effect((onCleanup) => {
      const uid = this.ingredients.uid();
      if (!uid || !this.moved()) return;
      const start = this.start();
      const week = untracked(() => this.weeks.listenDoc(uid, start));
      const settings = untracked(() => this.settings.listenDoc(uid, KITCHEN_SETTINGS_ID));
      this.weekDoc.set(week);
      this.settingsDoc.set(settings);
      onCleanup(() => {
        week.stop();
        settings.stop();
        this.weekDoc.set(undefined);
        this.settingsDoc.set(undefined);
      });
    });
  }

  /** The week's acts, by key, as read. */
  readonly entries = computed<Record<string, Entry>>(() => {
    const v = this.weekDoc()?.read()?.value as { list?: Record<string, Entry> } | undefined;
    return v?.list ?? {};
  });

  /** Eric's order of sections, else the learned one. */
  readonly sectionOrder = computed<readonly string[]>(() => {
    const v = this.settingsDoc()?.read()?.value as { sectionOrder?: string[] } | undefined;
    return (
      v?.sectionOrder ??
      defaultSectionOrder(this.modules.kitchenConfig().sections, this.ingredients.all())
    );
  });

  /** Everything the list reads has answered: the plan, the ingredients, the key, the week. */
  readonly ready = computed(
    () =>
      this.moved() &&
      this.notes.loaded() &&
      // The plan's place known, and its weeks heard once moved (#392 stage 4b).
      this.planMoved() !== undefined &&
      (!this.planMoved() || this.weekPlan.heard()) &&
      this.ingredients.heard() &&
      !!this.ingredients.idOf() &&
      !!this.weekDoc()?.heard(),
  );

  /**
   * The week's dishes not made, each recipe found with its pins; and
   * the slots of those whose recipe could not be read (not found, will
   * not open, in Trash), which the list is short of (review of #399).
   */
  private readonly week = computed(() => {
    const start = this.start();
    const missed: string[] = [];
    if (this.planMoved()) {
      // By recipe id (#392 stage 4b): a renamed recipe stays planned.
      const slots = weekSlots(start, this.weekPlan.records().get(start), []);
      const dishes = recordWeekDishes(
        slots,
        (id) => {
          const note = this.notes.find(id);
          if (note?.kind !== 'recipe' || note.locked) return undefined;
          return {
            id: note.id,
            title: note.title,
            body: note.body,
            ...(note.recipeMeta ? { pins: note.recipeMeta } : {}),
          };
        },
        missed,
      );
      return { dishes, missed };
    }
    const plan = this.plans().find((p) => p.start === start);
    if (!plan) return { dishes: [], missed };
    const dishes = weekDishes(
      plan.slots,
      (name) => {
        const id = this.notes.names().get(normalizeName(name));
        const note = id === undefined ? undefined : this.notes.find(id);
        if (note?.kind !== 'recipe' || note.locked) return undefined;
        return {
          id: note.id,
          body: note.body,
          ...(note.recipeMeta ? { pins: note.recipeMeta } : {}),
        };
      },
      missed,
    );
    return { dishes, missed };
  });

  /** The week's dishes not made, each recipe found with its pins. */
  readonly dishes = computed(() => this.week().dishes);

  /** The slots ("Tue lunch") of dishes whose recipe could not be read. */
  readonly missed = computed(() => this.week().missed);

  /** The week's list, computed; undefined until ready. */
  readonly list = computed<WeekList | undefined>(() => {
    const idOf = this.ingredients.idOf();
    if (!this.ready() || !idOf) return undefined;
    const pinKey = this.ingredients.pinKey();
    return weekNeeds({
      dishes: this.dishes(),
      ingredients: this.ingredients.all(),
      list: this.entries(),
      sectionOrder: this.sectionOrder(),
      idOf,
      ...(pinKey ? { pinKey } : {}),
    });
  });

  /** How many rows are still to buy: open, not bought or let go. */
  readonly toBuy = computed(() => this.list()?.rows.filter((r) => r.state === 'open').length ?? 0);

  /** Tick a row bought, or untick it. */
  tick(row: NeedRow, bought: boolean): Refusal {
    return this.act(row, bought ? 'bought' : 'open');
  }

  /** Don't need it this week, or need it again. */
  skip(row: NeedRow, skipped: boolean): Refusal {
    return this.act(row, skipped ? 'skipped' : 'open');
  }

  /** Put on the list: a row of Check you have enough, wanted although on hand. */
  want(row: NeedRow): Refusal {
    return this.act(row, 'wanted');
  }

  /** One of his own items, with its section if he gave one. */
  addOwn(text: string, section = ''): Refusal {
    const refused = ownItemRefusal(text, section);
    if (refused) return refused;
    const words = text.replace(/\s+/g, ' ').trim();
    const where = section.replace(/\s+/g, ' ').trim();
    return this.write(
      {
        [ownKey()]: { text: words, ...(where ? { section: where } : {}), at: new Date() },
      },
      [],
    );
  }

  /**
   * Done shopping: what was ticked goes on hand (`have`, through the
   * held act GroceryService keeps, so it is never dropped), and the
   * bought acts and his done items leave the list. Gives the entries
   * taken off, for Undo, and what became of on hand.
   */
  done(): { cleared: Record<string, Entry>; outcome: OnHandOutcome } | { refused: string } {
    const list = this.list();
    if (!list) return { refused: 'One moment: the list is still opening.' };
    const { bought, clear } = doneShoppingOf(list, this.ingredients.all());
    if (!clear.length) return { refused: 'Nothing is ticked yet.' };
    const entries = this.entries();
    const cleared = Object.fromEntries(clear.flatMap((k) => (entries[k] ? [[k, entries[k]]] : [])));
    const refused = this.write(
      {},
      clear.map((k) => `list.${k}`),
    );
    if (refused) return { refused };
    return { cleared, outcome: this.grocery.boughtItems(bought) };
  }

  /** Undo for Done shopping: the entries it took off, back as they were; on hand is left. */
  undo(cleared: Record<string, Entry>): Refusal {
    const now = new Date();
    const back = Object.fromEntries(
      Object.entries(cleared).map(([k, e]) => [
        k,
        {
          ...(e.state ? { state: e.state } : {}),
          ...(e.for ? { for: [...e.for] } : {}),
          ...(e.got ? { got: { ...e.got } } : {}),
          ...(e.done ? { done: true } : {}),
          ...(e.staple ? { staple: true as const } : {}),
          ...(isOwnKey(k) && e.text !== undefined ? { text: e.text } : {}),
          ...(isOwnKey(k) && e.section !== undefined ? { section: e.section } : {}),
          at: now,
        },
      ]),
    );
    if (!Object.keys(back).length) return undefined;
    return this.write(back, []);
  }

  /**
   * Moves a section past its neighbour in `shown` (the sections the
   * screen shows, in order), up or down, in Eric's order, kept for
   * every week. Sections not shown keep their places.
   */
  moveSection(name: string, by: -1 | 1, shown: readonly string[]): Refusal {
    const uid = this.ingredients.uid();
    if (!uid) return 'One moment: you are not signed in yet.';
    const past = shown[shown.indexOf(name) + by];
    if (!shown.includes(name) || past === undefined) return undefined;
    const order = orderSections([...this.sectionOrder(), ...shown], this.sectionOrder()).filter(
      (n) => n !== TO_SORT && n !== name,
    );
    const at = order.indexOf(past);
    order.splice(by < 0 ? at : at + 1, 0, name);
    return this.report(() =>
      this.settings.write(uid, KITCHEN_SETTINGS_ID, {
        sectionOrder: order.slice(0, SECTION_ORDER_MAX),
        updatedAt: new Date(),
        updatedBy: 'user',
      }),
    );
  }

  /** Whether a row's ingredient is on every week's list. */
  weekly(row: NeedRow): boolean {
    return !!(row.ingredient && this.ingredients.find(row.ingredient)?.weekly);
  }

  /**
   * Every week, or not (review of #399, 2026-12-06): a row's ingredient
   * marked on every week's list (`weekly`), or taken off it. A line no
   * ingredient surely is, and one of his own items, becomes an
   * ingredient of its name first (his item filed under its section) and
   * his item leaves the list, the ingredient's row in its place.
   */
  everyWeek(row: NeedRow, on: boolean): Refusal {
    if (row.ingredient) return this.ingredients.update(row.ingredient, { weekly: on });
    if (!on) return undefined;
    const name = row.kind === 'own' ? row.words : (row.item ?? row.words);
    const had = this.ingredients.named(name);
    let id = had?.id;
    if (!id) {
      const made = this.ingredients.add(name);
      if ('refused' in made) return made.refused;
      id = made.id;
    }
    const section = row.kind === 'own' && row.section !== OTHER_SECTION ? row.section : undefined;
    const refused = this.ingredients.update(id, {
      weekly: true,
      ...(section && !had?.section ? { section } : {}),
    });
    if (refused) return refused;
    return row.kind === 'own' ? this.write({}, [`list.${row.key}`]) : undefined;
  }

  /** One act on a row: its entry written, or taken off. */
  private act(row: NeedRow, act: 'bought' | 'open' | 'skipped' | 'wanted'): Refusal {
    const entry = rowAct(row, act);
    const path = `list.${row.key}`;
    if (!entry) return this.write({}, [path]);
    // A merge: what the entry no longer says goes, his words stay.
    const gone = (['state', 'for', 'got', 'done'] as const)
      .filter((f) => !(f in entry))
      .map((f) => `${path}.${f}`);
    return this.write({ [row.key]: { ...entry, at: new Date() } }, gone);
  }

  /** A merge into the week's record, with its day and stamp. */
  private write(list: RecordData, remove: readonly string[]): Refusal {
    const uid = this.ingredients.uid();
    if (!uid) return 'One moment: you are not signed in yet.';
    if (!this.moved()) return 'One moment: your list is still opening.';
    const start = this.start();
    // A record is made with its first entry: a removal alone never makes one.
    if (!Object.keys(list).length && !this.weekDoc()?.read()) return undefined;
    return this.report(() =>
      this.weeks.write(
        uid,
        start,
        { start, list, updatedAt: new Date() },
        remove.length ? { remove } : {},
      ),
    );
  }

  private report(write: () => RecordWrite): Refusal {
    try {
      const w = write();
      if (!w.held) w.done.catch((err) => console.warn('list not saved', err));
    } catch (err) {
      console.warn('list not saved', err);
      return 'Not saved: try again in a moment.';
    }
    return undefined;
  }
}
