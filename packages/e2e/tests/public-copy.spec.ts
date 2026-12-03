import { readFile } from 'node:fs/promises';
import AxeBuilder from '@axe-core/playwright';
import type { Browser, Page } from '@playwright/test';
import {
  FIRESTORE_EMULATOR,
  expect,
  letItSave,
  openSettings,
  signInAs,
  test,
  typeLines,
} from '../src/fixtures';
import { OWNER } from '../src/personas';
import { STORAGE_EMULATOR } from '../src/stack';

// A note's public copy (2026-11-26, Eric; DESIGN.md, Sharing a public
// copy): shared from the back of the note, read at /s/<id> by anyone
// with the link and no sign-in, a snapshot until Update the shared copy,
// gone at Stop sharing, and a new link when shared again. The page is
// the Worker's own code, served here by the e2e static server over
// this stack's Firestore emulator (scripts/serve-static.mjs). Since
// 2026-12-02 (#374) the photos a note shows go with it, re-encoded
// without their location, and since 2026-12-03 the PDFs it links, as
// downloads (the last two journeys here).

const note = (page: Page) => page.getByRole('textbox', { name: 'New note' });

/** The page at `link` in a browser context of its own: never signed in, no service worker. */
async function openAsStranger(browser: Browser, link: string) {
  const context = await browser.newContext();
  const stranger = await context.newPage();
  // What the page's policy refused, as Chrome says it in the console.
  const refused: string[] = [];
  stranger.on('console', (m) => {
    if (/Content Security Policy/i.test(m.text())) refused.push(m.text());
  });
  const res = await stranger.goto(link);
  return { context, stranger, res: res!, refused };
}

/** The share's link, as the back of the note shows it. */
async function sharedLink(page: Page): Promise<string> {
  const link = page.getByRole('link', { name: 'The shared link' });
  await expect(link).toBeVisible();
  return (await link.getAttribute('href'))!;
}

test('a note is shared as a public copy, updated when asked, stopped, and shared anew', async ({
  page,
  browser,
}) => {
  test.setTimeout(120_000);
  await signInAs(page, OWNER);
  await note(page).click();
  await typeLines(page, [
    'Glaze for the big jar',
    'Two parts *feldspar*, one of [[Silica]] #pottery',
    '- [ ] buy cones @goblin',
  ]);
  await letItSave(page);

  // On the back: what is about the note, which the copy never carries.
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  const instructions = page.getByRole('textbox', { name: 'Instructions for Claude' });
  await instructions.fill('Keep this private: file under kiln.');
  await instructions.blur();
  await expect(page.getByText('A public copy of the title and text')).toBeVisible();
  const title = (await page.locator('app-note-back h2.title').textContent())!.trim();
  expect(title).toBeTruthy();
  await page.getByRole('button', { name: 'Share a copy' }).click();
  await expect(page.getByText('Anyone with the link can read this copy')).toBeVisible();
  await expect(page.getByText('It is not listed anywhere.')).toBeVisible();
  const link = await sharedLink(page);
  expect(link).toMatch(/\/s\/[A-Za-z0-9_-]{32}$/);
  await letItSave(page);

  // A stranger reads the title and text, and nothing from the back.
  const first = await openAsStranger(browser, link);
  expect(first.res.status()).toBe(200);
  const headers = first.res.headers();
  expect(headers['content-security-policy']).toContain("default-src 'none'");
  expect(headers['x-robots-tag']).toBe('noindex, nofollow');
  expect(headers['cache-control']).toBe('private, no-store');
  const s = first.stranger;
  await expect(s.getByRole('heading', { level: 1 })).toHaveText(title);
  await expect(s.locator('main')).toContainText('Two parts feldspar, one of Silica #pottery');
  await expect(s.locator('main strong')).toHaveText('feldspar');
  await expect(s.getByRole('checkbox', { name: /buy cones/ })).toBeDisabled();
  const text = (await s.locator('body').innerText()).toLowerCase();
  for (const away of ['keep this private', '@goblin', 'instructions', 'linked from', 'history']) {
    expect(text).not.toContain(away);
  }
  await expect(s.locator('script')).toHaveCount(0);
  await expect(s.locator('a[href^="/"]')).toHaveCount(0);
  await expect(s.locator('footer')).toHaveText('Shared from Mossgoblin');
  expect(first.refused).toEqual([]);

  // Edited: the copy shows the note as it was, until it is updated.
  await page.getByRole('button', { name: 'Front', exact: true }).click();
  await note(page).click();
  await page.keyboard.press('ControlOrMeta+End');
  await typeLines(page, ['', 'Fire to cone 6']);
  await letItSave(page);
  await s.reload();
  await expect(s.locator('main')).not.toContainText('Fire to cone 6');
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  const update = page.getByRole('button', { name: 'Update the shared copy' });
  await expect(update).toBeEnabled();
  await update.click();
  await expect(update).toBeDisabled();
  await letItSave(page);
  await s.reload();
  await expect(s.locator('main')).toContainText('Fire to cone 6');

  // Settings, Shared links, lists it.
  await openSettings(page, 'Shared links');
  const list = page.getByRole('list', { name: 'Shared notes' });
  await expect(list).toContainText(new URL(link).pathname);
  const row = list.getByRole('listitem');
  await expect(row).toHaveCount(1);
  const named = (await row.getByRole('link').textContent())!.trim();
  const noteHref = (await row.getByRole('link').getAttribute('href'))!;
  expect(noteHref).toMatch(/^\/n\/\w+$/);

  // Stopped: the link answers the plain 404, as a link never shared does.
  await list.getByRole('button', { name: `Stop sharing ${named}` }).click();
  await expect(page.getByText('Nothing is shared.')).toBeVisible();
  await letItSave(page);
  const stopped = (await s.goto(link))!;
  expect(stopped.status()).toBe(404);
  await expect(s.getByRole('heading', { level: 1 })).toHaveText('Nothing here');
  const stoppedPage = await stopped.text();
  // The same page and status as an id never shared, and a malformed one.
  for (const other of [`/s/${'A'.repeat(32)}`, '/s/not-an-id']) {
    const res = (await s.goto(new URL(other, link).toString()))!;
    expect(res.status()).toBe(404);
    expect(await res.text()).toBe(stoppedPage);
  }

  // Shared again: a new link; the old one stays gone.
  await page.goto(noteHref);
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await page.getByRole('button', { name: 'Share a copy' }).click();
  const again = await sharedLink(page);
  expect(again).not.toBe(link);
  await letItSave(page);
  expect((await s.goto(link))!.status()).toBe(404);
  expect((await s.goto(again))!.status()).toBe(200);
  await expect(s.getByRole('heading', { level: 1 })).not.toBeEmpty();

  // The owner's own browser, under the app's service worker, gets the
  // same page, never the app shell.
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
  await page.reload();
  await expect
    .poll(() => page.evaluate(() => !!navigator.serviceWorker.controller), { timeout: 20_000 })
    .toBe(true);
  const own = (await page.goto(again))!;
  expect(own.status()).toBe(200);
  await expect(page.locator('footer')).toHaveText('Shared from Mossgoblin');
  await expect(page.locator('script')).toHaveCount(0);

  // Moved to Trash: the copy stops with it.
  await page.goto(noteHref);
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await page.getByRole('button', { name: 'Delete' }).click();
  await page.getByRole('button', { name: 'Yes' }).click();
  await letItSave(page);
  expect((await s.goto(again))!.status()).toBe(404);
  await first.context.close();
});

test('a shared recipe’s page carries schema.org Recipe JSON-LD', async ({ page, browser }) => {
  await signInAs(page, OWNER);
  await openSettings(page, 'Modules');
  await page.getByRole('switch', { name: 'Kitchen' }).check();
  await letItSave(page);
  await page.reload();
  await expect(page.getByRole('switch', { name: 'Kitchen' })).toBeChecked();
  await page.goto('/browse/recipes');
  await page.getByRole('textbox', { name: 'New recipe' }).fill('Potato gratin');
  await page.getByRole('textbox', { name: 'New recipe' }).press('Enter');
  await expect(page).toHaveURL(/\/n\/\w+$/);
  // The recipe is on the page before the keys that place the line
  // (2026-12-02, #312): pressed sooner, Home and the arrow went
  // nowhere and the line landed under Notes, so no ingredient.
  const card = page.getByRole('region', { name: 'Recipe' });
  await expect(card).toContainText('0 ingredients · 0 steps');
  await note(page).click();
  await page.keyboard.press('ControlOrMeta+Home');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.type('- 1 kg potatoes, sliced');
  await letItSave(page);
  await expect(card).toContainText('1 ingredient · 0 steps');
  await letItSave(page);
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await page.getByRole('textbox', { name: 'Source' }).fill('https://recipes.example/gratin');
  await page.getByRole('textbox', { name: 'Source' }).blur();
  await letItSave(page);
  await page.getByRole('button', { name: 'Share a copy' }).click();
  const link = await sharedLink(page);
  await letItSave(page);

  const { context, stranger, res, refused } = await openAsStranger(browser, link);
  expect(res.status()).toBe(200);
  await expect(stranger.getByRole('heading', { level: 1 })).toHaveText('Potato gratin');
  await expect(stranger.getByRole('link', { name: 'recipes.example' })).toHaveAttribute(
    'href',
    'https://recipes.example/gratin',
  );
  const ld = stranger.locator('script[type="application/ld+json"]');
  await expect(ld).toHaveCount(1);
  const recipe = JSON.parse((await ld.textContent())!);
  expect(recipe).toMatchObject({
    '@type': 'Recipe',
    name: 'Potato gratin',
    recipeIngredient: ['1 kg potatoes, sliced'],
    isBasedOn: 'https://recipes.example/gratin',
  });
  // A data block, not a script: the policy, which allows no script,
  // refused nothing on the page.
  expect(refused).toEqual([]);
  await context.close();
});

/** A document in this stack's emulator, by admin access (`Bearer owner`), as the server would. */
async function admin(
  method: 'DELETE' | 'PATCH',
  path: string,
  fields?: object,
  mask?: string | string[],
) {
  const base = `http://${FIRESTORE_EMULATOR}/v1/projects/demo-mossgoblin/databases/(default)/documents`;
  const query = [mask ?? []].flat().map((f) => `updateMask.fieldPaths=${f}`);
  const res = await fetch(`${base}/${path}${query.length ? `?${query.join('&')}` : ''}`, {
    method,
    headers: { authorization: 'Bearer owner', 'content-type': 'application/json' },
    ...(fields ? { body: JSON.stringify({ fields }) } : {}),
  });
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
}

// The server's own steps (review of #343): a share deleted by anything
// but this device is forgotten by its note (shareDeleted), and a note
// put in Trash by anything but this app has its copy stopped by the
// note trigger (noteHistory).
test('the server keeps a note and its copy in step', async ({ page, browser }) => {
  test.setTimeout(120_000);
  await signInAs(page, OWNER);
  await note(page).click();
  await typeLines(page, ['Kiln schedule', 'Bisque Tuesday']);
  await letItSave(page);
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await page.getByRole('button', { name: 'Share a copy' }).click();
  const first = await sharedLink(page);
  await letItSave(page);
  await openSettings(page, 'Shared links');
  const row = page.getByRole('list', { name: 'Shared notes' }).getByRole('listitem');
  const noteHref = (await row.getByRole('link').getAttribute('href'))!;
  const noteId = noteHref.split('/').pop()!;

  // Deleted on the server: the note stops naming it.
  await admin('DELETE', `shares/${first.split('/').pop()}`);
  await expect(page.getByText('Nothing is shared.')).toBeVisible({ timeout: 30_000 });

  // Shared again, then put in Trash by another writer: the page goes.
  await page.goto(noteHref);
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await page.getByRole('button', { name: 'Share a copy' }).click();
  const again = await sharedLink(page);
  await letItSave(page);
  const { context, stranger } = await openAsStranger(browser, again);
  await expect(stranger.getByRole('heading', { level: 1 })).toHaveText('Kiln schedule');
  await admin(
    'PATCH',
    `users/${OWNER.uid}/notes/${noteId}`,
    { deletedAt: { timestampValue: new Date().toISOString() } },
    'deletedAt',
  );
  await expect
    .poll(async () => (await stranger.goto(again))!.status(), { timeout: 30_000 })
    .toBe(404);
  await context.close();
});

/** The default bucket of this stack's Storage emulator, as the functions see it. */
const BUCKET = 'demo-mossgoblin.appspot.com';

/**
 * Writes object `name` to this stack's Storage emulator with its custom
 * `metadata`, by admin access (`Bearer owner`), as a function would;
 * answers its generation.
 */
async function adminUpload(
  name: string,
  bytes: Uint8Array,
  contentType: string,
  metadata: Record<string, string>,
): Promise<string> {
  const boundary = 'mossgoblin-e2e-boundary';
  const body = new Uint8Array(
    Buffer.concat([
      Buffer.from(
        `--${boundary}\r\ncontent-type: application/json; charset=utf-8\r\n\r\n` +
          `${JSON.stringify({ name, contentType, metadata })}\r\n` +
          `--${boundary}\r\ncontent-type: ${contentType}\r\n\r\n`,
      ),
      bytes,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]),
  );
  const res = await fetch(
    `http://${STORAGE_EMULATOR}/upload/storage/v1/b/${BUCKET}/o?uploadType=multipart`,
    {
      method: 'POST',
      headers: {
        authorization: 'Bearer owner',
        'content-type': `multipart/related; boundary=${boundary}`,
      },
      body,
    },
  );
  if (!res.ok) throw new Error(`upload ${name}: ${res.status} ${await res.text()}`);
  return String(((await res.json()) as { generation?: unknown }).generation);
}

/** The status of a read of object `name`'s metadata, by admin access: 200 or 404. */
async function adminObjectStatus(name: string): Promise<number> {
  const res = await fetch(
    `http://${STORAGE_EMULATOR}/storage/v1/b/${BUCKET}/o/${encodeURIComponent(name)}`,
    { headers: { authorization: 'Bearer owner' } },
  );
  await res.arrayBuffer();
  return res.status;
}

/** An 8 by 6 JPEG, as the copy step would write a photo. */
const JPEG = Buffer.from(
  '/9j/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0o' +
    'MCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgo' +
    'KCgoKCgoKCj/wAARCAAGAAgDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAUEAEAAAAAAAAAAAAA' +
    'AAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABQf/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCQ' +
    'AAqM/9k=',
  'base64',
);

// A shared photo (2026-12-02, #374, part 2 step 3): the page draws it
// from `/s/<id>/f/<n>`, served by publicShare with the photo's own
// headers, and Stop sharing takes it down with the page. The copy
// step's work is seeded here as the server would leave it (the share's
// `files` and body, and the copy in Storage with its mark and its
// attachment), so serving is read alone, with a file the share names
// but has no copy of; the journey below it is the whole flow from the
// app (step 4). The attachment it names has no record, so the copy
// step, woken by the write, keeps the copy as it is.
test('a shared photo is shown on the page, served as a photo, and gone with the share', async ({
  page,
  browser,
}) => {
  test.setTimeout(120_000);
  await signInAs(page, OWNER);
  await note(page).click();
  await typeLines(page, ['Jar photos', 'Before the firing']);
  await letItSave(page);
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await page.getByRole('button', { name: 'Share a copy' }).click();
  const link = await sharedLink(page);
  await letItSave(page);
  const shareId = link.split('/').pop()!;

  const generation = await adminUpload(`shares/${shareId}/f/1`, JPEG, 'image/jpeg', {
    attachmentId: 'seededPhotoOne',
    sourceGeneration: '1',
    mossgoblinShareCopy: 'true',
  });
  const file = (attachmentId: string) => ({
    mapValue: {
      fields: { attachmentId: { stringValue: attachmentId }, kind: { stringValue: 'image' } },
    },
  });
  await admin(
    'PATCH',
    `shares/${shareId}`,
    {
      body: {
        stringValue: 'Before the firing\n\n![The big jar](f:1)\n\n![The lid](f:2)',
      },
      // File 2 has no copy: its caption is words, and its address the 404.
      files: { arrayValue: { values: [file('seededPhotoOne'), file('seededPhotoTwo')] } },
    },
    ['body', 'files'],
  );

  // A stranger sees the photo, loaded under the page's own policy.
  const { context, stranger, res, refused } = await openAsStranger(browser, link);
  expect(res.status()).toBe(200);
  expect(res.headers()['content-security-policy']).toContain("img-src 'self';");
  expect(res.headers()['content-security-policy']).not.toContain('data:');
  const photoPath = `/s/${shareId}/f/1?v=${generation}`;
  const img = stranger.getByRole('img', { name: 'The big jar' });
  await expect(img).toHaveAttribute('src', photoPath);
  await expect.poll(() => img.evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBe(8);
  await expect(stranger.locator('img')).toHaveCount(1);
  await expect(stranger.locator('main')).toContainText('The lid');
  await expect(stranger.locator('script')).toHaveCount(0);
  expect(refused).toEqual([]);
  const { violations } = await new AxeBuilder({ page: stranger })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();
  expect(violations).toEqual([]);

  // The photo's own answer: its bytes as a JPEG, kept a picture.
  const photoUrl = new URL(photoPath, link).toString();
  const photo = await context.request.get(photoUrl);
  expect(photo.status()).toBe(200);
  expect(photo.headers()).toMatchObject({
    'content-type': 'image/jpeg',
    'content-disposition': 'inline',
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; sandbox",
    'cross-origin-resource-policy': 'same-origin',
    'x-robots-tag': 'noindex, nofollow',
    'referrer-policy': 'no-referrer',
    'cache-control': 'private, max-age=3600',
  });
  expect(Buffer.compare(await photo.body(), JPEG)).toBe(0);
  const head = await context.request.head(photoUrl);
  expect(head.status()).toBe(200);
  expect(head.headers()['content-type']).toBe('image/jpeg');

  // Any other address near it is the one 404, as an id never shared.
  const never = await context.request.get(new URL(`/s/${'A'.repeat(32)}`, link).toString());
  expect(never.status()).toBe(404);
  const notFound = await never.text();
  for (const near of [
    `/s/${shareId}/f/2`,
    `/s/${shareId}/f/3`,
    `/s/${shareId}/f/01`,
    `/s/${shareId}/f/1/`,
    `/s/${'A'.repeat(32)}/f/1`,
  ]) {
    const r = await context.request.get(new URL(near, link).toString());
    expect(r.status(), near).toBe(404);
    expect(await r.text()).toBe(notFound);
  }

  // Stopped: the photo's address is the 404 too, and its copy goes.
  await openSettings(page, 'Shared links');
  const list = page.getByRole('list', { name: 'Shared notes' });
  const named = (await list.getByRole('listitem').getByRole('link').textContent())!.trim();
  await list.getByRole('button', { name: `Stop sharing ${named}` }).click();
  await expect(page.getByText('Nothing is shared.')).toBeVisible();
  await letItSave(page);
  const gone = await context.request.get(photoUrl);
  expect(gone.status()).toBe(404);
  expect(await gone.text()).toBe(notFound);
  await expect
    .poll(() => adminObjectStatus(`shares/${shareId}/f/1`), { timeout: 30_000 })
    .toBe(404);
  await context.close();
});

/**
 * `jpeg` with an EXIF block in front of its image data, as a phone
 * writes one: a GPS IFD with a latitude, and a description holding
 * `marker`, so the bytes of a copy can be searched for either.
 */
function withExif(jpeg: Buffer, marker: string): Buffer {
  const text = Buffer.from(`${marker}\0`, 'latin1');
  // Little-endian TIFF: IFD0 at 8 (2 entries), the GPS IFD at 38 (2
  // entries), the latitude's three rationals at 68, the text at 92.
  const tiff = Buffer.alloc(92 + text.length);
  tiff.write('II', 0, 'latin1');
  tiff.writeUInt16LE(42, 2);
  tiff.writeUInt32LE(8, 4);
  const entry = (at: number, tag: number, type: number, count: number, value: number) => {
    tiff.writeUInt16LE(tag, at);
    tiff.writeUInt16LE(type, at + 2);
    tiff.writeUInt32LE(count, at + 4);
    tiff.writeUInt32LE(value, at + 8);
  };
  tiff.writeUInt16LE(2, 8);
  entry(10, 0x010e, 2, text.length, 92); // ImageDescription
  entry(22, 0x8825, 4, 1, 38); // GPSInfo
  tiff.writeUInt32LE(0, 34);
  tiff.writeUInt16LE(2, 38);
  entry(40, 0x0001, 2, 2, 0); // GPSLatitudeRef
  tiff.write('N\0', 48, 'latin1');
  entry(52, 0x0002, 5, 3, 68); // GPSLatitude
  tiff.writeUInt32LE(0, 64);
  [51, 1, 30, 1, 2644, 100].forEach((n, i) => tiff.writeUInt32LE(n, 68 + i * 4));
  text.copy(tiff, 92);
  const body = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
  const app1 = Buffer.alloc(4);
  app1.writeUInt16BE(0xffe1, 0);
  app1.writeUInt16BE(body.length + 2, 2);
  return Buffer.concat([jpeg.subarray(0, 2), app1, body, jpeg.subarray(2)]);
}

// The whole of it from the app (2026-12-02, #374, part 2 step 4): Eric
// puts a photo in a note and shares it; the copy step copies it, without
// its location, and a stranger sees it on the page; the back of the note
// and Settings say the link shows it. Taken out of the note, it stays on
// the link until Update the shared copy, and then its address is the
// 404. Nothing here is seeded: the photo goes up through the app and the
// copy is the server's.
test.describe('a shared photo, from the app', () => {
  // A mouse context: the toolbar holds Insert image.
  test.use({ isMobile: false, hasTouch: false, viewport: { width: 1200, height: 800 } });

  test('a photo in a note is on its link without its location, until Update takes it off', async ({
    page,
    browser,
  }) => {
    test.setTimeout(180_000);
    const marker = 'Kiln yard 51.5074 N';
    const photoBytes = withExif(JPEG, marker);
    expect(photoBytes.includes('Exif')).toBe(true);
    await signInAs(page, OWNER);
    await note(page).click();
    await typeLines(page, ['Jar photos', 'Before the firing', '']);
    await letItSave(page);
    const chooser = page.waitForEvent('filechooser');
    await page
      .getByRole('toolbar', { name: 'Formatting' })
      .getByRole('button', { name: 'Insert image' })
      .click();
    await (await chooser).setFiles({ name: 'jar.jpg', mimeType: 'image/jpeg', buffer: photoBytes });
    await expect(page.getByRole('img', { name: 'jar' })).toBeVisible();
    const waiting = page.getByRole('status').filter({ hasText: 'waiting to upload' });
    await expect(waiting).toBeHidden({ timeout: 30_000 });
    await letItSave(page);

    // Before sharing, the back says plainly that the photo goes public.
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(
      page.getByText('A public copy of the title, the text and its 1 photo'),
    ).toBeVisible();
    await expect(page.getByText('location data is removed from it')).toBeVisible();
    await page.getByRole('button', { name: 'Share a copy' }).click();
    const link = await sharedLink(page);
    const shareId = link.split('/').pop()!;
    await letItSave(page);
    await expect(page.locator('app-share-controls .shared')).toContainText('Shared with 1 photo.');

    // A stranger sees it once the copy step has made its copy.
    const { context, stranger, refused } = await openAsStranger(browser, link);
    await expect
      .poll(
        async () => {
          await stranger.reload();
          return stranger.locator('img').count();
        },
        { timeout: 60_000, intervals: [1_000, 2_000] },
      )
      .toBe(1);
    const img = stranger.getByRole('img', { name: 'jar' });
    await expect(img).toHaveAttribute('src', new RegExp(`^/s/${shareId}/f/1\\?v=\\d+$`));
    await expect.poll(() => img.evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBe(8);
    expect(refused).toEqual([]);
    const photoUrl = new URL(`/s/${shareId}/f/1`, link).toString();
    const photo = await context.request.get(photoUrl);
    expect(photo.status()).toBe(200);
    expect(photo.headers()['content-type']).toBe('image/jpeg');
    const served = await photo.body();
    // Re-encoded: no EXIF block, no location, nothing the phone wrote.
    expect(served.subarray(0, 2).toString('hex')).toBe('ffd8');
    expect(served.includes('Exif')).toBe(false);
    expect(served.includes(marker)).toBe(false);
    expect(served.includes('GPS')).toBe(false);

    // Settings says so too.
    await openSettings(page, 'Shared links');
    const shared = page.getByRole('list', { name: 'Shared notes' });
    await expect(shared).toContainText('With 1 photo.');
    // The note's own address, from its row: it was typed at /, which
    // opens wherever Eric left off.
    const noteHref = (await shared.getByRole('link').first().getAttribute('href'))!;
    expect(noteHref).toMatch(/^\/n\/\w+$/);

    // Taken out of the note: still on the link, until Update.
    await page.goto(noteHref);
    // The note is on the page, its photo with it, before it is retyped:
    // typed sooner, the keys landed in an editor the note then filled.
    await expect(note(page)).toContainText('Before the firing');
    await expect(page.getByRole('img', { name: 'jar' })).toBeVisible();
    await note(page).click();
    await page.keyboard.press('ControlOrMeta+a');
    await typeLines(page, ['Jar photos', 'Before the firing']);
    await expect(page.getByRole('img', { name: 'jar' })).toHaveCount(0);
    await expect(note(page).locator('.cm-line')).toHaveCount(2);
    await letItSave(page);
    expect((await context.request.get(photoUrl)).status()).toBe(200);
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    const update = page.getByRole('button', { name: 'Update the shared copy' });
    await expect(update).toBeEnabled();
    await update.click();
    await expect(update).toBeDisabled();
    await letItSave(page);
    await expect(page.locator('app-share-controls .shared')).not.toContainText('with 1 photo');
    await expect
      .poll(async () => (await context.request.get(photoUrl)).status(), { timeout: 30_000 })
      .toBe(404);
    await stranger.reload();
    await expect(stranger.locator('img')).toHaveCount(0);
    await expect
      .poll(() => adminObjectStatus(`shares/${shareId}/f/1`), { timeout: 30_000 })
      .toBe(404);

    // Stopped: the page and the photo's address are the one 404.
    await page.getByRole('button', { name: 'Stop sharing' }).click();
    await letItSave(page);
    expect((await stranger.goto(link))!.status()).toBe(404);
    expect((await context.request.get(photoUrl)).status()).toBe(404);
    await context.close();
  });
});

// A PDF from the app (2026-12-03, #374, part 2 step 5): Eric attaches a
// PDF to a note and shares it; the copy step copies it as it is, and a
// stranger's page links it as a download named by the link's words,
// with the same bytes. Taken out of the note and Update pressed, its
// address is the 404; Stop makes the page the 404.
test.describe('a shared PDF, from the app', () => {
  // A mouse context: the toolbar holds Attach PDF.
  test.use({ isMobile: false, hasTouch: false, viewport: { width: 1200, height: 800 } });

  test('a PDF in a note downloads from its link as it is, until Update takes it off', async ({
    page,
    browser,
  }) => {
    test.setTimeout(180_000);
    // Built here: a PDF's mark, and an author line nothing removes.
    const pdf = Buffer.from(
      '%PDF-1.4\n1 0 obj << /Author (Kiln journey) >> endobj\n' +
        'trailer << /Info 1 0 R >>\n%%EOF\n',
    );
    const name = 'Glaze notes, crème.pdf';
    await signInAs(page, OWNER);
    await note(page).click();
    await typeLines(page, ['Firing notes', 'The log is attached', '']);
    await letItSave(page);
    const chooser = page.waitForEvent('filechooser');
    await page
      .getByRole('toolbar', { name: 'Formatting' })
      .getByRole('button', { name: 'Attach PDF' })
      .click();
    await (await chooser).setFiles({ name, mimeType: 'application/pdf', buffer: pdf });
    await expect(page.getByRole('button', { name: `Open ${name}` })).toBeVisible();
    const waiting = page.getByRole('status').filter({ hasText: 'waiting to upload' });
    await expect(waiting).toBeHidden({ timeout: 30_000 });
    await letItSave(page);

    // Before sharing, the back says the file goes as it is.
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(
      page.getByText('A public copy of the title, the text and its 1 file'),
    ).toBeVisible();
    await expect(page.getByText('nothing inside it is removed')).toBeVisible();
    await page.getByRole('button', { name: 'Share a copy' }).click();
    const link = await sharedLink(page);
    const shareId = link.split('/').pop()!;
    await letItSave(page);
    await expect(page.locator('app-share-controls .shared')).toContainText('Shared with 1 file.');

    // A stranger's page links it once the copy step has copied it.
    const { context, stranger, refused } = await openAsStranger(browser, link);
    // The link's words, as the note holds them.
    const save = stranger.getByRole('link', { name });
    await expect
      .poll(
        async () => {
          await stranger.reload();
          return save.count();
        },
        { timeout: 60_000, intervals: [1_000, 2_000] },
      )
      .toBe(1);
    await expect(save).toHaveAttribute('download', '');
    await expect(save).toHaveAttribute('href', new RegExp(`^/s/${shareId}/f/1\\?v=\\d+$`));
    const download = stranger.waitForEvent('download');
    await save.click();
    const saved = await download;
    expect(saved.suggestedFilename()).toBe(name);
    expect((await readFile((await saved.path())!)).equals(pdf)).toBe(true);
    expect(refused).toEqual([]);
    const fileUrl = new URL(`/s/${shareId}/f/1`, link).toString();
    const served = await context.request.get(fileUrl);
    expect(served.headers()['content-type']).toBe('application/pdf');
    expect(served.headers()['content-disposition']).toMatch(/^attachment; filename="/);

    // Taken out of the note and Update pressed: its address is the 404.
    await page.getByRole('button', { name: 'Front', exact: true }).click();
    await note(page).click();
    await page.keyboard.press('ControlOrMeta+a');
    await typeLines(page, ['Firing notes', 'The log is attached']);
    await expect(page.getByRole('button', { name: `Open ${name}` })).toHaveCount(0);
    await letItSave(page);
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    const update = page.getByRole('button', { name: 'Update the shared copy' });
    await expect(update).toBeEnabled();
    await update.click();
    await letItSave(page);
    await expect
      .poll(async () => (await context.request.get(fileUrl)).status(), { timeout: 30_000 })
      .toBe(404);

    // Stopped: the page is the one 404.
    await page.getByRole('button', { name: 'Stop sharing' }).click();
    await letItSave(page);
    expect((await stranger.goto(link))!.status()).toBe(404);
    await context.close();
  });
});
