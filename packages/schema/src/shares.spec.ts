import { describe, expect, it } from 'vitest';
import {
  SHARE_ATTACHMENT_ID,
  SHARE_FILES_MAX,
  SHARE_FILE_ID_MAX,
  Share,
  ShareFile,
  autoId,
  isShareAttachmentId,
} from './index';
import {
  SHARE_DOWNLOAD_NAME_MAX,
  SHARE_FILE_NUMBER_MAX,
  SHARE_PDF_TYPE,
  SHARE_PHOTO_TYPES,
  shareDownloadDisposition,
  shareDownloadName,
  shareDownloadNameOf,
  shareFileOf,
  shareIdOf,
  sharePdfHeaders,
  sharePhotoHeaders,
} from './share-shell';
import {
  SHARE_ID_LENGTH,
  SHARE_ID_PATTERN,
  isShareId,
  newShareId,
  shareKindOf,
  shareSource,
} from './shares';

const random = (bytes: Uint8Array<ArrayBuffer>) => void crypto.getRandomValues(bytes);
/** The platform's base64url of `bytes`, to check the share id against. */
const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

describe('newShareId', () => {
  it('is 32 characters of base64url, from 24 random bytes', () => {
    const id = newShareId(random);
    expect(id).toHaveLength(SHARE_ID_LENGTH);
    expect(id).toMatch(SHARE_ID_PATTERN);
    expect(isShareId(id)).toBe(true);
  });

  it('spells the bytes it is given as base64url, with no padding', () => {
    // 0xfb is 111110 11..., so "-" and "_" in turn.
    const fill = (bytes: Uint8Array) => bytes.fill(0xfb);
    expect(newShareId(fill)).toMatch(/^[-+_/=A-Za-z0-9]{32}$/);
    expect(newShareId(fill)).toBe(base64url(new Uint8Array(24).fill(0xfb)));
    const zero = (bytes: Uint8Array) => bytes.fill(0);
    expect(newShareId(zero)).toBe('A'.repeat(32));
    // The same as the platform's own base64url of the same bytes.
    const bytes = new Uint8Array(24).map((_, i) => i * 11 + 3);
    const id = newShareId((b) => b.set(bytes));
    const expected = base64url(bytes);
    expect(id).toBe(expected);
  });

  it('carries 192 bits: never two alike, and every character used', () => {
    const seen = new Set<string>();
    const chars = new Set<string>();
    for (let i = 0; i < 2000; i++) {
      const id = newShareId(random);
      seen.add(id);
      for (const c of id) chars.add(c);
    }
    expect(seen.size).toBe(2000);
    expect(chars.size).toBe(64);
  });

  it('draws again rather than make an id Firestore keeps for itself', () => {
    let n = 0;
    const fill = (bytes: Uint8Array) => {
      // First draw: "__" ... "__" (0xff bytes spell underscores).
      bytes.fill(n++ === 0 ? 0xff : 0x41);
    };
    const id = newShareId(fill);
    expect(id).not.toMatch(/^__.*__$/);
    expect(n).toBe(2);
  });

  it('is not the auto id shape, which carries about 119 bits', () => {
    const auto = autoId(random);
    expect(isShareId(auto)).toBe(false);
    expect(20 * Math.log2(62)).toBeLessThan(128);
    expect(newShareId(random).length * 6).toBeGreaterThanOrEqual(128);
  });
});

describe('isShareId', () => {
  it('refuses any other shape before anything is fetched', () => {
    for (const bad of [
      '',
      'short',
      'A'.repeat(31),
      'A'.repeat(33),
      `${'A'.repeat(31)}.`,
      `${'A'.repeat(31)}/`,
      `${'A'.repeat(30)}%2`,
      `${'A'.repeat(31)}\n`,
      undefined,
      42,
    ]) {
      expect(isShareId(bad)).toBe(false);
    }
  });
});

describe('shareKindOf', () => {
  it('shares plain notes and recipes, nothing else', () => {
    expect(shareKindOf('text')).toBe('note');
    expect(shareKindOf('recipe')).toBe('recipe');
    for (const kind of ['concept', 'template', 'context', 'mealplan', 'pantry', 'clipping']) {
      expect(shareKindOf(kind)).toBeUndefined();
    }
  });
});

describe('shareSource', () => {
  it('keeps an http or https link, nothing else', () => {
    expect(shareSource('https://recipes.example/gratin')).toBe('https://recipes.example/gratin');
    expect(shareSource('http://recipes.example/')).toBe('http://recipes.example/');
    expect(shareSource('javascript:alert(1)')).toBeUndefined();
    expect(shareSource('data:text/html,x')).toBeUndefined();
    expect(shareSource('not a link')).toBeUndefined();
    expect(shareSource(undefined)).toBeUndefined();
    expect(shareSource(`https://x.example/${'a'.repeat(5000)}`)).toBeUndefined();
  });
});

describe('Share', () => {
  const at = { seconds: 1, nanoseconds: 0 };
  const base = {
    owner: 'u1',
    noteId: 'n1',
    kind: 'note',
    title: 'Glaze',
    body: 'Two parts',
    sharedAt: at,
    updatedAt: at,
  };

  it('holds the copy and nothing more', () => {
    expect(Share.parse(base)).toEqual(base);
    // Anything else of the note is dropped, never stored.
    expect(Share.parse({ ...base, tags: ['x'], links: ['n2'] })).toEqual(base);
    expect(Share.safeParse({ ...base, kind: 'concept' }).success).toBe(false);
    expect(Share.safeParse({ ...base, title: 'x'.repeat(1001) }).success).toBe(false);
    expect(Share.safeParse({ ...base, body: 'x'.repeat(200_001) }).success).toBe(false);
  });

  it('holds at most 20 photos and PDFs, each its attachment, kind and name (#374)', () => {
    const photo = { attachmentId: 'a1', kind: 'image' };
    const pdf = { attachmentId: 'p1', kind: 'pdf', name: 'Kiln log.pdf' };
    expect(Share.parse({ ...base, files: [photo, pdf] })).toEqual({ ...base, files: [photo, pdf] });
    expect(SHARE_FILES_MAX).toBe(20);
    const many = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ ...photo, attachmentId: `a${i}` }));
    expect(Share.safeParse({ ...base, files: many(20) }).success).toBe(true);
    expect(Share.safeParse({ ...base, files: many(21) }).success).toBe(false);
    // A file is its attachment, its kind and a PDF's name; nothing else of it.
    expect(ShareFile.parse({ ...pdf, path: 'users/u1/attachments/p1/x.pdf', size: 9 })).toEqual(
      pdf,
    );
    expect(ShareFile.safeParse({ ...photo, kind: 'video' }).success).toBe(false);
    expect(ShareFile.safeParse({ ...photo, attachmentId: '' }).success).toBe(false);
    expect(ShareFile.safeParse({ ...photo, attachmentId: 'a'.repeat(65) }).success).toBe(false);
    expect(ShareFile.safeParse({ ...pdf, name: 'x'.repeat(201) }).success).toBe(false);
    expect(ShareFile.safeParse({ ...pdf, name: 'x'.repeat(200) }).success).toBe(true);
  });
});

describe('a shared photo’s address and headers (#374, step 3)', () => {
  const ID = 'AbCdEfGhIjKlMnOpQrStUvWxYz012-_9';

  it('is /s/<id>/f/<n>, n from 1 to the files a share may name, and nothing like it', () => {
    expect(SHARE_FILE_NUMBER_MAX).toBe(SHARE_FILES_MAX);
    expect(shareFileOf(`/s/${ID}/f/1`)).toEqual({ id: ID, n: 1 });
    expect(shareFileOf(`/s/${ID}/f/20`)).toEqual({ id: ID, n: 20 });
    for (const bad of [
      `/s/${ID}/f/0`,
      `/s/${ID}/f/21`,
      `/s/${ID}/f/99`,
      `/s/${ID}/f/01`,
      `/s/${ID}/f/1000000000000000000000`,
      `/s/${ID}/f/1/`,
      `/s/${ID}/f/1/..`,
      `/s/${ID}/f/-1`,
      `/s/${ID}/f/1.0`,
      `/s/${ID}/f/%31`,
      `/s/${ID}%2Ff%2F1`,
      `/s/${ID}/f%2F1`,
      `/s/${ID}//f/1`,
      `/s//${ID}/f/1`,
      `/s/${ID}/F/1`,
      `/s/${ID}/f/`,
      `/s/${ID}/f`,
      `/s/${ID}x/f/1`,
      `/s/${ID.slice(1)}/f/1`,
      `/s/../f/1`,
      `/s/${ID}/f/1?v=1`,
      `/x/s/${ID}/f/1`,
    ]) {
      expect(shareFileOf(bad)).toBeUndefined();
    }
    // A photo's path is no page's.
    expect(shareIdOf(`/s/${ID}/f/1`)).toBeUndefined();
  });

  it('serves only JPEG, WebP and GIF, with headers that keep the bytes a picture', () => {
    expect(SHARE_PHOTO_TYPES).toEqual(['image/jpeg', 'image/webp', 'image/gif']);
    expect(sharePhotoHeaders('image/webp')).toEqual({
      'content-type': 'image/webp',
      'content-disposition': 'inline',
      'content-security-policy': "default-src 'none'; sandbox",
      'cross-origin-resource-policy': 'same-origin',
      'x-content-type-options': 'nosniff',
      'x-robots-tag': 'noindex, nofollow',
      'referrer-policy': 'no-referrer',
      'cache-control': 'private, max-age=3600',
    });
    for (const type of [
      'image/png',
      'image/svg+xml',
      'text/html',
      'application/pdf',
      'image/jpeg; charset=utf-8',
      'IMAGE/JPEG',
      '',
      undefined,
    ]) {
      expect(sharePhotoHeaders(type)).toBeUndefined();
    }
  });
});

describe('a shared PDF’s download name and headers (#374, step 5)', () => {
  /** Every value the header may hold, and nothing else. */
  const SAFE =
    /^attachment; filename="[A-Za-z0-9 ._()+,-]+\.pdf"; filename\*=UTF-8''(?:[A-Za-z0-9._~-]|%[0-9A-F]{2})+\.pdf$/;
  const HOSTILE = [
    '',
    '   ',
    '.',
    '..',
    '../../etc/passwd',
    '..\\..\\boot.ini',
    'menu.pdf',
    'MENU.PDF',
    'menu.pdf.pdf',
    'a\r\nSet-Cookie: x=y',
    'a\nContent-Type: text/html',
    "a\"; filename*=UTF-8''evil.html",
    'say "hi"',
    'back\\slash',
    '100% sure %0D%0A',
    'semi; colon, comma',
    'tab\there\u0000nul\u007fdel\u0085nel',
    'menu\u202efdp.exe',
    'zero\u200bwidth\ufeff',
    'line\u2028sep',
    'Crème brûlée',
    '日本語のメニュー',
    'emoji 🍰 cake',
    'lone \ud800 half',
    'half at end \udc00',
    '<script>alert(1)</script>',
    'C:\\Users\\eric\\menu',
    'x'.repeat(200),
    '🍰'.repeat(150),
    'a'.repeat(99) + '🍰' + 'b',
    '*?:|<>',
    '\u0301\u0301',
  ];

  it('is always attachment, of letters the header can carry, ending in .pdf', () => {
    for (const name of HOSTILE) {
      for (const n of [1, 7, 20]) {
        const value = shareDownloadDisposition(name, n);
        expect(value, JSON.stringify(name)).toMatch(SAFE);
        expect(value).not.toMatch(/[\r\n\u0000\\]/);
        // Exactly two quotes, around the plain name, and one semicolon each side of it.
        expect(value.split('"')).toHaveLength(3);
        expect(value.split(';')).toHaveLength(3);
        // A header the platform accepts as it is.
        expect(new Headers({ 'content-disposition': value }).get('content-disposition')).toBe(
          value,
        );
      }
    }
  });

  it('keeps the name as written, made safe, in both forms', () => {
    expect(shareDownloadName('Kiln log.pdf', 3)).toEqual({
      utf8: 'Kiln log.pdf',
      ascii: 'Kiln log.pdf',
    });
    expect(shareDownloadName('Kiln log', 3)).toEqual({
      utf8: 'Kiln log.pdf',
      ascii: 'Kiln log.pdf',
    });
    expect(shareDownloadName('MENU.PDF', 1)).toEqual({ utf8: 'MENU.pdf', ascii: 'MENU.pdf' });
    expect(shareDownloadName('a.pdf.pdf', 1).utf8).toBe('a.pdf.pdf');
    expect(shareDownloadName('Crème brûlée', 1)).toEqual({
      utf8: 'Crème brûlée.pdf',
      ascii: 'Creme brulee.pdf',
    });
    expect(shareDownloadName('日本語のメニュー', 4)).toEqual({
      utf8: '日本語のメニュー.pdf',
      ascii: 'file-4.pdf',
    });
    expect(shareDownloadDisposition('Crème brûlée', 1)).toBe(
      `attachment; filename="Creme brulee.pdf"; filename*=UTF-8''Cr%C3%A8me%20br%C3%BBl%C3%A9e.pdf`,
    );
    // RFC 5987's attr-chars only: a quote, parentheses and a star are escaped.
    expect(shareDownloadDisposition("it's (a)*", 1)).toBe(
      `attachment; filename="it_s (a).pdf"; filename*=UTF-8''it%27s%20%28a%29_.pdf`,
    );
  });

  it('falls back to file-<n>.pdf when nothing is left, and never to a hidden or path name', () => {
    for (const name of ['', '   ', '.', '..', '.pdf', '\u200b', '\r\n', 42, undefined, null, {}]) {
      expect(shareDownloadName(name, 7), JSON.stringify(name)).toEqual(
        name === '.pdf'
          ? { utf8: 'pdf.pdf', ascii: 'pdf.pdf' }
          : { utf8: 'file-7.pdf', ascii: 'file-7.pdf' },
      );
    }
    expect(shareDownloadName('', 0).utf8).toBe('file.pdf');
    expect(shareDownloadName('', NaN).utf8).toBe('file.pdf');
    expect(shareDownloadName('../../etc/passwd', 1)).toEqual({
      utf8: '_.._etc_passwd.pdf',
      ascii: 'etc_passwd.pdf',
    });
    expect(shareDownloadName('..\\..\\boot.ini', 1).utf8).toBe('_.._boot.ini.pdf');
    for (const name of HOSTILE) {
      const { utf8, ascii } = shareDownloadName(name, 2);
      for (const out of [utf8, ascii]) {
        expect(out).not.toMatch(/^[\s.]/);
        expect(out).not.toMatch(/[/\\:*?"<>|]/);
        expect(out).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e]/);
        expect(out.endsWith('.pdf')).toBe(true);
      }
      expect(ascii).toMatch(/^[\x20-\x7e]+$/);
    }
  });

  it('takes out what hides or reorders text, and every control character', () => {
    expect(shareDownloadName('menu\u202efdp.exe', 1).utf8).toBe('menu fdp.exe.pdf');
    expect(shareDownloadName('a\r\nSet-Cookie: x=y', 1)).toEqual({
      utf8: 'a Set-Cookie_ x=y.pdf',
      ascii: 'a Set-Cookie_ x_y.pdf',
    });
    expect(shareDownloadName('tab\there\u0000nul', 1).utf8).toBe('tab here nul.pdf');
    expect(shareDownloadName('lone \ud800 half', 1).utf8).toBe('lone half.pdf');
  });

  it('cuts a long name at SHARE_DOWNLOAD_NAME_MAX characters, never inside one', () => {
    expect(SHARE_DOWNLOAD_NAME_MAX).toBe(100);
    const long = shareDownloadName('x'.repeat(200), 1);
    expect(long.utf8).toBe(`${'x'.repeat(100)}.pdf`);
    expect(long.ascii).toBe(`${'x'.repeat(100)}.pdf`);
    const cakes = shareDownloadName('🍰'.repeat(150), 1).utf8;
    expect(Array.from(cakes)).toHaveLength(104);
    expect(cakes).toBe(`${'🍰'.repeat(100)}.pdf`);
  });

  it('gives the same name when run on its own result, so the Worker rebuilds the same header', () => {
    const random = Array.from({ length: 300 }, (_, i) =>
      String.fromCharCode(
        ...Array.from({ length: i % 60 }, (_, j) => ((i * 7919 + j * 104729) % 0xfffe) + 1),
      ),
    );
    for (const name of [...HOSTILE, ...random]) {
      const once = shareDownloadName(name, 5);
      expect(shareDownloadName(once.utf8, 5), JSON.stringify(name)).toEqual(once);
      const header = shareDownloadDisposition(name, 5);
      expect(header).toMatch(SAFE);
      expect(shareDownloadNameOf(header)).toBe(once.utf8);
      expect(shareDownloadDisposition(shareDownloadNameOf(header), 5)).toBe(header);
    }
  });

  it('reads back only a header of its own shape', () => {
    for (const bad of [
      undefined,
      null,
      '',
      'inline',
      'attachment',
      'attachment; filename="a.pdf"',
      `attachment; filename="a.pdf"; filename*=UTF-8''a.pdf; x=y`,
      `attachment; filename="a.html"; filename*=UTF-8''a.html`,
      `attachment; filename="a\\".pdf"; filename*=UTF-8''a.pdf`,
      `attachment; filename="a.pdf"; filename*=UTF-8''a%0.pdf`,
      `attachment; filename="a.pdf"; filename*=UTF-8''%FF.pdf`,
      `attachment; filename="a.pdf"; filename*=UTF-8''a%0d%0a.pdf`,
      `inline; filename="a.pdf"; filename*=UTF-8''a.pdf`,
    ]) {
      expect(shareDownloadNameOf(bad), String(bad)).toBeUndefined();
    }
    expect(shareDownloadNameOf(`attachment; filename="a.pdf"; filename*=UTF-8''a%20b.pdf`)).toBe(
      'a b.pdf',
    );
  });

  it('serves a PDF only as application/pdf, as an attachment, with the photo’s other headers', () => {
    expect(SHARE_PDF_TYPE).toBe('application/pdf');
    expect(sharePdfHeaders('application/pdf', 'Kiln log', 2)).toEqual({
      'content-type': 'application/pdf',
      'content-disposition': `attachment; filename="Kiln log.pdf"; filename*=UTF-8''Kiln%20log.pdf`,
      'content-security-policy': "default-src 'none'; sandbox",
      'cross-origin-resource-policy': 'same-origin',
      'x-content-type-options': 'nosniff',
      'x-robots-tag': 'noindex, nofollow',
      'referrer-policy': 'no-referrer',
      'cache-control': 'private, max-age=3600',
    });
    for (const type of ['image/jpeg', 'text/html', 'application/pdf; x=y', 'APPLICATION/PDF', '']) {
      expect(sharePdfHeaders(type, 'a', 1)).toBeUndefined();
    }
    // And a photo is never served as a PDF.
    expect(sharePhotoHeaders('application/pdf')).toBeUndefined();
  });
});

describe('isShareAttachmentId (2026-12-03, review of #383)', () => {
  it('is one path segment of the auto id alphabet, as the copy step copies', () => {
    expect(SHARE_ATTACHMENT_ID.source).toBe(`^[A-Za-z0-9_-]{1,${SHARE_FILE_ID_MAX}}$`);
    expect(isShareAttachmentId(autoId(random))).toBe(true);
    expect(isShareAttachmentId('a1_-Z')).toBe(true);
    expect(isShareAttachmentId('x'.repeat(64))).toBe(true);
    for (const bad of ['', 'a/b', '..', '.', 'a b', 'x'.repeat(65), 'a\n', 'é', 3, undefined]) {
      expect(isShareAttachmentId(bad), String(bad)).toBe(false);
    }
  });
});
