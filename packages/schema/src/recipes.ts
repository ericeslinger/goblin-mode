// Recipes (#127, Eric 2026-10-18; epic #125): a note of kind `recipe`
// whose sections hold its ingredients, method and notes. The text is the
// source of truth, written and edited like any note; these helpers read
// its structure, the way the shopping list reads its checkboxes.

/** A recipe's sections, in order. */
export const RECIPE_SECTIONS = ['Ingredients', 'Method', 'Notes'] as const;

/** The text a new recipe starts with: its sections, empty. */
export function recipeSkeleton(): string {
  return RECIPE_SECTIONS.map((s) => `## ${s}\n`).join('\n');
}

/** Units the parser knows, each spelling to the one it stands for. */
const UNITS: Record<string, string> = Object.fromEntries(
  (
    [
      ['cup', 'cup', 'cups', 'c'],
      ['tbsp', 'tbsp', 'tbsps', 'tablespoon', 'tablespoons', 'tbs', 'T'],
      ['tsp', 'tsp', 'tsps', 'teaspoon', 'teaspoons', 't'],
      ['g', 'g', 'gram', 'grams', 'gr'],
      ['kg', 'kg', 'kilogram', 'kilograms'],
      ['ml', 'ml', 'milliliter', 'milliliters', 'millilitre', 'millilitres'],
      ['l', 'l', 'liter', 'liters', 'litre', 'litres'],
      ['oz', 'oz', 'ounce', 'ounces'],
      ['lb', 'lb', 'lbs', 'pound', 'pounds'],
      ['clove', 'clove', 'cloves'],
      ['can', 'can', 'cans', 'tin', 'tins'],
      ['pinch', 'pinch', 'pinches'],
      ['handful', 'handful', 'handfuls'],
      ['bunch', 'bunch', 'bunches'],
      ['slice', 'slice', 'slices'],
      ['sprig', 'sprig', 'sprigs'],
      ['stick', 'stick', 'sticks'],
      ['piece', 'piece', 'pieces'],
    ] as const
  ).flatMap(([unit, ...spellings]) => spellings.map((s) => [s, unit])),
);

/** The units the parser knows, each by the one name it reads them as ('cup', 'tbsp'). */
export const UNIT_NAMES: readonly string[] = [...new Set(Object.values(UNITS))];

/**
 * The unit a word spells, any case ("Tbsp", "CUPS"), except the one
 * letters, where case is the difference: T is a tablespoon, t a teaspoon.
 * Exported since 2026-12-05 (#392): how an ingredient is sold names one.
 */
export function unitOf(word: string): string | undefined {
  if (Object.hasOwn(UNITS, word)) return UNITS[word];
  const lower = word.toLowerCase();
  return lower.length > 1 && Object.hasOwn(UNITS, lower) ? UNITS[lower] : undefined;
}

const FRACTIONS: Record<string, number> = {
  '¼': 0.25,
  '½': 0.5,
  '¾': 0.75,
  '⅓': 1 / 3,
  '⅔': 2 / 3,
  '⅛': 0.125,
};

/** One ingredient line, read. `text` is the line as written, after its bullet. */
export interface Ingredient {
  /** Which line of the body (0-based). */
  line: number;
  text: string;
  /** The amount as written ("1 1/2", "2-3"), if any. */
  quantity?: string;
  /** The amount as a number (a range's low end), if it reads as one. */
  amount?: number;
  unit?: string;
  /** What to buy: the words after the amount and unit, before a comma. */
  item: string;
  /** What follows the first comma ("finely chopped"). */
  note?: string;
  /** The `###` sub-heading it sits under ("For the sauce"). */
  group?: string;
}

// A written fraction's denominator (#391, 2026-12-05): halves to
// sixteenths, 32nds and 64ths, tenths and hundredths, so a date-like
// "10/19" or a "1/24" is not read as one.
const OVER = String.raw`\/(?:100|64|32|1[0-6]|[2-9])`;
/**
 * One written number: a whole or decimal ("2", "2,5", ".5"), a mixed
 * number ("1 1/2", "1-1/2", "1 ½", "1½"), a bare fraction ("1/2") or a
 * unicode one ("½").
 */
const NUMBER = String.raw`(?:\d+(?:[.,]\d+)?(?:(?:\s+|-)\d+${OVER}|\s*[¼½¾⅓⅔⅛])?|\.\d+|\d+${OVER}|[¼½¾⅓⅔⅛])`;
/**
 * An amount, one number or a range of two, that ends where the number
 * does: not run on into more digits ("10/19", "1/24"), nor into a size
 * or a name ("1/2-inch", "1 1/2-inch", "7-Up", "2%", "9x13"), which
 * stay words of the item. Group 2 is the number, a range's low end.
 * Before #391 (2026-12-05) it took the first digits and stopped, so
 * "1/2 teaspoon salt" read as 1 of "/2 teaspoon salt".
 */
const QUANTITY = new RegExp(
  String.raw`^((${NUMBER})(?:\s*(?:-|–|to)\s*${NUMBER})?)(?![\d/%°]|[.,]\d|[-–]|\s*[x×]\s*\d|\s+\d+\/\d)\s*`,
);
const ONE_NUMBER = new RegExp(String.raw`^${NUMBER}$`);
/**
 * A count of packs, "2 x 400g cans tomatoes" (#391, 2026-12-05): a
 * number, then x, then an amount with a unit. Group 3 is the unit's
 * word, checked against the table; "9 x 13 pan" and "8 1/2 x 11 paper"
 * name no unit, so they are sizes, words of the item.
 */
const PACKS = new RegExp(String.raw`^((${NUMBER}))\s*[x×]\s*(?=${NUMBER}\s*([A-Za-z]+))`);

/** Whether a written amount is a range ("2-3", "4 to 16"), not one number ("1-1/2"). */
export function isRange(quantity: string): boolean {
  return !ONE_NUMBER.test(quantity.trim());
}

/** A number from one written amount: "1 1/2" 1.5, "1-1/2" 1.5, "½" 0.5, "2,5" 2.5. */
function toNumber(written: string): number | undefined {
  let total = 0;
  for (const part of written.trim().split(/\s+|-/)) {
    const frac = /^(\d*)([¼½¾⅓⅔⅛])$/.exec(part);
    if (frac) total += Number(frac[1] || 0) + FRACTIONS[frac[2]];
    else if (/^\d+\/\d+$/.test(part)) {
      const [n, d] = part.split('/').map(Number);
      if (!d) return undefined;
      total += n / d;
    } else if (/^(?:\d+(?:[.,]\d+)?|\.\d+)$/.test(part)) total += Number(part.replace(',', '.'));
    else return undefined;
  }
  return total;
}

const RANGE = new RegExp(String.raw`^(?:${NUMBER})\s*(?:-|–|to)\s*(${NUMBER})$`);

/**
 * A written amount's larger end as a number (2026-12-06, #392 stage 4a:
 * the shopping list buys for the larger end of a range): "2-3" 3, "1
 * 1/2" 1.5, "4 to 6" 6; undefined when it does not read as a number.
 */
export function quantityHigh(quantity: string): number | undefined {
  const q = quantity.trim();
  if (!isRange(q)) return toNumber(q);
  const high = RANGE.exec(q);
  return high ? toNumber(high[1]) : undefined;
}

/** Reads one ingredient line (its bullet already off). */
export function parseIngredient(text: string, line = 0, group?: string): Ingredient {
  let rest = text.trim();
  const out: Ingredient = { line, text, item: '' };
  if (group) out.group = group;
  let q = QUANTITY.exec(rest);
  if (!q) {
    const packs = PACKS.exec(rest);
    if (packs && unitOf(packs[3])) q = packs;
  }
  // "00 flour", "0 fat yogurt": a zero is a name's, not an amount (#391).
  if (q && /^0+$/.test(q[1])) q = null;
  if (q) {
    out.quantity = q[1];
    const amount = toNumber(q[2]);
    if (amount !== undefined) out.amount = amount;
    // "1/2 an onion": the article after a part is the item's (2026-12-05).
    rest = rest.slice(q[0].length).replace(/^an?\s+/i, '');
  } else {
    // "a handful of parsley", "an onion": an article, not an amount.
    rest = rest.replace(/^an?\s+/i, '');
  }
  const word = /^([A-Za-z]+)\.?(\s+of)?\s+/.exec(rest);
  const unit = word && unitOf(word[1]);
  // A unit word is a unit after an amount, or with "of" after it
  // ("pinch of salt"); else it is the name's own: "pound cake", "cup
  // noodles", "clove oil" (2026-12-05, #391; before, any word of two
  // letters or more was, so "Pound cake" read as cake).
  if (word && unit && (q || word[2])) {
    out.unit = unit;
    rest = rest.slice(word[0].length);
  }
  const comma = rest.indexOf(',');
  out.item = (comma === -1 ? rest : rest.slice(0, comma)).trim();
  if (comma !== -1 && rest.slice(comma + 1).trim()) out.note = rest.slice(comma + 1).trim();
  return out;
}

const BULLET = /^\s*[-*+]\s+(?:\[[ xX]\]\s+)?(.*\S)\s*$/;
const NUMBERED = /^\s*\d+[.)]\s+(.*\S)\s*$/;

/** The lines under `## <name>`, each with its index, to the next `##`. */
function section(body: string, name: string): { line: number; text: string }[] {
  const lines = body.split('\n');
  const start = lines.findIndex((l) => new RegExp(`^##\\s+${name}\\s*$`, 'i').test(l));
  if (start === -1) return [];
  const out: { line: number; text: string }[] = [];
  for (let i = start + 1; i < lines.length && !/^##\s/.test(lines[i]); i++) {
    out.push({ line: i, text: lines[i] });
  }
  return out;
}

/** The recipe's ingredients, in order, each with its `###` group if any. */
export function ingredients(body: string): Ingredient[] {
  let group: string | undefined;
  const out: Ingredient[] = [];
  for (const { line, text } of section(body, 'Ingredients')) {
    const heading = /^###\s+(.*\S)\s*$/.exec(text);
    if (heading) {
      group = heading[1];
      continue;
    }
    const bullet = BULLET.exec(text);
    if (bullet) out.push(parseIngredient(bullet[1], line, group));
  }
  return out;
}

/** The method's steps, in order: its numbered (or bulleted) lines. */
export function methodSteps(body: string): string[] {
  return section(body, 'Method')
    .map(({ text }) => NUMBERED.exec(text)?.[1] ?? BULLET.exec(text)?.[1])
    .filter((s): s is string => !!s);
}

/** A recipe's body from its parts, as create_recipe writes it. */
export function recipeBody(parts: {
  ingredients: readonly string[];
  method: readonly string[];
  notes?: string;
}): string {
  const lines = (xs: readonly string[], mark: (n: number) => string) => {
    // Numbered by step: a `###` group heading is not one (review on #135).
    let n = 0;
    return xs
      .map((x) => x.trim())
      .filter(Boolean)
      .map((x) =>
        /^###\s/.test(x) ? x : `${mark(++n)} ${x.replace(/^[-*+]\s+|^\d+[.)]\s+/, '')}`,
      );
  };
  return [
    '## Ingredients',
    '',
    ...lines(parts.ingredients, () => '-'),
    '',
    '## Method',
    '',
    ...lines(parts.method, (n) => `${n}.`),
    '',
    '## Notes',
    '',
    ...(parts.notes?.trim() ? [parts.notes.trim(), ''] : []),
  ].join('\n');
}

/** Whether a recipe's text is still the skeleton it started with. */
export function untouchedRecipe(body: string): boolean {
  return body.replace(/\s+/g, ' ').trim() === recipeSkeleton().replace(/\s+/g, ' ').trim();
}

/** A link's site, without its www. */
export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

/**
 * The name a recipe imported from `url` carries until its page is read
 * (#128): "Recipe from example.com", then "(2)", "(3)" when one is taken.
 */
export function importPlaceholder(url: string, n = 1): string {
  const base = `Recipe from ${hostOf(url) || 'a link'}`;
  return n > 1 ? `${base} (${n})` : base;
}

/** Whether a recipe still carries the name it was imported under. */
export function isImportPlaceholder(title: string, url: string): boolean {
  const base = importPlaceholder(url);
  return title === base || (title.startsWith(base) && /^ \(\d+\)$/.test(title.slice(base.length)));
}

/**
 * The recipe with `line` added under its Notes, after the last line of
 * text there (#129: how a dinner went); a Notes heading is added if
 * the recipe has none.
 */
export function addRecipeNote(body: string, line: string): string {
  const lines = body.split('\n');
  const start = lines.findIndex((l) => /^##\s+Notes\s*$/i.test(l));
  if (start === -1) return `${body.replace(/\n*$/, '')}\n\n## Notes\n\n${line}\n`;
  let end = start + 1;
  while (end < lines.length && !/^##\s/.test(lines[end])) end++;
  let at = end;
  while (at > start + 1 && !lines[at - 1].trim()) at--;
  const insert = at === start + 1 ? ['', line] : [line];
  lines.splice(at, 0, ...insert);
  return lines.join('\n');
}

/**
 * Heads the lines an import set aside as not reading like a recipe's
 * (Eric, 2026-10-18), kept in `source.text` on the back.
 */
export const SET_ASIDE_HEADING = 'Set aside from the page, as not recipe lines:';
