const MAX_WORDS = 6;
const MAX_CHARS = 60;

/**
 * A line ending as markdown reads one: `\n`, `\r\n` or a lone `\r`
 * (2026-12-05). A note an assistant writes, or text pasted from another
 * system, can carry the other two; read as `\n` alone, a first line
 * kept its `\r` and a heading went unseen.
 */
export const LINE_END = /\r\n?|\n/;

/**
 * The fallback title: the first few words of the first non-empty line,
 * without markdown markers. Empty body gives an empty title.
 */
export function firstWordsTitle(body: string): string {
  const line = body
    .split(LINE_END)
    .map((l) => l.replace(/^\s*(#{1,6}\s+|[-*+]\s+(\[[ xX]\]\s+)?|\d+[.)]\s+|>\s*)/, '').trim())
    .find((l) => l.length > 0);
  if (!line) return '';
  const words = line
    .replace(/\[\[([^\]]*)\]\]/g, '$1')
    .split(/\s+/)
    .slice(0, MAX_WORDS);
  let title = words.join(' ');
  if (title.length > MAX_CHARS) title = title.slice(0, MAX_CHARS - 1).trimEnd() + '…';
  return title;
}

/** The first non-empty line, trimmed: what a title is keyed on. */
export function firstLine(body: string): string {
  return (
    body
      .split(LINE_END)
      .find((l) => l.trim())
      ?.trim() ?? ''
  );
}

/** Fewer words than this and the first words already are the title. */
export const TITLE_MIN_WORDS = 4;

/**
 * Whether a write should get a Claude title (Eric, 2026-10-06): the note
 * was just settled (its `settledAt` moved), it is long enough to need
 * one, and the title is not Eric's own. Times are epoch milliseconds.
 * Never for a plain note named by its heading (2026-12-05): the heading
 * is its title, and the titler writes that instead, with no model.
 */
export function wantsClaudeTitle(
  before: { settledAt?: number } | undefined,
  after: { body: string; kind?: unknown; titleSource?: string; settledAt?: number },
): boolean {
  if (after.titleSource === 'user' || after.settledAt === undefined) return false;
  if (before?.settledAt === after.settledAt) return false;
  if (headingTitleOf(after, after.body) !== undefined) return false;
  return after.body.split(/\s+/).filter(Boolean).length >= TITLE_MIN_WORDS;
}

/**
 * The longest title a heading gives (2026-12-05). A heading is a whole
 * title, not first words, so it is not cut to MAX_WORDS; only one long
 * past any title's use is cut.
 */
export const HEADING_TITLE_MAX = 120;

/**
 * The title a body's opening heading gives (2026-12-05): when its first
 * non-empty line is an ATX level-one heading (`# text`, up to three
 * spaces before the mark and at least one after it; `#text` is a tag,
 * and `## text` and deeper are sections, not names), that heading's
 * words, with any closing `#`s dropped, links read as the words they
 * show, and emphasis and code marks dropped. Undefined otherwise, and
 * for an empty heading.
 */
export function headingTitle(body: string): string | undefined {
  const line = body.split(LINE_END).find((l) => l.trim());
  const m = line?.match(/^ {0,3}#(?:[ \t]+(.*?))?[ \t]*$/);
  if (!m) return undefined;
  // A closing sequence is `#`s after a space; `C#` keeps its mark.
  const text = (m[1] ?? '').replace(/(^|[ \t]+)#+$/, '').trim();
  let title = inlineWords(text);
  if (!title) return undefined;
  if (title.length > HEADING_TITLE_MAX)
    title = title.slice(0, HEADING_TITLE_MAX - 1).trimEnd() + '…';
  return title;
}

/** A heading's markdown read as the words it shows. */
function inlineWords(text: string): string {
  return (
    text
      // [[target]] and [[target|shown]] read as the page shows them.
      .replace(/\[\[([^\]|]*)(?:\|([^\]]*))?\]\]/g, (_, target: string, shown?: string) =>
        (shown ?? target).trim(),
      )
      // [words](link) and ![words](link) read as their words.
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
      // Emphasis, strikethrough and code marks at a word's edges; a mark
      // inside a word (snake_case, 2*3) stays.
      .replace(/(^|[\s([{"'“‘])[*_~`]+(?=\S)/g, '$1')
      .replace(/(\S)[*_~`]+(?=$|[\s)\]}.,;:!?"'”’])/g, '$1')
      .replace(/\s+/g, ' ')
      .trim()
  );
}

/**
 * Whether a note of `kind` is named by its opening heading: plain notes
 * only (kind `text`, what capture makes). Recipes, concepts, clippings,
 * meal plans, the pantry and templates keep their own naming.
 */
export function namedByHeading(kind: unknown): boolean {
  return (kind ?? 'text') === 'text';
}

/** The heading title of a plain note's body; undefined for other kinds. */
export function headingTitleOf(note: { kind?: unknown }, body: string): string | undefined {
  return namedByHeading(note.kind) ? headingTitle(body) : undefined;
}

/**
 * The title a write of `body` gives a note, or undefined when it keeps
 * the one it has (2026-12-05): the one rule every writer of a body
 * follows, in the app and on the server. In order:
 * - a title Eric set (`user`) stays;
 * - a plain note whose first line is a level-one heading is named by it;
 * - a model title (`llm`) stays, but not through a `restore`, which
 *   brings back other text and so that text's title;
 * - otherwise the first words.
 * A title made here is stored as `words`: the note's own text gives it,
 * and every write gives it again.
 */
export function bodyTitle(
  note: { kind?: unknown; titleSource?: unknown },
  body: string,
  { restore = false }: { restore?: boolean } = {},
): { title: string; titleSource: 'words' } | undefined {
  if (note.titleSource === 'user') return undefined;
  const heading = headingTitleOf(note, body);
  if (heading !== undefined) return { title: heading, titleSource: 'words' };
  if (note.titleSource === 'llm' && !restore) return undefined;
  return { title: firstWordsTitle(body), titleSource: 'words' };
}

/**
 * Who named a note, as the back of a plain note says it (2026-12-05):
 * Eric (`user`), its heading, the titler (`llm`), or its first words.
 */
export function namedBy(note: {
  kind?: unknown;
  body: string;
  title: string;
  titleSource?: string;
}): 'user' | 'heading' | 'llm' | 'words' {
  if (note.titleSource === 'user') return 'user';
  const heading = headingTitleOf(note, note.body);
  if (heading !== undefined && heading === note.title) return 'heading';
  return note.titleSource === 'llm' ? 'llm' : 'words';
}

/** A model's reply made into a title: one line, no quotes, bounded. */
export function cleanTitle(reply: string): string {
  let title = firstLine(reply);
  title = title
    .replace(/^title:\s*/i, '')
    .replace(/^["'“”‘’*_#]+|["'“”‘’*_.]+$/g, '')
    .trim();
  if (title.length > MAX_CHARS) title = title.slice(0, MAX_CHARS - 1).trimEnd() + '…';
  return title;
}
