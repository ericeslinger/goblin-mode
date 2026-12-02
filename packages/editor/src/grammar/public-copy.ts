// The body of a note's public copy (2026-11-26, Eric; DESIGN.md, Sharing
// a public copy): the note's own markdown with the app's machinery taken
// out, so what is stored for anyone with the link to read is the text
// and nothing that only means something inside Mossgoblin. It reads the
// one grammar (parseNote), so it agrees with the editor on what a wiki
// link or an image is; everything else stays as Eric wrote it.
//
// What it does, by what a body can hold:
// - `[[name]]` and `[[name|label]]`: the name or the label, as words
//   (a mark in them escaped, so `[[a*b]]` stays `a*b`).
// - `#tag`: stays, as the words it is.
// - checkbox lines: stay; the public page shows them read-only.
// - `@goblin` at the end of a checkbox item (the assistant's): dropped,
//   the item kept.
// - `✳ Mossgoblin:` lines (why the assistant could not do an item):
//   dropped. Its findings (`✳ Mossgoblin, from the web:` and the lines
//   under it) are kept, as plain words, as the note shows them.
// - attachments (`attachment:<id>`), photos as `![caption](...)` and
//   files as `[words](...)` (2026-12-02, #374; part 2): never by their
//   id. One the caller says to share becomes file n of the copy,
//   `![caption](f:<n>)` or `[words](f:<n>)`, n counting from 1 in the
//   order the body first names each; `files` lists them, as
//   `Share.files` holds them. Any other is left out: a photo dropped, a
//   file's link its words. An autolink to one, or a definition of one,
//   has no words but the id: dropped. With no caller's say, nothing is
//   shared, as part 1 did for photos (before this, a PDF's link kept its
//   `attachment:<id>` in the copy; the page showed only its words).
//   An `f:` address Eric wrote himself is its words (a photo's, its
//   caption), as the page already showed it, so it is never a file.
// - everything else (links, emphasis, headings, code, raw HTML): as
//   written; the public page escapes it and renders a fixed set of tags.
import type { Nodes, Root } from 'mdast';
import { toString } from 'mdast-util-to-string';
import { ATTACHMENT_SCHEME } from './extract';
import { parseNote } from './parse';
import type { WikiLink } from './wikilink';

/** As assigned.ts in the schema: a checkbox item, and the mention at its end. */
const TASK = /^(\s*[-*+]\s+\[[ xX]\]\s+)(.*\S)(\s*)$/;
const MENTION = /\s*@goblin\s*$/i;
/** As STATUS_MARK in the schema's assigned.ts. */
const STATUS_LINE = /^\s*[-*+]\s+✳ Mossgoblin:(?!.*from the web:)/;

/** Words that may hold markdown's marks, written so they stay words. */
function asWords(text: string): string {
  return text.replace(/[\\`*_[\]<>!#|~]/g, (c) => `\\${c}`);
}

/** How the copy names its file n: `![caption](f:<n>)` or `[words](f:<n>)`. */
export const SHARE_FILE_SCHEME = 'f:';
/** An address in that scheme, however it is written. */
const OWN_FILE = /^\s*f:/i;

/** A photo or PDF the copy shares, as `ShareFile` in the schema holds it. */
export interface PublicCopyFile {
  attachmentId: string;
  kind: 'image' | 'pdf';
  /** A PDF's download name. */
  name?: string;
}

/** An attachment the body names, as the caller is asked about it. */
export interface AttachmentRef {
  attachmentId: string;
  /** Named as a photo, `![caption](attachment:<id>)`, not a link. */
  image: boolean;
  /** Its caption or its link's words, as plain text. */
  words: string;
}

/**
 * Whether the copy shares an attachment, and as what; undefined leaves
 * it out. Asked once for each attachment, in the order the body first
 * names them, so a caller can keep a cap by counting its yeses.
 */
export type Shareable = (ref: AttachmentRef) => Omit<PublicCopyFile, 'attachmentId'> | undefined;

/** A public copy's body, and the files it names as `f:<n>`. */
export interface PublicCopy {
  body: string;
  files: PublicCopyFile[];
}

interface Edit {
  start: number;
  end: number;
  text: string;
}

interface Span {
  start: number;
  end: number;
}

/** A place the body names an attachment, and how to rewrite it. */
interface Ref {
  attachmentId: string;
  image: boolean;
  words: string;
  /** The whole image, autolink or empty link. */
  whole: Span;
  /** A link's `[` and its `](attachment:<id>)`, around words that stay. */
  open?: Span;
  close?: Span;
  /** An autolink, `<attachment:<id>>`: nothing in it but the id. */
  bare?: true;
  /** 1-based line it starts on. */
  line: number;
  alt?: string;
}

function span(node: { position?: Nodes['position'] }): Span | undefined {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  return start === undefined || end === undefined ? undefined : { start, end };
}

/**
 * The edits for every wiki link under `root`, and the places it names
 * an attachment. A loop over a stack rather than recursion, so no
 * nesting is too deep for it (review of #343: 5,000 nested quotes
 * overflowed the call stack).
 */
function collect(root: Root, source: string, edits: Edit[], refs: Ref[]): void {
  const stack: (Nodes | WikiLink | Root)[] = [root];
  while (stack.length) {
    const node = stack.pop()!;
    const at = span(node);
    if (node.type === 'wikiLink') {
      if (at) edits.push({ ...at, text: asWords(node.alias ?? node.target) });
      continue;
    }
    if (node.type === 'image' && node.url.startsWith(ATTACHMENT_SCHEME)) {
      if (at) {
        const alt = node.alt ?? '';
        refs.push({
          attachmentId: idOf(node.url),
          image: true,
          words: alt,
          whole: at,
          alt,
          line: node.position!.start.line,
        });
      }
      continue;
    }
    if (node.type === 'link' && node.url.startsWith(ATTACHMENT_SCHEME)) {
      if (!at) continue;
      const ref: Ref = {
        attachmentId: idOf(node.url),
        image: false,
        words: toString(node),
        whole: at,
        line: node.position!.start.line,
      };
      const first = node.children.length ? span(node.children[0]) : undefined;
      const last = node.children.length ? span(node.children[node.children.length - 1]) : undefined;
      if (source[at.start] === '<') {
        ref.bare = true;
      } else if (first && last) {
        ref.open = { start: at.start, end: first.start };
        ref.close = { start: last.end, end: at.end };
        // Its words stay, and are read for wiki links and photos in turn.
        stack.push(...(node.children as Nodes[]));
      }
      refs.push(ref);
      continue;
    }
    // An address of the copy's own scheme Eric wrote himself is words,
    // as the page shows it now, so it can never be taken for a file.
    if ((node.type === 'image' || node.type === 'link') && OWN_FILE.test(node.url)) {
      if (!at) continue;
      if (node.type === 'image') {
        edits.push({ ...at, text: asWords(node.alt ?? '') });
        continue;
      }
      const first = node.children.length ? span(node.children[0]) : undefined;
      const last = node.children.length ? span(node.children[node.children.length - 1]) : undefined;
      if (first && last && source[at.start] !== '<') {
        edits.push({ start: at.start, end: first.start, text: '' });
        edits.push({ start: last.end, end: at.end, text: '' });
        stack.push(...(node.children as Nodes[]));
      } else {
        edits.push({ ...at, text: asWords(toString(node)) });
      }
      continue;
    }
    if (
      node.type === 'definition' &&
      (node.url.startsWith(ATTACHMENT_SCHEME) || OWN_FILE.test(node.url))
    ) {
      if (at) edits.push({ ...at, text: '' });
      continue;
    }
    // Code keeps its text exactly, `[[x]]` included.
    if (node.type === 'code' || node.type === 'inlineCode') continue;
    if ('children' in node) stack.push(...(node.children as Nodes[]));
  }
}

function idOf(url: string): string {
  return url.slice(ATTACHMENT_SCHEME.length);
}

/**
 * The edits that write each attachment as file n or leave it out, and
 * the files, numbered in the order the body first names them.
 */
function fileEdits(
  refs: Ref[],
  lines: readonly string[],
  shareable: Shareable | undefined,
  edits: Edit[],
): PublicCopyFile[] {
  const files: PublicCopyFile[] = [];
  const numbers = new Map<string, number | undefined>();
  for (const ref of refs.sort((a, b) => a.whole.start - b.whole.start)) {
    // An autolink, or one on a line the copy drops, is no file of the
    // copy's: left out as one the caller would not share.
    const dropped = ref.bare || STATUS_LINE.test(lines[ref.line - 1] ?? '');
    if (!dropped && !numbers.has(ref.attachmentId)) {
      const file =
        ref.attachmentId && shareable
          ? shareable({ attachmentId: ref.attachmentId, image: ref.image, words: ref.words })
          : undefined;
      if (file) files.push({ attachmentId: ref.attachmentId, ...file });
      numbers.set(ref.attachmentId, file ? files.length : undefined);
    }
    const n = dropped ? undefined : numbers.get(ref.attachmentId);
    const to = `${SHARE_FILE_SCHEME}${n}`;
    if (ref.bare) {
      edits.push({ ...ref.whole, text: '' });
    } else if (ref.image) {
      edits.push({ ...ref.whole, text: n ? `![${asWords(ref.alt ?? '')}](${to})` : '' });
    } else if (ref.open && ref.close) {
      if (!n) edits.push({ ...ref.open, text: '' });
      edits.push({ ...ref.close, text: n ? `](${to})` : '' });
    } else {
      edits.push({ ...ref.whole, text: n ? `[](${to})` : '' });
    }
  }
  return files;
}

/**
 * The body of a public copy of `body`, and the files it names; see the
 * head of this file. `shareable` says which attachments to share; with
 * none, no file is.
 */
export function publicCopy(body: string, shareable?: Shareable): PublicCopy {
  const edits: Edit[] = [];
  const refs: Ref[] = [];
  collect(parseNote(body), body, edits, refs);
  const files = fileEdits(refs, body.split('\n'), shareable, edits);
  let out = body;
  for (const e of edits.sort((a, b) => b.start - a.start)) {
    out = out.slice(0, e.start) + e.text + out.slice(e.end);
  }
  const text = out
    .split('\n')
    .filter((line) => !STATUS_LINE.test(line))
    .map((line) => {
      const m = TASK.exec(line);
      if (!m || !MENTION.test(m[2])) return line;
      return `${m[1]}${m[2].replace(MENTION, '')}${m[3]}`;
    })
    .join('\n');
  return { body: text, files };
}
