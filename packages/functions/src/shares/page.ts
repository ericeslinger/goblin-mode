// The public page of a shared note, `/s/<shareId>` (2026-11-26, Eric;
// DESIGN.md, Sharing a public copy). Rendered here, in a function,
// rather than in the Worker, whose CPU allowance a note's markdown can
// pass (2026-11-26). The Worker forwards `/s/*` here after refusing a
// malformed id itself, and puts the page's headers on what comes back.
//
// The share is read with the admin SDK: the rules let no one but its
// owner read it. A share is shown only when its owner is this
// deployment's owner (OWNER_UID, as the MCP server's), so a stranger who
// signs in and writes a share of their own never has it shown on this
// domain. A share that is not there, was stopped, is not the owner's, or
// whose id is not a share id's shape gets one and the same 404. The page
// has no scripts at all; the body goes through html.ts. Nothing on it
// names the owner, the note or any other share. Over a small interface,
// so it runs in specs.
//
// Its photos (2026-12-02, #374, part 2 step 3): `/s/<id>/f/<n>` serves
// the copy step's copy of file n (files.ts) when every check passes:
// the share is shown here (as above), `files` read as the copy step
// reads it (`shareFiles`) has a photo at n, and the object
// `shares/<id>/f/<n>` is there, carries the copy step's mark, names
// that same attachment (copies go by position, and between an Update
// and its re-copy the object at n can be another photo), and is of a
// type a photo is served as. The page draws an `<img>` for exactly the
// photos that pass those checks (`servedCopy`, one listing a render),
// and every way a photo's address can fail is the one 404, the page's
// own bytes and headers.
//
// Its PDFs (2026-12-03, step 5): the same address, under the same
// checks, for a `pdf` entry whose copy is stored as a PDF of at most
// SHARE_FILE_PDF_MAX_BYTES, served as a download (`sharePdfHeaders`:
// `attachment`, always, named from the entry's `name`), never shown
// on this origin. The page links it, `download`, for exactly those.
// A `pdf` entry never serves a photo's type, nor an `image` entry a
// PDF's.
import { plainText } from '@mossgoblin/editor/grammar';
import {
  NOT_FOUND_PAGE,
  SHARE_FILE_PDF_MAX_BYTES,
  SHARE_HEADERS,
  SHARE_PDF_TYPE,
  type ShareFile,
  UNAVAILABLE_PAGE,
  escapeHtml,
  ingredients,
  isShareId,
  methodSteps,
  page,
  shareFileOf,
  shareIdOf,
  sharePdfHeaders,
  sharePhotoHeaders,
} from '@mossgoblin/schema';
import { COPY_METADATA, shareFiles } from './files';
import { type ShareFileLinks, safeHref, shareBodyHtml } from './html';

/** The copy the page shows: what the share's document holds that is shown. */
export interface PublicShare {
  kind: 'note' | 'recipe';
  title: string;
  body: string;
  source?: string;
  /** Its files as the copy step reads them, when it names any (step 3). */
  files?: (ShareFile | undefined)[];
}

/** A copy in Storage, `shares/<id>/f/<n>`, as its object says. */
export interface CopyObject {
  /** The object's generation: the page's address for it carries it. */
  generation: string;
  contentType?: string;
  size: number;
  /** The object's custom metadata. */
  metadata: Record<string, unknown>;
}

/** Reads a share's copies (http.ts has the real one, over the admin SDK). */
export interface ShareCopies {
  /** Every copy of share `id`, by its name after `f/`. */
  list(id: string): Promise<Map<string, CopyObject>>;
  /** Share `id`'s copy `name`, or undefined when it is not there. */
  stat(id: string, name: string): Promise<CopyObject | undefined>;
}

/** A generation as Storage writes it: digits. */
const GENERATION = /^[0-9]{1,24}$/;

/**
 * The type file n is served as, when `copy` is a copy the page may
 * serve for `entry`, the share's file at n; else undefined. The one
 * check, for the page's `<img>` or download link and the file's own
 * address alike. The stored type must be one the entry's kind is
 * served as: a photo's for `image`, a PDF's (and at most
 * SHARE_FILE_PDF_MAX_BYTES) for `pdf`, never the other's.
 */
export function servedCopy(
  entry: ShareFile | undefined,
  copy: CopyObject | undefined,
): string | undefined {
  if (!entry || !copy) return undefined;
  for (const [key, value] of Object.entries(COPY_METADATA)) {
    if (copy.metadata[key] !== value) return undefined;
  }
  if (copy.metadata['attachmentId'] !== entry.attachmentId) return undefined;
  if (!GENERATION.test(copy.generation)) return undefined;
  if (!Number.isSafeInteger(copy.size) || copy.size < 0) return undefined;
  if (entry.kind === 'pdf') {
    return copy.contentType === SHARE_PDF_TYPE && copy.size <= SHARE_FILE_PDF_MAX_BYTES
      ? copy.contentType
      : undefined;
  }
  return entry.kind === 'image' && sharePhotoHeaders(copy.contentType)
    ? copy.contentType
    : undefined;
}

/** The headers file n of `entry` is served with, of `type` (from `servedCopy`). */
function fileHeaders(entry: ShareFile, type: string | undefined, n: number) {
  return entry.kind === 'pdf' ? sharePdfHeaders(type, entry.name, n) : sharePhotoHeaders(type);
}

/** Reads a share's document, or undefined when it is not there. */
export type ShareReader = (id: string) => Promise<Record<string, unknown> | undefined>;

/**
 * Share `id` as the page shows it: the copy, `missing` when there is
 * none to show (not there, not a share's shape, or not the owner's), or
 * `unavailable` when it could not be read.
 */
export async function loadShare(
  id: string,
  read: ShareReader,
  ownerUid: string | undefined,
): Promise<PublicShare | 'missing' | 'unavailable'> {
  if (!isShareId(id) || !ownerUid) return 'missing';
  let doc: Record<string, unknown> | undefined;
  try {
    doc = await read(id);
  } catch {
    return 'unavailable';
  }
  if (!doc || doc['owner'] !== ownerUid) return 'missing';
  const { kind, title, body } = doc;
  if (
    (kind !== 'note' && kind !== 'recipe') ||
    typeof title !== 'string' ||
    typeof body !== 'string'
  ) {
    return 'missing';
  }
  const source = kind === 'recipe' && typeof doc['source'] === 'string' ? doc['source'] : '';
  const link = source && safeHref(source);
  const files = shareFiles(doc['files']);
  return {
    kind,
    title,
    body,
    ...(link && /^https?:/.test(link) ? { source: link } : {}),
    ...(files.length ? { files } : {}),
  };
}

/**
 * JSON for inside a `<script>` element: `<`, `>` and `&` as escapes, so
 * no `</script>` or `<!--` can end or bend it, and the two line
 * separators JavaScript once refused in strings.
 */
export function scriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/** A line of a recipe as plain words, for its JSON-LD. */
const words = (line: string) => plainText(line).replace(/\s+/g, ' ').trim();

/**
 * A recipe share as schema.org Recipe JSON-LD, the format recipe sites
 * publish and recipe apps (and this app's importer) read: its name,
 * ingredients and steps from the body's Ingredients and Method sections,
 * and the page it is based on.
 */
export function recipeJsonLd(share: PublicShare): Record<string, unknown> {
  const steps = methodSteps(share.body).map(words).filter(Boolean);
  return {
    '@context': 'https://schema.org',
    '@type': 'Recipe',
    name: share.title,
    recipeIngredient: ingredients(share.body)
      .map((i) => words(i.text))
      .filter(Boolean),
    recipeInstructions: steps.map((text) => ({ '@type': 'HowToStep', text })),
    ...(share.source ? { isBasedOn: share.source } : {}),
  };
}

/**
 * The page for a share: its title, a recipe's source, its body, and
 * the photos and PDFs `files` gives an address for (none without it).
 */
export function renderSharePage(given: PublicShare, files?: ShareFileLinks): string {
  // The source is checked here too, not only by loadShare: http and
  // https alone reach the link and the JSON-LD (review of #343).
  const { source: raw, ...rest } = given;
  const href = raw ? safeHref(raw) : undefined;
  const share: PublicShare = {
    ...rest,
    ...(href && /^https?:/.test(href) ? { source: href } : {}),
  };
  const title = share.title.trim() || 'Untitled';
  let head = `<meta property="og:title" content="${escapeHtml(title)}">\n`;
  if (share.kind === 'recipe') {
    head += `<script type="application/ld+json">${scriptJson(recipeJsonLd({ ...share, title }))}</script>\n`;
  }
  let main = `<h1>${escapeHtml(title)}</h1>\n`;
  if (share.source) {
    let host = share.source;
    try {
      host = new URL(share.source).host.replace(/^www\./, '');
    } catch {
      // Kept as it is.
    }
    main +=
      `<p class="from">From <a href="${escapeHtml(share.source)}" ` +
      `rel="noopener noreferrer nofollow">${escapeHtml(host)}</a></p>\n`;
  }
  return page(title, main + shareBodyHtml(share.body, files), head);
}

/** An answer to a request on `/s/`: status, headers and body (none for HEAD). */
export interface ShareAnswer {
  status: number;
  headers: Record<string, string>;
  body: string | null;
  /**
   * A photo's or PDF's answer: the copy whose bytes are the body, that
   * very generation of it, for http.ts to stream (on GET; HEAD sends
   * none).
   */
  copy?: { shareId: string; name: string; generation: string; size: number };
  /**
   * The page was drawn with its files left out because their copies
   * could not be listed (2026-12-03, review of #382); for the log.
   */
  photosUnread?: true;
}

/**
 * Answers `method` on `pathname`: GET or HEAD of `/s/<id>`, an optional
 * trailing slash, with the page, the one 404, or a 503 to try again;
 * and of `/s/<id>/f/<n>`, a photo or PDF of it, with the copy or the
 * same 404. Without `copies` no file is drawn or served.
 */
export async function answerShare(
  method: string,
  pathname: string,
  read: ShareReader,
  ownerUid: string | undefined,
  copies?: ShareCopies,
): Promise<ShareAnswer> {
  const headers = { ...SHARE_HEADERS };
  if (method !== 'GET' && method !== 'HEAD') {
    return { status: 405, headers: { ...headers, allow: 'GET, HEAD' }, body: 'GET only' };
  }
  const body = (html: string) => (method === 'HEAD' ? null : html);
  const notFound: ShareAnswer = { status: 404, headers, body: body(NOT_FOUND_PAGE) };
  const unavailable: ShareAnswer = {
    status: 503,
    headers: { ...headers, 'retry-after': '60' },
    body: body(UNAVAILABLE_PAGE),
  };
  const file = shareFileOf(pathname);
  const id = file?.id ?? shareIdOf(pathname) ?? '';
  const found = await loadShare(id, read, ownerUid);
  if (found === 'missing') return notFound;
  if (found === 'unavailable') return unavailable;
  const entries = found.files ?? [];

  if (file) {
    const name = String(file.n);
    const entry = entries[file.n - 1];
    // Nothing else is read for a number the share does not name.
    if (!copies || !entry) return notFound;
    let copy: CopyObject | undefined;
    try {
      copy = await copies.stat(id, name);
    } catch {
      return unavailable;
    }
    const type = servedCopy(entry, copy);
    const served = type && fileHeaders(entry, type, file.n);
    if (!copy || !served) return notFound;
    return {
      status: 200,
      headers: { ...served, 'content-length': String(copy.size) },
      body: null,
      copy: { shareId: id, name, generation: copy.generation, size: copy.size },
    };
  }

  let files: ShareFileLinks | undefined;
  let photosUnread: true | undefined;
  if (copies && entries.some((e) => e)) {
    let listed: Map<string, CopyObject>;
    try {
      listed = await copies.list(id);
    } catch {
      // The text can still be read (review of #382, 2026-12-03): the
      // files are left out, each its caption or words, as one not
      // copied yet is; the file's own address answers the 503.
      listed = new Map();
      photosUnread = true;
    }
    const served = new Map<number, { kind: ShareFile['kind']; href: string }>();
    entries.forEach((entry, i) => {
      const copy = listed.get(String(i + 1));
      if (entry && copy && servedCopy(entry, copy)) {
        served.set(i + 1, { kind: entry.kind, href: `/s/${id}/f/${i + 1}?v=${copy.generation}` });
      }
    });
    files = (n) => served.get(n);
  }
  return {
    status: 200,
    headers,
    body: body(renderSharePage(found, files)),
    ...(photosUnread ? { photosUnread } : {}),
  };
}
