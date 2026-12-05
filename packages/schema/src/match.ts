// One matcher (#392 stage 1, #391 step 2, 2026-12-05): what an
// ingredient, a list line or a pantry item is for, as one key, so a
// recipe's line, the list's line for it and the pantry's line for what
// was bought are the same thing wherever they meet. Feeding the list,
// its dedupe and sections, on-hand skipping, use-up when a dinner is
// made, Done shopping and suggestions all key by `matchKey`, and the
// next stages of #392 change matching here and nowhere else.
//
// Matching is exact: the item's words, normalized as names are (case,
// width, spaces). A line is read once for its amount and unit, then
// again only while what is left starts with a further amount: "1 can
// 400g chopped tomatoes" is chopped tomatoes, and so is the "400g
// chopped tomatoes" a list or pantry may hold. A unit word or a number
// with no amount before it is the name's own (the parser's rule), so
// "500 g 00 flour" is 00 flour, "1 cup gram flour" gram flour and
// "1 lb pound cake" pound cake, never flour or cake. A line that fails
// to match is one more line on the list; a false match would leave
// off something Eric needs, so where it is unsure the key keeps words.
import { normalizeName } from './concepts';
import { type Ingredient, ingredients } from './recipes';

/** The dinner a line was for, at its end, as lists before #207 say: "(Shakshuka, Mon)". */
const FOR_DINNER = /\s+\(([^()]+), (Mon|Tue|Wed|Thu|Fri|Sat|Sun)(?: (breakfast|lunch))?\)$/;
/** The ratio a line kept as written carries: "salt ×0.5". */
const RATIO = /\s+×\s*[\d.]+$/;

/** One line read as an ingredient, the way a recipe's are. */
function read(text: string): Ingredient | undefined {
  return ingredients(`## Ingredients\n- ${text}`)[0];
}

/**
 * The item a line is for, as written: its words after any amounts and
 * units, without the dinner or ratio a list line may carry. What Done
 * shopping writes to the pantry, so it keys as the line did.
 */
export function matchItem(text: string): string {
  const bare = text.replace(FOR_DINNER, '').replace(RATIO, '');
  let item = (read(bare)?.item || bare).trim();
  // Read again only for a further amount; each read is shorter, so this ends.
  for (let next = read(item); next?.quantity && next.item; next = read(item)) item = next.item;
  return item;
}

/**
 * What a line is for, the key every reader matches by. A recipe's
 * ingredient is keyed by its text, a list line by its text after the
 * box, a pantry item by its name.
 */
export function matchKey(text: string): string {
  return normalizeName(matchItem(text));
}
