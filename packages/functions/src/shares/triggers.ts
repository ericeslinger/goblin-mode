import { getFirestore } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';
import { logger } from 'firebase-functions/v2';
import { onDocumentWritten } from 'firebase-functions/v2/firestore';
import { SYNC_WAITS_MS, retrying, shareFiles, syncShareFiles } from './files';
import { shareFilesStore, sharpShareCopy } from './files-store';

/**
 * A share written (2026-12-02, #374, step 2): its photos, and since step
 * 5 (2026-12-03) its PDFs, are copied into `shares/{shareId}/f/<n>` and
 * what it no longer names is removed (files.ts). Its deletion is
 * `shareDeleted`'s. Re-encoding up to twenty photos of up to 25 MB, or
 * reading a PDF of at most 10 MB whole, one file after another: 1 GiB,
 * as transcription (whose photos are the same size), and one share at
 * a time per instance so two never share the memory; not measured. In
 * us-central1 with the other Firestore triggers, reading the bucket in
 * its own region (STORAGE_REGION).
 *
 * A Storage or Firestore failure fails the try, and the sync is tried
 * three times inside the run (SYNC_WAITS_MS), so a passing failure is
 * repaired rather than leaving the link without a photo until Update.
 * Not the platform's `retry` (2026-12-02, replacing it the day it was
 * added, review of #380): a non-interactive deploy refuses a function
 * with a failure policy unless given `--force`, which this deploy
 * does not pass (scripts/deploy-functions.sh), and the deploy of that
 * merge failed. A failure that outlasts the tries fails the run,
 * logged; the next Update or upload repairs it. A photo that cannot be
 * a copy is left out without failing.
 */
export const shareWritten = onDocumentWritten(
  {
    document: 'shares/{shareId}',
    memory: '1GiB',
    timeoutSeconds: 300,
    concurrency: 1,
  },
  async (event) => {
    const after = event.data?.after;
    if (!after?.exists) return;
    // A share that never named a file has none to copy or remove.
    const named = (d: Record<string, unknown> | undefined) => shareFiles(d?.['files']).length > 0;
    if (!named(event.data?.before?.data()) && !named(after.data())) return;
    const report = await retrying(
      () =>
        syncShareFiles(
          shareFilesStore(getStorage().bucket(), getFirestore()),
          sharpShareCopy,
          event.params.shareId,
          process.env['OWNER_UID'] || undefined,
          undefined,
          (message, detail) => logger.warn(message, detail),
        ),
      SYNC_WAITS_MS,
      undefined,
      (err, tries) =>
        logger.warn('shareWritten: a try failed', {
          shareId: event.params.shareId,
          tries,
          err: String(err),
        }),
    );
    logger.info('shareWritten', { report });
  },
);
