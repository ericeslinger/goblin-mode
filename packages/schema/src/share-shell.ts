// The fixed parts of a shared note's public page, `/s/<shareId>`
// (2026-11-26; DESIGN.md, Sharing a public copy): its stylesheet, its
// security headers, its shell and its one 404, and since 2026-12-02
// (#374, part 2, step 3) the address and headers of a shared photo,
// `/s/<shareId>/f/<n>`, and since 2026-12-03 (step 5) of a shared PDF
// at the same address, with its download name. Shared by the function that renders the page
// and serves the photos (packages/functions/src/shares) and the Worker,
// which refuses a malformed path itself, with the same 404, before
// forwarding, and puts these headers on whatever comes back. Nothing
// imported: the Worker reads this file on its own.
import { SHARE_PATH, isShareId } from './shares';

const ENTITIES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

/** `text` with every character HTML gives meaning to written as an entity. */
export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ENTITIES[c]);
}

/** Whether a path is the public page's, `/s/...`, whatever follows. */
export function isSharePath(pathname: string): boolean {
  return pathname === '/s' || pathname.startsWith(SHARE_PATH);
}

/** The share id of a public page's path, `/s/<id>` or `/s/<id>/`, or undefined. */
export function shareIdOf(pathname: string): string | undefined {
  const id = /^\/s\/([^/]*)\/?$/.exec(pathname)?.[1];
  return isShareId(id) ? id : undefined;
}

/**
 * The most files a share names: `SHARE_FILES_MAX` in model.ts, which
 * this file cannot import (a spec holds the two equal).
 */
export const SHARE_FILE_NUMBER_MAX = 20;

/**
 * Share `id`'s file `n` from a file's path, `/s/<id>/f/<n>`, or
 * undefined. Exactly that shape: no trailing slash, no other segment,
 * n from 1 to SHARE_FILE_NUMBER_MAX written with no leading zero. The
 * path is taken as it came (an encoded `%2F` or `%31` is no match), so
 * nothing but a checked id and number reaches Storage.
 */
export function shareFileOf(pathname: string): { id: string; n: number } | undefined {
  const m = /^\/s\/([A-Za-z0-9_-]{32})\/f\/([1-9][0-9]?)$/.exec(pathname);
  if (!m || !isShareId(m[1])) return undefined;
  const n = Number(m[2]);
  return n <= SHARE_FILE_NUMBER_MAX ? { id: m[1], n } : undefined;
}

/** The page's one stylesheet: the app's default theme (Herbarium), light and dark. */
export const SHARE_STYLE = `
:root { color-scheme: light dark; --bg: #faf8f2; --surface: #fffdf8; --ink: #161616;
  --quiet: #595954; --rule: #d8d4c8; --accent: #b23a2e; }
@media (prefers-color-scheme: dark) {
  :root { --bg: #121311; --surface: #1a1b18; --ink: #eae7de; --quiet: #a4a096;
    --rule: #34352f; --accent: #e07a6b; }
}
* { box-sizing: border-box; }
html { background: var(--bg); color: var(--ink); }
body { margin: 0; padding: 32px 16px 48px; font: 18px/1.6 Georgia, "Times New Roman", serif;
  overflow-wrap: anywhere; }
main { max-width: 40rem; margin: 0 auto; }
h1 { font-size: 2rem; line-height: 1.2; margin: 0 0 24px; }
h2, h3, h4, h5, h6 { line-height: 1.25; margin: 32px 0 8px; }
a { color: var(--accent); }
.from { color: var(--quiet); margin: -16px 0 24px; font-size: 16px; }
ul, ol { padding-left: 1.5em; }
ul.tasks { list-style: none; padding-left: 0.25em; }
li.task input { margin: 0 0.4em 0 0; vertical-align: -0.1em; }
blockquote { margin: 16px 0; padding: 0 16px; border-left: 3px solid var(--rule); color: var(--quiet); }
code { font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace; font-size: 0.85em;
  background: var(--surface); padding: 0 0.2em; }
pre { overflow-x: auto; background: var(--surface); padding: 12px; border: 1px solid var(--rule); }
pre code { padding: 0; }
pre.plain { white-space: pre-wrap; font: inherit; overflow-x: visible; }
hr { border: 0; border-top: 1px solid var(--rule); margin: 32px 0; }
table { border-collapse: collapse; display: block; overflow-x: auto; }
th, td { border: 1px solid var(--rule); padding: 4px 8px; text-align: left; }
main img { max-width: 100%; height: auto; }
footer { max-width: 40rem; margin: 48px auto 0; padding-top: 16px; border-top: 1px solid var(--rule);
  color: var(--quiet); font-size: 14px; }
`.trim();

/**
 * SHARE_STYLE's CSP source, its SHA-256 in base64; a spec pins it to
 * the stylesheet, so a change to one without the other fails the gate.
 */
export const SHARE_STYLE_HASH = "'sha256-XS6elfBuZRiOQ+7Xwq941S1p8WJFKZmBQZ4BDxzsGfs='";

/**
 * Headers for every page on `/s/` and the one 404: a policy that allows
 * the one stylesheet and the share's own photos, from this origin, and
 * nothing else (no script, no frame, no form, no base, no `data:`
 * image since 2026-12-02: nothing on the page used it), never indexed,
 * no referrer sent on, and never cached, so Stop sharing takes effect
 * at the next load.
 */
export const SHARE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'content-type': 'text/html; charset=utf-8',
  'content-security-policy':
    `default-src 'none'; style-src ${SHARE_STYLE_HASH}; img-src 'self'; ` +
    "base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'x-robots-tag': 'noindex, nofollow',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'cache-control': 'private, no-store',
});

/**
 * The types a shared photo is served as (2026-12-02, #374): what the
 * copy step writes, JPEG, WebP or GIF. A copy of any other type is not
 * served. The type is the stored copy's, never the request's or a file
 * name's.
 */
export const SHARE_PHOTO_TYPES: readonly string[] = Object.freeze([
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

/**
 * Headers for a shared photo, `/s/<id>/f/<n>`, of `contentType`, or
 * undefined when that is not a type a photo is served as. The bytes are
 * never sniffed into anything else (`nosniff`), never run as a document
 * (`sandbox`, nothing allowed), never loaded by another site
 * (`same-origin`), never indexed, and no referrer sent on.
 *
 * Cached by the reader's own browser for an hour (`private`: no shared
 * cache, no CDN and not the Worker may keep it). The page's address for
 * it carries the copy's generation (`?v=`), so an Update that copies
 * another photo is a new address; a browser that already holds one may
 * show it again for up to that hour after Stop sharing, from its own
 * cache only, and only if asked for that address directly: the page is
 * never cached, so after Stop nothing leads to it.
 */
export function sharePhotoHeaders(contentType: unknown): Record<string, string> | undefined {
  if (typeof contentType !== 'string' || !SHARE_PHOTO_TYPES.includes(contentType)) {
    return undefined;
  }
  return { 'content-type': contentType, 'content-disposition': 'inline', ...FILE_HEADERS };
}

/** Every shared file's headers but its type and disposition. */
const FILE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'content-security-policy': "default-src 'none'; sandbox",
  'cross-origin-resource-policy': 'same-origin',
  'x-content-type-options': 'nosniff',
  'x-robots-tag': 'noindex, nofollow',
  'referrer-policy': 'no-referrer',
  'cache-control': 'private, max-age=3600',
});

/** The type a shared PDF is served as (2026-12-03, #374, step 5). */
export const SHARE_PDF_TYPE = 'application/pdf';

/** The most characters of a PDF's download name before its `.pdf`. */
export const SHARE_DOWNLOAD_NAME_MAX = 100;

/**
 * What a download name may not hold: C0 and C1 controls (CR and LF
 * among them), the soft hyphen, the line and paragraph separators, the
 * marks that turn text right to left or hide it (a name could otherwise
 * read as `menu<U+202E>fdp.exe`), zero-width characters and the byte order
 * mark. Each becomes a space.
 */
const UNSEEN =
  /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]/g;
/** Half of a surrogate pair with no other half: no character at all. */
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
/** What a file system or a path reads as more than a name. */
const SEPARATORS = /[/\\:*?"<>|]/g;
/** The characters the plain `filename="..."` keeps; any other run is `_`. */
const ASCII_KEPT = /[^A-Za-z0-9 ._()+,-]+/g;

/**
 * A shared PDF's download name (2026-12-03, #374, step 5), from `name`,
 * its link's words in the note, which can be anything Eric typed:
 * `utf8`, the name as he wrote it made safe, and `ascii`, the same in
 * plain letters for the header's `filename="..."`. Both end in `.pdf`
 * (one already there is not doubled), neither starts or ends with a
 * dot or a space, and each falls back to `file-<n>.pdf` when nothing
 * is left. Unseen and control characters become spaces, path and
 * reserved characters `_`, runs of space one space; the name is cut to
 * SHARE_DOWNLOAD_NAME_MAX characters, never inside a character.
 * Running it again on `utf8` gives the same names, which is how the
 * Worker rebuilds the header (`shareDownloadNameOf`).
 */
export function shareDownloadName(name: unknown, n: number): { utf8: string; ascii: string } {
  const fallback = Number.isSafeInteger(n) && n >= 1 && n <= 99 ? `file-${n}` : 'file';
  const trim = (s: string) => s.replace(/^[\s.]+/, '').replace(/[\s.]+$/, '');
  let base = (typeof name === 'string' ? name : '')
    .replace(LONE_SURROGATE, '')
    .normalize('NFC')
    .replace(UNSEEN, ' ')
    .replace(SEPARATORS, '_')
    .replace(/\s+/g, ' ');
  base = trim(trim(base).replace(/\.pdf$/i, ''));
  const chars = Array.from(base);
  if (chars.length > SHARE_DOWNLOAD_NAME_MAX) {
    base = trim(chars.slice(0, SHARE_DOWNLOAD_NAME_MAX).join(''));
  }
  base ||= fallback;
  let ascii = base
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(ASCII_KEPT, '_')
    .slice(0, SHARE_DOWNLOAD_NAME_MAX)
    .replace(/^[\s._]+/, '')
    .replace(/[\s._]+$/, '');
  if (!/[A-Za-z0-9]/.test(ascii)) ascii = fallback;
  return { utf8: `${base}.pdf`, ascii: `${ascii}.pdf` };
}

/** `text` as RFC 5987 writes a value: UTF-8, every byte but its attr-chars as `%XX`. */
function rfc5987(text: string): string {
  return encodeURIComponent(text).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/**
 * The `Content-Disposition` of shared PDF n named `name`: always
 * `attachment`, so it is saved and never shown on the app's origin,
 * with the plain name for old browsers and the UTF-8 one (RFC 6266,
 * RFC 5987) for the rest. Whatever `name` holds, the value is only
 * the letters, digits and marks `shareDownloadName` and `rfc5987`
 * keep: no quote, backslash, semicolon, CR or LF can reach it.
 */
export function shareDownloadDisposition(name: unknown, n: number): string {
  const { utf8, ascii } = shareDownloadName(name, n);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${rfc5987(utf8)}`;
}

/** Exactly what `shareDownloadDisposition` writes, its UTF-8 name captured. */
const DISPOSITION =
  /^attachment; filename="[A-Za-z0-9 ._()+,-]+\.pdf"; filename\*=UTF-8''((?:[A-Za-z0-9._~-]|%[0-9A-F]{2})+)$/;

/**
 * The UTF-8 name in a `Content-Disposition` of the shape
 * `shareDownloadDisposition` writes, or undefined for any other value.
 * The Worker reads the function's header with this and builds its own
 * from the name (`sharePdfHeaders`), so what it sends on is always what
 * it built, never the function's text.
 */
export function shareDownloadNameOf(disposition: unknown): string | undefined {
  if (typeof disposition !== 'string') return undefined;
  const m = DISPOSITION.exec(disposition);
  if (!m) return undefined;
  try {
    return decodeURIComponent(m[1]!);
  } catch {
    return undefined;
  }
}

/**
 * Headers for shared PDF n (2026-12-03, #374, step 5), named `name`,
 * when `contentType` is a PDF's, else undefined. The photo's headers
 * but for the disposition: `attachment`, always, so a PDF is saved and
 * never rendered on the app's origin, where a script inside it could
 * run; nothing in it is removed, and the app says so before sharing.
 */
export function sharePdfHeaders(
  contentType: unknown,
  name: unknown,
  n: number,
): Record<string, string> | undefined {
  if (contentType !== SHARE_PDF_TYPE) return undefined;
  return {
    'content-type': SHARE_PDF_TYPE,
    'content-disposition': shareDownloadDisposition(name, n),
    ...FILE_HEADERS,
  };
}

/** A whole page: the shell around `main`, with `head` before the stylesheet. */
export function page(title: string, main: string, head = ''): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(title)}</title>
${head}<style>${SHARE_STYLE}</style>
</head>
<body>
<main>
${main}</main>
<footer>Shared from Mossgoblin</footer>
</body>
</html>
`;
}

/** The one page for a share that is not there, stopped, not shown here, or never was. */
export const NOT_FOUND_PAGE = page(
  'Not found',
  '<h1>Nothing here</h1>\n<p>This link does not lead to anything shared. It may have been ' +
    'stopped, or mistyped.</p>\n',
);

/** The page for a moment the shares cannot be read. */
export const UNAVAILABLE_PAGE = page(
  'Try again',
  '<h1>Not now</h1>\n<p>This could not be loaded just now. Try again in a minute.</p>\n',
);
