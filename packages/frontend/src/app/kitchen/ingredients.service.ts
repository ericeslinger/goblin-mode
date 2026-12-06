import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import {
  INGREDIENT_NAMES_MAX,
  INGREDIENT_WAS_MAX,
  INGREDIENT_NAME_MAX,
  type RecordData,
  type IngredientChange,
  IngredientDef,
  type IngredientValue,
  KitchenMoveDef,
  PANTRY_MOVED,
  LIST_MOVED,
  PLAN_MOVED,
  type StockWrite,
  cleanNames,
  ingredientId,
  recipeItemKey,
  ingredientSections,
  ingredientWrite,
  itemKeyer,
  matchKey,
  namesIndex,
  neverBought,
  stockOnHand,
} from '@mossgoblin/schema';
import { AuthService } from '../auth.service';
import {
  type RecordBatchWrite,
  type RecordDocQuery,
  type RecordQuery,
  type RecordWrite,
  RecordStores,
} from '../data/records';
import { ModulesService } from '../modules/modules.service';
import { NoteKeyService } from '../notes/note-key.service';

export type { IngredientChange, SoldChange } from '@mossgoblin/schema';

/** An ingredient as the app shows it: its id, opened, and whether it waits on this device. */
export type IngredientRow = IngredientValue & { id: string; held: boolean };

/** Why a change was not made, in words for the screen; undefined when it was. */
export type Refusal = string | undefined;

/**
 * Kitchen's ingredients (#392 stage 2b, Eric, 2026-12-05; DESIGN.md,
 * Kitchen, Ingredients): one live read of `ingredients` while Kitchen
 * is on, through the record store and the persistent cache, opened with
 * the note key; the names index over them in memory; and the writes, each
 * a merge of the fields changed, never awaited. A write of text before
 * the key is here is held on this device (RecordStores), and one the
 * server refused is set aside, shown by the Ingredients screen with
 * Retry and Discard.
 *
 * The rest of Kitchen reads `itemKey` wherever it matches lines (the
 * list's feed and dedupe, on hand, use-up, Done shopping, suggestions):
 * a line an ingredient knows by any name keys as that ingredient, and
 * one none knows keys as `matchKey` says, as before ingredients.
 */
@Injectable({ providedIn: 'root' })
export class IngredientsService {
  private readonly stores = inject(RecordStores);
  private readonly auth = inject(AuthService);
  private readonly keys = inject(NoteKeyService);
  private readonly modules = inject(ModulesService);
  private readonly store = this.stores.of(IngredientDef);
  private readonly moves = this.stores.of(KitchenMoveDef);
  private readonly live = signal<RecordQuery<IngredientValue> | undefined>(undefined);
  private readonly mark = signal<RecordDocQuery<unknown> | undefined>(undefined);
  private readonly listMark = signal<RecordDocQuery<unknown> | undefined>(undefined);
  private readonly planMark = signal<RecordDocQuery<unknown> | undefined>(undefined);

  constructor() {
    effect((onCleanup) => {
      const uid = this.auth.user()?.uid;
      if (!uid || !this.modules.kitchen()) return;
      const query = untracked(() => this.store.listen(uid));
      // The pantry's move mark (#392 stage 3), live through the cache.
      const moved = untracked(() => this.moves.listenDoc(uid, PANTRY_MOVED));
      // The list's move mark (#392 stage 4a).
      const listed = untracked(() => this.moves.listenDoc(uid, LIST_MOVED));
      this.live.set(query);
      this.mark.set(moved);
      this.listMark.set(listed);
      // The plan's move mark (#392 stage 4b).
      const planned = untracked(() => this.moves.listenDoc(uid, PLAN_MOVED));
      this.planMark.set(planned);
      onCleanup(() => {
        query.stop();
        moved.stop();
        listed.stop();
        planned.stop();
        this.live.set(undefined);
        this.mark.set(undefined);
        this.listMark.set(undefined);
        this.planMark.set(undefined);
      });
    });
  }

  /**
   * Whether this gardener's pantry has moved to the ingredients' stock
   * (#392 stage 3, 2026-12-06): the mark `kitchenMoves/pantry`, which
   * the move writes in the same commit as the stock and the note's
   * archiving. Undefined until the cache or the server has answered: a
   * reader of on hand then waits, rather than read the note of a moved
   * gardener or the stock of one not moved. True, On hand is stock and
   * the pantry note is never read or written; false, the note, exactly
   * as before.
   */
  readonly pantryMoved = computed<boolean | undefined>(() => {
    const mark = this.mark();
    if (!mark?.heard()) return undefined;
    return mark.read() !== undefined;
  });

  /**
   * Whether this gardener's grocery list is computed (#392 stage 4a,
   * 2026-12-06): the mark `kitchenMoves/list`, which the move writes in
   * the same commit as the bought acts and his own items. Undefined until
   * answered: the plan then holds what it would write into the list note.
   * True, the Shopping screen computes the list from the week's dishes
   * and nothing writes a list note's lines; false, exactly as before.
   */
  readonly listMoved = computed<boolean | undefined>(() => {
    const mark = this.listMark();
    if (!mark?.heard()) return undefined;
    return mark.read() !== undefined;
  });

  /**
   * Whether this gardener's plan is on the weeks' records (#392 stage
   * 4b, 2026-12-06): the mark `kitchenMoves/plan`, which the move writes
   * in the same commit as the weeks' slots. Undefined until answered:
   * the week then shows that it is opening and Tonight and made history
   * wait, rather than read the notes of a moved gardener. True, the week
   * is its record and the old plan notes open read only; false, exactly
   * as before.
   */
  readonly planMoved = computed<boolean | undefined>(() => {
    const mark = this.planMark();
    if (!mark?.heard()) return undefined;
    return mark.read() !== undefined;
  });

  /** Who is signed in, or undefined before auth has answered. */
  readonly uid = computed(() => this.auth.user()?.uid);

  /** When the pantry moved, in ms, once the mark is read; undefined before or without one. */
  readonly movedAt = computed(() => {
    const v = this.mark()?.read()?.value as { movedAt?: { toMillis?: () => number } } | undefined;
    return v?.movedAt?.toMillis?.();
  });

  /** When the list moved, in ms, once its mark is read; undefined before or without one. */
  readonly listMovedAt = computed(() => {
    const v = this.listMark()?.read()?.value as
      { movedAt?: { toMillis?: () => number } } | undefined;
    return v?.movedAt?.toMillis?.();
  });

  /** Every ingredient read, a held write laid over it. */
  readonly reads = computed(() => this.live()?.reads() ?? []);
  /** The cache or the server has answered. */
  readonly heard = computed(() => this.live()?.heard() ?? false);
  /** The ingredients that read whole, by first name. */
  readonly all = computed<readonly IngredientRow[]>(() =>
    this.reads()
      .flatMap((r) => (r.value ? [{ ...r.value, id: r.id, held: !!r.held }] : []))
      .sort((a, b) => a.names[0].localeCompare(b.names[0])),
  );
  /** Ingredients read but not whole here (a name sealed with another key, a shape not understood). */
  readonly unreadable = computed(() => this.reads().filter((r) => !r.value).length);
  /** Every name to its ingredient (design 5.1). */
  readonly index = computed(() => namesIndex(this.all()));
  /** How Kitchen keys a line: as its ingredient, else as `matchKey` says. */
  readonly itemKey = computed(() => itemKeyer(this.index()));
  /** Where each ingredient with a section files, by key. */
  readonly sections = computed(() => ingredientSections(this.index(), this.all()));
  /** What is on hand by stock (have or always), keyed as the list keys lines (#392 stage 3). */
  readonly onHand = computed(() => stockOnHand(this.all(), this.index()));
  /** What is never bought, keyed as the list keys lines: never put on the list. */
  readonly never = computed(() => neverBought(this.all(), this.index()));
  /** Writes set aside on this device (refused, or held too long): never their text. */
  readonly failed = computed(() =>
    this.stores.failed().filter((f) => f.collection === 'ingredients'),
  );
  /** Something waits on this device for the key. */
  readonly waiting = computed(() => this.stores.waitingForKey());

  /**
   * Ingredients that lose a name to another (design 5.1; review of #396):
   * each id to the ingredient that keeps the name, the lower id, which
   * the names index resolves it to. Shown on the Ingredients screen as
   * "also on" with Merge.
   */
  readonly losers = computed(() => {
    const out = new Map<string, string>();
    for (const ids of this.index().clashes.values()) {
      for (const id of ids.slice(1)) if (!out.has(id)) out.set(id, ids[0]);
    }
    return out;
  });

  /** Ingredient `id`, if read. */
  find(id: string): IngredientRow | undefined {
    return this.all().find((i) => i.id === id);
  }

  /** The ingredient that has `name` among its names, if any. */
  named(name: string): IngredientRow | undefined {
    const id = this.index().byKey.get(matchKey(name));
    return id === undefined ? undefined : this.find(id);
  }

  /**
   * A new ingredient called `name`, made on this device (its id derived
   * from the key and the name, so a second device makes the same one).
   * Refused without the key, before the ingredients are read, or when
   * one has the name already. Gives its id, or why not.
   */
  add(name: string, extra: readonly string[] = []): { id: string } | { refused: string } {
    const uid = this.auth.user()?.uid;
    const key = this.keys.key();
    const names = cleanNames([name, ...extra]);
    if (!names.length) return { refused: 'Give it a name.' };
    if (names.some((n) => n.length > INGREDIENT_NAME_MAX)) {
      return { refused: `A name is at most ${INGREDIENT_NAME_MAX} characters.` };
    }
    if (!uid || !key) return { refused: 'One moment: this device is still opening your data.' };
    if (!this.heard()) return { refused: 'One moment: your ingredients are still loading.' };
    const had = this.named(names[0]);
    if (had) return { refused: `${had.names[0]} is here already.` };
    const id = ingredientId(key, names[0]);
    if (this.find(id)) return { refused: `${names[0]} is here already.` };
    const now = new Date();
    this.report(
      this.store.create(uid, id, {
        names: names.slice(0, INGREDIENT_NAMES_MAX),
        createdAt: now,
        updatedAt: now,
        updatedBy: 'user',
      }),
    );
    return { id };
  }

  /**
   * Changes ingredient `id` as `change` says: one merge of the fields
   * named, a field set to null taken off. Gives why not, or undefined.
   */
  update(id: string, change: IngredientChange): Refusal {
    const uid = this.auth.user()?.uid;
    if (!uid) return 'One moment: you are not signed in yet.';
    // Stage 2b sets only `always`: taking it off leaves another stock as it is.
    const made = ingredientWrite(
      change.always === false && this.find(id)?.stock !== 'always'
        ? { ...change, always: undefined }
        : change,
    );
    if ('refused' in made) return made.refused;
    this.report(
      this.store.write(
        uid,
        id,
        { ...made.set, updatedAt: new Date(), updatedBy: 'user' },
        { remove: made.remove },
      ),
    );
    return undefined;
  }

  /**
   * Merges ingredient `gone` into `keep` (two claiming one name, review
   * of #396; design 5.1): `keep` takes every name of both, its own
   * first, and each fact it lacks from `gone`; an ingredient bought as
   * `gone` is bought as `keep`; and `gone` is removed, in one batch
   * through the records store, all or none. Never held: it needs the key
   * and nothing of either waiting on this device. `keep` answers for
   * `gone` from then on (`was`, 2026-12-06, review of #397), so a
   * recipe's pin to `gone` stands as a pin to `keep`, and its tie stands
   * while the line names `keep`. `names` is written whole from what this
   * device holds: a name another device added to either and this one has
   * not heard yet is lost (DESIGN.md, Merging two ingredients). Gives
   * why not, or undefined.
   */
  merge(keep: string, gone: string): Refusal {
    const uid = this.auth.user()?.uid;
    const k = this.find(keep);
    const g = this.find(gone);
    if (!uid || !this.keys.key()) return 'One moment: this device is still opening your data.';
    if (!k || !g || keep === gone) return 'Those two are not here to merge.';
    if (k.held || g.held)
      return 'One moment: a change to one of them is still waiting on this device.';
    const names = cleanNames([...k.names, ...g.names]);
    if (names.length > INGREDIENT_NAMES_MAX) {
      return `Together they have more than ${INGREDIENT_NAMES_MAX} names; remove some first.`;
    }
    const was = [...new Set([...(k.was ?? []), gone, ...(g.was ?? [])])].filter(
      (id) => id !== keep,
    );
    if (was.length > INGREDIENT_WAS_MAX) {
      return `${k.names[0]} has had too many merged into it already.`;
    }
    const set: RecordData = { names, was, updatedAt: new Date(), updatedBy: 'user' };
    // Each fact `keep` lacks, from `gone`; neither bought as the other.
    const from =
      k.from && k.from.id !== gone ? k.from : g.from && g.from.id !== keep ? g.from : undefined;
    if (k.section === undefined && g.section !== undefined) set['section'] = g.section;
    if (k.sold === undefined && g.sold !== undefined) set['sold'] = g.sold;
    if (from && from !== k.from) set['from'] = from;
    if (!k.never && g.never) set['never'] = true;
    if (k.stock === undefined && g.stock !== undefined) set['stock'] = g.stock;
    if (k.amount === undefined && g.amount !== undefined) set['amount'] = g.amount;
    if (!k.weekly && g.weekly) set['weekly'] = true;
    const remove = k.from && !from ? ['from'] : [];
    const writes: RecordBatchWrite[] = [{ def: IngredientDef, id: keep, set, remove }];
    for (const o of this.all()) {
      if (o.id === keep || o.id === gone || o.from?.id !== gone) continue;
      writes.push({
        def: IngredientDef,
        id: o.id,
        set: { from: { ...o.from, id: keep }, updatedAt: new Date(), updatedBy: 'user' },
      });
    }
    try {
      this.report(this.stores.batch(uid, writes, [{ def: IngredientDef, id: gone }]));
    } catch (err) {
      console.warn('ingredients not merged', err);
      return 'Not merged: try again in a moment.';
    }
    return undefined;
  }

  /**
   * Stock changes (`StockWrite`s, the schema's pantry rules, #392 stage
   * 3): each a merge of the fields it changes, those that make an
   * ingredient checked whole, in one batch through the records store,
   * all or none, never awaited. Held for the key as one batch when it
   * must be. Gives why not, or undefined.
   */
  applyStock(writes: readonly StockWrite[]): Refusal {
    const uid = this.auth.user()?.uid;
    if (!uid) return 'One moment: you are not signed in yet.';
    if (!writes.length) return undefined;
    const now = new Date();
    const stamp = { updatedAt: now, updatedBy: 'user' };
    const batch: RecordBatchWrite[] = writes.map((w) => ({
      def: IngredientDef,
      id: w.id,
      set: {
        ...(w.create
          ? {
              names: w.create.names.slice(0, INGREDIENT_NAMES_MAX),
              ...(w.create.section ? { section: w.create.section } : {}),
              createdAt: now,
            }
          : {}),
        ...(w.stock ? { stock: w.stock } : {}),
        ...(typeof w.amount === 'string' ? { amount: w.amount } : {}),
        ...(w.section ? { section: w.section } : {}),
        ...stamp,
      },
      ...(w.amount === null ? { remove: ['amount'] } : {}),
      ...(w.create ? { create: true } : {}),
    }));
    try {
      this.report(this.stores.batch(uid, batch));
    } catch (err) {
      console.warn('stock not written', err);
      return 'Not saved: try again in a moment.';
    }
    return undefined;
  }

  /**
   * The id a new ingredient called `name` gets on this device, or
   * undefined before the key is here (a derived id needs it).
   */
  readonly idOf = computed(() => {
    const key = this.keys.key();
    return key ? (name: string) => ingredientId(key, name) : undefined;
  });

  /** How a recipe's line keys in its meta (`recipeItemKey`), or undefined before the key is here. */
  readonly pinKey = computed(() => {
    const key = this.keys.key();
    return key ? (text: string) => recipeItemKey(key, text) : undefined;
  });

  /** Tries a set-aside write again: Eric's act, from the notice. */
  retry(key: string): void {
    this.stores.retry(key);
  }

  /** Lets a set-aside write go, its words with it: Eric's act, from the notice. */
  discard(key: string): void {
    this.stores.discard(key);
  }

  private report(write: RecordWrite): void {
    if (!write.held)
      write.done.catch((err: unknown) => console.warn('ingredient not written', err));
  }
}
