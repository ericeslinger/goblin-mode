import { getFirestore } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';
import { logger } from 'firebase-functions/v2';
import { onDocumentDeleted, onDocumentWritten } from 'firebase-functions/v2/firestore';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { claudeTitler, federationFromEnv } from './claude-titler';
import { NoteCodec } from '../mcp/note-text';
import { dataKeyFor } from '../note-keys/client';
import { KeptTimes } from './history';
import { historyOnWrite, titleOnWrite } from './on-write';
import type { Titler } from './title';
import {
  firestoreShareStore,
  firestoreShareSweepStore,
  forgetDeletedShare,
  stopSharesOnWrite,
  sweepShares,
} from './share-stop';
import { firestoreTrashStore, sweepTrash } from './trash';
import { removeShareCopies, sweepShareCopies } from '../shares/files';
import { copySweepStore, shareFilesStore } from '../shares/files-store';

const NOTE = 'users/{uid}/notes/{noteId}';

/**
 * When this instance saw versions kept, so a typing save inside the
 * interval reads nothing of History (2026-11-22, history.ts).
 */
const kept = new KeptTimes();

/**
 * On every note write: keep the version it replaced, when the rules say
 * so, remember the text it replaced, and merge a write over text its
 * writer had not seen (on-write.ts). A sealed note is opened with one
 * codec for the event; one that cannot be opened here is left as stored.
 * And a public copy the note no longer stands behind is stopped.
 */
export const noteHistory = onDocumentWritten(NOTE, async (event) => {
  const { uid, noteId } = event.params;
  const db = getFirestore();
  // First, and on its own: a note in Trash, deleted, or naming another
  // share stops its public copy (2026-11-26, share-stop.ts); the app
  // does too, in the same tap. Neither this nor History can skip the
  // other (review of #343). A failure is logged, not retried (History
  // is not safe to run twice): the daily sweepShares removes any copy
  // whose note is gone, in Trash or no longer names it.
  try {
    const stopped = await stopSharesOnWrite(
      firestoreShareStore(db),
      uid,
      noteId,
      event.data?.before?.data(),
      event.data?.after?.data(),
    );
    if (stopped.length)
      logger.info('noteHistory: shares stopped', { noteId, count: stopped.length });
  } catch (err) {
    logger.error('noteHistory: could not stop a share; the daily sweep will', {
      noteId,
      err: String(err),
    });
  }
  await historyOnWrite(
    db,
    new NoteCodec(uid, dataKeyFor),
    uid,
    noteId,
    event.id,
    event.data?.before,
    event.data?.after,
    Date.now(),
    logger,
    kept,
  );
});

let titler: Titler | null | undefined;

/**
 * On every note write: a Claude title when a settle asks for one (the
 * note was left after a change, Eric, 2026-10-06) and the text a title
 * is made from is not the one its model title was made from (`titleHash`,
 * 2026-11-22; until then each settle asked, whatever changed). Runs
 * as its own Google service account (`goblin-titles`), the identity
 * the Claude federation rule trusts. A sealed body is
 * opened for the model and its title written sealed; a note that cannot
 * be opened here gets no title and is not written (on-write.ts).
 */
export const noteTitle = onDocumentWritten(
  { document: NOTE, serviceAccount: 'goblin-titles@' },
  async (event) => {
    if (titler === undefined) {
      const config = federationFromEnv(process.env);
      titler = config ? claudeTitler(config) : null;
    }
    const { uid, noteId } = event.params;
    const db = getFirestore();
    const outcome = await titleOnWrite(
      db,
      new NoteCodec(uid, dataKeyFor),
      titler,
      uid,
      noteId,
      event.data?.before,
      event.data?.after,
      logger,
    );
    if (outcome !== 'skipped') logger.debug('noteTitle', { noteId, outcome });
  },
);

/**
 * Daily: the notes in Trash 30 days or more go for good, with their
 * History and replaced texts (#217), a batch at a time; and, first,
 * any public copy whose note no longer stands behind it (2026-11-26).
 */
export const trashSweep = onSchedule(
  // A retried run finds only what is left: removing is idempotent.
  { schedule: 'every 24 hours', timeZone: 'UTC', timeoutSeconds: 540 },
  async () => {
    const db = getFirestore();
    // Shares first, and on their own (2026-11-26): a copy whose note is
    // gone, in Trash or names another share stops, whatever else fails.
    try {
      const shares = await sweepShares(
        firestoreShareSweepStore(db),
        process.env['OWNER_UID'] || undefined,
      );
      if (shares.removed) logger.info('trashSweep: shares', shares);
    } catch (err) {
      logger.error('trashSweep: shares', { err: String(err) });
    }
    // And the copies of photos whose share is gone (2026-12-02, #374),
    // the backstop for a shareDeleted that failed.
    try {
      const copies = await sweepShareCopies(copySweepStore(getStorage().bucket(), db));
      if (copies.removed) logger.info('trashSweep: share copies', copies);
    } catch (err) {
      logger.error('trashSweep: share copies', { err: String(err) });
    }
    const report = await sweepTrash(firestoreTrashStore(db), Date.now());
    if (report.due) logger.info('trashSweep', report);
  },
);

/**
 * A share's document deleted (2026-11-26): its note forgets the id, if
 * it still names it (share-stop.ts, forgetDeletedShare), and since
 * 2026-12-02 (#374) its copied photos are removed (shares/files.ts).
 * Each is tried whatever the other does.
 */
export const shareDeleted = onDocumentDeleted('shares/{shareId}', async (event) => {
  const { shareId } = event.params;
  const db = getFirestore();
  const [forgot, removed] = await Promise.allSettled([
    forgetDeletedShare(firestoreShareStore(db), shareId, event.data?.data()),
    removeShareCopies(shareFilesStore(getStorage().bucket(), db), shareId),
  ]);
  if (removed.status === 'rejected') {
    logger.error('shareDeleted: copies not removed; the daily sweep will', {
      err: String(removed.reason),
    });
  }
  if (forgot.status === 'rejected') throw forgot.reason;
});
