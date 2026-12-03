import { PassThrough, Writable } from 'node:stream';
import { NOT_FOUND_PAGE, SHARE_HEADERS, UNAVAILABLE_PAGE } from '@mossgoblin/schema';
import { describe, expect, it, vi } from 'vitest';
import type { ShareAnswer } from './page';
import { isGone, respond, type ShareResponse } from './respond';

/**
 * Express's response as far as `respond` uses it: a Writable that
 * keeps its status, headers and bytes, and sends its headers with the
 * first byte, as Node does.
 */
class FakeResponse extends Writable {
  statusCode = 200;
  headers: Record<string, string> = {};
  chunks: Buffer[] = [];
  sent: string | undefined;
  headersSent = false;
  ended = false;

  constructor() {
    super({
      write: (chunk: Buffer, _enc, done) => {
        this.headersSent = true;
        this.chunks.push(Buffer.from(chunk));
        done();
      },
    });
  }
  status(code: number): this {
    this.statusCode = code;
    return this;
  }
  set(headers: Record<string, string>): this {
    Object.assign(this.headers, headers);
    return this;
  }
  removeHeader(name: string): void {
    delete this.headers[name];
  }
  send(body: string): this {
    this.headersSent = true;
    this.sent = body;
    this.end();
    return this;
  }
  override end(...args: unknown[]): this {
    this.ended = true;
    return super.end(...(args as [])) as this;
  }
  body(): string {
    return Buffer.concat(this.chunks).toString('latin1');
  }
}

const PHOTO_HEADERS = {
  'content-type': 'image/jpeg',
  'content-disposition': 'inline',
  'cache-control': 'private, max-age=3600',
  'content-length': '4',
};
const PHOTO: ShareAnswer = {
  status: 200,
  headers: PHOTO_HEADERS,
  body: null,
  copy: { shareId: 'id', name: '1', generation: '7', size: 4 },
};
const tick = () => new Promise((done) => setImmediate(done));

function run(method: string, answer: ShareAnswer, stream = new PassThrough()) {
  const res = new FakeResponse();
  const open = vi.fn(() => stream);
  const warn = vi.fn();
  respond(method, res as unknown as ShareResponse, answer, open, warn);
  return { res, open, warn, stream };
}

describe('respond (review of #382)', () => {
  it('streams a photo with its own headers', async () => {
    const { res, open, stream } = run('GET', PHOTO);
    expect(open).toHaveBeenCalledTimes(1);
    stream.end(Buffer.from('JPEG'));
    await tick();
    expect(res.statusCode).toBe(200);
    expect(res.headers).toEqual(PHOTO_HEADERS);
    expect(res.body()).toBe('JPEG');
    expect(res.ended).toBe(true);
  });

  it('answers HEAD with the headers alone, never opening the copy', () => {
    const { res, open } = run('HEAD', PHOTO);
    expect(open).not.toHaveBeenCalled();
    expect(res.headers).toEqual(PHOTO_HEADERS);
    expect(res.ended).toBe(true);
    expect(res.sent).toBeUndefined();
    const page = run('HEAD', { status: 200, headers: { ...SHARE_HEADERS }, body: null });
    expect(page.res.ended).toBe(true);
    expect(page.res.sent).toBeUndefined();
  });

  it('sends a page or the 404 as its body', () => {
    const { res, open } = run('GET', { status: 404, headers: { ...SHARE_HEADERS }, body: 'x' });
    expect(open).not.toHaveBeenCalled();
    expect([res.statusCode, res.sent]).toEqual([404, 'x']);
    expect(res.headers).toEqual(SHARE_HEADERS);
  });

  it('a copy gone by the time it is read is the one 404, every photo header taken off', async () => {
    const { res, stream, warn } = run('GET', PHOTO);
    stream.destroy(Object.assign(new Error('No such object'), { code: 404 }));
    await tick();
    expect(res.statusCode).toBe(404);
    expect(res.headers).toEqual(SHARE_HEADERS);
    expect(res.sent).toBe(NOT_FOUND_PAGE);
    expect(warn).toHaveBeenCalled();
  });

  it('any other read error before the headers is the 503 to try again, not the 404', async () => {
    for (const err of [
      Object.assign(new Error('backend'), { code: 503 }),
      Object.assign(new Error('boom'), { code: 500 }),
      Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }),
      new Error('no credentials'),
    ]) {
      const { res, stream } = run('GET', PHOTO);
      stream.destroy(err);
      await tick();
      expect(res.statusCode, err.message).toBe(503);
      expect(res.headers).toEqual({ ...SHARE_HEADERS, 'retry-after': '60' });
      expect(res.sent).toBe(UNAVAILABLE_PAGE);
    }
  });

  it('an error after the headers cuts the response off', async () => {
    const { res, stream } = run('GET', PHOTO);
    stream.write(Buffer.from('JP'));
    await tick();
    expect(res.headersSent).toBe(true);
    stream.destroy(new Error('reset'));
    await tick();
    expect(res.destroyed).toBe(true);
    expect(res.sent).toBeUndefined();
    expect(res.statusCode).toBe(200);
  });

  it('a reader who goes away takes the copy’s read stream with it', async () => {
    const { res, stream } = run('GET', PHOTO);
    stream.write(Buffer.from('JP'));
    await tick();
    expect(stream.destroyed).toBe(false);
    res.destroy();
    await tick();
    expect(stream.destroyed).toBe(true);
  });

  it('reads only a not-found code as gone', () => {
    expect(isGone({ code: 404 })).toBe(true);
    expect(isGone({ code: '404' })).toBe(true);
    for (const other of [{ code: 403 }, { code: 503 }, new Error('x'), null, undefined]) {
      expect(isGone(other)).toBe(false);
    }
  });
});
