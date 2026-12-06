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
// Eric to pin. Ingredients made for one recipe are known to the next,
// so "salt" in forty recipes makes one.
import {
  type IngredientNames,
  type NamesIndex,
  type RecipePins,
  isPinned,
  namesIndex,
  resolveItem,
} from './ingredients';
import { ingredients as recipeLines } from './recipes';

/** How a run's recipe lines resolved, by how; never a name. */
export interface MigrationItemCounts {
  /** By the ingredient's first name. */
  exact: number;
  /** By another of its names. */
  otherName: number;
  /** Only probably: left for Eric to pin. */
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

/** An ingredient the migration makes: its derived id, its one name, its section if known. */
export interface MigrationNewIngredient {
  id: string;
  name: string;
  section?: string;
}

/** What the migration does to one recipe. */
export interface RecipeMigration {
  /** Each item key (`recipeItemKey`) to tie, to its ingredient's id; pins never among them. */
  ties: Record<string, string>;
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

/**
 * The migration's view of Kitchen's ingredients across one run: those
 * stored, then those it makes, recipe by recipe (`accept`), so the next
 * recipe matches them. `sections` is Kitchen's learned
 * `kitchen.config.sections`, by item key; `nameOf` reads an item as the
 * name an ingredient takes (the app's and the functions' plain text of
 * it, a link's brackets off).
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
    this.known = existing.map((i) => ({ id: i.id, names: [...i.names] }));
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
    for (const line of recipeLines(body)) {
      const k = this.keys.lineKey(line.text);
      if (isPinned(meta, k) && meta?.items?.[k]) {
        counts.pinned++;
        continue;
      }
      // Ties are made again from the names, never read: a forced run
      // ties anew, and a stale tie is never carried forward.
      const r = resolveItem(line.text, this.index);
      if (!r.key) continue;
      if (r.how === 'exact' || r.how === 'other name') {
        counts[r.how === 'exact' ? 'exact' : 'otherName']++;
        ties[k] = r.ingredient!;
        continue;
      }
      if (r.how === 'probably') {
        counts.probably++;
        continue;
      }
      counts.none++;
      const name = this.nameOf(r.item || line.item)
        .replace(/\s+/g, ' ')
        .trim();
      if (!name) continue;
      const id = this.keys.ingredientId(name);
      const section = this.sections[r.key]?.trim();
      if (!creates.has(id)) creates.set(id, { id, name, ...(section ? { section } : {}) });
      ties[k] = id;
    }
    return { ties, creates: [...creates.values()], counts };
  }

  /** Takes `plan`'s new ingredients into the run, for the recipes after it. */
  accept(plan: RecipeMigration): void {
    if (!plan.creates.length) return;
    for (const c of plan.creates) {
      if (!this.known.some((i) => i.id === c.id)) this.known.push({ id: c.id, names: [c.name] });
    }
    this.index = namesIndex(this.known);
  }
}
