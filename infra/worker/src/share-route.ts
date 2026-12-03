// `/s/<shareId>`, a note's public page (2026-11-26; DESIGN.md, Sharing a
// public copy). Rendered by the `publicShare` function, not here: a
// note's markdown can take more CPU than a Worker request is allowed.
// The Worker does the cheap part. It answers anything but GET or HEAD
// with 405 and a malformed path with the one 404 itself, forwards the
// rest, and puts the page's own headers on whatever comes back: the
// page, or the same 404 bytes, or a 503 to try again, never anything
// else the function's host might say.
//
// Since 2026-12-02 (#374, part 2 step 3) also a shared photo,
// `/s/<shareId>/f/<n>`, served by the same function. Only that exact
// path goes on, rebuilt from the checked id and number, with no query
// and nothing of the reader's (no cookie, no range). A 200 comes back
// with the function's body and only the photo headers of
// `sharePhotoHeaders` for the type it said, which must be a photo
// type; never the page's headers, never anything else of the
// function's. A 404 is the page's one 404, the same bytes.
//
// Since 2026-12-03 (step 5) also a shared PDF at the same address: a
// 200 of type `application/pdf` comes back with `sharePdfHeaders`,
// built here. Its download name is read back from the function's
// `Content-Disposition` only when that is exactly the shape the shared
// module writes (`shareDownloadNameOf`), and the header is then built
// again from the name by the same pure function, which makes any text
// safe; anything else gets `file-<n>.pdf`. So the disposition this
// sends is always one it built, `attachment`, and only for a PDF.
import {
  NOT_FOUND_PAGE,
  SHARE_HEADERS,
  SHARE_PDF_TYPE,
  UNAVAILABLE_PAGE,
  shareDownloadNameOf,
  shareFileOf,
  shareIdOf,
  sharePdfHeaders,
  sharePhotoHeaders,
} from '../../../packages/schema/src/share-shell';

export { isSharePath } from '../../../packages/schema/src/share-shell';

/**
 * Answers `request` on `/s/...`; `forward` sends it on to the function
 * (undefined when FUNCTIONS_ORIGIN is not set).
 */
export async function serveShare(
  request: Request,
  forward: ((request: Request) => Promise<Response>) | undefined,
): Promise<Response> {
  const head = request.method === 'HEAD';
  const answer = (status: number, html: string | null, more: Record<string, string> = {}) =>
    new Response(head ? null : html, { status, headers: { ...SHARE_HEADERS, ...more } });
  if (request.method !== 'GET' && !head) return answer(405, 'GET only', { allow: 'GET, HEAD' });
  const url = new URL(request.url);
  const file = shareFileOf(url.pathname);
  if (!file && !shareIdOf(url.pathname)) return answer(404, NOT_FOUND_PAGE);
  if (!forward) return answer(503, UNAVAILABLE_PAGE, { 'retry-after': '60' });
  // A photo's address is rebuilt from what was checked; the page's goes
  // on as it came, as before.
  const sent = file ? new URL(`/s/${file.id}/f/${file.n}`, url).toString() : request.url;
  let upstream: Response;
  try {
    // Nothing of the reader's goes on: no cookie, no credentials.
    upstream = await forward(new Request(sent, { method: request.method }));
  } catch {
    return answer(503, UNAVAILABLE_PAGE, { 'retry-after': '60' });
  }
  if (upstream.status === 200) {
    if (!file) {
      return new Response(head ? null : upstream.body, { status: 200, headers: SHARE_HEADERS });
    }
    const type = upstream.headers.get('content-type');
    const headers =
      type === SHARE_PDF_TYPE
        ? sharePdfHeaders(
            type,
            shareDownloadNameOf(upstream.headers.get('content-disposition')),
            file.n,
          )
        : sharePhotoHeaders(type);
    if (headers) return new Response(head ? null : upstream.body, { status: 200, headers });
  }
  await upstream.body?.cancel();
  if (upstream.status === 404) return answer(404, NOT_FOUND_PAGE);
  return answer(503, UNAVAILABLE_PAGE, { 'retry-after': '60' });
}
