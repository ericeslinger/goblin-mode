import {
  NOT_FOUND_PAGE,
  SHARE_HEADERS,
  UNAVAILABLE_PAGE,
  shareDownloadDisposition,
  sharePdfHeaders,
  sharePhotoHeaders,
} from '../../../packages/schema/src/share-shell';
import { describe, expect, it, vi } from 'vitest';
import worker, { functionFor } from './index';
import { isSharePath, serveShare } from './share-route';

const ID = 'AbCdEfGhIjKlMnOpQrStUvWxYz012-_9';
const get = (path: string, init: RequestInit = {}) =>
  new Request(`https://notes.example${path}`, init);
const PAGE = '<!doctype html><h1>Glaze</h1>';

/** A function that answers `status` with `body`, recording what it was sent. */
function fn(status: number, body = PAGE, headers: Record<string, string> = {}) {
  return vi.fn(async (_r: Request) => new Response(body, { status, headers }));
}

/** Every header of `res` as the page's own, and nothing else. */
function expectPageHeaders(res: Response, more: Record<string, string> = {}) {
  expect(Object.fromEntries(res.headers)).toEqual({ ...SHARE_HEADERS, ...more });
}

describe('the /s route', () => {
  it('is /s and everything under it, nothing else', () => {
    expect(isSharePath(`/s/${ID}`)).toBe(true);
    expect(isSharePath('/s')).toBe(true);
    expect(isSharePath('/share')).toBe(false);
    expect(isSharePath('/settings')).toBe(false);
    expect(isSharePath('/reader/s/feed')).toBe(false);
    // In the route table, so the e2e static server forwards it too.
    expect(functionFor(`/s/${ID}`)).toBe('publicShare');
  });

  it('forwards a well-formed id to the function, sending nothing of the reader’s', async () => {
    const forward = fn(200);
    const res = await serveShare(
      get(`/s/${ID}`, { headers: { cookie: 'a=b', authorization: 'Bearer x' } }),
      forward,
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(PAGE);
    const sent = forward.mock.calls[0][0];
    expect(sent.url).toBe(`https://notes.example/s/${ID}`);
    expect(sent.headers.get('cookie')).toBeNull();
    expect(sent.headers.get('authorization')).toBeNull();
    expectPageHeaders(res);
  });

  it('puts the page’s own headers on what comes back, whatever the function sent', async () => {
    const res = await serveShare(
      get(`/s/${ID}`),
      fn(200, PAGE, {
        'content-security-policy': 'default-src *',
        'access-control-allow-origin': '*',
        'cache-control': 'public, max-age=3600',
        'set-cookie': 'x=y',
      }),
    );
    expectPageHeaders(res);
  });

  it('refuses a malformed id itself, with the one 404, before forwarding', async () => {
    const forward = fn(200);
    for (const p of ['/s/nope', '/s/', '/s', `/s/${ID}/more`, `/s/${ID}x`, '/s/..%2F..%2Fusers']) {
      const res = await serveShare(get(p), forward);
      expect(res.status).toBe(404);
      expect(await res.text()).toBe(NOT_FOUND_PAGE);
      expectPageHeaders(res);
    }
    expect(forward).not.toHaveBeenCalled();
  });

  it('answers the function’s 404 with the same bytes, and anything else as unavailable', async () => {
    const notThere = await serveShare(get(`/s/${ID}`), fn(404, 'Cloud Run says not found'));
    expect(notThere.status).toBe(404);
    expect(await notThere.text()).toBe(NOT_FOUND_PAGE);
    for (const status of [500, 502, 403, 302]) {
      const res = await serveShare(get(`/s/${ID}`), fn(status, 'stack trace'));
      expect(res.status).toBe(503);
      expect(await res.text()).toBe(UNAVAILABLE_PAGE);
      expectPageHeaders(res, { 'retry-after': '60' });
    }
    const down = await serveShare(get(`/s/${ID}`), async () => Promise.reject(new Error('x')));
    expect(down.status).toBe(503);
    expect((await serveShare(get(`/s/${ID}`), undefined)).status).toBe(503);
  });

  it('takes HEAD with no body and refuses anything but GET and HEAD', async () => {
    const head = await serveShare(get(`/s/${ID}`, { method: 'HEAD' }), fn(200));
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
    const forward = fn(200);
    const post = await serveShare(get(`/s/${ID}`, { method: 'POST', body: 'x' }), forward);
    expect(post.status).toBe(405);
    expect(post.headers.get('allow')).toBe('GET, HEAD');
    expect(forward).not.toHaveBeenCalled();
  });

  it('is the Worker’s, ahead of the app shell, sent to FUNCTIONS_ORIGIN', async () => {
    const assets = { fetch: vi.fn(async () => new Response('app shell')) };
    const real = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation((async () => new Response(PAGE)) as unknown as typeof fetch);
    try {
      const env = {
        ASSETS: assets as unknown as Fetcher,
        FUNCTIONS_ORIGIN: 'https://fns.example',
      };
      const res = await worker.fetch(get(`/s/${ID}`), env);
      expect(res.status).toBe(200);
      expect(assets.fetch).not.toHaveBeenCalled();
      expect(String(real.mock.calls[0][0])).toBe(`https://fns.example/publicShare/s/${ID}`);
      // Never from or into Cloudflare's cache.
      expect((real.mock.calls[0][1] as RequestInit).cache).toBe('no-store');
      const bad = await worker.fetch(get('/s/bad'), env);
      expect(bad.status).toBe(404);
      expect(real).toHaveBeenCalledTimes(1);
    } finally {
      real.mockRestore();
    }
  });
});

describe('a shared photo, /s/<id>/f/<n> (#374, step 3)', () => {
  const PHOTO = `/s/${ID}/f/1`;
  const BYTES = '\xff\xd8\xff\xe0 jpeg bytes';
  const jpeg = (headers: Record<string, string> = {}) =>
    fn(200, BYTES, { 'content-type': 'image/jpeg', ...headers });

  it('forwards only the checked path: no query, nothing of the reader’s', async () => {
    const forward = jpeg();
    const res = await serveShare(
      get(`${PHOTO}?v=1764700000000001&x=../../users`, {
        headers: { cookie: 'a=b', authorization: 'Bearer x', range: 'bytes=0-1' },
      }),
      forward,
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(BYTES);
    const sent = forward.mock.calls[0][0];
    expect(sent.url).toBe(`https://notes.example${PHOTO}`);
    expect(sent.method).toBe('GET');
    for (const h of ['cookie', 'authorization', 'range']) expect(sent.headers.get(h)).toBeNull();
  });

  it('passes the body with only the photo headers for the type the function said', async () => {
    for (const type of ['image/jpeg', 'image/webp', 'image/gif']) {
      const res = await serveShare(
        get(PHOTO),
        fn(200, BYTES, {
          'content-type': type,
          'content-security-policy': 'default-src *',
          'access-control-allow-origin': '*',
          'cache-control': 'public, max-age=31536000',
          'set-cookie': 'x=y',
          'content-disposition': 'attachment; filename="x.html"',
          'x-powered-by': 'Express',
          etag: '"abc"',
        }),
      );
      expect(res.status).toBe(200);
      expect(Object.fromEntries(res.headers)).toEqual(sharePhotoHeaders(type));
      expect(res.headers.get('cache-control')).toBe('private, max-age=3600');
    }
  });

  it('refuses a 200 of any other type as unavailable, never passing it on', async () => {
    for (const type of [
      'text/html',
      'image/svg+xml',
      'application/pdf; x=y',
      'APPLICATION/PDF',
      'image/png',
      '',
    ]) {
      const res = await serveShare(
        get(PHOTO),
        fn(200, '<script>x</script>', { 'content-type': type }),
      );
      expect(res.status).toBe(503);
      expect(await res.text()).toBe(UNAVAILABLE_PAGE);
      expectPageHeaders(res, { 'retry-after': '60' });
    }
  });

  it('answers the function’s 404 with the page’s one 404, the same bytes', async () => {
    const res = await serveShare(get(PHOTO), fn(404, 'Cloud Run says not found'));
    const page = await serveShare(get(`/s/${ID}`), fn(404, 'other words'));
    expect(res.status).toBe(404);
    expect(await res.text()).toBe(NOT_FOUND_PAGE);
    expect(Object.fromEntries(res.headers)).toEqual(Object.fromEntries(page.headers));
    expectPageHeaders(res);
  });

  it('refuses a malformed photo path itself, with the one 404, before forwarding', async () => {
    const forward = jpeg();
    for (const p of [
      `/s/${ID}/f/0`,
      `/s/${ID}/f/21`,
      `/s/${ID}/f/01`,
      `/s/${ID}/f/${'9'.repeat(40)}`,
      `/s/${ID}/f/1/`,
      `/s/${ID}/f/1/..`,
      `/s/${ID}/f/%31`,
      `/s/${ID}%2Ff%2F1`,
      `/s/${ID}/f%2F1`,
      `/s/${ID}//f/1`,
      `/s/${ID}/f/1%2F..%2F..`,
      `/s/${ID}/f/`,
      `/s/${ID}/F/1`,
      `/s/${ID}x/f/1`,
    ]) {
      const res = await serveShare(get(p), forward);
      expect(res.status, p).toBe(404);
      expect(await res.text()).toBe(NOT_FOUND_PAGE);
      expectPageHeaders(res);
    }
    expect(forward).not.toHaveBeenCalled();
  });

  it('forwards a path whose dot segments the URL resolves to a photo’s, as that photo’s', async () => {
    const forward = jpeg();
    await serveShare(get(`/s/${ID}/f/7/../1`), forward);
    expect(forward.mock.calls[0][0].url).toBe(`https://notes.example${PHOTO}`);
  });

  it('takes HEAD with the headers and no body, and refuses anything but GET and HEAD', async () => {
    const head = await serveShare(get(PHOTO, { method: 'HEAD' }), jpeg());
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
    expect(Object.fromEntries(head.headers)).toEqual(sharePhotoHeaders('image/jpeg'));
    const forward = jpeg();
    for (const method of ['POST', 'PUT', 'DELETE', 'OPTIONS']) {
      const res = await serveShare(get(PHOTO, { method }), forward);
      expect(res.status).toBe(405);
      expect(res.headers.get('allow')).toBe('GET, HEAD');
    }
    expect(forward).not.toHaveBeenCalled();
  });

  it('says unavailable when the function cannot be reached', async () => {
    const down = await serveShare(get(PHOTO), async () => Promise.reject(new Error('x')));
    expect(down.status).toBe(503);
    expect((await serveShare(get(PHOTO), undefined)).status).toBe(503);
  });
});

describe('a shared PDF, /s/<id>/f/<n> (step 5, 2026-12-03)', () => {
  const FILE = `/s/${ID}/f/3`;
  const BYTES = '%PDF-1.7 bytes';
  const pdf = (disposition?: string, more: Record<string, string> = {}) =>
    fn(200, BYTES, {
      'content-type': 'application/pdf',
      ...(disposition === undefined ? {} : { 'content-disposition': disposition }),
      ...more,
    });

  it('passes the body as a download with headers it built, the name read back from the function’s', async () => {
    for (const name of ['Kiln log', 'Crème brûlée', '日本語', '100% "sure"; a\\b']) {
      const sent = shareDownloadDisposition(name, 3);
      const res = await serveShare(
        get(FILE),
        pdf(sent, {
          'content-security-policy': 'default-src *',
          'set-cookie': 'x=y',
          'access-control-allow-origin': '*',
          'x-powered-by': 'Express',
        }),
      );
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(BYTES);
      expect(Object.fromEntries(res.headers)).toEqual(sharePdfHeaders('application/pdf', name, 3));
      expect(res.headers.get('content-disposition')).toBe(sent);
    }
  });

  it('never passes a disposition it did not build: anything else is file-<n>.pdf', async () => {
    const fallback = sharePdfHeaders('application/pdf', '', 3);
    for (const disposition of [
      undefined,
      '',
      'inline',
      'inline; filename="x.pdf"',
      'attachment; filename="x.html"',
      `attachment; filename="x.pdf"; filename*=UTF-8''x.pdf; foo=bar`,
      `attachment; filename="x.pdf"; filename*=UTF-8''%FF.pdf`,
      `attachment; filename="a.pdf"; filename*=UTF-8''..%2F..%2Fx.pdf, inline`,
    ]) {
      const res = await serveShare(get(FILE), pdf(disposition));
      expect(res.status, String(disposition)).toBe(200);
      expect(Object.fromEntries(res.headers)).toEqual(fallback);
    }
    // A name the function should never have sent is made safe all the same.
    const odd = `attachment; filename="a.pdf"; filename*=UTF-8''..%2F..%2Fx%0D%0Ay.pdf`;
    const res = await serveShare(get(FILE), pdf(odd));
    expect(res.headers.get('content-disposition')).toBe(
      `attachment; filename="x y.pdf"; filename*=UTF-8''_.._x%20y.pdf`,
    );
  });

  it('gives a photo no attachment, and a PDF no inline: the type decides, nothing else', async () => {
    const photo = await serveShare(
      get(FILE),
      fn(200, 'jpeg', {
        'content-type': 'image/jpeg',
        'content-disposition': shareDownloadDisposition('x', 3),
      }),
    );
    expect(photo.headers.get('content-disposition')).toBe('inline');
    const head = await serveShare(
      get(FILE, { method: 'HEAD' }),
      pdf(shareDownloadDisposition('x', 3)),
    );
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
    expect(head.headers.get('content-disposition')).toMatch(/^attachment; /);
    expect(head.headers.get('x-content-type-options')).toBe('nosniff');
  });
});
