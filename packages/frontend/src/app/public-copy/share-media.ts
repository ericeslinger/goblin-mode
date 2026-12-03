// What the back of the note and Settings know of a shared note's
// photos (2026-12-02, #374; DESIGN.md, Sharing a public copy, Part 2):
// which attachments its body names are photos the server copies, read
// from their records through `DB`, and which are still uploading from
// this device. Read only; nothing here writes, and nothing waits on
// the network: a record not heard yet is simply not known.
import type { PublicCopyFile } from '@mossgoblin/editor/grammar';
import { SHARE_FILES_MAX, paths } from '@mossgoblin/schema';
import type { Db, Stop } from '../data/db';
import { type LeftOut, type MediaFact, type ShareMedia, mediaFact } from './share-copy';

/**
 * Follows the records of attachments `ids` of account `uid`, calling
 * `next` with every fact heard so far each time one changes. A record
 * the cache does not hold is not known until the server answers; one
 * the server says is not there is `gone`. Returns how to stop.
 */
export function watchMedia(
  db: Db,
  uid: string,
  ids: readonly string[],
  next: (media: ReadonlyMap<string, MediaFact>) => void,
): Stop {
  const facts = new Map<string, MediaFact>();
  const stops = [...new Set(ids)].map((id) =>
    db.listenDoc(
      `${paths.attachments(uid)}/${id}`,
      {},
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
 * `facts`, with each photo a copy already shares taken as a photo
 * while its record is not heard here: a copy is never changed, or its
 * Update offered, for want of a record this device has not read yet.
 */
export function withShared(
  facts: ReadonlyMap<string, MediaFact>,
  shared: readonly Partial<PublicCopyFile>[] | undefined,
): ShareMedia {
  const all = new Map(facts);
  for (const f of shared ?? []) {
    if (f?.kind === 'image' && typeof f.attachmentId === 'string' && !all.has(f.attachmentId)) {
      all.set(f.attachmentId, 'photo');
    }
  }
  return all;
}

/** The shared photos among `files`. */
export function sharedPhotos(files: unknown): string[] {
  if (!Array.isArray(files)) return [];
  return files.flatMap((f: Partial<PublicCopyFile> | null) =>
    f?.kind === 'image' && typeof f.attachmentId === 'string' ? [f.attachmentId] : [],
  );
}

/** "1 photo", "3 photos". */
export function photos(n: number): string {
  return `${n} photo${n === 1 ? '' : 's'}`;
}

/** "1 photo is", "3 photos are": a count and its verb. */
function count(n: number, one: string, many: string): string {
  return n === 1 ? `1 ${one}` : `${n} ${many}`;
}

/**
 * What a copy's photos are, in plain words, for the back of the note
 * and Settings: how many of the photos on the link are still uploading
 * from this device (`waiting`, the upload queue's ids, never waited
 * on), and what the note shows that the link does not and why. Empty
 * when there is nothing to say.
 */
export function mediaLines(
  shared: readonly string[],
  waiting: ReadonlySet<string>,
  leftOut?: LeftOut,
): string[] {
  const lines: string[] = [];
  const uploading = shared.filter((id) => waiting.has(id)).length;
  if (uploading) {
    lines.push(
      uploading === 1
        ? '1 photo is still uploading from this device and appears on the link once it has.'
        : `${uploading} photos are still uploading from this device and appear on the link once they have.`,
    );
  }
  if (!leftOut) return lines;
  if (leftOut.heic) {
    lines.push(`${count(leftOut.heic, 'HEIC photo', 'HEIC photos')} cannot be shared yet.`);
  }
  if (leftOut.overCap) {
    lines.push(
      `A copy holds at most ${SHARE_FILES_MAX} photos: ` +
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
  if (leftOut.files) {
    lines.push(
      `${count(leftOut.files, 'file shows', 'files show')} as ${leftOut.files === 1 ? 'its name' : 'their names'} only; files are not shared yet.`,
    );
  }
  return lines;
}
