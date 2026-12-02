import type { Bucket } from '@google-cloud/storage';
import { NOT_FOUND_PAGE, SHARE_HEADERS } from '@mossgoblin/schema';
import { getFirestore } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';
import { logger } from 'firebase-functions/v2';
import { onRequest } from 'firebase-functions/v2/https';
import { copyPath } from './files';
import { type CopyObject, type ShareAnswer, type ShareCopies, answerShare } from './page';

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
 * photos at `/s/<id>/f/<n>`. No sign-in: the link is the key. Small
 * and short: a share's body is at most 200,000 characters, which
 * renders in well under a second, and a photo is a copy of at most
 * 2,400 px, streamed. At most ten instances, so a flood of requests
 * cannot scale its cost without bound (not measured; a page and its
 * photos are a handful of requests a view).
 */
export const publicShare = onRequest(
  { memory: '256MiB', timeoutSeconds: 30, concurrency: 20, maxInstances: 10 },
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
    res.status(answer.status).set(answer.headers);
    if (answer.copy && req.method === 'GET') {
      const stream = copyStream(bucket, answer);
      // Gone by the time it is read: the one 404, as any photo not
      // there. Failing part way: cut off.
      stream.on('error', (err) => {
        logger.warn('publicShare: a photo could not be read', { err: String(err) });
        if (res.headersSent) {
          res.destroy();
          return;
        }
        for (const name of Object.keys(answer.headers)) res.removeHeader(name);
        res
          .status(404)
          .set({ ...SHARE_HEADERS })
          .send(NOT_FOUND_PAGE);
      });
      stream.pipe(res);
    } else if (answer.body === null) res.end();
    else res.send(answer.body);
  },
);
