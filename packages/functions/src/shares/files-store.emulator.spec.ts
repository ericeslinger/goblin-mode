import { deleteApp, initializeApp } from 'firebase-admin/app';
import { type Firestore, getFirestore } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';
import type { Bucket } from '@google-cloud/storage';
import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { removeShareCopies, sweepShareCopies, syncShareFiles } from './files';
import { copySweepStore, shareFilesStore, sharpShareCopy } from './files-store';

// Runs inside `npm run e2e`, against the e2e Firestore and Storage
// emulators, under its own project id and bucket: the copy step's
// adapters (2026-12-02, #374), above all that a share's prefix and only
// its own is removed.
const PROJECT = 'demo-mossgoblin-share-files';
const FIRESTORE = process.env['FIRESTORE_EMULATOR_HOST'] ?? '127.0.0.1:8180';
const STORAGE = process.env['FIREBASE_STORAGE_EMULATOR_HOST'] ?? '127.0.0.1:9198';
const app = initializeApp(
  { projectId: PROJECT, storageBucket: `${PROJECT}.appspot.com` },
  'share-files-spec',
);
let db: Firestore;
let bucket: Bucket;

beforeAll(() => {
  process.env['FIRESTORE_EMULATOR_HOST'] = FIRESTORE;
  process.env['FIREBASE_STORAGE_EMULATOR_HOST'] = STORAGE;
  db = getFirestore(app);
  bucket = getStorage(app).bucket();
});
beforeEach(async () => {
  const res = await fetch(
    `http://${FIRESTORE}/emulator/v1/projects/${PROJECT}/databases/(default)/documents`,
    { method: 'DELETE' },
  );
  if (!res.ok) throw new Error(`could not clear the emulator: ${res.status}`);
  await bucket.deleteFiles({ prefix: 'users/' }).catch(() => undefined);
  await bucket.deleteFiles({ prefix: 'shares/' }).catch(() => undefined);
});
afterAll(() => deleteApp(app));

const sid = (prefix: string, n: number) =>
  `${prefix}${String(n).padStart(32 - prefix.length, '0')}`;
const names = async (prefix: string) =>
  (await bucket.getFiles({ prefix }))[0].map((f) => f.name).sort();

async function photo(): Promise<Buffer> {
  return sharp({ create: { width: 30, height: 20, channels: 3, background: '#3a7a4c' } })
    .jpeg()
    .withExif({ IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '51/1 30/1 0/1' } })
    .toBuffer();
}

describe('the copy step over Storage and Firestore', () => {
  it('copies an owner’s photo into the share’s prefix, cleaned, and once', async () => {
    const S = sid('A', 1);
    const path = 'users/u1/attachments/a1/IMG_1.jpg';
    await bucket.file(path).save(await photo(), { contentType: 'image/jpeg' });
    await db.doc('users/u1/attachments/a1').set({ kind: 'image', name: 'IMG_1.jpg', path });
    await db.doc(`shares/${S}`).set({
      owner: 'u1',
      noteId: 'n1',
      files: [{ attachmentId: 'a1', kind: 'image' }],
    });
    const store = shareFilesStore(bucket, db);
    expect(await syncShareFiles(store, sharpShareCopy, S, 'u1')).toMatchObject({ copied: 1 });
    const [meta] = await bucket.file(`shares/${S}/f/1`).getMetadata();
    expect(meta.contentType).toBe('image/jpeg');
    const [source] = await bucket.file(path).getMetadata();
    expect(meta.metadata).toMatchObject({
      attachmentId: 'a1',
      sourceGeneration: String(source.generation),
      mossgoblinShareCopy: 'true',
    });
    const [bytes] = await bucket.file(`shares/${S}/f/1`).download();
    expect((await sharp(bytes).metadata()).exif).toBeUndefined();
    // Again: kept, not copied.
    expect(await syncShareFiles(store, sharpShareCopy, S, 'u1')).toMatchObject({
      copied: 0,
      kept: 1,
    });
  });

  it('finds the owner’s shares naming an attachment by the owner filter', async () => {
    const store = shareFilesStore(bucket, db);
    const files = (id: string) => [{ attachmentId: id, kind: 'image' }];
    await db.doc(`shares/${sid('A', 2)}`).set({ owner: 'u1', files: files('a1') });
    await db.doc(`shares/${sid('B', 2)}`).set({ owner: 'u1', files: files('a2') });
    await db.doc(`shares/${sid('C', 2)}`).set({ owner: 'u2', files: files('a1') });
    await db.doc(`shares/${sid('D', 2)}`).set({ owner: 'u1', files: 'nonsense' });
    expect(await store.sharesNaming('u1', 'a1')).toEqual([sid('A', 2)]);
  });

  it('reads a file’s generation and its bytes at that generation', async () => {
    const store = shareFilesStore(bucket, db);
    const path = 'users/u1/attachments/a1/x.gif';
    expect(await store.source(path)).toBeUndefined();
    await bucket.file(path).save(Buffer.from('GIF89a-first'));
    const first = (await store.source(path))!;
    expect(Buffer.from(await store.head(path, first.generation, 6)).toString()).toBe('GIF89a');
    expect(Buffer.from(await store.read(path, first.generation)).toString()).toBe('GIF89a-first');
    await bucket.file(path).save(Buffer.from('GIF89a-second'));
    expect((await store.source(path))!.generation).not.toBe(first.generation);
  });

  it('removes one share’s prefix, never another’s', async () => {
    const A = sid('A', 3);
    const B = sid('A', 30);
    for (const p of [`shares/${A}/f/1`, `shares/${A}/f/2`, `shares/${B}/f/1`]) {
      await bucket.file(p).save(Buffer.from('x'));
    }
    expect(await removeShareCopies(shareFilesStore(bucket, db), A)).toBe(true);
    expect(await names('shares/')).toEqual([`shares/${B}/f/1`]);
  });

  it('sweeps the copies of shares that are gone, a page at a time', async () => {
    const there = sid('K', 4);
    const gone = [sid('G', 1), sid('G', 2), sid('G', 3)];
    await db.doc(`shares/${there}`).set({ owner: 'u1' });
    for (const id of [there, ...gone]) await bucket.file(`shares/${id}/f/1`).save(Buffer.from('x'));
    await bucket.file('users/u1/attachments/a1/x.gif').save(Buffer.from('x'));
    const report = await sweepShareCopies(copySweepStore(bucket, db, 2));
    expect(report).toEqual({ looked: 4, removed: 3 });
    expect(await names('shares/')).toEqual([`shares/${there}/f/1`]);
    expect(await names('users/')).toEqual(['users/u1/attachments/a1/x.gif']);
  });
});
