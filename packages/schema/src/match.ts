// One matcher (#392 stage 1, #391 step 2, 2026-12-05): what an
// ingredient, a list line or a pantry item is for, as one key, so a
// recipe's line, the list's line for it and the pantry's line for what
// was bought are the same thing wherever they meet. Feeding the list,
// its dedupe and sections, on-hand skipping, use-up when a dinner is
// made, Done shopping and suggestions all key by `matchKey`, and the
// next stages of #392 change matching here and nowhere else.
//
// Matching is still exact: the item's words, normalized as names are
// (case, width, spaces). Before this there were two keys: the list
// read a line once, while use-up, suggestions and the pantry read the
// item read from it again, so a line whose item itself began with an
// amount or unit ("1 can 400g chopped tomatoes") was "400g chopped
// tomatoes" to the list and "chopped tomatoes" to the pantry. Now a
// line is read until its item no longer changes, so a line, the item
// Done shopping writes for it and that item's pantry line all key the
// same. Only a line the two keys disagreed on keys differently: one
// whose item read the same again was keyed the same by both.
import { normalizeName } from './concepts';
import { ingredients } from './recipes';

/** The dinner a line was for, at its end, as lists before #207 say: "(Shakshuka, Mon)". */
const FOR_DINNER = /\s+\(([^()]+), (Mon|Tue|Wed|Thu|Fri|Sat|Sun)(?: (breakfast|lunch))?\)$/;
/** The ratio a line kept as written carries: "salt ×0.5". */
const RATIO = /\s+×\s*[\d.]+$/;

/** The item a line buys: its words after any amount and unit. */
function itemOf(text: string): string {
  // Ingredients parse the same way whether in a recipe or on the list.
  const parsed = ingredients(`## Ingredients\n- ${text}`)[0];
  return parsed?.item || text;
}

/**
 * What a line is for: its item, normalized, without the dinner or ratio
 * a list line may carry. A recipe's ingredient is keyed by its text,
 * a list line by its text after the box, a pantry item by its name.
 */
export function matchKey(text: string): string {
  let item = text.replace(FOR_DINNER, '').replace(RATIO, '');
  // An item is never longer than what it was read from, so this ends.
  for (let next = itemOf(item); next !== item; next = itemOf(item)) item = next;
  return normalizeName(item);
}
