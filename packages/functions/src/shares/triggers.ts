import { getFirestore } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';
import { logger } from 'firebase-functions/v2';
import { onDocumentWritten } from 'firebase-functions/v2/firestore';
import { RETRY_FOR_MS, shareFiles, syncShareFiles, tooOldToRetry } from './files';
import { shareFilesStore, sharpShareCopy } from './files-store';

/**
 * A share written (2026-12-02, #374, step 2): its photos are copied into
 * `shares/{shareId}/f/<n>` and what it no longer names is removed
 * (files.ts). Its deletion is `shareDeleted`'s. Re-encoding up to
 * twenty photos of up to 25 MB, one after another: 1 GiB, as
 * transcription (whose photos are the same size), and one share at a
 * time per instance so two never share the memory; not measured. In
 * us-central1 with the other Firestore triggers, reading the bucket in
 * its own region (STORAGE_REGION).
 *
 * The one trigger here with `retry` (review of #380): every step is
 * idempotent and reads the share afresh, and a Storage or Firestore
 * failure fails the run, so a transient one is repaired by the retry
 * rather than leaving the link without a photo until Update. A photo
 * that cannot be a copy is left out without failing. An event older
 * than RETRY_FOR_MS is dropped, logged, so an error that never clears
 * is retried for two hours, not the platform's day.
 */
export const shareWritten = onDocumentWritten(
  {
    document: 'shares/{shareId}',
    memory: '1GiB',
    timeoutSeconds: 300,
    concurrency: 1,
    retry: true,
  },
  async (event) => {
    if (tooOldToRetry(event.time, Date.now())) {
      logger.error('shareWritten: given up after retrying', {
        shareId: event.params.shareId,
        retriedForMs: RETRY_FOR_MS,
      });
      return;
    }
    const after = event.data?.after;
    if (!after?.exists) return;
    // A share that never named a file has none to copy or remove.
    const named = (d: Record<string, unknown> | undefined) => shareFiles(d?.['files']).length > 0;
    if (!named(event.data?.before?.data()) && !named(after.data())) return;
    const report = await syncShareFiles(
      shareFilesStore(getStorage().bucket(), getFirestore()),
      sharpShareCopy,
      event.params.shareId,
      process.env['OWNER_UID'] || undefined,
      undefined,
      (message, detail) => logger.warn(message, detail),
    );
    logger.info('shareWritten', { report });
  },
);
