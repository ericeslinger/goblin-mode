// The copy step's stores over Storage and Firestore, as the admin SDK,
// and the photo cleaner (files.ts says what they are for).
import { paths } from '@mossgoblin/schema';
import type { Firestore } from 'firebase-admin/firestore';
import type { Bucket } from '@google-cloud/storage';
import sharp from 'sharp';
import {
  type Cleaner,
  type CopyInfo,
  type CopySweepStore,
  SHARE_PHOTO_SIZE,
  type ShareFilesStore,
  namesAttachment,
} from './files';

/** Where share `id`'s objects are, and its copies. */
const sharePrefix = (id: string) => `shares/${id}/`;
const copyPrefix = (id: string) => `${sharePrefix(id)}f/`;

/** Object metadata that marks a copy this function wrote. */
export const COPY_METADATA = { mossgoblinShareCopy: 'true' };

export function shareFilesStore(bucket: Bucket, db: Firestore): ShareFilesStore {
  return {
    async share(id) {
      const snap = await db.doc(paths.share(id)).get();
      if (!snap.exists) return undefined;
      const at = snap.updateTime;
      return { data: snap.data() ?? {}, version: at ? `${at.seconds}.${at.nanoseconds}` : '' };
    },
    async attachment(uid, id) {
      const snap = await db.doc(`${paths.attachments(uid)}/${id}`).get();
      return snap.exists ? snap.data() : undefined;
    },
    async source(path) {
      try {
        const [meta] = await bucket.file(path).getMetadata();
        return { generation: String(meta.generation ?? ''), size: Number(meta.size ?? 0) };
      } catch (err) {
        if ((err as { code?: unknown }).code === 404) return undefined;
        throw err;
      }
    },
    async head(path, generation, n) {
      const [bytes] = await bucket.file(path, { generation }).download({ start: 0, end: n - 1 });
      return bytes;
    },
    async read(path, generation) {
      const [bytes] = await bucket.file(path, { generation }).download();
      return bytes;
    },
    async copies(id) {
      const [files] = await bucket.getFiles({ prefix: copyPrefix(id) });
      const found = new Map<string, CopyInfo>();
      for (const file of files) {
        const custom = file.metadata.metadata ?? {};
        const text = (v: unknown) => (typeof v === 'string' ? v : undefined);
        found.set(file.name.slice(copyPrefix(id).length), {
          size: Number(file.metadata.size ?? 0),
          attachmentId: text(custom['attachmentId']),
          sourceGeneration: text(custom['sourceGeneration']),
        });
      }
      return found;
    },
    write: (id, name, bytes, contentType, metadata) =>
      bucket.file(`${copyPrefix(id)}${name}`).save(Buffer.from(bytes), {
        contentType,
        resumable: false,
        metadata: { metadata: { ...metadata, ...COPY_METADATA } },
      }),
    remove: async (id, name) =>
      void (await bucket.file(`${copyPrefix(id)}${name}`).delete({ ignoreNotFound: true })),
    removeAll: (id) => bucket.deleteFiles({ prefix: sharePrefix(id) }),
    async sharesNaming(owner, attachmentId) {
      // Equality on `owner` alone: Firestore's automatic single-field
      // index serves it, as for the share sweep. Only `files` is read.
      const snap = await db.collection('shares').where('owner', '==', owner).select('files').get();
      return snap.docs.filter((d) => namesAttachment(d.data(), attachmentId)).map((d) => d.id);
    },
  };
}

/** Share ids read a page at a time from the bucket's `shares/` prefixes. */
export const COPY_SWEEP_PAGE = 500;

export function copySweepStore(
  bucket: Bucket,
  db: Firestore,
  pageSize = COPY_SWEEP_PAGE,
): CopySweepStore {
  return {
    async prefixes(pageToken) {
      const [, next, response] = await bucket.getFiles({
        prefix: 'shares/',
        delimiter: '/',
        autoPaginate: false,
        maxResults: pageSize,
        ...(pageToken ? { pageToken } : {}),
      });
      const listed = (response as { prefixes?: unknown } | undefined)?.prefixes;
      const ids = (Array.isArray(listed) ? listed : [])
        .filter((p): p is string => typeof p === 'string')
        .map((p) => p.slice('shares/'.length).replace(/\/$/, ''));
      const token = (next as { pageToken?: unknown } | null)?.pageToken;
      return { ids, ...(typeof token === 'string' && token ? { next: token } : {}) };
    },
    async existing(ids) {
      const snaps = await db.getAll(...ids.map((id) => db.doc(paths.share(id))));
      return new Set(snaps.filter((s) => s.exists).map((s) => s.id));
    },
    removeAll: (id) => bucket.deleteFiles({ prefix: sharePrefix(id) }),
  };
}

/**
 * A photo as a share shows it: turned upright, at most SHARE_PHOTO_SIZE
 * on its longer side, and re-encoded with no `withMetadata`, so it
 * carries no EXIF, XMP, IPTC or ICC profile, location included (sharp
 * converts to sRGB and drops metadata by default). A JPEG, or a WebP
 * for a PNG or WebP with transparency.
 */
export const sharpShareCopy: Cleaner = async (bytes, type) => {
  const image = sharp(bytes)
    .rotate()
    .resize(SHARE_PHOTO_SIZE, SHARE_PHOTO_SIZE, { fit: 'inside', withoutEnlargement: true });
  const { hasAlpha } = await sharp(bytes).metadata();
  if (hasAlpha && type !== 'image/jpeg') {
    return { bytes: await image.webp({ quality: 85 }).toBuffer(), contentType: 'image/webp' };
  }
  return { bytes: await image.jpeg({ quality: 85 }).toBuffer(), contentType: 'image/jpeg' };
};
