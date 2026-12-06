// Kitchen's move to its new data, the recipes part (#392 stage 2c, Eric,
// 2026-12-05; DESIGN.md, Kitchen, Moving Kitchen to its new data): what
// the migration does to one recipe, pure, so the dry run and the run
// count the same way and a spec can read every case. The functions'
// `migrateKitchen` reads and writes; this decides.
//
// For each ingredient line of a recipe, parsed as every reader parses
// it: a line Eric pinned is left as he pinned it; a sure match (the
// ingredient's first name, or another of its names) is tied in the
// recipe's meta; a line no ingredient knows gets an ingredient made for
// it, named as the parser reads the item, filed in the section Kitchen
// learned for it from the list when it knows one, nothing else guessed,
// and is tied to it; a "probably" match is never tied, only counted, for
// Eric to pin, and nor is a name two ingredients claim (2026-12-06,
// review of #397). Ingredients made for one line are known to the next
// line and the next recipe, so "salt" in forty recipes makes one, and
// "2 onions" after "1 onion" is only probably it, never a second
// ingredient. A recipe's ties are made again from the names each time:
// the meta it ends with holds its pins and these ties, and no other.
import {
  INGREDIENT_AMOUNT_MAX,
  INGREDIENT_NAME_MAX,
  INGREDIENT_SECTION_MAX,
  type IngredientNames,
  type NamesIndex,
  type RecipePins,
  type Stock,
  isPinned,
  namesIndex,
  resolveItem,
  unlinkedName,
} from './ingredients';
import { normalizeName } from './concepts';
import { matchKey } from './match';
import { type StockIngredient, type StockWrite, pantryLines } from './pantry';
import { ingredients as recipeLines } from './recipes';

/** How a run's recipe lines resolved, by how; never a name. */
export interface MigrationItemCounts {
  /** By the ingredient's first name. */
  exact: number;
  /** By another of its names. */
  otherName: number;
  /**
   * Only probably, by a name two ingredients claim, or a name whose id
   * an ingredient that does not name it holds: left for Eric to pin.
   */
  probably: number;
  /** Matching nothing: an ingredient is made for each. */
  none: number;
  /** Pinned by Eric already: left as they are. */
  pinned: number;
}

export const noItems = (): MigrationItemCounts => ({
  exact: 0,
  otherName: 0,
  probably: 0,
  none: 0,
  pinned: 0,
});

/** `into` with `more` added, field by field. */
export function addCounts(into: MigrationItemCounts, more: MigrationItemCounts): void {
  for (const k of Object.keys(into) as (keyof MigrationItemCounts)[]) into[k] += more[k];
}

/**
 * An ingredient the migration makes: its derived id, its name, and its
 * section if known. `names` is the name, then the item as written when
 * that keys differently (markup in it other than a link), so the names
 * say the tie made to it and every reader matches the line by them. A
 * link ("[[Basil]]") is read as its words and needs no second name
 * (review of #400, 2026-12-06); runs before kept it as one.
 */
export interface MigrationNewIngredient {
  id: string;
  name: string;
  names: string[];
  section?: string;
}

/** What the migration does to one recipe. */
export interface RecipeMigration {
  /** Each item key (`recipeItemKey`) to tie, to its ingredient's id; pins never among them. */
  ties: Record<string, string>;
  /** Item keys the stored meta holds, neither pinned nor tied by this plan: to remove. */
  stale: string[];
  /** The ingredients to make for it, each once. */
  creates: MigrationNewIngredient[];
  counts: MigrationItemCounts;
}

/** What the planner needs that only a holder of the key can give. */
export interface MigrationKeys {
  /** A line's key in a recipe's meta (`recipeItemKey` with the key). */
  lineKey: (text: string) => string;
  /** The id of the ingredient a name makes (`ingredientId` with the key). */
  ingredientId: (name: string) => string;
}

const copy = (i: IngredientNames): IngredientNames => ({
  id: i.id,
  names: [...i.names],
  ...(i.was ? { was: [...i.was] } : {}),
});

/**
 * The migration's view of Kitchen's ingredients across one run: those
 * stored, then those it makes, recipe by recipe (`accept`), so the next
 * recipe matches them, read again now and then (`refresh`). `sections`
 * is Kitchen's learned `kitchen.config.sections`, by item key; `nameOf`
 * reads an item as the name an ingredient takes (the app's and the
 * functions' plain text of it, a link's brackets off).
 */
export class KitchenMigrationPlanner {
  private readonly known: IngredientNames[];
  private index: NamesIndex;

  constructor(
    existing: readonly IngredientNames[],
    private readonly sections: Readonly<Record<string, string>>,
    private readonly keys: MigrationKeys,
    private readonly nameOf: (item: string) => string = (item) => item,
  ) {
    this.known = existing.map(copy);
    this.index = namesIndex(this.known);
  }

  /**
   * Kitchen's ingredients as read again mid-run (another tab, an edit;
   * 2026-12-06, review of #397): they replace what the run knew. A read
   * comes after the commits before it, so it holds every ingredient the
   * run made that is still there; one deleted meanwhile is gone from the
   * index too (2026-12-06, #392 stage 3, carried from the review of #397:
   * before, the run kept it, and tied lines to a gone id).
   */
  refresh(existing: readonly IngredientNames[]): void {
    this.known.splice(0, this.known.length, ...existing.map(copy));
    this.index = namesIndex(this.known);
  }

  /**
   * What the migration does to the recipe whose text is `body` and whose
   * meta is `meta` (as stored, read leniently). Changes nothing here;
   * `accept` takes its new ingredients into the run.
   */
  plan(body: string, meta?: RecipePins): RecipeMigration {
    const ties: Record<string, string> = {};
    const creates = new Map<string, MigrationNewIngredient>();
    const counts = noItems();
    // This recipe's own creates join the index line by line.
    const local = [...this.known];
    let index = this.index;
    for (const line of recipeLines(body)) {
      const k = this.keys.lineKey(line.text);
      if (isPinned(meta, k) && meta?.items?.[k]) {
        counts.pinned++;
        continue;
      }
      // Ties are made again from the names, never read: a forced run
      // ties anew, and a stale tie is never carried forward.
      const r = resolveItem(line.text, index);
      if (!r.key) continue;
      if (r.how === 'exact' || r.how === 'other name') {
        counts[r.how === 'exact' ? 'exact' : 'otherName']++;
        ties[k] = r.ingredient!;
        continue;
      }
      // Probably, or a name two ingredients claim, which resolveItem
      // calls probably: Eric's to pin.
      if (r.how === 'probably') {
        counts.probably++;
        continue;
      }
      const name = this.nameOf(r.item || line.item)
        .replace(/\s+/g, ' ')
        .trim();
      if (!name) continue;
      const id = this.keys.ingredientId(name);
      // The id the name derives is held by an ingredient that does not
      // name the line (one renamed since it was made, its id fixed for
      // life): never tied to it, left for Eric as a near one is
      // (2026-12-06, #392 stage 3, carried from the review of #397).
      if (local.some((i) => i.id === id)) {
        counts.probably++;
        continue;
      }
      counts.none++;
      const section = this.sections[r.key]?.trim();
      // A line written as a link keys by the link read as words
      // (`resolveItem`, review of #400, 2026-12-06), so "[[Basil]]" needs
      // no bracketed second name; other markup keeps the item as written.
      const plain = normalizeName(unlinkedName(r.key));
      const names = matchKey(name) === r.key || matchKey(name) === plain ? [name] : [name, r.item];
      creates.set(id, { id, name, names, ...(section ? { section } : {}) });
      local.push({ id, names });
      index = namesIndex(local);
      ties[k] = id;
    }
    // A pin stands, its line in the text or not; only ties go.
    const stale = Object.keys(meta?.items ?? {}).filter((k) => !isPinned(meta, k) && !(k in ties));
    return { ties, stale, creates: [...creates.values()], counts };
  }

  /** The ingredients the run knows now: those read, and those it made or would make. */
  ingredients(): IngredientNames[] {
    return this.known.map(copy);
  }

  /** Takes `plan`'s new ingredients into the run, for the recipes after it. */
  accept(plan: RecipeMigration): void {
    if (!plan.creates.length) return;
    for (const c of plan.creates) {
      if (!this.known.some((i) => i.id === c.id)) this.known.push({ id: c.id, names: c.names });
    }
    this.index = namesIndex(this.known);
  }
}

// ---------------------------------------------------------------------
// The pantry part (#392 stage 3, 2026-12-06; DESIGN.md, Kitchen, Moving
// Kitchen to its new data, The pantry): what the move does to the
// pantry note's lines, pure, so the dry run and the run count alike.

/** What the pantry's move does or would do, in counts; never a name or a line. */
export interface PantryMoveCounts {
  /** Item lines in the pantry. */
  items: number;
  /** Items moved into an ingredient Kitchen had, by one of its names, exactly. */
  matched: number;
  /** Ingredients made for items none had. */
  created: number;
  /** Of those, made for an item only near another ingredient's name ("onion" by "onions"). */
  near: number;
  /**
   * Items not moved: a name two ingredients claim, or one whose id an
   * ingredient that does not name it holds. They stay in the note.
   */
  left: number;
  /**
   * Of those left, items whose name, amount or section is longer than
   * an ingredient holds (2026-12-06, review of #398): left in the note,
   * never a write that would fail the whole move.
   */
  long: number;
  /** Lines that are not items, by kind; they stay in the note. */
  notItems: { headings: number; checkboxes: number; other: number };
  /**
   * Other notes of kind pantry, besides the one at id `pantry` (review
   * of #398): only that one is moved, as it is the only one any reader
   * ever read; these stay as they are, and are counted here.
   */
  otherNotes: number;
}

export const noPantry = (): PantryMoveCounts => ({
  items: 0,
  matched: 0,
  created: 0,
  near: 0,
  left: 0,
  long: 0,
  notItems: { headings: 0, checkboxes: 0, other: 0 },
  otherNotes: 0,
});

/**
 * The pantry's move (design 7.3): each item line becomes its
 * ingredient's `stock`, `always` where the line says so and `have`
 * otherwise; its `amount` from after its colon; its `section` from its
 * heading (Other, the pantry's catch-all, is none), set only on an
 * ingredient that has none. An item goes into the ingredient that has
 * its name, as first or other name, exactly; a name two ingredients
 * claim is left in the note and counted, never put into either; a name
 * only near another's ("probably") makes an ingredient of its own,
 * never merged into the near one, unless its derived id is held, when
 * it is left too. Two lines for one ingredient make one write: always
 * wins, the first amount is kept. An ingredient already `always` stays
 * so. `nameOf` reads an item as an ingredient's name (a link's brackets
 * off); `idOf` derives the id a name makes (`ingredientId` with the key).
 */
export function planPantryMove(
  body: string,
  existing: readonly StockIngredient[],
  idOf: (name: string) => string,
  nameOf: (item: string) => string = (item) => item,
): { writes: StockWrite[]; counts: PantryMoveCounts } {
  const read = pantryLines(body);
  const counts = noPantry();
  counts.notItems = { headings: read.headings, checkboxes: read.checkboxes, other: read.other };
  const known: StockIngredient[] = existing.map((i) => ({ ...i, names: [...i.names] }));
  const had = new Set(known.map((i) => i.id));
  let index = namesIndex(known);
  const writes = new Map<string, StockWrite>();
  for (const p of read.items) {
    const name = nameOf(p.item).replace(/\s+/g, ' ').trim();
    if (!name || !matchKey(name)) {
      counts.notItems.other++;
      continue;
    }
    counts.items++;
    const heading = nameOf(p.section).replace(/\s+/g, ' ').trim();
    // Longer than an ingredient holds: left, counted (review of #398).
    if (
      name.length > INGREDIENT_NAME_MAX ||
      (p.amount ?? '').trim().length > INGREDIENT_AMOUNT_MAX ||
      heading.length > INGREDIENT_SECTION_MAX
    ) {
      counts.left++;
      counts.long++;
      continue;
    }
    const section = heading && !/^other$/i.test(heading) ? heading : undefined;
    const r = resolveItem(name, index);
    let id: string | undefined;
    if (r.how === 'exact' || r.how === 'other name') {
      id = r.ingredient!;
      if (had.has(id) && !writes.has(id)) counts.matched++;
    } else if (r.how === 'probably' && index.clashes.has(r.key)) {
      counts.left++;
      continue;
    } else {
      const made = idOf(name);
      if (index.canonical.has(made) || known.some((i) => i.id === made)) {
        counts.left++;
        continue;
      }
      id = made;
      known.push({ id, names: [name], ...(section ? { section } : {}) });
      index = namesIndex(known);
      counts.created++;
      if (r.how === 'probably') counts.near++;
      writes.set(id, { id, create: { names: [name], ...(section ? { section } : {}) } });
    }
    const ing = known.find((i) => i.id === id)!;
    const w = writes.get(id) ?? { id };
    const always = p.always || ing.stock === 'always' || w.stock === 'always';
    const stock: Stock = always ? 'always' : 'have';
    const amount = always ? undefined : (w.amount ?? p.amount ?? undefined);
    writes.set(id, {
      ...w,
      stock,
      ...(amount ? { amount } : {}),
      ...(!w.create && section && !ing.section && !w.section ? { section } : {}),
    });
    if (always) {
      const w2 = writes.get(id)!;
      delete w2.amount;
      // An amount the ingredient had is taken off: always has none.
      if (ing.amount !== undefined) w2.amount = null;
    }
  }
  return { writes: [...writes.values()], counts };
}
