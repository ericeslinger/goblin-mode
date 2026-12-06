// Recipe suggestions (#132, epic #125): recipes not made lately, ranked
// by how much of what each needs is on hand (#131). Read from the
// recipes' text, the meal plans' made history (#129) and the pantry,
// nothing stored.
import { normalizeName } from './concepts';
import type { ItemKey } from './ingredients';
import { matchKey } from './match';
import { addDays } from './mealplan';
import { ingredients } from './recipes';

/**
 * When a recipe was made, dates oldest first, or none (review of #400,
 * 2026-12-06): by its note's id once the plan is on the weeks, whose
 * dishes are recipes by id (`madeByIdOf`), so two recipes of one title,
 * or one renamed, keep their own; by its title before, as the plan
 * notes name dishes (`madeByTitleOf`).
 */
export type MadeOf = (recipe: { id: string; title: string }) => readonly string[] | undefined;

/** Made history keyed by normalized title (the plan notes' `madeHistory`). */
export const madeByTitleOf =
  (made: ReadonlyMap<string, readonly string[]>): MadeOf =>
  (r) =>
    made.get(normalizeName(r.title));

/** Made history keyed by recipe id (the weeks' `weekMadeHistory`). */
export const madeByIdOf =
  (made: ReadonlyMap<string, readonly string[]>): MadeOf =>
  (r) =>
    made.get(r.id);

/** Made within this many days: not suggested again yet. */
export const RECENT_DAYS = 7;

export interface Suggestion {
  id: string;
  title: string;
  /** Its ingredients on hand, and all of them. */
  onHand: number;
  total: number;
  /** What would need buying, as the recipe names it. */
  missing: string[];
  /** When it was last made, YYYY-MM-DD, if ever. */
  lastMade?: string;
}

/**
 * The recipes to suggest for `today`: not made in the last week, most
 * of what they need on hand first, then the longest since made (never
 * made first), then by name. A recipe with no ingredients written yet
 * is not suggested, having nothing to go on.
 */
export function suggestRecipes(
  recipes: readonly { id: string; title: string; body: string }[],
  /** By title when a map (the plan notes'), else as `MadeOf` says. */
  made: ReadonlyMap<string, readonly string[]> | MadeOf,
  have: ReadonlySet<string>,
  today: string,
  limit = 5,
  /** How lines key (#392 stage 2b): as `have` was keyed. */
  key: ItemKey = matchKey,
): Suggestion[] {
  const recent = addDays(today, -RECENT_DAYS);
  const madeOf = typeof made === 'function' ? made : madeByTitleOf(made);
  const out: (Suggestion & { share: number })[] = [];
  for (const r of recipes) {
    const items = ingredients(r.body);
    if (!items.length) continue;
    const dates = madeOf(r) ?? [];
    const lastMade = dates[dates.length - 1];
    if (lastMade && lastMade > recent) continue;
    const missing = items.filter((i) => !have.has(key(i.text)));
    const onHand = items.length - missing.length;
    out.push({
      id: r.id,
      title: r.title,
      onHand,
      total: items.length,
      missing: missing.map((i) => i.item || i.text),
      ...(lastMade ? { lastMade } : {}),
      share: onHand / items.length,
    });
  }
  out.sort(
    (a, b) =>
      b.share - a.share ||
      (a.lastMade ?? '').localeCompare(b.lastMade ?? '') ||
      a.title.localeCompare(b.title),
  );
  return out.slice(0, limit).map(({ share: _, ...s }) => s);
}
