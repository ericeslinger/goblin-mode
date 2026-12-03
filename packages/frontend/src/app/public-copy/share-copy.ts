// What a note's public copy holds (2026-11-26, Eric; DESIGN.md, Sharing
// a public copy): its kind, its title and its body with the app's
// machinery taken out (`publicCopy`), a recipe's source link, and since
// 2026-12-02 (#374, part 2, step 4) the photos its body shows. Made
// from the note as this device opened it, so its words are the plain
// ones Eric sees; nothing else of the note goes with it.
import { type PublicCopyFile, publicCopy } from '@mossgoblin/editor/grammar';
import {
  SHARE_BODY_MAX,
  SHARE_FILES_MAX,
  SHARE_TITLE_MAX,
  type ShareKind,
  shareKindOf,
  shareSource,
} from '@mossgoblin/schema';
import type { NoteRecord } from '../notes/notes.service';

/** The copy's fields, as the share's document holds them. */
export interface ShareCopy {
  kind: ShareKind;
  title: string;
  body: string;
  source?: string;
  /** The photos the body shows as `f:<n>`; absent when it shows none. */
  files?: PublicCopyFile[];
}

/**
 * What this device knows of an attachment a body names, from its
 * record (2026-12-02, #374): `photo` is one the server copies (a JPEG,
 * PNG, WebP or GIF, as the copy step sniffs them), `heic` one it
 * cannot clean yet, `other` any other kind of attachment, `gone` no
 * record on the server. An attachment not in the map is not known
 * here yet.
 */
export type MediaFact = 'photo' | 'heic' | 'other' | 'gone';
/** The facts by attachment id; a `ReadonlyMap` is one. */
export interface ShareMedia {
  get(attachmentId: string): MediaFact | undefined;
}

/** The photo types the copy step re-encodes (packages/functions/src/shares/files.ts). */
const PHOTO_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const HEIC_TYPES = new Set(['image/heic', 'image/heif']);

/**
 * An attachment record's fact. Its `contentType` is what the app
 * sniffed from the bytes when it was attached (AttachmentsService
 * `inspect`), with the same `sniffType` the copy step uses; a record
 * without one (the app always writes one) is read by its name's ending.
 */
export function mediaFact(record: Record<string, unknown> | undefined): MediaFact {
  if (!record) return 'gone';
  if (record['kind'] !== 'image') return 'other';
  const type = typeof record['contentType'] === 'string' ? record['contentType'] : '';
  if (PHOTO_TYPES.has(type.toLowerCase())) return 'photo';
  if (HEIC_TYPES.has(type.toLowerCase())) return 'heic';
  if (type) return 'other';
  const name = typeof record['name'] === 'string' ? record['name'].toLowerCase() : '';
  if (/\.(heic|heif)$/.test(name)) return 'heic';
  if (/\.(jpe?g|png|webp|gif)$/.test(name)) return 'photo';
  return 'other';
}

/**
 * What the copy leaves out of the note's attachments, by why, each
 * counted once however often the body names it: HEIC photos, photos
 * past `SHARE_FILES_MAX`, images that are not a photo the server
 * copies (or whose record is gone), photos whose record this device
 * has not heard yet, and files linked by their words (PDFs: step 5).
 */
export interface LeftOut {
  heic: number;
  overCap: number;
  notPhoto: number;
  unknown: number;
  files: number;
}

const NONE_LEFT: LeftOut = { heic: 0, overCap: 0, notPhoto: 0, unknown: 0, files: 0 };

/** The copy, and what it leaves out. */
export interface ShareCopyReport {
  copy: ShareCopy;
  leftOut: LeftOut;
}

/**
 * The copy of `note` as it stands, or undefined when it cannot be
 * shared. With `media`, a photo the body shows (`![caption](attachment:<id>)`)
 * whose record says it is a photo the server copies is shared, up to
 * `SHARE_FILES_MAX`; with none, no attachment is, as before step 4.
 */
export function shareCopyOf(note: NoteRecord, media?: ShareMedia): ShareCopy | undefined {
  return shareCopyReport(note, media)?.copy;
}

/** `shareCopyOf`, and what it left out and why (2026-12-02, #374). */
export function shareCopyReport(note: NoteRecord, media?: ShareMedia): ShareCopyReport | undefined {
  const kind = shareKindOf(note.kind);
  if (!kind || note.locked) return undefined;
  const source = kind === 'recipe' ? shareSource(note.source?.url) : undefined;
  const title = note.title.trim().slice(0, SHARE_TITLE_MAX);
  const leftOut = { ...NONE_LEFT };
  let photos = 0;
  // Asked once for each attachment, in the order the body first names
  // it (publicCopy). Only a photo shown as one is shared: a link to an
  // attachment stays its words until PDFs are shared (step 5), and a
  // photo named only by a link would be copied but never shown.
  const shareable = (ref: { attachmentId: string; image: boolean }) => {
    if (!media) return undefined;
    if (!ref.image) {
      leftOut.files++;
      return undefined;
    }
    const fact = media.get(ref.attachmentId);
    if (fact === undefined) leftOut.unknown++;
    else if (fact === 'heic') leftOut.heic++;
    else if (fact !== 'photo') leftOut.notPhoto++;
    else if (photos >= SHARE_FILES_MAX) leftOut.overCap++;
    else {
      photos++;
      return { kind: 'image' as const };
    }
    return undefined;
  };
  // Never thrown into a template: a body the grammar cannot read has no copy.
  let copied: { body: string; files: PublicCopyFile[] };
  try {
    copied = publicCopy(note.body, shareable);
  } catch {
    return undefined;
  }
  const body = withoutTitleLine(copied.body, title);
  const files = copied.files;
  return {
    copy: {
      kind,
      title,
      body,
      ...(source ? { source } : {}),
      ...(files.length ? { files } : {}),
    },
    leftOut,
  };
}

/**
 * The attachments `body` names, in the order it first names each: the
 * records the back of the note watches to know which are photos.
 */
export function attachmentIdsOf(body: string): string[] {
  const ids: string[] = [];
  try {
    publicCopy(body, (ref) => {
      ids.push(ref.attachmentId);
      return undefined;
    });
  } catch {
    return [];
  }
  return ids;
}

/**
 * `body` without its first line when that line is the title (a note's
 * title is often its first words): the page shows the title once, as
 * its heading.
 */
export function withoutTitleLine(body: string, title: string): string {
  const lines = body.split('\n');
  const first = lines.findIndex((l) => l.trim());
  if (first === -1 || !title) return body;
  const line = lines[first]
    .trim()
    .replace(/^#{1,6}\s+/, '')
    .trim();
  if (line !== title) return body;
  return lines
    .slice(first + 1)
    .join('\n')
    .replace(/^\s*\n/, '');
}

/**
 * Whether two copies say the same: Update the shared copy is offered
 * when not. Their photos too (2026-12-02, #374): one added to the note,
 * removed from it or put in another place is a change, offered as
 * Update and never made on its own.
 */
export function sameCopy(a: ShareCopy, b: Partial<ShareCopy> | undefined): boolean {
  return (
    !!b &&
    a.kind === b.kind &&
    a.title === b.title &&
    a.body === b.body &&
    (a.source ?? '') === (b.source ?? '') &&
    sameFiles(a.files ?? [], Array.isArray(b.files) ? b.files : [])
  );
}

function sameFiles(a: readonly PublicCopyFile[], b: readonly Partial<PublicCopyFile>[]): boolean {
  return (
    a.length === b.length &&
    a.every(
      (f, i) =>
        f.attachmentId === b[i]?.attachmentId &&
        f.kind === b[i]?.kind &&
        (f.name ?? '') === (b[i]?.name ?? ''),
    )
  );
}

/** Every attachment read as a photo: for measuring, never for a write. */
const EVERY_PHOTO: ShareMedia = { get: () => 'photo' };

/** Why `note` cannot be shared now, in plain words, or undefined when it can. */
export function shareRefusal(
  note: NoteRecord | undefined,
  heldForKey: boolean,
): string | undefined {
  if (!note) return 'This note is not saved yet.';
  if (note.locked) return 'This note is sealed and its key is not on this device yet.';
  if (heldForKey) return 'Its words are still waiting on this device to be saved.';
  if (!shareKindOf(note.kind)) return 'Only notes and recipes can be shared.';
  // Measured with every photo it shows as shared, the longest its
  // body can be: whichever are, it fits.
  const copy = shareCopyOf(note, EVERY_PHOTO);
  if (!copy) return 'Its text could not be read for sharing.';
  if (!copy.title.trim() && !copy.body.trim()) return 'There is nothing in it to share yet.';
  if (copy.body.length > SHARE_BODY_MAX) {
    return (
      `It is too long to share as a link: a shared copy holds at most ` +
      `${SHARE_BODY_MAX.toLocaleString('en')} characters, and this has ` +
      `${copy.body.length.toLocaleString('en')}.`
    );
  }
  return undefined;
}
