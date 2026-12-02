import { getFirestore } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';
import { logger } from 'firebase-functions/v2';
import { onDocumentWritten } from 'firebase-functions/v2/firestore';
import { shareFiles, syncShareFiles } from './files';
import { shareFilesStore, sharpShareCopy } from './files-store';

/**
 * A share written (2026-12-02, #374, step 2): its photos are copied into
 * `shares/{shareId}/f/<n>` and what it no longer names is removed
 * (files.ts). Its deletion is `shareDeleted`'s. Re-encoding up to
 * twenty photos of up to 25 MB, one after another: 1 GiB, as
 * transcription (whose photos are the same size), and one share at a
 * time per instance so two never share the memory; not measured. In
 * us-central1 with the other Firestore triggers, reading the bucket in
 * its own region (STORAGE_REGION). Sets no `retry`, as no trigger here
 * does: a run that fails leaves the copies as they were, and the next
 * Update or upload brings them in step.
 */
export const shareWritten = onDocumentWritten(
  { document: 'shares/{shareId}', memory: '1GiB', timeoutSeconds: 300, concurrency: 1 },
  async (event) => {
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
