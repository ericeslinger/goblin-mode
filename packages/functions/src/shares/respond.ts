// How publicShare sends an answer (http.ts), apart from the SDKs so a
// spec can drive it (review of #382, 2026-12-03): the page or the 404
// as a body, a HEAD with none, and a photo streamed from its copy.
import type { Readable } from 'node:stream';
import { NOT_FOUND_PAGE, SHARE_HEADERS, UNAVAILABLE_PAGE } from '@mossgoblin/schema';
import type { ShareAnswer } from './page';

/** What `respond` needs of Express's response; a Writable it pipes into. */
export type ShareResponse = NodeJS.WritableStream & {
  readonly headersSent: boolean;
  status(code: number): ShareResponse;
  set(headers: Record<string, string>): ShareResponse;
  removeHeader(name: string): void;
  send(body: string): unknown;
  end(): unknown;
  destroy(): unknown;
};

/** Whether a Storage read failed because the object is not there. */
export function isGone(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === 404 || code === '404';
}

/**
 * Sends `answer` on `res`. A photo's copy (GET only; HEAD sends its
 * headers alone) is opened with `open` and piped, and:
 * - a copy gone by the time it is read is the one 404, the page's
 *   bytes and headers, every photo header taken off first;
 * - any other read error before the headers are sent is the 503 the
 *   page sends when Storage or Firestore is down (review of #382: it
 *   was the 404, which told a reader the photo did not exist);
 * - an error after the headers cuts the response off;
 * - a reader who goes away closes the response, and the copy's read
 *   stream is destroyed with it, never left open on its socket
 *   (review of #382).
 */
export function respond(
  method: string,
  res: ShareResponse,
  answer: ShareAnswer,
  open: () => Readable,
  warn: (message: string, detail?: unknown) => void,
): void {
  res.status(answer.status).set(answer.headers);
  if (answer.copy && method === 'GET') {
    const stream = open();
    stream.on('error', (err) => {
      warn('publicShare: a photo could not be read', { err: String(err) });
      if (res.headersSent) {
        res.destroy();
        return;
      }
      for (const name of Object.keys(answer.headers)) res.removeHeader(name);
      if (isGone(err)) {
        res
          .status(404)
          .set({ ...SHARE_HEADERS })
          .send(NOT_FOUND_PAGE);
      } else {
        res
          .status(503)
          .set({ ...SHARE_HEADERS, 'retry-after': '60' })
          .send(UNAVAILABLE_PAGE);
      }
    });
    res.once('close', () => stream.destroy());
    stream.pipe(res);
  } else if (answer.body === null) res.end();
  else res.send(answer.body);
}
