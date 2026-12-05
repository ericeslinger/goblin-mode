// What a note's public copy holds (2026-11-26, Eric; DESIGN.md, Sharing
// a public copy): its kind, its title and its body with the app's
// machinery taken out (`publicCopy`), a recipe's source link, since
// 2026-12-02 (#374, part 2, step 4) the photos its body shows, and since
// 2026-12-03 (step 5) the PDFs its body links. Made
// from the note as this device opened it, so its words are the plain
// ones Eric sees; nothing else of the note goes with it.
import { type PublicCopyFile, publicCopy } from '@mossgoblin/editor/grammar';
import {
  SHARE_BODY_MAX,
  SHARE_FILES_MAX,
  SHARE_FILE_NAME_MAX,
  SHARE_FILE_PDF_MAX_BYTES,
  SHARE_TITLE_MAX,
  type ShareKind,
  LINE_END,
  headingTitle,
  isShareAttachmentId,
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
  /** The photos and PDFs the body names as `f:<n>`; absent when none. */
  files?: PublicCopyFile[];
}

/**
 * What this device knows of an attachment a body names, from its
 * record (2026-12-02, #374): `photo` is one the server copies (a JPEG,
 * PNG, WebP or GIF, as the copy step sniffs them), `heic` one it
 * cannot clean yet, `pdf` a PDF it copies (step 5, 2026-12-03) and
 * `large-pdf` one over SHARE_FILE_PDF_MAX_BYTES, `other` any other
 * kind of attachment, `gone` no record on the server. An attachment
 * not in the map is not known here yet.
 */
export type MediaFact = 'photo' | 'heic' | 'pdf' | 'large-pdf' | 'other' | 'gone';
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
 * A PDF is a record of kind `pdf` (what Attach PDF and a saved link
 * that turned out to be a PDF both write) of type `application/pdf`;
 * its `size` says whether it is over the cap, and the copy step checks
 * the file's own size and bytes again.
 */
export function mediaFact(record: Record<string, unknown> | undefined): MediaFact {
  if (!record) return 'gone';
  if (record['kind'] === 'pdf') return pdfFact(record);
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

function pdfFact(record: Record<string, unknown>): MediaFact {
  const type = typeof record['contentType'] === 'string' ? record['contentType'] : '';
  const name = typeof record['name'] === 'string' ? record['name'] : '';
  if (type ? type.toLowerCase() !== 'application/pdf' : !/\.pdf$/i.test(name)) return 'other';
  const size = record['size'];
  return typeof size === 'number' && size > SHARE_FILE_PDF_MAX_BYTES ? 'large-pdf' : 'pdf';
}

/**
 * What the copy leaves out of the note's attachments, by why, each
 * counted once however often the body names it: HEIC photos, photos
 * and PDFs past `SHARE_FILES_MAX`, images that are not a photo the
 * server copies (or whose record is gone, or whose address is not an
 * attachment id), photos whose record this device has not heard yet;
 * and of the files the body links (2026-12-03, step 5), PDFs over
 * SHARE_FILE_PDF_MAX_BYTES, links to anything that is not a PDF the
 * server copies, and files whose record is not heard yet. A file left
 * out is its link's words on the page.
 */
export interface LeftOut {
  heic: number;
  overCap: number;
  notPhoto: number;
  unknown: number;
  largeFiles: number;
  notFile: number;
  unknownFiles: number;
}

const NONE_LEFT: LeftOut = {
  heic: 0,
  overCap: 0,
  notPhoto: 0,
  unknown: 0,
  largeFiles: 0,
  notFile: 0,
  unknownFiles: 0,
};

/** The copy, and what it leaves out. */
export interface ShareCopyReport {
  copy: ShareCopy;
  leftOut: LeftOut;
}

/**
 * The copy of `note` as it stands, or undefined when it cannot be
 * shared. With `media`, a photo the body shows (`![caption](attachment:<id>)`)
 * whose record says it is a photo the server copies is shared, and a
 * PDF it links (`[words](attachment:<id>)`) whose record says it is a
 * PDF within the cap, named by those words; together up to
 * `SHARE_FILES_MAX`, in the order the body names them. With no
 * `media`, no attachment is, as before step 4.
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
  let files = 0;
  // Asked once for each attachment, in the order the body first names
  // it (publicCopy). A photo is shared only when shown as one, and a
  // PDF only when linked: a photo named only by a link would be copied
  // but never shown, and a PDF shown as an image is no picture. An
  // address that is no attachment id (`attachment:a/b`, typed by hand)
  // is never looked up or shared (review of #383).
  const shareable = (ref: { attachmentId: string; image: boolean; words: string }) => {
    if (!media) return undefined;
    const fact = isShareAttachmentId(ref.attachmentId) ? media.get(ref.attachmentId) : 'other';
    const wanted = ref.image ? 'photo' : 'pdf';
    if (fact === wanted) {
      if (files >= SHARE_FILES_MAX) {
        leftOut.overCap++;
        return undefined;
      }
      files++;
      return ref.image
        ? { kind: 'image' as const }
        : { kind: 'pdf' as const, name: nameOf(ref.words) };
    }
    if (ref.image) {
      if (fact === undefined) leftOut.unknown++;
      else if (fact === 'heic') leftOut.heic++;
      else leftOut.notPhoto++;
    } else if (fact === undefined) leftOut.unknownFiles++;
    else if (fact === 'large-pdf') leftOut.largeFiles++;
    else leftOut.notFile++;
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
  return {
    copy: {
      kind,
      title,
      body,
      ...(source ? { source } : {}),
      ...(copied.files.length ? { files: copied.files } : {}),
    },
    leftOut,
  };
}

/**
 * A PDF's download name from its link's words: trimmed, and cut to
 * SHARE_FILE_NAME_MAX, never inside a character, so the server's
 * `ShareFile` never refuses it. The server makes it safe to send
 * (`shareDownloadName`); it is kept here as Eric wrote it.
 */
export function nameOf(words: string): string {
  const name = words.trim().slice(0, SHARE_FILE_NAME_MAX);
  // Not half a character: a high surrogate cut from its pair goes.
  return /[\ud800-\udbff]$/.test(name) ? name.slice(0, -1) : name;
}

/** An attachment a body names, and whether it shows it as a photo. */
export interface NamedAttachment {
  attachmentId: string;
  image: boolean;
}

/**
 * The attachments `body` names, in the order it first names each, with
 * how it first names it; only those whose address is an attachment id
 * (review of #383: `attachment:a/b` made the listener throw).
 */
export function attachmentRefsOf(body: string): NamedAttachment[] {
  const refs: NamedAttachment[] = [];
  try {
    publicCopy(body, (ref) => {
      if (isShareAttachmentId(ref.attachmentId)) {
        refs.push({ attachmentId: ref.attachmentId, image: ref.image });
      }
      return undefined;
    });
  } catch {
    return [];
  }
  return refs;
}

/**
 * The attachments `body` names, as `attachmentRefsOf`: the records the
 * back of the note watches to know which are photos and PDFs.
 */
export function attachmentIdsOf(body: string): string[] {
  return attachmentRefsOf(body).map((r) => r.attachmentId);
}

/**
 * `body` without its first line when that line is the title (a note's
 * title is often its first words, or since 2026-12-05 its opening
 * heading, read as words: emphasis and closing marks dropped): the page
 * shows the title once, as its heading.
 */
export function withoutTitleLine(body: string, title: string): string {
  // Any line ending, as the title reads one (`LINE_END`, 2026-12-05);
  // the lines kept are joined with `\n`, as the editor writes them.
  const lines = body.split(LINE_END);
  const first = lines.findIndex((l) => l.trim());
  if (first === -1 || !title) return body;
  const line = lines[first]
    .trim()
    .replace(/^#{1,6}\s+/, '')
    .trim();
  if (line !== title && headingTitle(lines[first]) !== title) return body;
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

/** Why `note` cannot be shared now, in plain words, or undefined when it can. */
export function shareRefusal(
  note: NoteRecord | undefined,
  heldForKey: boolean,
): string | undefined {
  if (!note) return 'This note is not saved yet.';
  if (note.locked) return 'This note is sealed and its key is not on this device yet.';
  if (heldForKey) return 'Its words are still waiting on this device to be saved.';
  if (!shareKindOf(note.kind)) return 'Only notes and recipes can be shared.';
  // Measured with every photo it shows and PDF it links as shared, the
  // longest its body can be: whichever are, it fits. For measuring,
  // never for a write.
  const every = new Map<string, MediaFact>(
    attachmentRefsOf(note.body).map((r) => [r.attachmentId, r.image ? 'photo' : 'pdf']),
  );
  const copy = shareCopyOf(note, every);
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
