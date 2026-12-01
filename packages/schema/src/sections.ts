// A markdown note's `##` sections, as the living notes the Kitchen
// keeps edit them (the Shopping list and the pantry). Shared by
// grocery.ts and pantry.ts since #349 (2026-12-01).

const HEADING = /^(#{1,6})[ \t]+(.*?)[ \t]*#*[ \t]*$/;

/**
 * Adds `add` after a section's last line of text, matching the heading
 * without regard to case, or as a new section at the end. Changes
 * `lines` in place.
 */
export function insertUnder(lines: string[], heading: string, add: string[]): void {
  const at = lines.findIndex((l) => HEADING.exec(l)?.[2].toLowerCase() === heading.toLowerCase());
  if (at === -1) {
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
    lines.push('', `## ${heading}`, '', ...add, '');
    return;
  }
  let end = at + 1;
  while (end < lines.length && !HEADING.test(lines[end])) end++;
  let last = end;
  while (last > at + 1 && !lines[last - 1].trim()) last--;
  lines.splice(last, 0, ...(last === at + 1 ? ['', ...add] : add));
}
