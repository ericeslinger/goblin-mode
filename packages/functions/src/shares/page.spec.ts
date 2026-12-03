import { createHash } from 'node:crypto';
import {
  NOT_FOUND_PAGE,
  SHARE_HEADERS,
  SHARE_STYLE,
  SHARE_STYLE_HASH,
  SHARE_FILE_PDF_MAX_BYTES,
  UNAVAILABLE_PAGE,
  sharePdfHeaders,
  sharePhotoHeaders,
} from '@mossgoblin/schema';
import { describe, expect, it, vi } from 'vitest';
import {
  type CopyObject,
  type PublicShare,
  type ShareCopies,
  answerShare,
  loadShare,
  recipeJsonLd,
  renderSharePage,
  scriptJson,
  servedCopy,
} from './page';

const ID = 'AbCdEfGhIjKlMnOpQrStUvWxYz012-_9';
const OTHER = 'ZZCdEfGhIjKlMnOpQrStUvWxYz012-_9';
const OWNER = 'owner-uid-123';

/** A share's document as the admin SDK reads it. */
const doc = (fields: Record<string, unknown>) => ({
  owner: OWNER,
  noteId: 'noteIdXYZ',
  sharedAt: { seconds: 1 },
  updatedAt: { seconds: 1 },
  ...fields,
});

/** A reader that answers `docs` by id, nothing for any other, recording its calls. */
const reader = (docs: Record<string, Record<string, unknown>>) =>
  vi.fn(async (id: string) => docs[id]);

const GLAZE = doc({ kind: 'note', title: 'Glaze recipe', body: 'Two parts *feldspar*.' });
const GRATIN_BODY =
  '## Ingredients\n\n- 1 kg potatoes, sliced\n- 300 ml *cream*\n- 1 clove garlic\n\n' +
  '## Method\n\n1. Heat the oven to 180C.\n2. Layer the potatoes & pour the cream over.\n' +
  '3. Bake 1 hour.\n\n## Notes\n\nGood with </script> salad.';

describe('loadShare', () => {
  it('reads the copy, and only what is shown', async () => {
    expect(await loadShare(ID, reader({ [ID]: GLAZE }), OWNER)).toEqual({
      kind: 'note',
      title: 'Glaze recipe',
      body: 'Two parts *feldspar*.',
    });
  });

  it('checks the id by shape before any read', async () => {
    const read = reader({ [ID]: GLAZE });
    for (const bad of ['', 'short', `${ID}x`, '..%2F..%2Fusers', `${ID.slice(1)}/`]) {
      expect(await loadShare(bad, read, OWNER)).toBe('missing');
    }
    expect(read).not.toHaveBeenCalled();
  });

  it('shows only the deployment owner’s shares', async () => {
    const stranger = doc({ kind: 'note', title: 'Spam', body: 'buy now', owner: 'someone-else' });
    expect(await loadShare(ID, reader({ [ID]: stranger }), OWNER)).toBe('missing');
    // With no owner set, nothing is shown.
    expect(await loadShare(ID, reader({ [ID]: GLAZE }), undefined)).toBe('missing');
  });

  it('says missing for one not there or of another shape, unavailable when it cannot read', async () => {
    expect(await loadShare(OTHER, reader({}), OWNER)).toBe('missing');
    const odd = doc({ kind: 'concept', title: 'x', body: '' });
    expect(await loadShare(ID, reader({ [ID]: odd }), OWNER)).toBe('missing');
    const down = vi.fn(async () => Promise.reject(new Error('unavailable')));
    expect(await loadShare(ID, down, OWNER)).toBe('unavailable');
  });

  it('keeps a recipe’s source only when it is an http or https link', async () => {
    const bad = doc({ kind: 'recipe', title: 'x', body: '', source: 'javascript:alert(1)' });
    expect(await loadShare(ID, reader({ [ID]: bad }), OWNER)).toEqual({
      kind: 'recipe',
      title: 'x',
      body: '',
    });
  });
});

describe('answerShare', () => {
  it('answers the page with a policy that allows its one stylesheet and nothing else', async () => {
    const res = await answerShare('GET', `/s/${ID}`, reader({ [ID]: GLAZE }), OWNER);
    expect(res.status).toBe(200);
    expect(res.headers).toEqual(SHARE_HEADERS);
    expect(res.headers['content-security-policy']).toBe(
      `default-src 'none'; style-src ${SHARE_STYLE_HASH}; img-src 'self'; ` +
        "base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    );
    expect(res.headers['x-robots-tag']).toBe('noindex, nofollow');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.headers).not.toHaveProperty('access-control-allow-origin');
    const html = res.body!;
    expect(html).toContain('<meta name="robots" content="noindex,nofollow">');
    expect(html).toContain('<meta property="og:title" content="Glaze recipe">');
    expect(html).not.toContain('og:description');
    expect(html).toContain('<p>Two parts <strong>feldspar</strong>.</p>');
    expect(html).toContain('<footer>Shared from Mossgoblin</footer>');
  });

  it('pins the style hash to the stylesheet the page carries', () => {
    const b64 = createHash('sha256').update(SHARE_STYLE).digest('base64');
    expect(SHARE_STYLE_HASH).toBe(`'sha256-${b64}'`);
    expect(renderSharePage({ kind: 'note', title: 't', body: '' })).toContain(
      `<style>${SHARE_STYLE}</style>`,
    );
  });

  it('carries no script, and names no owner, uid, note id or other share', async () => {
    const html = (await answerShare('GET', `/s/${ID}`, reader({ [ID]: GLAZE }), OWNER)).body!;
    expect(html).not.toMatch(/<script/i);
    for (const secret of [OWNER, 'noteIdXYZ', ID, OTHER, 'sharedAt']) {
      expect(html).not.toContain(secret);
    }
    expect(html).not.toMatch(/href="\//);
  });

  it('answers the same 404 for a share not there, a stranger’s, and a malformed id', async () => {
    const read = reader({ [ID]: GLAZE, [OTHER]: { ...GLAZE, owner: 'stranger' } });
    const paths = [`/s/${'A'.repeat(32)}`, `/s/${OTHER}`, '/s/nope', '/s/', '/s', `/s/${ID}/more`];
    for (const p of paths) {
      const res = await answerShare('GET', p, read, OWNER);
      expect({ status: res.status, body: res.body, headers: res.headers }).toEqual({
        status: 404,
        body: NOT_FOUND_PAGE,
        headers: SHARE_HEADERS,
      });
    }
    expect(NOT_FOUND_PAGE).not.toMatch(/<script|href=/i);
  });

  it('takes a trailing slash, and HEAD, and refuses anything but GET and HEAD', async () => {
    const read = reader({ [ID]: GLAZE });
    expect((await answerShare('GET', `/s/${ID}/`, read, OWNER)).status).toBe(200);
    const head = await answerShare('HEAD', `/s/${ID}`, read, OWNER);
    expect(head.status).toBe(200);
    expect(head.body).toBeNull();
    const post = await answerShare('POST', `/s/${ID}`, read, OWNER);
    expect(post.status).toBe(405);
    expect(post.headers['allow']).toBe('GET, HEAD');
  });

  it('says to try again when the share cannot be read', async () => {
    const down = vi.fn(async () => Promise.reject(new Error('x')));
    const res = await answerShare('GET', `/s/${ID}`, down, OWNER);
    expect(res.status).toBe(503);
    expect(res.headers['cache-control']).toBe('private, no-store');
  });

  it('escapes a hostile title and body', async () => {
    const evil = doc({
      kind: 'note',
      title: '</title><script>alert(1)</script>',
      body: '<img src=x onerror=alert(1)>\n\n[x](javascript:alert(1))',
    });
    const html = (await answerShare('GET', `/s/${ID}`, reader({ [ID]: evil }), OWNER)).body!;
    expect(html).not.toMatch(/<script|<img/i);
    expect(html).toContain('<title>&lt;/title&gt;&lt;script&gt;alert(1)&lt;/script&gt;</title>');
    expect(html).not.toContain('href="javascript');
  });
});

describe('a recipe’s page', () => {
  const recipe: PublicShare = {
    kind: 'recipe',
    title: 'Potato gratin',
    body: GRATIN_BODY,
    source: 'https://recipes.example/gratin',
  };

  it('says where it came from, by a link with no referrer', () => {
    expect(renderSharePage(recipe)).toContain(
      '<p class="from">From <a href="https://recipes.example/gratin" ' +
        'rel="noopener noreferrer nofollow">recipes.example</a></p>',
    );
  });

  it('carries schema.org Recipe JSON-LD from its Ingredients and Method', () => {
    expect(recipeJsonLd(recipe)).toEqual({
      '@context': 'https://schema.org',
      '@type': 'Recipe',
      name: 'Potato gratin',
      recipeIngredient: ['1 kg potatoes, sliced', '300 ml cream', '1 clove garlic'],
      recipeInstructions: [
        { '@type': 'HowToStep', text: 'Heat the oven to 180C.' },
        { '@type': 'HowToStep', text: 'Layer the potatoes & pour the cream over.' },
        { '@type': 'HowToStep', text: 'Bake 1 hour.' },
      ],
      isBasedOn: 'https://recipes.example/gratin',
    });
  });

  it('writes the JSON-LD so nothing in it can end the script element', () => {
    const json = scriptJson({ a: '</script><script>alert(1)</script>', b: '<!-- & \u2028\u2029' });
    expect(json).not.toMatch(/[<>&\u2028\u2029]/);
    expect(JSON.parse(json)).toEqual({
      a: '</script><script>alert(1)</script>',
      b: '<!-- & \u2028\u2029',
    });
    const html = renderSharePage({
      ...recipe,
      title: '</script><script>alert(1)</script>',
      body: '## Ingredients\n\n- </script><script>alert(2)</script>\n\n## Method\n\n1. <!--x',
    });
    expect(html.match(/<script/g)).toHaveLength(1);
    expect(html).toContain('<script type="application/ld+json">');
    expect(html.match(/<\/script>/g)).toHaveLength(1);
  });

  it('a plain note carries no JSON-LD', () => {
    expect(
      renderSharePage({ kind: 'note', title: 'x', body: '## Ingredients\n\n- a' }),
    ).not.toMatch(/<script/);
  });

  it('renders the largest body a share may hold well within the function’s time', () => {
    const body = 'Some words *here* and [a link](https://x.example)\n\n'.repeat(3_900);
    expect(body.length).toBeLessThanOrEqual(200_000);
    const started = Date.now();
    renderSharePage({ kind: 'note', title: 'Long', body });
    // 30 s is the function's timeout.
    expect(Date.now() - started).toBeLessThan(15_000);
  });

  it('checks the source’s scheme itself, whoever calls it', () => {
    for (const source of ['javascript:alert(1)', 'data:text/html,x', 'mailto:a@b.example', '/x']) {
      const html = renderSharePage({ ...recipe, source });
      expect(html).not.toContain(source);
      expect(html).not.toContain('class="from"');
      expect(recipeJsonLd({ ...recipe, source: undefined })).not.toHaveProperty('isBasedOn');
      expect(html).not.toContain('isBasedOn');
    }
  });
});

describe('a share’s photos (#374, step 3)', () => {
  const GEN = '1764700000000001';
  /** A copy as the copy step writes it: marked, naming its attachment. */
  const copyOf = (attachmentId: string, more: Partial<CopyObject> = {}): CopyObject => ({
    generation: GEN,
    contentType: 'image/jpeg',
    size: 2048,
    ...more,
    metadata: { mossgoblinShareCopy: 'true', attachmentId, ...more.metadata },
  });
  const FILES = [
    { attachmentId: 'att1', kind: 'image' },
    { attachmentId: 'att2', kind: 'image' },
    { attachmentId: 'att3', kind: 'image' },
    { attachmentId: 'pdf1', kind: 'pdf', name: 'Kiln log.pdf' },
  ];
  const KILN = doc({
    kind: 'note',
    title: 'Kiln',
    body: 'Before\n\n![The big jar](f:1)\n\n![Lid](f:2)\n\n![Glaze test](f:3)\n\n[Kiln log](f:4)',
    files: FILES,
  });
  /** Copies by `<share id>/<n>`, recording their reads. */
  const store = (objects: Record<string, CopyObject>) => {
    const copies = {
      list: vi.fn(async (id: string) => {
        const found = new Map<string, CopyObject>();
        for (const [key, value] of Object.entries(objects)) {
          if (key.startsWith(`${id}/`)) found.set(key.slice(id.length + 1), value);
        }
        return found;
      }),
      stat: vi.fn(async (id: string, name: string) => objects[`${id}/${name}`]),
    };
    return copies satisfies ShareCopies;
  };
  const ALL = {
    [`${ID}/1`]: copyOf('att1'),
    [`${ID}/2`]: copyOf('att2'),
    [`${ID}/3`]: copyOf('att3'),
    [`${ID}/4`]: copyOf('pdf1', { contentType: 'image/jpeg' }),
  };

  it('serves file n with the photo headers for its stored type, and no body of its own', async () => {
    for (const type of ['image/jpeg', 'image/webp', 'image/gif']) {
      const copies = store({ [`${ID}/2`]: copyOf('att2', { contentType: type }) });
      for (const method of ['GET', 'HEAD']) {
        const res = await answerShare(
          method,
          `/s/${ID}/f/2`,
          reader({ [ID]: KILN }),
          OWNER,
          copies,
        );
        expect(res).toEqual({
          status: 200,
          headers: { ...sharePhotoHeaders(type), 'content-length': '2048' },
          body: null,
          copy: { shareId: ID, name: '2', generation: GEN, size: 2048 },
        });
      }
    }
    const res = await answerShare('GET', `/s/${ID}/f/1`, reader({ [ID]: KILN }), OWNER, store(ALL));
    expect(res.headers).toMatchObject({
      'content-type': 'image/jpeg',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; sandbox",
      'cross-origin-resource-policy': 'same-origin',
      'x-robots-tag': 'noindex, nofollow',
      'referrer-policy': 'no-referrer',
      'cache-control': 'private, max-age=3600',
      'content-disposition': 'inline',
    });
    expect(res.headers).not.toHaveProperty('access-control-allow-origin');
  });

  it('answers every way a photo can fail with the one 404, byte for byte and header for header', async () => {
    const stranger = { ...KILN, owner: 'someone-else' };
    const odd = (files: unknown) => doc({ ...KILN, files });
    const cases: [
      string,
      Record<string, Record<string, unknown>>,
      Record<string, CopyObject>,
      string,
      string | undefined,
    ][] = [
      ['a share not there', {}, ALL, `/s/${ID}/f/1`, OWNER],
      ['a stranger’s share, its copy there', { [ID]: stranger }, ALL, `/s/${ID}/f/1`, OWNER],
      ['no owner set', { [ID]: KILN }, ALL, `/s/${ID}/f/1`, undefined],
      [
        'a share of a shape the page does not show',
        { [ID]: { ...KILN, kind: 'concept' } },
        ALL,
        `/s/${ID}/f/1`,
        OWNER,
      ],
      [
        'n past its files',
        { [ID]: KILN },
        { ...ALL, [`${ID}/5`]: copyOf('att1') },
        `/s/${ID}/f/5`,
        OWNER,
      ],
      ['n = 0', { [ID]: KILN }, ALL, `/s/${ID}/f/0`, OWNER],
      ['n = 21', { [ID]: KILN }, ALL, `/s/${ID}/f/21`, OWNER],
      ['a leading zero', { [ID]: KILN }, ALL, `/s/${ID}/f/01`, OWNER],
      ['a huge n', { [ID]: KILN }, ALL, `/s/${ID}/f/${'9'.repeat(40)}`, OWNER],
      ['a trailing slash', { [ID]: KILN }, ALL, `/s/${ID}/f/1/`, OWNER],
      ['a dot segment', { [ID]: KILN }, ALL, `/s/${ID}/f/1/..`, OWNER],
      ['an encoded n', { [ID]: KILN }, ALL, `/s/${ID}/f/%31`, OWNER],
      ['an encoded slash', { [ID]: KILN }, ALL, `/s/${ID}/f%2F1`, OWNER],
      ['a double slash', { [ID]: KILN }, ALL, `/s/${ID}//f/1`, OWNER],
      ['a pdf entry whose copy is a photo (step 5)', { [ID]: KILN }, ALL, `/s/${ID}/f/4`, OWNER],
      [
        'a photo entry whose copy is a PDF (step 5)',
        { [ID]: KILN },
        { [`${ID}/1`]: copyOf('att1', { contentType: 'application/pdf' }) },
        `/s/${ID}/f/1`,
        OWNER,
      ],
      [
        'a PDF copy over the cap (step 5)',
        { [ID]: KILN },
        {
          [`${ID}/4`]: copyOf('pdf1', {
            contentType: 'application/pdf',
            size: SHARE_FILE_PDF_MAX_BYTES + 1,
          }),
        },
        `/s/${ID}/f/4`,
        OWNER,
      ],
      [
        'a PDF copy of another attachment (step 5)',
        { [ID]: KILN },
        { [`${ID}/4`]: copyOf('att1', { contentType: 'application/pdf' }) },
        `/s/${ID}/f/4`,
        OWNER,
      ],
      [
        'a PDF copy with no mark (step 5)',
        { [ID]: KILN },
        {
          [`${ID}/4`]: {
            ...copyOf('pdf1', { contentType: 'application/pdf' }),
            metadata: { attachmentId: 'pdf1' },
          },
        },
        `/s/${ID}/f/4`,
        OWNER,
      ],
      ['no copy yet', { [ID]: KILN }, { [`${ID}/2`]: copyOf('att2') }, `/s/${ID}/f/1`, OWNER],
      [
        'a stale copy, of another attachment',
        { [ID]: KILN },
        { [`${ID}/1`]: copyOf('att2') },
        `/s/${ID}/f/1`,
        OWNER,
      ],
      [
        'a copy with no attachment named',
        { [ID]: KILN },
        { [`${ID}/1`]: { ...copyOf('att1'), metadata: { mossgoblinShareCopy: 'true' } } },
        `/s/${ID}/f/1`,
        OWNER,
      ],
      [
        'a copy with no mark',
        { [ID]: KILN },
        { [`${ID}/1`]: { ...copyOf('att1'), metadata: { attachmentId: 'att1' } } },
        `/s/${ID}/f/1`,
        OWNER,
      ],
      [
        'a copy marked otherwise',
        { [ID]: KILN },
        { [`${ID}/1`]: copyOf('att1', { metadata: { mossgoblinShareCopy: 'false' } }) },
        `/s/${ID}/f/1`,
        OWNER,
      ],
      [
        'a PNG copy',
        { [ID]: KILN },
        { [`${ID}/1`]: copyOf('att1', { contentType: 'image/png' }) },
        `/s/${ID}/f/1`,
        OWNER,
      ],
      [
        'an HTML copy',
        { [ID]: KILN },
        { [`${ID}/1`]: copyOf('att1', { contentType: 'text/html' }) },
        `/s/${ID}/f/1`,
        OWNER,
      ],
      [
        'an SVG copy',
        { [ID]: KILN },
        { [`${ID}/1`]: copyOf('att1', { contentType: 'image/svg+xml' }) },
        `/s/${ID}/f/1`,
        OWNER,
      ],
      [
        'a copy with no type',
        { [ID]: KILN },
        { [`${ID}/1`]: copyOf('att1', { contentType: undefined }) },
        `/s/${ID}/f/1`,
        OWNER,
      ],
      [
        'a type with a parameter',
        { [ID]: KILN },
        { [`${ID}/1`]: copyOf('att1', { contentType: 'image/jpeg; x=y' }) },
        `/s/${ID}/f/1`,
        OWNER,
      ],
      [
        'a generation that is not one',
        { [ID]: KILN },
        { [`${ID}/1`]: copyOf('att1', { generation: '1"><x' }) },
        `/s/${ID}/f/1`,
        OWNER,
      ],
      [
        'a size that is not one',
        { [ID]: KILN },
        { [`${ID}/1`]: copyOf('att1', { size: NaN }) },
        `/s/${ID}/f/1`,
        OWNER,
      ],
      [
        'an entry the schema refuses',
        { [ID]: odd([{ attachmentId: 'a/b', kind: 'image' }]) },
        { [`${ID}/1`]: copyOf('a/b') },
        `/s/${ID}/f/1`,
        OWNER,
      ],
      [
        'an entry of another kind',
        { [ID]: odd([{ attachmentId: 'att1', kind: 'video' }]) },
        ALL,
        `/s/${ID}/f/1`,
        OWNER,
      ],
      [
        'files not a list',
        { [ID]: odd({ 0: { attachmentId: 'att1', kind: 'image' } }) },
        ALL,
        `/s/${ID}/f/1`,
        OWNER,
      ],
      ['no files', { [ID]: GLAZE }, ALL, `/s/${ID}/f/1`, OWNER],
      [
        'another share’s copy',
        { [ID]: KILN, [OTHER]: KILN },
        { [`${OTHER}/1`]: copyOf('att1') },
        `/s/${ID}/f/1`,
        OWNER,
      ],
    ];
    for (const method of ['GET', 'HEAD']) {
      const never = await answerShare(method, `/s/${'A'.repeat(32)}`, reader({}), OWNER, store({}));
      expect(never).toEqual({
        status: 404,
        headers: SHARE_HEADERS,
        body: method === 'GET' ? NOT_FOUND_PAGE : null,
      });
      for (const [name, docs, objects, path, owner] of cases) {
        const res = await answerShare(method, path, reader(docs), owner, store(objects));
        expect(res, `${method} ${name}`).toEqual(never);
      }
    }
  });

  it('reads Storage for a file only once the share names one at n', async () => {
    for (const path of [`/s/${ID}/f/5`, `/s/${OTHER}/f/1`]) {
      const copies = store(ALL);
      await answerShare('GET', path, reader({ [ID]: KILN }), OWNER, copies);
      expect(copies.stat).not.toHaveBeenCalled();
      expect(copies.list).not.toHaveBeenCalled();
    }
    // A malformed path reads nothing at all.
    const read = reader({ [ID]: KILN });
    const copies = store(ALL);
    await answerShare('GET', `/s/${ID}/f/01`, read, OWNER, copies);
    expect(read).not.toHaveBeenCalled();
    expect(copies.stat).not.toHaveBeenCalled();
  });

  it('serves nothing without a reader of copies', async () => {
    const res = await answerShare('GET', `/s/${ID}/f/1`, reader({ [ID]: KILN }), OWNER);
    expect(res.status).toBe(404);
    expect(res.body).toBe(NOT_FOUND_PAGE);
  });

  it('says to try again when a copy cannot be read', async () => {
    const down: ShareCopies = {
      list: vi.fn(async () => Promise.reject(new Error('x'))),
      stat: vi.fn(async () => Promise.reject(new Error('x'))),
    };
    const res = await answerShare('GET', `/s/${ID}/f/1`, reader({ [ID]: KILN }), OWNER, down);
    expect(res).toEqual({
      status: 503,
      headers: { ...SHARE_HEADERS, 'retry-after': '60' },
      body: UNAVAILABLE_PAGE,
    });
  });

  it('draws the page with its photos as words when their copies cannot be listed (review of #382)', async () => {
    const down: ShareCopies = {
      list: vi.fn(async () => Promise.reject(new Error('x'))),
      stat: vi.fn(async () => Promise.reject(new Error('x'))),
    };
    const res = await answerShare('GET', `/s/${ID}`, reader({ [ID]: KILN }), OWNER, down);
    expect(res.status).toBe(200);
    expect(res.headers).toEqual(SHARE_HEADERS);
    expect(res.photosUnread).toBe(true);
    const html = res.body!;
    expect(html).not.toContain('<img');
    for (const caption of ['Before', 'The big jar', 'Lid', 'Glaze test', 'Kiln log']) {
      expect(html).toContain(caption);
    }
    // As a page whose photos are not copied yet, but for the flag.
    const none = await answerShare('GET', `/s/${ID}`, reader({ [ID]: KILN }), OWNER, store({}));
    expect(none.body).toBe(html);
    expect(none).not.toHaveProperty('photosUnread');
    const head = await answerShare('HEAD', `/s/${ID}`, reader({ [ID]: KILN }), OWNER, down);
    expect(head).toEqual({ status: 200, headers: SHARE_HEADERS, body: null, photosUnread: true });
  });

  it('draws an <img> for exactly the photos it would serve, with their generation', async () => {
    const copies = store({
      [`${ID}/1`]: copyOf('att1'),
      [`${ID}/2`]: copyOf('att1'), // stale: another photo's copy
      // 3: not copied yet
      [`${ID}/4`]: copyOf('pdf1'),
    });
    const res = await answerShare('GET', `/s/${ID}`, reader({ [ID]: KILN }), OWNER, copies);
    expect(res.status).toBe(200);
    expect(res.headers).toEqual(SHARE_HEADERS);
    const html = res.body!;
    expect(html.match(/<img /g)).toHaveLength(1);
    expect(html).toContain(
      `<p><img src="/s/${ID}/f/1?v=${GEN}" alt="The big jar" loading="lazy"></p>`,
    );
    expect(html).toContain('<p>Lid</p>');
    expect(html).toContain('<p>Glaze test</p>');
    // A PDF entry whose copy is not a PDF is its words, never a link.
    expect(html).toContain('<p>Kiln log</p>');
    expect(html).not.toMatch(/href="\//);
    expect(html).not.toMatch(/<script/i);
    // One listing a render; no copy read one by one.
    expect(copies.list).toHaveBeenCalledTimes(1);
    expect(copies.stat).not.toHaveBeenCalled();
    // The attachment ids never reach the page.
    for (const secret of ['att1', 'att2', 'att3', 'pdf1', 'Kiln log.pdf', OWNER]) {
      expect(html).not.toContain(secret);
    }
  });

  it('agrees with the photo’s own address on every copy', async () => {
    const variants: Record<string, CopyObject> = {
      [`${ID}/1`]: copyOf('att1'),
      [`${ID}/2`]: copyOf('att9'),
      [`${ID}/3`]: copyOf('att3', { contentType: 'image/png' }),
      [`${ID}/4`]: copyOf('pdf1'),
    };
    const pdfs: Record<string, CopyObject> = {
      [`${ID}/1`]: copyOf('att1', { contentType: 'application/pdf' }),
      [`${ID}/4`]: copyOf('pdf1', { contentType: 'application/pdf' }),
    };
    for (const objects of [variants, pdfs]) {
      const page = (
        await answerShare('GET', `/s/${ID}`, reader({ [ID]: KILN }), OWNER, store(objects))
      ).body!;
      for (const n of [1, 2, 3, 4]) {
        const served = await answerShare(
          'GET',
          `/s/${ID}/f/${n}`,
          reader({ [ID]: KILN }),
          OWNER,
          store(objects),
        );
        expect(page.includes(`/s/${ID}/f/${n}?v=`), `file ${n}`).toBe(served.status === 200);
      }
    }
  });

  it('draws no photo for a share whose files name none, and reads no copies for it', async () => {
    const copies = store(ALL);
    const res = await answerShare('GET', `/s/${ID}`, reader({ [ID]: GLAZE }), OWNER, copies);
    expect(res.body).not.toContain('<img');
    expect(copies.list).not.toHaveBeenCalled();
    // An `f:` address in a body with no files is its words (a part 1 copy).
    const old = doc({ kind: 'note', title: 'Old', body: '![typed by hand](f:1)' });
    const page = await answerShare('GET', `/s/${ID}`, reader({ [ID]: old }), OWNER, store(ALL));
    expect(page.body).toContain('<p>typed by hand</p>');
    expect(page.body).not.toContain('<img');
  });

  it('reads files as the copy step does', async () => {
    expect(await loadShare(ID, reader({ [ID]: KILN }), OWNER)).toMatchObject({ files: FILES });
    const mixed = doc({ ...KILN, files: [{ attachmentId: 'a/b', kind: 'image' }, FILES[1]] });
    expect(await loadShare(ID, reader({ [ID]: mixed }), OWNER)).toMatchObject({
      files: [undefined, FILES[1]],
    });
    expect(servedCopy(undefined, copyOf('att1'))).toBeUndefined();
    expect(servedCopy({ attachmentId: 'att1', kind: 'image' }, copyOf('att1'))).toBe('image/jpeg');
    const pdf = copyOf('pdf1', { contentType: 'application/pdf' });
    expect(servedCopy({ attachmentId: 'pdf1', kind: 'pdf' }, pdf)).toBe('application/pdf');
    expect(servedCopy({ attachmentId: 'pdf1', kind: 'image' }, pdf)).toBeUndefined();
    expect(servedCopy({ attachmentId: 'pdf1', kind: 'pdf' }, copyOf('pdf1'))).toBeUndefined();
  });

  describe('a share’s PDFs (step 5, 2026-12-03)', () => {
    const PDF = copyOf('pdf1', { contentType: 'application/pdf', size: 4096 });

    it('serves a PDF entry’s copy as a download, named from its link’s words', async () => {
      for (const method of ['GET', 'HEAD']) {
        const res = await answerShare(
          method,
          `/s/${ID}/f/4`,
          reader({ [ID]: KILN }),
          OWNER,
          store({ [`${ID}/4`]: PDF }),
        );
        expect(res).toEqual({
          status: 200,
          headers: {
            ...sharePdfHeaders('application/pdf', 'Kiln log.pdf', 4),
            'content-length': '4096',
          },
          body: null,
          copy: { shareId: ID, name: '4', generation: GEN, size: 4096 },
        });
        expect(res.headers['content-disposition']).toBe(
          `attachment; filename="Kiln log.pdf"; filename*=UTF-8''Kiln%20log.pdf`,
        );
        expect(res.headers['x-content-type-options']).toBe('nosniff');
        expect(res.headers['content-security-policy']).toBe("default-src 'none'; sandbox");
      }
    });

    it('names it safely whatever the words, and file-<n>.pdf when there are none', async () => {
      const named = (name: unknown) =>
        doc({
          ...KILN,
          files: [FILES[0], FILES[1], FILES[2], { attachmentId: 'pdf1', kind: 'pdf', name }],
        });
      for (const [name, header] of [
        [undefined, `attachment; filename="file-4.pdf"; filename*=UTF-8''file-4.pdf`],
        ['', `attachment; filename="file-4.pdf"; filename*=UTF-8''file-4.pdf`],
        [
          'a\r\nSet-Cookie: x="y"',
          `attachment; filename="a Set-Cookie_ x__y.pdf"; filename*=UTF-8''a%20Set-Cookie_%20x%3D_y_.pdf`,
        ],
        ['../../secret', `attachment; filename="secret.pdf"; filename*=UTF-8''_.._secret.pdf`],
      ] as const) {
        const res = await answerShare(
          'GET',
          `/s/${ID}/f/4`,
          reader({ [ID]: named(name) }),
          OWNER,
          store({ [`${ID}/4`]: PDF }),
        );
        expect(res.headers['content-disposition'], String(name)).toBe(header);
      }
    });

    it('links exactly the PDFs it would serve, as downloads; the name and id never shown', async () => {
      const res = await answerShare(
        'GET',
        `/s/${ID}`,
        reader({ [ID]: KILN }),
        OWNER,
        store({ ...ALL, [`${ID}/4`]: PDF }),
      );
      const html = res.body!;
      expect(html).toContain(
        `<p><a href="/s/${ID}/f/4?v=${GEN}" download rel="nofollow noopener">Kiln log</a></p>`,
      );
      expect(html.match(/<img /g)).toHaveLength(3);
      for (const secret of ['pdf1', 'Kiln log.pdf', OWNER]) expect(html).not.toContain(secret);
      // Not copied yet: its words.
      const before = await answerShare('GET', `/s/${ID}`, reader({ [ID]: KILN }), OWNER, store({}));
      expect(before.body).toContain('<p>Kiln log</p>');
      expect(before.body).not.toContain('download');
      // A share naming only a PDF still lists its copies.
      const only = doc({ ...KILN, body: '[Kiln log](f:1)', files: [FILES[3]] });
      const copies = store({ [`${ID}/1`]: PDF });
      const page = await answerShare('GET', `/s/${ID}`, reader({ [ID]: only }), OWNER, copies);
      expect(page.body).toContain(`<a href="/s/${ID}/f/1?v=${GEN}" download`);
      expect(copies.list).toHaveBeenCalledTimes(1);
    });
  });
});
