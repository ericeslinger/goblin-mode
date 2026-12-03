// What the back of the note and Settings know of a shared note's
// photos (2026-12-02, #374; DESIGN.md, Sharing a public copy, Part 2)
// and, since 2026-12-03 (step 5), its PDFs: which attachments its body
// names are photos or PDFs the server copies, read from their records
// through `DB`, and which are still uploading from this device. Read
// only; nothing here writes, and nothing waits on the network: a
// record not heard yet is simply not known.
import type { PublicCopyFile } from '@mossgoblin/editor/grammar';
import {
  SHARE_FILES_MAX,
  SHARE_FILE_PDF_MAX_BYTES,
  isShareAttachmentId,
  paths,
} from '@mossgoblin/schema';
import type { Db, Stop } from '../data/db';
import { type LeftOut, type MediaFact, type ShareMedia, mediaFact } from './share-copy';

/**
 * Follows the records of attachments `ids` of account `uid`, calling
 * `next` with every fact heard so far each time one changes. A record
 * the cache does not hold is not known until the server answers; one
 * the server says is not there is `gone`. An id that is not one
 * (`attachment:a/b` typed by hand) is never listened to: its path is
 * no document's, and the SDK would throw (review of #383). Returns how
 * to stop.
 */
export function watchMedia(
  db: Db,
  uid: string,
  ids: readonly string[],
  next: (media: ReadonlyMap<string, MediaFact>) => void,
): Stop {
  const facts = new Map<string, MediaFact>();
  const stops = [...new Set(ids)].filter(isShareAttachmentId).map((id) =>
    db.listenDoc(
      `${paths.attachments(uid)}/${id}`,
      // A record cached as not there is `gone` only once the server
      // agrees, which the SDK raises only with metadata changes
      // (review of #384).
      { metadata: true },
      (data, { fromCache }) => {
        // Not in the cache yet is not gone: only the server says that.
        if (data === undefined && fromCache) return;
        facts.set(id, mediaFact(data));
        next(new Map(facts));
      },
      (err) => console.error('attachment listener', err),
    ),
  );
  return () => stops.forEach((stop) => stop());
}

/**
 * `facts`, with each photo or PDF a copy already shares taken as one
 * while its record is not heard here: a copy never drops a file for
 * want of a record this device has not read yet.
 */
export function withShared(
  facts: ReadonlyMap<string, MediaFact>,
  shared: readonly Partial<PublicCopyFile>[] | undefined,
): ShareMedia {
  const all = new Map(facts);
  for (const f of shared ?? []) {
    if (typeof f?.attachmentId !== 'string' || all.has(f.attachmentId)) continue;
    if (f.kind === 'image') all.set(f.attachmentId, 'photo');
    else if (f.kind === 'pdf') all.set(f.attachmentId, 'pdf');
  }
  return all;
}

/** The shared files of `kind` among `files`, by attachment id. */
function sharedOf(files: unknown, kind: PublicCopyFile['kind']): string[] {
  if (!Array.isArray(files)) return [];
  return files.flatMap((f: Partial<PublicCopyFile> | null) =>
    f?.kind === kind && typeof f.attachmentId === 'string' ? [f.attachmentId] : [],
  );
}

/** What a copy's `files` put on the link: its photos and PDFs, by id. */
export interface OnLink {
  photos: string[];
  files: string[];
}

/** The photos and PDFs `files` puts on the link. */
export function onLinkOf(files: unknown): OnLink {
  return { photos: sharedOf(files, 'image'), files: sharedOf(files, 'pdf') };
}

/** "1 photo", "3 photos", "1 file", "2 photos and 1 file"; empty for none. */
export function mediaCount({ photos, files }: { photos: number; files: number }): string {
  const parts = [];
  if (photos) parts.push(count(photos, 'photo', 'photos'));
  if (files) parts.push(count(files, 'file', 'files'));
  return parts.join(' and ');
}

/** The PDF cap in plain words: "10 MB". */
const PDF_CAP = `${Math.round(SHARE_FILE_PDF_MAX_BYTES / (1024 * 1024))} MB`;

/** "1 photo is", "3 photos are": a count and its verb. */
function count(n: number, one: string, many: string): string {
  return n === 1 ? `1 ${one}` : `${n} ${many}`;
}

/**
 * What a copy's photos and files are, in plain words, for the back of
 * the note and Settings: how many of those on the link are still
 * uploading from this device (`waiting`, the upload queue's ids, never
 * waited on), and what the note shows that the link does not and why.
 * Empty when there is nothing to say.
 */
export function mediaLines(
  shared: OnLink,
  waiting: ReadonlySet<string>,
  leftOut?: LeftOut,
): string[] {
  const lines: string[] = [];
  const up = {
    photos: shared.photos.filter((id) => waiting.has(id)).length,
    files: shared.files.filter((id) => waiting.has(id)).length,
  };
  if (up.photos + up.files === 1) {
    lines.push(
      `${mediaCount(up)} is still uploading from this device and appears on the link once it has.`,
    );
  } else if (up.photos + up.files) {
    lines.push(
      `${mediaCount(up)} are still uploading from this device and appear on the link once they have.`,
    );
  }
  if (!leftOut) return lines;
  if (leftOut.heic) {
    lines.push(`${count(leftOut.heic, 'HEIC photo', 'HEIC photos')} cannot be shared yet.`);
  }
  if (leftOut.overCap) {
    lines.push(
      `A copy holds at most ${SHARE_FILES_MAX} photos and files: ` +
        `${count(leftOut.overCap, 'more is', 'more are')} left out.`,
    );
  }
  if (leftOut.unknown) {
    lines.push(
      `${count(leftOut.unknown, 'photo is', 'photos are')} not known on this device yet, ` +
        `so ${leftOut.unknown === 1 ? 'it is' : 'they are'} left out.`,
    );
  }
  if (leftOut.notPhoto) {
    lines.push(
      `${count(leftOut.notPhoto, 'image is', 'images are')} not a photo that can be shared, ` +
        `so ${leftOut.notPhoto === 1 ? 'it is' : 'they are'} left out.`,
    );
  }
  if (leftOut.largeFiles) {
    lines.push(
      `${count(leftOut.largeFiles, 'file is', 'files are')} over ${PDF_CAP} and ` +
        `${leftOut.largeFiles === 1 ? 'is' : 'are'} not shared.`,
    );
  }
  if (leftOut.unknownFiles) {
    lines.push(
      `${count(leftOut.unknownFiles, 'file is', 'files are')} not known on this device yet, ` +
        `so ${leftOut.unknownFiles === 1 ? 'it shows as its name' : 'they show as their names'} only.`,
    );
  }
  if (leftOut.notFile) {
    lines.push(
      `${count(leftOut.notFile, 'linked file is not a PDF', 'linked files are not PDFs')} ` +
        `that can be shared, so ${leftOut.notFile === 1 ? 'it shows as its name' : 'they show as their names'} only.`,
    );
  }
  return lines;
}
