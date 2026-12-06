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
 * where on hand is (2026-12-06, review of #398).
 */
export type OnHandAct =
  { kind: 'bought'; items: { text: string; section: string }[] } | { kind: 'made'; slot: Slot };

/** What became of an act on hand: done, naming what changed, or held, with why. */
export type OnHandOutcome = { done: string[] } | { held: string };

/** Where held acts on hand are kept on this device, by uid: they outlive a reload. */
export const ON_HAND_HELD_KEY = 'goblin.onHandHeld';
/** Acts held before the sign-in is known; the first uid heard takes them. */
const NO_UID = '?';

const WAITING = 'Held: On hand changes once this device has opened your data.';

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

  /** Every held act on hand, by uid, as kept on this device. */
  private readonly kept = signal<Record<string, OnHandAct[]>>(
    this.local.get<Record<string, OnHandAct[]>>(ON_HAND_HELD_KEY) ?? {},
  );
  /** Why the last held act was refused; held acts wait for Try again while set. */
  readonly onHandRefused = signal<string | undefined>(undefined);
  /** What the held acts did once applied, said once. */
  readonly onHandDone = signal('');

  /** This gardener's held acts on hand, oldest first. */
  readonly onHandHeld = computed(() => {
    const uid = this.ingredients.uid();
    const kept = this.kept();
    return [...(kept[NO_UID] ?? []), ...(uid ? (kept[uid] ?? []) : [])];
  });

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
      const where = this.onHandWhere();
      const held = this.onHandHeld().length;
      if (where === 'off' || where === 'unknown' || !held || this.onHandRefused()) return;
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
   * A dinner ticked made (#131): what its recipes used comes off, every
   * dish's (#389), except `always`. Held as Done shopping is.
   */
  made(slot: Slot): OnHandOutcome {
    if (!slot.dishes.length) return { done: [] };
    return this.act({ kind: 'made', slot });
  }

  /** Try again: the held acts, after a refusal; Eric's press. */
  retryOnHand(): void {
    this.onHandRefused.set(undefined);
    this.drain();
  }

  /** An act on hand: applied now if on hand is known and nothing is held before it, else held. */
  private act(a: OnHandAct): OnHandOutcome {
    const where = this.onHandWhere();
    if (where === 'off') return { done: [] };
    this.onHandDone.set('');
    if (where !== 'unknown' && !this.onHandRefused()) this.drain();
    if (where === 'unknown' || this.onHandHeld().length || this.onHandRefused()) {
      this.hold(a);
      return { held: this.onHandRefused() ? this.onHandStatus() : WAITING };
    }
    const r = this.apply(a, where);
    if ('refused' in r) {
      this.hold(a);
      this.onHandRefused.set(r.refused);
      return { held: this.onHandStatus() };
    }
    return r;
  }

  /** Applies held acts in order; stops, keeping the rest, at the first refused. */
  private drain(): void {
    const where = this.onHandWhere();
    if (where === 'off' || where === 'unknown') return;
    const acts = this.onHandHeld();
    if (!acts.length) return;
    let n = 0;
    const names: string[] = [];
    for (const a of acts) {
      const r = this.apply(a, where);
      if ('refused' in r) {
        this.onHandRefused.set(r.refused);
        break;
      }
      names.push(...r.done);
      n++;
    }
    this.keep(acts.slice(n));
    if (n) {
      this.onHandDone.set(
        `On hand is up to date: ${n === 1 ? '1 held change' : `${n} held changes`} done` +
          (names.length ? ` (${names.join(', ')}).` : '.'),
      );
    }
  }

  /** One act, where on hand is known: what changed, or why it could not. */
  private apply(a: OnHandAct, where: 'note' | 'stock'): { done: string[] } | { refused: string } {
    if (a.kind === 'bought') {
      if (where === 'stock') {
        // Moved (#392 stage 3): each bought item's ingredient goes to
        // have, made if none has it; an item it cannot tell from another
        // is left.
        const plan = boughtStock(a.items, this.ingredients.all(), this.ingredients.idOf()!);
        const refused = this.ingredients.applyStock(plan.writes);
        return refused ? { refused } : { done: plan.added };
      }
      const key = this.itemKey();
      // In Trash, the pantry is left alone (#364).
      return { done: this.editPantry((body) => addBought(body, a.items, key)) ?? [] };
    }
    const slot = a.slot;
    // Moved (#392 stage 3): each `have` ingredient its recipes surely use
    // (pinned, tied, or by a name) goes out; `always` stays.
    if (where === 'stock') return this.usedUp(slot);
    const dishes = this.dishes(slot, slot.day);
    if (!dishes.length) return { done: [] };
    const key = this.itemKey();
    const keys = new Set(dishes.flatMap((d) => [...recipeKeys(d.recipeBody, key)]));
    return {
      done:
        this.editPantry((body) => {
          const next = useUp(body, keys, key);
          return { body: next.body, added: next.used };
        }) ?? [],
    };
  }

  private hold(a: OnHandAct): void {
    this.keep([...this.onHandHeld(), a]);
  }

  /** Keeps `acts` as this gardener's held acts, on the device too. */
  private keep(acts: OnHandAct[]): void {
    const uid = this.ingredients.uid() ?? NO_UID;
    const next = { ...this.kept() };
    delete next[NO_UID];
    if (acts.length) next[uid] = acts;
    else delete next[uid];
    this.kept.set(next);
    if (Object.keys(next).length) this.local.set(ON_HAND_HELD_KEY, next);
    else this.local.remove(ON_HAND_HELD_KEY);
  }

  /** A made slot's recipes, with their pins, marking out what they surely used. */
  private usedUp(slot: Slot): { done: string[] } | { refused: string } {
    const pinKey = this.ingredients.pinKey();
    const recipes = slot.dishes.flatMap((dish) => {
      const id = this.notes.names().get(normalizeName(dish.recipe));
      const recipe = id === undefined ? undefined : this.notes.find(id);
      if (recipe?.kind !== 'recipe' || recipe.locked) return [];
      return [
        {
          body: recipe.body,
          ...(recipe.recipeMeta ? { pins: recipe.recipeMeta } : {}),
          ...(pinKey ? { pinKey } : {}),
        },
      ];
    });
    const all = this.ingredients.all();
    const used = usedStock(recipes, all);
    const refused = this.ingredients.applyStock(
      used.ids.map((id) => ({
        id,
        stock: 'out' as const,
        ...(all.find((i) => i.id === id)?.amount !== undefined ? { amount: null } : {}),
      })),
    );
    return refused ? { refused } : { done: used.names };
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
