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
  type IngredientNames,
  type NamesIndex,
  type RecipePins,
  isPinned,
  namesIndex,
  resolveItem,
} from './ingredients';
import { matchKey } from './match';
import { ingredients as recipeLines } from './recipes';

/** How a run's recipe lines resolved, by how; never a name. */
export interface MigrationItemCounts {
  /** By the ingredient's first name. */
  exact: number;
  /** By another of its names. */
  otherName: number;
  /** Only probably, or by a name two ingredients claim: left for Eric to pin. */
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
 * that keys differently (markup in it, "[[Basil]]"), so the names say
 * the tie made to it and every reader matches the line by them.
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
  /** Ids this run made, kept across a refresh that does not hold them yet. */
  private readonly made = new Set<string>();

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
   * 2026-12-06, review of #397): they replace what the run knew, but for
   * those it made that the read does not hold.
   */
  refresh(existing: readonly IngredientNames[]): void {
    const read = new Set(existing.map((i) => i.id));
    const mine = this.known.filter((i) => this.made.has(i.id) && !read.has(i.id));
    this.known.splice(0, this.known.length, ...existing.map(copy), ...mine);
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
      counts.none++;
      const name = this.nameOf(r.item || line.item)
        .replace(/\s+/g, ' ')
        .trim();
      if (!name) continue;
      const id = this.keys.ingredientId(name);
      if (!creates.has(id) && !local.some((i) => i.id === id)) {
        const section = this.sections[r.key]?.trim();
        const names = matchKey(name) === r.key ? [name] : [name, r.item];
        creates.set(id, { id, name, names, ...(section ? { section } : {}) });
        local.push({ id, names });
        index = namesIndex(local);
      }
      ties[k] = id;
    }
    // A pin stands, its line in the text or not; only ties go.
    const stale = Object.keys(meta?.items ?? {}).filter((k) => !isPinned(meta, k) && !(k in ties));
    return { ties, stale, creates: [...creates.values()], counts };
  }

  /** Takes `plan`'s new ingredients into the run, for the recipes after it. */
  accept(plan: RecipeMigration): void {
    if (!plan.creates.length) return;
    for (const c of plan.creates) {
      this.made.add(c.id);
      if (!this.known.some((i) => i.id === c.id)) this.known.push({ id: c.id, names: c.names });
    }
    this.index = namesIndex(this.known);
  }
}
