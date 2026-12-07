// Kitchen's ingredients and a recipe's meta (#392 stage 2b, Eric,
// 2026-12-05; DESIGN.md, Kitchen, Ingredients). An ingredient is a
// record of its own, `users/{uid}/ingredients/{id}`: its names (the
// first shown), its store section and how it is bought (section 11 of
// the design, Eric, 2026-12-05: sold by the dozen or the quart, bought
// as another ingredient, never bought, always on hand). A recipe stays
// text; its meta (`Note.meta.recipe`) records which ingredient an item
// is where Eric pinned one. Both are declared in the records registry
// (records/registry.ts), which gives them their rules, rules tests,
// census line, app store and tools seam.
//
// Truth for names, sections and buying moves here; the pantry, the plan
// and the list are still notes and read through `itemKeyer`, which
// matches as `matchKey` always has when no ingredient knows a line.
import { z } from 'zod';
import { normalizeName } from './concepts';
import { matchItem, matchKey } from './match';
import { AgentName, Author, Timestamp } from './model';
import { unitOf } from './recipes';
import { type RecordData, RecordMapKey, sealedText } from './records/def';
import { type DataKey, keyedDigest, toBase64Url } from './sealed';

/** The longest name, section and amount Eric or an assistant may give, in characters. */
export const INGREDIENT_NAME_MAX = 100;
export const INGREDIENT_SECTION_MAX = 100;
export const INGREDIENT_AMOUNT_MAX = 200;
/** The longest word an ingredient is sold by ("dozen", "quart"). */
export const INGREDIENT_SOLD_WORD_MAX = 40;
/** At most this many names, the first shown. */
export const INGREDIENT_NAMES_MAX = 20;
/**
 * The longest a sealed value of those may be as stored: a sealed value
 * is longer than its text (nonce, tag, base64url), and 100 characters
 * of any script stay well under it.
 */
export const INGREDIENT_TEXT_STORED_MAX = 1000;
/** An ingredient's id: `i-` and 22 base64url characters of a keyed digest. */
export const INGREDIENT_ID_BODY = 'i-[A-Za-z0-9_-]{22}';
export const INGREDIENT_ID = new RegExp(`^${INGREDIENT_ID_BODY}$`);
/** At most this many items a recipe's meta records (a recipe rarely has 40). */
export const RECIPE_ITEMS_MAX = 200;
/** The most merged-away ids one ingredient answers for (`was`). */
export const INGREDIENT_WAS_MAX = 100;

/** Whether `u` is one of the recipe parser's units, as it names them ('cup', 'tbsp'). */
export const isUnit = (u: string) => unitOf(u) === u;

/** On hand: always (never shopped for, never used up), have, out (stage 3 uses the last two). */
export const Stock = z.enum(['always', 'have', 'out']);
export type Stock = z.infer<typeof Stock>;

/**
 * How it is sold (design section 11.1, Eric, 2026-12-05). `word` is what
 * the list will say ("dozen", "quart", "bunch"), sealed; `size` and
 * `unit` say how much of the recipe's measure one holds (12 and no unit
 * for a dozen eggs; 4 and 'cup' for a quart of buttermilk). No `sold`:
 * bought by the count, in the recipe's own unit.
 */
export const IngredientSold = z.object({
  word: sealedText(INGREDIENT_TEXT_STORED_MAX).optional(),
  size: z.number().positive().max(100_000).optional(),
  unit: z.string().max(20).refine(isUnit, 'one of the parser units').optional(),
});

/**
 * Bought as another ingredient (lemon juice as lemons): that one's id,
 * and how much of this one one of those gives (3, 'tbsp'), when known.
 */
export const IngredientFrom = z.object({
  id: z.string().regex(INGREDIENT_ID),
  per: z.number().positive().max(100_000).optional(),
  unit: z.string().max(20).refine(isUnit, 'one of the parser units').optional(),
});

/**
 * An ingredient as stored (`Ingredient` in the registry and the rules;
 * named so beside the parser's `Ingredient`, one line read), at `users/{uid}/ingredients/{id}` (design
 * 5.1 and 11.1). Its text (names, section, amount, the word it is sold
 * by) is sealed; numbers, units, ids and flags are plain.
 */
export const IngredientRecord = z.object({
  v: z.literal(1),
  /** Its names, the first shown ("Also called" are the rest); each sealed. */
  names: z.array(sealedText(INGREDIENT_TEXT_STORED_MAX)).min(1).max(INGREDIENT_NAMES_MAX),
  /** The store section, as Eric names it ("Produce"); sealed. */
  section: sealedText(INGREDIENT_TEXT_STORED_MAX).optional(),
  /** On hand. Stage 2b sets only `always`; `have` and `out` come with the pantry (stage 3). */
  stock: Stock.optional(),
  /** What is left, in his words ("half a bag"); sealed. Stage 3. */
  amount: sealedText(INGREDIENT_TEXT_STORED_MAX).optional(),
  /**
   * Put on every week's list: the list note's ★ staple, which the
   * list's move sets (#392 stage 4a; settable by Eric and
   * update_ingredient since the review of #399, 2026-12-06).
   */
  weekly: z.boolean().optional(),
  /** Never bought (water): never on a list, never in On hand. */
  never: z.boolean().optional(),
  sold: IngredientSold.optional(),
  from: IngredientFrom.optional(),
  /**
   * The ingredients merged into this one (2026-12-06, #392, review of
   * #397): a recipe's pin or tie to one of them is read as this one, so
   * a merge keeps every recipe's choice without touching the recipes.
   */
  was: z.array(z.string().regex(INGREDIENT_ID)).max(INGREDIENT_WAS_MAX).optional(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
  updatedBy: Author,
  agent: AgentName.optional(),
});

/** An ingredient as read: its text opened. */
export type IngredientValue = z.infer<typeof IngredientRecord>;

/** The longest id of the migration run that tied a recipe's items. */
export const RECIPE_RUN_MAX = 64;

/**
 * A recipe's meta, `Note.meta.recipe` (design 5.2): which ingredient an
 * item of the recipe is, keyed by `recipeItemKey` (a keyed digest of the
 * item's key as parsed, so an amount edited keeps it and no name is in
 * the clear), valued by an ingredient id. Plain: digests and ids only.
 *
 * An entry of `items` is a pin when its key is in `pins` (Eric chose it,
 * or an assistant he asked), else a tie the migration made from a sure
 * match. `pins` is a map (2026-12-05, #392 stage 2c, carried from the
 * review of #396), so two devices pinning offline merge key by key and
 * the migration can tell a pin from its own tie, never overwriting one.
 * `pinned`, the list #396 wrote, is read as pins and never written
 * again. `items` stays required, as #396 has it, so a build of #396
 * reads every meta this one writes: a recipe with nothing to tie (no
 * ingredient lines) is marked done with `items` empty, which only the
 * migration writes, inside the transaction that read the note
 * (2026-12-06, review of #397; it was optional for a day). `migrated`
 * is the run that tied its items (`migrateKitchen`): a recipe that has
 * it is done, and a run skips it unless forced. A tie is trusted only
 * while the names still say it (`resolveItem`).
 */
export const RecipeMeta = z.object({
  v: z.literal(1),
  items: z.record(RecordMapKey, z.string().regex(INGREDIENT_ID)),
  pins: z.record(RecordMapKey, z.literal(true)).optional(),
  /** #396's list of pinned keys: read as pins, never written. */
  pinned: z.array(RecordMapKey).max(RECIPE_ITEMS_MAX).optional(),
  migrated: z
    .string()
    .min(1)
    .max(RECIPE_RUN_MAX)
    .regex(/^[A-Za-z0-9_-]+$/)
    .optional(),
});
export type RecipeMetaValue = z.infer<typeof RecipeMeta>;

/** A move run's id, as `migrated` holds it. */
const RunId = z
  .string()
  .min(1)
  .max(RECIPE_RUN_MAX)
  .regex(/^[A-Za-z0-9_-]+$/);

/** The id of the mark the pantry's move writes (`kitchenMoves/pantry`). */
export const PANTRY_MOVED = 'pantry';

/**
 * The mark a part of Kitchen's move writes when it has moved a
 * gardener's notes to records (2026-12-06, #392 stage 3), at
 * `users/{uid}/kitchenMoves/{part}`: `pantry` once the pantry's items
 * are ingredients' `stock`. It is how the rules, the app and the tools
 * know which is the truth: with it, On hand is stock and a new
 * `kind: 'pantry'` note is refused (the fence); without it, the pantry
 * note, exactly as before. Written by the move alone, in the same
 * transaction as the stock and the note's archiving.
 */
export const KitchenMove = z.object({
  v: z.literal(1),
  /** The run that moved it, as its activity entry and the note's meta carry it. */
  run: RunId,
  movedAt: Timestamp,
  updatedAt: Timestamp,
});
export type KitchenMoveValue = z.infer<typeof KitchenMove>;

/**
 * The pantry note's meta once moved (`Note.meta.pantry`, 2026-12-06,
 * #392 stage 3): the run that moved its items, so the note itself says
 * so beside the mark. Its text is never touched.
 */
export const PantryMeta = z.object({
  v: z.literal(1),
  migrated: RunId,
});
export type PantryMetaValue = z.infer<typeof PantryMeta>;

/** 22 base64url characters of a keyed digest of `parts`. */
function digestId(key: DataKey, parts: readonly string[]): string {
  return toBase64Url(keyedDigest(key, parts)).slice(0, 22);
}

/**
 * The id of the ingredient a name makes (design 5.1): fixed for life,
 * derived on the device from the gardener's key and the name, so two
 * devices making "salt" offline write one document, and no id says a
 * name. A later first name does not move it.
 */
export function ingredientId(key: DataKey, name: string): string {
  return `i-${digestId(key, ['ingredient', normalizeName(name)])}`;
}

/**
 * The key a recipe's meta records an item under (design 5.2): a keyed
 * digest of the line's `matchKey`, so "2 onions" and "3 onions" are the
 * one item and nothing about it is in the clear.
 */
export function recipeItemKey(key: DataKey, text: string): string {
  return digestId(key, ['recipe-item', matchKey(text)]);
}

/** One ingredient as the names index takes it: its id and names, opened. */
export interface IngredientNames {
  id: string;
  names: readonly string[];
  /** The ingredients merged into it, whose ids it answers for. */
  was?: readonly string[];
}

/** Every ingredient's names, by key (the matcher's), for resolving lines. */
export interface NamesIndex {
  /** Each name's key to the ingredient that has it: the lower id when two do. */
  readonly byKey: ReadonlyMap<string, string>;
  /** Each ingredient's first name's key: what a line it is matches as. */
  readonly canonical: ReadonlyMap<string, string>;
  /** Names two ingredients claim, by key, with the ids (an offline race, or a name added twice). */
  readonly clashes: ReadonlyMap<string, readonly string[]>;
  /** Each merged-away id to the ingredient that answers for it now (`was`). */
  readonly merged: ReadonlyMap<string, string>;
}

/** The names index over `list` (design 5.1). */
export function namesIndex(list: readonly IngredientNames[]): NamesIndex {
  const byKey = new Map<string, string>();
  const canonical = new Map<string, string>();
  const clashes = new Map<string, string[]>();
  const merged = new Map<string, string>();
  // The lower id first, so it keeps a name two claim (design 5.1).
  for (const ing of [...list].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    const keys = ing.names.map((n) => matchKey(n)).filter(Boolean);
    if (!keys.length) continue;
    canonical.set(ing.id, keys[0]);
    for (const w of ing.was ?? []) if (!merged.has(w)) merged.set(w, ing.id);
    for (const k of new Set(keys)) {
      const had = byKey.get(k);
      if (had === undefined) byKey.set(k, ing.id);
      else if (had !== ing.id) clashes.set(k, [...(clashes.get(k) ?? [had]), ing.id]);
    }
  }
  // An id still held answers for itself, whatever a `was` says.
  for (const id of canonical.keys()) merged.delete(id);
  return { byKey, canonical, clashes, merged };
}

/** The ingredient `id` is now: itself while held, the one it was merged into, else none. */
export function heldIngredient(index: NamesIndex, id: string): string | undefined {
  if (index.canonical.has(id)) return id;
  const into = index.merged.get(id);
  return into !== undefined && index.canonical.has(into) ? into : undefined;
}

/** An index with no ingredients: every line keys as `matchKey` says. */
export const NO_NAMES: NamesIndex = namesIndex([]);

/**
 * How a line came to its ingredient: pinned by Eric, tied by the
 * migration (a sure match it recorded, #392 stage 2c), by the
 * ingredient's first name, by another of its names, or probably.
 */
export type MatchHow = 'pinned' | 'tied' | 'exact' | 'other name' | 'probably';

/** A line resolved: its key, and the ingredient it is, if any, and how. */
export interface Resolution {
  /** `matchKey` of the line. */
  key: string;
  /** The item as written, for naming a new ingredient. */
  item: string;
  ingredient?: string;
  how?: MatchHow;
}

/**
 * Words before a food that make it probably the same food, not surely
 * (design 5.4, #391's modifier rule): "fresh basil" is probably basil.
 * A match through one is "probably": shown on the recipe for Eric to
 * pin, never used to leave a line off the list or to use something up.
 */
const MODIFIERS = new Set([
  'fresh',
  'large',
  'small',
  'medium',
  'ripe',
  'whole',
  'organic',
  'chopped',
  'diced',
  'minced',
  'sliced',
  'grated',
  'dried',
  'ground',
]);

/** Keys near `key`: a parenthetical off, a plural folded, a modifier off. Never `key`. */
export function nearKeys(key: string): string[] {
  const out = new Set<string>();
  const plurals = (k: string) => {
    const forms = [k];
    if (/ies$/.test(k)) forms.push(k.replace(/ies$/, 'y'));
    if (/(?:ch|sh|s|x|z|o)es$/.test(k)) forms.push(k.replace(/es$/, ''));
    if (/s$/.test(k) && !/ss$/.test(k)) forms.push(k.replace(/s$/, ''));
    if (!/s$/.test(k)) forms.push(`${k}s`);
    return forms;
  };
  const bare = key
    .replace(/\s*\([^()]*\)\s*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const words = bare.split(' ');
  const stems = [bare];
  if (words.length > 1 && MODIFIERS.has(words[0])) stems.push(words.slice(1).join(' '));
  for (const s of stems) for (const f of plurals(s)) if (f && f !== key) out.add(f);
  return [...out];
}

/** A recipe's pins and ties as the resolver reads them. */
export interface RecipePins {
  items?: Readonly<Record<string, string>>;
  pins?: Readonly<Record<string, true>>;
  /** #396's list of pinned keys, read as pins. */
  pinned?: readonly string[];
}

/** Whether `key` of a recipe's meta is a pin (Eric's choice), not a tie. */
export function isPinned(meta: RecipePins | undefined, key: string): boolean {
  return meta?.pins?.[key] === true || !!meta?.pinned?.includes(key);
}

/** A `[[link]]` or `[[name|label]]`, read as the app shows it: its label, else its name. */
const LINK = /\[\[([^\]|]*)(?:\|([^\]]*))?\]\]/g;

/**
 * A name or line with its links read as the app shows them (review of
 * #400, 2026-12-06): `[[Basil]]` is Basil, `[[Basil|Thai basil]]` Thai
 * basil, as `plainText` reads them. Unchanged when it holds no link.
 */
export function unlinkedName(text: string): string {
  if (!text.includes('[[')) return text;
  return text.replace(LINK, (_, name: string, label?: string) => (label ?? name).trim());
}

/**
 * The key a line is looked up by in the names index (review of #400,
 * 2026-12-06): its own key when some name has it (a bracketed second
 * name the migration made before this, "[[Basil]]", is read as it was,
 * so its ties stay trusted), else, when it holds a link, the key of the
 * link read as words, so `2 [[Basil]]` is Basil's line without a
 * bracketed name. A line's own key (`matchKey`, and the recipe meta's
 * `recipeItemKey` made from it) never changes, so no stored tie or pin
 * is lost.
 */
function indexKey(index: NamesIndex, key: string): string {
  if (index.byKey.has(key) || index.clashes.has(key) || !key.includes('[[')) return key;
  const plain = normalizeName(unlinkedName(key));
  return index.byKey.has(plain) || index.clashes.has(plain) ? plain : key;
}

/**
 * An ingredient's other names as Also called shows them (review of
 * #400, 2026-12-06): each with its links read as words, so no brackets
 * show; one that then reads as a name before it (the migration's
 * "[[Basil]]" beside Basil) is left out, as it says nothing more.
 * `name` is the name as stored, for Remove.
 */
export function alsoCalled(names: readonly string[]): { name: string; shown: string }[] {
  const seen = new Set<string>();
  const out: { name: string; shown: string }[] = [];
  for (const [i, name] of names.entries()) {
    const shown = unlinkedName(name).replace(/\s+/g, ' ').trim();
    const key = matchKey(shown);
    if (i > 0 && shown && !seen.has(key)) out.push({ name, shown });
    seen.add(key);
  }
  return out;
}

/**
 * Which ingredient line `text` is (design 5.4 step 2): the recipe's
 * meta first (`items`, under `pinKey`, the line's `recipeItemKey`), then
 * the names index through the matcher (its first name, exact; another
 * of its names; probably, through a near key), else none.
 *
 * A pin (Eric's choice) stands while its ingredient is held, or the
 * one it was merged into. A tie (the migration's) is trusted only while
 * the names still say it: the line's key names that same ingredient and
 * no other (2026-12-06, review of #397); otherwise the line resolves by
 * name as if it had none, so a name removed or claimed twice shows the
 * line to check again. A name two ingredients claim is only "probably"
 * the lower id's, never sure, so it is shown to be pinned.
 */
export function resolveItem(
  text: string,
  index: NamesIndex,
  pins?: RecipePins,
  pinKey?: string,
): Resolution {
  const key = matchKey(text);
  const item = matchItem(text);
  const look = indexKey(index, key);
  const id = index.byKey.get(look);
  const clash = index.clashes.has(look);
  const stored = pins && pinKey !== undefined ? pins.items?.[pinKey] : undefined;
  const held = stored === undefined ? undefined : heldIngredient(index, stored);
  if (held !== undefined) {
    if (isPinned(pins, pinKey!)) return { key, item, ingredient: held, how: 'pinned' };
    if (id === held && !clash) return { key, item, ingredient: held, how: 'tied' };
  }
  if (id !== undefined && clash) return { key, item, ingredient: id, how: 'probably' };
  if (id !== undefined) {
    return {
      key,
      item,
      ingredient: id,
      how: index.canonical.get(id) === look ? 'exact' : 'other name',
    };
  }
  for (const near of nearKeys(look)) {
    const probable = index.byKey.get(near);
    if (probable !== undefined) return { key, item, ingredient: probable, how: 'probably' };
  }
  return { key, item };
}

/** What a line is for, as a key every reader matches by (`matchKey` until an ingredient knows it). */
export type ItemKey = (text: string) => string;

/**
 * The key today's Kitchen matches by (the list's feed and dedupe, on
 * hand, use-up, Done shopping, suggestions), with the names index: a
 * line an ingredient knows by any of its names keys as that
 * ingredient's first name, so "EVOO" on a recipe meets "olive oil" on
 * hand. A line no ingredient knows keys as `matchKey` says, as before
 * ingredients (so nothing changes until one is made). A "probably"
 * match never changes a key.
 */
export function itemKeyer(index: NamesIndex): ItemKey {
  if (!index.byKey.size) return matchKey;
  return (text) => {
    const key = matchKey(text);
    const look = indexKey(index, key);
    // A name two ingredients claim is itself, never either of them
    // (2026-12-06, #392 stage 3, carried from the review of #397): read
    // as one, a line for the other would be left off the list as on
    // hand, and an extra line is the cheaper mistake.
    if (index.clashes.has(look)) return key;
    const id = index.byKey.get(look);
    if (id === undefined) return key;
    const canonical = index.canonical.get(id) ?? key;
    // An ingredient whose first name is claimed twice: its every name
    // keys as itself, so none meets the claimed name's lines.
    return index.clashes.has(canonical) ? key : canonical;
  };
}

/**
 * The keys an ingredient's lines key as (`itemKeyer`), but for a name
 * two ingredients claim, which keys as itself and is neither's: what
 * on hand, never bought and use-up match by, so a claimed name never
 * leaves a line off the list (2026-12-06, #392 stage 3).
 */
export function ingredientKeys(index: NamesIndex, ing: IngredientNames): string[] {
  const keyer = itemKeyer(index);
  const out = new Set<string>();
  for (const n of ing.names) {
    const k = matchKey(n);
    if (!k || index.clashes.has(k) || index.byKey.get(k) !== ing.id) continue;
    out.add(keyer(n));
  }
  return [...out];
}

/**
 * Where each ingredient with a section is filed, by its key as
 * `itemKeyer` gives it: what the list's feed reads before what Kitchen
 * learned from the list (`kitchen.config.sections`, now the fallback).
 */
export function ingredientSections(
  index: NamesIndex,
  list: readonly { id: string; section?: string }[],
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const ing of list) {
    const key = index.canonical.get(ing.id);
    // A first name two claim files as neither's (`itemKeyer`).
    if (key && !index.clashes.has(key) && ing.section?.trim()) out[key] = ing.section.trim();
  }
  return out;
}

/** Names as an ingredient keeps them: trimmed, none empty, one per key, the first kept first. */
export function cleanNames(names: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of names) {
    const name = raw.replace(/\s+/g, ' ').trim();
    const key = matchKey(name);
    if (!name || !key || seen.has(key)) continue;
    seen.add(key);
    out.push(name);
  }
  return out;
}

/** How it is sold, as a change gives it; null takes it off. */
export interface SoldChange {
  word?: string;
  size?: number;
  unit?: string;
}

/** What a change to an ingredient sets; null takes a field off, absent leaves it. */
export interface IngredientChange {
  names?: readonly string[];
  section?: string | null;
  sold?: SoldChange | null;
  /** Bought as another ingredient: its id, and how much of this one one gives. */
  from?: { id: string; per?: number; unit?: string } | null;
  never?: boolean;
  always?: boolean;
  /** On every week's list (2026-12-06, #392, review of #399). */
  weekly?: boolean;
}

/**
 * The merge a change to an ingredient makes, the same for the app's
 * Ingredients screen and the update_ingredient tool: the fields to set
 * and the dotted paths to take off, or why it is refused. How it is sold
 * and what it is bought as are written field by field, a field not given
 * taken off, so the merge leaves nothing of the old one behind.
 */
export function ingredientWrite(
  change: IngredientChange,
): { set: RecordData; remove: string[] } | { refused: string } {
  const set: RecordData = {};
  const remove: string[] = [];
  if (change.names !== undefined) {
    const names = cleanNames(change.names);
    if (!names.length) return { refused: 'An ingredient keeps at least one name.' };
    if (names.length > INGREDIENT_NAMES_MAX) {
      return { refused: `An ingredient has at most ${INGREDIENT_NAMES_MAX} names.` };
    }
    if (names.some((n) => n.length > INGREDIENT_NAME_MAX)) {
      return { refused: `A name is at most ${INGREDIENT_NAME_MAX} characters.` };
    }
    set['names'] = names;
  }
  if (change.section !== undefined) {
    const section = change.section?.replace(/\s+/g, ' ').trim();
    if (section && section.length > INGREDIENT_SECTION_MAX) {
      return { refused: `A section is at most ${INGREDIENT_SECTION_MAX} characters.` };
    }
    if (section) set['section'] = section;
    else remove.push('section');
  }
  if (change.sold !== undefined) {
    const word = change.sold?.word?.replace(/\s+/g, ' ').trim();
    const size = change.sold?.size;
    const unit = change.sold?.unit?.trim();
    if (word && word.length > INGREDIENT_SOLD_WORD_MAX) {
      return { refused: `What it is sold by is at most ${INGREDIENT_SOLD_WORD_MAX} characters.` };
    }
    if (size !== undefined && !(Number.isFinite(size) && size > 0 && size <= 100_000)) {
      return { refused: 'How much one holds is a number above 0.' };
    }
    if (unit && !isUnit(unit)) return { refused: `${unit} is not a unit Kitchen knows.` };
    if (!word && size === undefined && !unit) remove.push('sold');
    else {
      set['sold'] = {
        ...(word ? { word } : {}),
        ...(size !== undefined ? { size } : {}),
        ...(unit ? { unit } : {}),
      };
      if (!word) remove.push('sold.word');
      if (size === undefined) remove.push('sold.size');
      if (!unit) remove.push('sold.unit');
    }
  }
  if (change.from !== undefined) {
    if (change.from === null) remove.push('from');
    else {
      const { id, per, unit } = change.from;
      if (!INGREDIENT_ID.test(id)) return { refused: 'That is not an ingredient here.' };
      if (per !== undefined && !(Number.isFinite(per) && per > 0 && per <= 100_000)) {
        return { refused: 'How much one gives is a number above 0.' };
      }
      if (unit && !isUnit(unit)) return { refused: `${unit} is not a unit Kitchen knows.` };
      set['from'] = { id, ...(per !== undefined ? { per } : {}), ...(unit ? { unit } : {}) };
      if (per === undefined) remove.push('from.per');
      if (!unit) remove.push('from.unit');
    }
  }
  if (change.never !== undefined) {
    if (change.never) set['never'] = true;
    else remove.push('never');
  }
  if (change.always !== undefined) {
    if (change.always) set['stock'] = 'always';
    else remove.push('stock');
  }
  if (change.weekly !== undefined) {
    if (change.weekly) set['weekly'] = true;
    else remove.push('weekly');
  }
  return { set, remove };
}

/** An ingredient as a merge reads it: its id and the facts a merge carries. */
export type MergeSide = { id: string } & Pick<
  IngredientValue,
  'names' | 'was' | 'section' | 'sold' | 'from' | 'never' | 'stock' | 'amount' | 'weekly'
>;

/** What merging one ingredient into another writes, stamps aside. */
export interface IngredientMerge {
  /** The fields to merge into the one kept. */
  set: RecordData;
  /** The dotted paths to take off the one kept. */
  remove: string[];
  /** Each other ingredient bought as the one removed, bought as the one kept instead. */
  repoint: { id: string; from: NonNullable<IngredientValue['from']> }[];
}

/**
 * Merging ingredient `gone` into `keep` (2026-12-07; DESIGN.md, Merging
 * two ingredients), the same for the app's Merge and the
 * merge_ingredients tool, so the two cannot drift: `keep` takes every
 * name of both, its own first; answers for `gone` and every id `gone`
 * answered for (`was`); takes each fact it lacks from `gone`, neither
 * left bought as the other; and each ingredient in `all` bought as
 * `gone` is bought as `keep`. The caller removes `gone` in the same
 * write, stamps both, and checks first that both are there. Gives why
 * not, in words for Eric, when it cannot be done.
 */
export function ingredientMerge(
  keep: MergeSide,
  gone: MergeSide,
  all: readonly { id: string; from?: IngredientValue['from'] }[],
): IngredientMerge | { refused: string } {
  if (keep.id === gone.id) return { refused: 'An ingredient is not merged into itself.' };
  const names = cleanNames([...keep.names, ...gone.names]);
  if (names.length > INGREDIENT_NAMES_MAX) {
    return {
      refused: `Together they have more than ${INGREDIENT_NAMES_MAX} names; remove some first.`,
    };
  }
  const was = [...new Set([...(keep.was ?? []), gone.id, ...(gone.was ?? [])])].filter(
    (id) => id !== keep.id,
  );
  if (was.length > INGREDIENT_WAS_MAX) {
    return { refused: `${keep.names[0]} has had too many merged into it already.` };
  }
  const set: RecordData = { names, was };
  const remove: string[] = [];
  // Each fact `keep` lacks, from `gone`; neither bought as the other.
  const from =
    keep.from && keep.from.id !== gone.id
      ? keep.from
      : gone.from && gone.from.id !== keep.id
        ? gone.from
        : undefined;
  if (keep.section === undefined && gone.section !== undefined) set['section'] = gone.section;
  if (keep.sold === undefined && gone.sold !== undefined) set['sold'] = gone.sold;
  if (from && from !== keep.from) {
    set['from'] = from;
    // Merged as a map: what `keep` was bought as says no more than `gone`'s.
    if (keep.from && from.per === undefined) remove.push('from.per');
    if (keep.from && !from.unit) remove.push('from.unit');
  }
  if (!keep.never && gone.never) set['never'] = true;
  if (keep.stock === undefined && gone.stock !== undefined) set['stock'] = gone.stock;
  if (keep.amount === undefined && gone.amount !== undefined) set['amount'] = gone.amount;
  if (!keep.weekly && gone.weekly) set['weekly'] = true;
  if (keep.from && !from) remove.push('from');
  const repoint = all.flatMap((o) =>
    o.id === keep.id || o.id === gone.id || o.from?.id !== gone.id
      ? []
      : [{ id: o.id, from: { ...o.from, id: keep.id } }],
  );
  return { set, remove, repoint };
}
