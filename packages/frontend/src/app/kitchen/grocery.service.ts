import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import {
  PANTRY_BODY,
  PANTRY_ID,
  type ItemSource,
  type PlannedDinner,
  addBought,
  checklist,
  feedsList,
  isIsoDate,
  listIsOlder,
  listSources,
  localDate,
  onHand,
  planSlots,
  planStartFor,
  pruneWrote,
  recipeKeys,
  shoppingListBody,
  shoppingListId,
  slotKey,
  useUp,
  SHOPPING_LIST_NAME,
  type Slot,
  listSections,
  mealLabel,
  normalizeName,
  replanGrocery,
  boughtStock,
  checkEnough,
  type CheckEnoughRow,
  FROM_RECIPES,
  insertUnder,
  usedStock,
  stockAfter,
  type StockIngredient,
} from '@mossgoblin/schema';
import { ModulesService } from '../modules/modules.service';
import { NotesService, type NoteRecord } from '../notes/notes.service';
import { LocalStore } from '../platform/local-store';
import { NOW } from '../platform/platform';
import { TemplatesService } from '../templates/templates.service';
import { IngredientsService } from './ingredients.service';

/**
 * An act of Eric's on what is on hand: Done shopping's ticked items, or
 * a dinner ticked made. Held on this device while it cannot yet tell
 * where on hand is (2026-12-06, review of #398). Since #392 stage 4a
 * (2026-12-06) also a slot of the plan changed while this device cannot
 * yet tell whether the list is a note the plan writes lines into or
 * computed (`replan`), so the plan's lines are never written onto a
 * list nothing reads, nor left off one that is read.
 */
export type OnHandAct =
  | { kind: 'bought'; items: { text: string; section: string }[] }
  /**
   * `recipes`, when the slot is the week's record's (review of #400,
   * 2026-12-06): its dishes' note ids, found by id, never by title.
   */
  | { kind: 'made'; slot: Slot; recipes?: string[] }
  | {
      kind: 'replan';
      start: string;
      before?: Slot;
      after?: Slot;
      label: string;
      others: Slot[];
    };

/**
 * A held act as kept (2026-12-06, #392 stage 4a, from the review of
 * #398): with an id, so two tabs each reading the device's held acts
 * apply each once, the first to take it from storage.
 */
export type HeldAct = OnHandAct & { id: string };

/** What became of an act on hand: done, naming what changed, or held, with why. */
export type OnHandOutcome = { done: string[] } | { held: string };

/** What replanning did: lines on and off a list note, held, or nothing (the list is computed). */
export type ReplanOutcome =
  { added: number; removed: number } | { held: string } | { computed: true } | undefined;

/** An id for a held act. */
const actId = () => `h${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;

/** A stable id for an act kept before acts had one, so every tab names it alike. */
function legacyId(a: OnHandAct, i: number): string {
  const text = JSON.stringify(a);
  let h = 0x811c9dc5;
  for (let j = 0; j < text.length; j++) h = Math.imul(h ^ text.charCodeAt(j), 0x01000193) >>> 0;
  return `l${i}-${h.toString(36)}`;
}

/** Which order a held act keeps: on hand's, or the list's. */
const classOf = (a: OnHandAct): 'onHand' | 'list' => (a.kind === 'replan' ? 'list' : 'onHand');

/** What a held act is, said for the confirm before it is let go. */
export function heldActWords(a: OnHandAct): string {
  if (a.kind === 'bought') {
    const n = a.items.length;
    return `Done shopping's ${n === 1 ? 'item' : `${n} items`} will not go on hand.`;
  }
  if (a.kind === 'made') {
    return `What ${a.slot.day} ${a.slot.meal} used will not be marked out.`;
  }
  return `The grocery list will not follow the change to ${a.label}.`;
}

/** Where held acts on hand are kept on this device, by uid: they outlive a reload. */
export const ON_HAND_HELD_KEY = 'goblin.onHandHeld';
/** Acts held before the sign-in is known; the first uid heard takes them. */
const NO_UID = '?';

const WAITING = 'Held: On hand changes once this device has opened your data.';
const LIST_WAITING = 'Held: the grocery list follows once this device has opened your data.';

/**
 * The grocery list the meal plan feeds (#130): the note Kitchen's
 * settings name, else the living note of the Shopping list template.
 * Planning a dinner adds its ingredients there; changing or clearing it
 * takes the old dinner's untouched lines off. Written through the
 * persistent cache like any note, so it works offline. Since #207 each
 * week has its own list: the first dinner planned into a newer week
 * starts one and archives the last; Kitchen records the lines each
 * dinner wrote, so only those come off; and the list's back says which
 * dinners want each item. Since #392 stage 2b (2026-12-05) every line
 * keys through the ingredients' names index (`itemKey`), so an
 * ingredient's other names meet, and an ingredient's section files a
 * line before what Kitchen learned from the list; a line no ingredient
 * knows keys and files as before.
 */
@Injectable({ providedIn: 'root' })
export class GroceryService {
  private readonly notes = inject(NotesService);
  private readonly modules = inject(ModulesService);
  private readonly templates = inject(TemplatesService);
  private readonly now = inject(NOW);
  private readonly ingredients = inject(IngredientsService);
  private readonly local = inject(LocalStore);

  /** Storage would not keep the held acts (none, or full): they live in `kept` alone. */
  private memoryOnly = false;
  /** Every held act on hand, by uid, as kept on this device; read again before every change. */
  private readonly kept = signal<Record<string, HeldAct[]>>(this.stored());
  /** Why the last held act was refused; held acts wait for Try again while set. */
  readonly onHandRefused = signal<string | undefined>(undefined);
  /** What the held acts did once applied, said once. */
  readonly onHandDone = signal('');

  /** This gardener's held acts, oldest first. */
  private readonly allHeld = computed(() => {
    const uid = this.ingredients.uid();
    const kept = this.kept();
    return [...(kept[NO_UID] ?? []), ...(uid ? (kept[uid] ?? []) : [])];
  });
  /** This gardener's held acts on hand, oldest first. */
  readonly onHandHeld = computed(() => this.allHeld().filter((a) => classOf(a) === 'onHand'));
  /** Plan changes held for the list while this device cannot tell where it is. */
  readonly listHeld = computed(() => this.allHeld().filter((a) => classOf(a) === 'list'));

  /**
   * Where on hand is (2026-12-06, review of #398): `off` with Kitchen off
   * (no On hand to change), `unknown` until the mark has answered and,
   * moved, the ingredients and the key are here, or, not moved, the notes
   * are; then `stock` or `note`. Every answer comes from the persistent
   * cache, so nothing here waits on the network.
   */
  readonly onHandWhere = computed<'off' | 'unknown' | 'note' | 'stock'>(() => {
    if (!this.modules.kitchen()) return 'off';
    const moved = this.ingredients.pantryMoved();
    if (moved === undefined || !this.ingredients.uid() || !this.notes.ready) return 'unknown';
    if (!moved) return 'note';
    return this.ingredients.heard() && this.ingredients.idOf() ? 'stock' : 'unknown';
  });

  /**
   * Where the grocery list is (#392 stage 4a, 2026-12-06): `off` with
   * Kitchen off, `unknown` until the list's mark has answered and the
   * notes are here, then `note` (the plan writes lines into the list
   * note, as before) or `computed` (the Shopping screen computes it and
   * nothing writes a list note's lines). From the persistent cache.
   */
  readonly listWhere = computed<'off' | 'unknown' | 'note' | 'computed'>(() => {
    if (!this.modules.kitchen()) return 'off';
    const moved = this.ingredients.listMoved();
    if (moved === undefined || !this.ingredients.uid() || !this.notes.ready) return 'unknown';
    return moved ? 'computed' : 'note';
  });

  /**
   * Where the meal plan is (#392 stage 4b, 2026-12-06): `off` with
   * Kitchen off, `unknown` until the plan's mark has answered, then
   * `note` (a note a week, as before) or `record` (the weeks' records;
   * the old plan notes open read only).
   */
  readonly planWhere = computed<'off' | 'unknown' | 'note' | 'record'>(() => {
    if (!this.modules.kitchen()) return 'off';
    const moved = this.ingredients.planMoved();
    if (moved === undefined || !this.ingredients.uid()) return 'unknown';
    return moved ? 'record' : 'note';
  });

  /** What to say of held acts on hand, or '' with none. */
  readonly onHandStatus = computed(() => {
    const n = this.onHandHeld().length;
    if (!n) return this.onHandDone();
    const what = n === 1 ? '1 change to On hand is' : `${n} changes to On hand are`;
    const refused = this.onHandRefused();
    return refused
      ? `${refused} ${what} held: try again.`
      : `${what} held until this device has opened your data.`;
  });

  constructor() {
    // Held acts are applied, in order, once on hand is known, without
    // a press, unless one was refused (then Try again).
    effect(() => {
      // Either place becoming known may free the first held act.
      this.onHandWhere();
      this.listWhere();
      this.onHandRefused();
      if (!this.allHeld().length) return;
      untracked(() => this.drain());
    });
  }

  /** How lines key: through the names index, `matchKey` where no ingredient knows one. */
  readonly itemKey = computed(() => this.ingredients.itemKey());

  /**
   * What a planned dinner does not shop for, by key (#131; #392 stage 3,
   * 2026-12-06): what is on hand, from the ingredients' stock once the
   * pantry has moved and from the pantry note before, never both; and
   * what is never bought (water), moved or not. While the move's mark is
   * not heard yet, what is never bought only.
   */
  readonly notShopped = computed(() => {
    const moved = this.ingredients.pantryMoved();
    const have =
      moved === true
        ? new Set(this.ingredients.onHand())
        : moved === false
          ? onHand(this.notes.find(PANTRY_ID)?.body ?? '', this.itemKey())
          : new Set<string>();
    for (const k of this.ingredients.never()) have.add(k);
    return have;
  });

  /** The template the list is made from, if there is one. */
  private readonly template = computed(() =>
    this.templates.templates().find((t) => t.title === SHOPPING_LIST_NAME),
  );

  /** The grocery list's id, or undefined while there is none. */
  readonly listId = computed(() => {
    const named = this.modules.kitchenConfig().groceryList;
    const note = named === undefined ? undefined : this.notes.find(named);
    if (note && !note.archived) return note.id;
    const template = this.template();
    // The notes are newest first, so this is the one last written in.
    return template
      ? this.notes.notes().find((n) => n.fromTemplate === template.id && !n.archived)?.id
      : undefined;
  });

  /**
   * Makes the grocery list: the Shopping list template if missing, and
   * its living note, named in Kitchen's settings. It is the list for the
   * week starting `start` (#207), this week's unless given. Returns its id.
   */
  makeList(start = this.thisWeek()): string {
    const existing = this.listId();
    if (existing) return existing;
    const id = this.templates.makeShoppingListNote(this.template()?.id, {
      start,
      id: this.freshId(start),
    });
    this.modules.configureKitchen({ groceryList: id });
    return id;
  }

  /** Whether a note is a grocery list (#207): Kitchen's, or made from the Shopping list. */
  isList(note: NoteRecord): boolean {
    const template = this.template();
    return (
      note.id === this.modules.kitchenConfig().groceryList ||
      (!!template && note.fromTemplate === template.id)
    );
  }

  /**
   * For a list's back (#207): its week, and which of that week's planned
   * dinners, not yet made, need each open item. Worked out from the plan
   * and the recipes each time; nothing is stored. A list from before
   * #207 has no week of its own and reads as this week's.
   */
  sources(note: NoteRecord): { start: string; items: ItemSource[] } {
    const start = note.periodStart ?? this.thisWeek();
    const plan = this.notes
      .notes()
      .find((n) => n.kind === 'mealplan' && !n.archived && n.periodStart === start);
    const dinners = plan
      ? planSlots(plan.body, start)
          .filter((s) => !s.made)
          .flatMap((s) => this.dishes(s, mealLabel(s.day, s.meal)))
      : [];
    return { start, items: listSources(note.body, dinners, this.itemKey()) };
  }

  /**
   * Check you have enough (#392 stage 3, 2026-12-06): once the pantry
   * is stock, what the list's week's dinners not yet made want that is
   * `have` (not always, not never bought) and is not on the list, each
   * with what each dish wants of it. Computed from the plan, the
   * recipes and the stock; nothing is stored. Empty before the move.
   */
  checkEnough(note: NoteRecord, body = note.body): CheckEnoughRow[] {
    if (this.ingredients.pantryMoved() !== true) return [];
    // Computed (#392 stage 4a): the Shopping screen says it, not the old note.
    if (this.ingredients.listMoved() !== false) return [];
    const start = note.periodStart ?? this.thisWeek();
    const plan = this.notes
      .notes()
      .find((n) => n.kind === 'mealplan' && !n.archived && n.periodStart === start);
    if (!plan) return [];
    const dishes = planSlots(plan.body, start)
      .filter((s) => !s.made)
      .flatMap((s) => this.dishes(s, mealLabel(s.day, s.meal)))
      .map((d) => ({
        recipe: d.recipe,
        body: d.recipeBody,
        ...(d.ratio !== undefined ? { ratio: d.ratio } : {}),
      }));
    return checkEnough(dishes, this.ingredients.all(), body);
  }

  /**
   * The list's text with `row`'s ingredient put on it, unticked, by its
   * first name, under its section (or From recipes): Eric's act, from
   * Check you have enough. A line as he would type it, so it stays until
   * he ticks it, and the row leaves the group.
   */
  putOn(body: string, row: CheckEnoughRow): string {
    const lines = body.split('\n');
    insertUnder(lines, row.section ?? FROM_RECIPES, [`- [ ] ${row.name}`]);
    return lines.join('\n');
  }

  /** The first day of this week's plan, as /kitchen opens it. */
  private thisWeek(): string {
    const plans = this.notes
      .notes()
      .filter((n) => n.kind === 'mealplan' && !n.archived && n.periodStart)
      .map((n) => n.periodStart!)
      .filter(isIsoDate);
    return planStartFor(localDate(this.now()), this.modules.kitchenConfig().weekStart, plans);
  }

  /**
   * The week's list's id, or a fresh one when a note already has it, in
   * Trash too: the list is a whole write, which would replace the one in
   * Trash, its words and its stamp with it (2026-12-02, #364).
   */
  private freshId(start: string): string {
    const id = shoppingListId(start);
    return this.notes.exists(id) || this.notes.trashed(id) ? this.notes.newId() : id;
  }

  /**
   * One slot of the plan starting `start` changed from `before` to
   * `after` (#130). Returns how many lines went on and off the list, or
   * undefined if there is no list. Only the lines Kitchen recorded this
   * slot's dishes writing come off (`wrote`, #207), so Eric's own stay,
   * and only a dish gone or changed takes its lines off (#389): one
   * left as it was is left alone.
   *
   * The first dinner planned into a week newer than the list's (#207)
   * starts that week's list, from the Shopping list template with the
   * old list's staples, and archives the old one, never deleting it; its
   * lines go on the new list. A list from before #207, with no week, is
   * taken as the planned week's instead. Clearing a slot, or planning
   * the list's own week, leaves the list be. A slot in a week older than
   * the list's feeds no list (`feedsList`, 2026-11-09): nothing goes on,
   * is recorded or comes off.
   */
  replan(
    start: string,
    before: Slot | undefined,
    after: Slot | undefined,
    label: string,
    /** The plan's other slots, for items another dinner still needs. */
    others: readonly Slot[] = [],
  ): ReplanOutcome {
    const where = this.listWhere();
    if (where === 'off') return undefined;
    // Computed (#392 stage 4a): the list follows the plan by itself, and
    // nothing writes a list note's lines.
    if (where === 'computed') return { computed: true };
    const act: HeldAct = {
      kind: 'replan',
      id: actId(),
      start,
      ...(before ? { before } : {}),
      ...(after ? { after } : {}),
      label,
      others: [...others],
    };
    // Not known yet, or behind a held change: held, applied in order.
    this.drain();
    if (where === 'unknown' || this.listHeld().length) {
      this.hold(act);
      return { held: LIST_WAITING };
    }
    return this.replanNow(start, before, after, label, others);
  }

  /** `replan` on the list note, as before #392 stage 4a. */
  private replanNow(
    start: string,
    before: Slot | undefined,
    after: Slot | undefined,
    label: string,
    others: readonly Slot[] = [],
  ): { added: number; removed: number } | undefined {
    const current = this.notes.find(this.listId() ?? '');
    if (!current) return undefined;
    const from = this.dishes(before, label, start);
    const to = this.dishes(after, label, start);
    if (!from.length && !to.length) return { added: 0, removed: 0 };
    if (!feedsList(current.periodStart, start)) return { added: 0, removed: 0 };
    let list: { id: string; body: string; start?: string } = {
      id: current.id,
      body: current.body,
      start: current.periodStart,
    };
    let make: string | undefined;
    // Only a dish to shop for starts a week's list: not one of a made dinner.
    const feeds = to.some((d) => !d.made);
    if (feeds && !current.periodStart) {
      this.notes.setWeek(current.id, start);
      list.start = start;
    } else if (feeds && listIsOlder(current.periodStart, start)) {
      const week = this.weekList(current, start);
      if (week) {
        list = { id: week.id, body: week.body, start };
        make = week.template;
      }
    }
    const config = this.modules.kitchenConfig();
    const key = this.itemKey();
    const sections = listSections(list.body, key);
    const rest = others.flatMap((s) => this.dishes(s, mealLabel(s.day, s.meal), start));
    // The list's own sections, then the ingredient's, then what Kitchen learned.
    const remembered = { ...config.sections, ...this.ingredients.sections(), ...sections };
    // What is on hand, or never bought, is not shopped for (#131; #392 stage 3).
    const have = this.notShopped();
    const next = replanGrocery(list.body, from, to, remembered, have, rest, config.wrote, key);
    if (make !== undefined) {
      this.templates.makeShoppingListNote(make, { start, id: list.id, body: next.body });
    } else if (next.body !== list.body) {
      this.notes.save(list.id, next.body, { base: list.body });
    }
    if (list.id !== current.id) this.notes.setArchived(current.id, true);
    this.modules.configureKitchen({
      sections: { ...config.sections, ...sections },
      wrote: pruneWrote(next.wrote, list.start),
      ...(list.id !== current.id ? { groceryList: list.id } : {}),
    });
    return { added: next.added, removed: next.removed };
  }

  /**
   * The list for the week starting `start` (#207), to follow `current`:
   * one another device or Claude started already, or the text a new one
   * starts with, from the template, with `current`'s staples. Undefined
   * without a template to make it from.
   */
  private weekList(
    current: NoteRecord,
    start: string,
  ): { id: string; body: string; template?: string } | undefined {
    const derived = this.notes.find(shoppingListId(start));
    if (derived && !derived.archived) return { id: derived.id, body: derived.body };
    const own = this.notes.find(current.fromTemplate ?? '');
    const template = own?.kind === 'template' ? own : this.template();
    if (!template) return undefined;
    return {
      id: this.freshId(start),
      body: shoppingListBody(template.body, template.instructions, current.body),
      template: template.id,
    };
  }

  /** Where the list files things now, kept for when they come back (#130). */
  remember(sections: Record<string, string>): void {
    const known = this.modules.kitchenConfig().sections;
    if (Object.entries(sections).every(([k, v]) => known[k] === v)) return;
    this.modules.configureKitchen({ sections: { ...known, ...sections } });
  }

  /**
   * Done shopping (#131): what was ticked on the list goes on hand, under
   * the section it was in. `listBody` is the list before it is cleared.
   * Since 2026-12-06 (review of #398) never dropped: while on hand is
   * not known yet the act is held, kept on the device, and applied
   * whole once it is.
   */
  bought(listBody: string): OnHandOutcome {
    const ticked = checklist(listBody).flatMap((s) =>
      s.items.filter((i) => i.done).map((i) => ({ text: i.text, section: s.heading })),
    );
    if (!ticked.length) return { done: [] };
    return this.act({ kind: 'bought', items: ticked });
  }

  /**
   * Done shopping on the computed list (#392 stage 4a, 2026-12-06): the
   * rows bought, by name and section, go on hand as the note's ticked
   * items do, held the same way.
   */
  boughtItems(items: readonly { text: string; section: string }[]): OnHandOutcome {
    if (!items.length) return { done: [] };
    return this.act({ kind: 'bought', items: [...items] });
  }

  /**
   * A dinner ticked made (#131): what its recipes used comes off, every
   * dish's (#389), except `always`. Held as Done shopping is.
   */
  made(slot: Slot, recipes?: readonly string[]): OnHandOutcome {
    if (!slot.dishes.length && !recipes?.length) return { done: [] };
    return this.act({ kind: 'made', slot, ...(recipes ? { recipes: [...recipes] } : {}) });
  }

  /** Try again: the held acts, after a refusal; Eric's press. */
  retryOnHand(): void {
    this.onHandRefused.set(undefined);
    this.drain();
  }

  /**
   * Lets the first held act go, the one refused (2026-12-06, #392 stage
   * 4a, from the review of #398): Eric's act, after a confirm saying
   * what is let go (`heldActWords`). The acts behind it then apply.
   */
  discardOnHand(): void {
    const first = this.onHandHeld()[0];
    if (!first) return;
    this.mutateHeld((acts) => acts.filter((a) => a.id !== first.id));
    this.onHandRefused.set(undefined);
    this.onHandDone.set('');
    this.drain();
  }

  /** An act on hand: applied now if on hand is known and nothing is held before it, else held. */
  private act(a: OnHandAct): OnHandOutcome {
    if (this.onHandWhere() === 'off') return { done: [] };
    const held = { ...a, id: actId() } as HeldAct;
    this.onHandDone.set('');
    this.drain();
    const where = this.readiness(held);
    if (!where || this.onHandHeld().length || this.onHandRefused()) {
      this.hold(held);
      return { held: this.onHandRefused() ? this.onHandStatus() : WAITING };
    }
    const r = this.apply(held, where, this.ingredients.all());
    if ('refused' in r) {
      this.hold(held);
      this.onHandRefused.set(r.refused);
      return { held: this.onHandStatus() };
    }
    return { done: r.done };
  }

  /**
   * Where `a` applies: on hand's place, or the list's; undefined while
   * unknown, or with Kitchen off (held acts wait for it on again).
   */
  private readiness(a: OnHandAct): 'note' | 'stock' | 'computed' | undefined {
    const where = a.kind === 'replan' ? this.listWhere() : this.onHandWhere();
    return where === 'unknown' || where === 'off' ? undefined : where;
  }

  /**
   * Applies held acts in order, on hand's and the list's each in their
   * own; each order stops, keeping the rest, at its first refused or not
   * yet known. Each act is read again from storage and
   * taken from it before it is applied, so another tab draining at once
   * applies each act once; and each is planned over what the acts before
   * it wrote, not over a read that has not heard them yet.
   */
  private drain(): void {
    let working: readonly StockIngredient[] = this.ingredients.all();
    let n = 0;
    const names: string[] = [];
    // On hand's acts and the list's keep their own order; one waiting
    // never holds up the other's.
    const blocked = new Set<'onHand' | 'list'>();
    if (this.onHandRefused()) blocked.add('onHand');
    for (;;) {
      const a = this.readHeld().find((x) => !blocked.has(classOf(x)));
      if (!a) break;
      const where = this.readiness(a);
      if (!where) {
        blocked.add(classOf(a));
        continue;
      }
      // Compare and remove (review of #399): another tab that took it
      // first applies it; this one leaves it.
      if (!this.claim(a.id)) continue;
      const r = this.apply(a, where, working);
      if ('refused' in r) {
        this.mutateHeld((acts) => [a, ...acts.filter((x) => x.id !== a.id)]);
        this.onHandRefused.set(r.refused);
        blocked.add(classOf(a));
        continue;
      }
      working = r.after ?? working;
      if (a.kind !== 'replan') {
        names.push(...r.done);
        n++;
      }
    }
    if (n) {
      this.onHandDone.set(
        `On hand is up to date: ${n === 1 ? '1 held change' : `${n} held changes`} done` +
          (names.length ? ` (${names.join(', ')}).` : '.'),
      );
    }
  }

  /**
   * One act, where its place is known, planned over `list`: what changed
   * and the ingredients after it, or why it could not.
   */
  private apply(
    a: OnHandAct,
    where: 'note' | 'stock' | 'computed',
    list: readonly StockIngredient[],
  ): { done: string[]; after?: StockIngredient[] } | { refused: string } {
    if (a.kind === 'replan') {
      if (where === 'note') this.replanNow(a.start, a.before, a.after, a.label, a.others);
      return { done: [] };
    }
    if (a.kind === 'bought') {
      if (where === 'stock') {
        // Moved (#392 stage 3): each bought item's ingredient goes to
        // have, made if none has it; an item it cannot tell from another
        // is left.
        const plan = boughtStock(a.items, list, this.ingredients.idOf()!);
        const refused = this.ingredients.applyStock(plan.writes);
        return refused ? { refused } : { done: plan.added, after: stockAfter(list, plan.writes) };
      }
      const key = this.itemKey();
      // In Trash, the pantry is left alone (#364).
      return { done: this.editPantry((body) => addBought(body, a.items, key)) ?? [] };
    }
    const made = this.madeRecipes(a.slot, a.recipes);
    // Moved (#392 stage 3): each `have` ingredient its recipes surely use
    // (pinned, tied, or by a name) goes out; `always` stays.
    if (where === 'stock') return this.usedUp(made, list);
    if (!made.length) return { done: [] };
    const key = this.itemKey();
    const keys = new Set(made.flatMap((r) => [...recipeKeys(r.body, key)]));
    return {
      done:
        this.editPantry((body) => {
          const next = useUp(body, keys, key);
          return { body: next.body, added: next.used };
        }) ?? [],
    };
  }

  /** Takes act `id` out of storage as it is now: whether it was still there to take. */
  private claim(id: string): boolean {
    let had = false;
    this.mutateHeld((acts) => {
      had = acts.some((x) => x.id === id);
      return had ? acts.filter((x) => x.id !== id) : acts;
    });
    return had;
  }

  private hold(a: HeldAct): void {
    this.mutateHeld((acts) => [...acts, a]);
  }

  /** What storage holds now, every gardener's, each act with an id. */
  private stored(): Record<string, HeldAct[]> {
    const raw = this.local.get<Record<string, OnHandAct[]>>(ON_HAND_HELD_KEY);
    if (this.memoryOnly && raw === undefined) return untracked(() => this.kept());
    if (!raw || typeof raw !== 'object') return {};
    return Object.fromEntries(
      Object.entries(raw).map(([uid, acts]) => [
        uid,
        (Array.isArray(acts) ? acts : []).map((a, i) =>
          typeof (a as Partial<HeldAct>).id === 'string'
            ? (a as HeldAct)
            : ({ ...a, id: legacyId(a, i) } as HeldAct),
        ),
      ]),
    );
  }

  /** This gardener's held acts as storage holds them now. */
  private readHeld(): HeldAct[] {
    const all = this.stored();
    // Set only when storage says otherwise: a new object each time would
    // wake the effect that drains, again and again.
    if (JSON.stringify(all) !== JSON.stringify(untracked(() => this.kept()))) this.kept.set(all);
    const uid = this.ingredients.uid();
    return [...(all[NO_UID] ?? []), ...(uid ? (all[uid] ?? []) : [])];
  }

  /**
   * Changes this gardener's held acts as `change` says, on what storage
   * holds now (another tab's too), and keeps them, on the device too.
   */
  private mutateHeld(change: (acts: HeldAct[]) => HeldAct[]): void {
    const acts = change(this.readHeld());
    const uid = this.ingredients.uid() ?? NO_UID;
    const next = { ...this.stored() };
    delete next[NO_UID];
    if (acts.length) next[uid] = acts;
    else delete next[uid];
    this.kept.set(next);
    if (Object.keys(next).length) {
      this.local.set(ON_HAND_HELD_KEY, next);
      this.memoryOnly = this.local.get(ON_HAND_HELD_KEY) === undefined;
    } else {
      this.local.remove(ON_HAND_HELD_KEY);
    }
  }

  /**
   * A made slot's recipes that open: by note id when the slot is the
   * week's record's (`ids`, review of #400, 2026-12-06), else by each
   * dish's name, as a plan note names them.
   */
  private madeRecipes(slot: Slot, ids?: readonly string[]): NoteRecord[] {
    const found = Array.isArray(ids)
      ? ids.filter((id): id is string => typeof id === 'string')
      : slot.dishes.flatMap((d) => this.notes.names().get(normalizeName(d.recipe)) ?? []);
    return found.flatMap((id) => {
      const recipe = this.notes.find(id);
      return recipe?.kind === 'recipe' ? [recipe] : [];
    });
  }

  /** A made slot's recipes, with their pins, marking out what they surely used. */
  private usedUp(
    made: readonly NoteRecord[],
    all: readonly StockIngredient[],
  ): { done: string[]; after?: StockIngredient[] } | { refused: string } {
    const pinKey = this.ingredients.pinKey();
    const recipes = made.flatMap((recipe) => {
      if (recipe.locked) return [];
      return [
        {
          body: recipe.body,
          ...(recipe.recipeMeta ? { pins: recipe.recipeMeta } : {}),
          ...(pinKey ? { pinKey } : {}),
        },
      ];
    });
    const used = usedStock(recipes, all);
    const writes = used.ids.map((id) => ({
      id,
      stock: 'out' as const,
      ...(all.find((i) => i.id === id)?.amount !== undefined ? { amount: null } : {}),
    }));
    const refused = this.ingredients.applyStock(writes);
    return refused ? { refused } : { done: used.names, after: stockAfter(all, writes) };
  }

  /** Edits the pantry, made first if missing; returns what changed. */
  private editPantry(
    edit: (body: string) => { body: string; added: string[] },
  ): string[] | undefined {
    const id = this.notes.ensurePantry();
    if (!id) return undefined;
    const before = this.notes.find(id)?.body ?? PANTRY_BODY;
    const next = edit(before);
    if (next.body !== before) this.notes.save(id, next.body, { base: before });
    return next.added;
  }

  /**
   * A slot's dishes (#389), each recipe that exists with its own ratio;
   * given its plan's first day, with its slot's key in `wrote` (#207).
   */
  private dishes(slot: Slot | undefined, label: string, start?: string): PlannedDinner[] {
    if (!slot) return [];
    return slot.dishes.flatMap((dish, i) => {
      const id = this.notes.names().get(normalizeName(dish.recipe));
      const recipe = id === undefined ? undefined : this.notes.find(id);
      if (recipe?.kind !== 'recipe') return [];
      return [
        {
          recipe: dish.recipe,
          recipeBody: recipe.body,
          day: label,
          ratio: dish.ratio,
          ...(start ? { slot: slotKey(start, slot.day, slot.meal) } : {}),
          // The dish the line starts with: what the slot recorded before #389 is its.
          ...(i === 0 && slot.recipe ? { first: true } : {}),
          // A dinner made is not shopped for (2026-12-05).
          ...(slot.made ? { made: true } : {}),
        },
      ];
    });
  }
}
