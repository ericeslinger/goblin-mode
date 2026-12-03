import type { Bucket } from '@google-cloud/storage';
import { getFirestore } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';
import { logger } from 'firebase-functions/v2';
import { onRequest } from 'firebase-functions/v2/https';
import { copyPath } from './files';
import { type CopyObject, type ShareAnswer, type ShareCopies, answerShare } from './page';
import { respond } from './respond';

/** A copy's object as page.ts reads it. */
function copyObject(meta: {
  generation?: unknown;
  contentType?: unknown;
  size?: unknown;
  metadata?: unknown;
}): CopyObject {
  const custom = meta.metadata;
  return {
    generation: String(meta.generation ?? ''),
    ...(typeof meta.contentType === 'string' ? { contentType: meta.contentType } : {}),
    size: Number(meta.size ?? NaN),
    metadata: custom && typeof custom === 'object' ? (custom as Record<string, unknown>) : {},
  };
}

/** A copy's name after `f/`, as the copy step writes it: n, from 1. */
const COPY_NAME = /^[1-9][0-9]?$/;

/** The share's copies in the default bucket, read with the admin SDK. */
export function shareCopies(bucket: Bucket): ShareCopies {
  return {
    async list(id) {
      const prefix = copyPath(id, '');
      const [files] = await bucket.getFiles({ prefix });
      const found = new Map<string, CopyObject>();
      for (const file of files) {
        const name = file.name.slice(prefix.length);
        if (COPY_NAME.test(name)) found.set(name, copyObject(file.metadata));
      }
      return found;
    },
    async stat(id, name) {
      try {
        const [meta] = await bucket.file(copyPath(id, name)).getMetadata();
        return copyObject(meta);
      } catch (err) {
        if ((err as { code?: unknown }).code === 404) return undefined;
        throw err;
      }
    },
  };
}

/**
 * The copy `answer` names, that generation only: a copy made again
 * since the checks is never sent in its place.
 */
function copyStream(bucket: Bucket, answer: ShareAnswer) {
  const copy = answer.copy!;
  return bucket
    .file(copyPath(copy.shareId, copy.name), { generation: copy.generation })
    .createReadStream();
}

/**
 * A note's public page (2026-11-26; page.ts), proxied by the Worker at
 * `/s/*` on the app's domain, and since 2026-12-02 (#374, step 3) its
 * photos at `/s/<id>/f/<n>`, and since 2026-12-03 (step 5) its PDFs.
 * No sign-in: the link is the key. Small: a share's body is at most
 * 200,000 characters, which renders in well under a second, a photo is
 * a copy of at most 2,400 px and a PDF at most 10 MB, streamed. 120 s
 * (2026-12-03, step 5; it was 30): the timeout covers the whole
 * response, and 10 MB to a phone on a slow link can take more than a
 * minute. So two hundred slow readers (20 an instance, ten instances)
 * can hold every slot for two minutes, and a hung Firestore read holds
 * one 120 s (review of #384; DESIGN.md, Slow readers). At most ten
 * instances: that bounds the rate of work and spend, not the total
 * (review of #382, 2026-12-03; DESIGN.md, Sharing a public copy, Part
 * 2, step 3).
 */
export const publicShare = onRequest(
  { memory: '256MiB', timeoutSeconds: 120, concurrency: 20, maxInstances: 10 },
  async (req, res) => {
    const db = getFirestore();
    const bucket = getStorage().bucket();
    const answer = await answerShare(
      req.method,
      req.path,
      async (id) => {
        const snap = await db.doc(`shares/${id}`).get();
        return snap.exists ? snap.data() : undefined;
      },
      process.env['OWNER_UID'] || undefined,
      shareCopies(bucket),
    );
    if (answer.status === 503) logger.warn('publicShare: could not read a share');
    if (answer.photosUnread) logger.warn('publicShare: a page drawn without its photos');
    respond(
      req.method,
      res,
      answer,
      () => copyStream(bucket, answer),
      (message, detail) => logger.warn(message, detail),
    );
  },
);
