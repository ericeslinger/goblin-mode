// The copy step of a share's photos and PDFs (2026-12-02, Eric, #374;
// DESIGN.md, Sharing a public copy, Part 2). A share names the files its
// body shows in `files`; this keeps `shares/{shareId}/f/<n>` in Storage in
// step with them: file n (its place in `files`, counting from 1) is a copy
// of the owner's attachment, a photo re-encoded so it carries no location
// or other metadata, and since 2026-12-03 (step 5) a PDF copied byte for
// byte, as it is, at most SHARE_FILE_PDF_MAX_BYTES. Nothing here writes to
// the share's document, so a copy never wakes the trigger again; the page
// (step 3) learns a copy is there from the object itself, and its
// generation.
//
// Triggers arrive at least once and in any order, so the share is read
// afresh rather than taken from the event, every step is idempotent, and
// a share that changed while its files were copied is copied again from
// what it says now. Over a small interface, so it runs in specs
// (files-store.ts is the real one).
import {
  MAX_ATTACHMENT_BYTES,
  SHARE_BYTES_MAX,
  SHARE_FILES_MAX,
  SHARE_FILE_PDF_MAX_BYTES,
  SHARE_PDF_TYPE,
  SHARE_PHOTO_TYPES,
  SNIFF_BYTES,
  ShareFile,
  isShareAttachmentId,
  isShareId,
  sniffType,
} from '@mossgoblin/schema';
import { placeOf } from '../attachments/process';

/**
 * Object metadata that marks a copy this function wrote; the page
 * serves no object without it (step 3).
 */
export const COPY_METADATA: Readonly<Record<string, string>> = Object.freeze({
  mossgoblinShareCopy: 'true',
});

/** Where share `id`'s copy of file `name` (its n) is in Storage. */
export const copyPath = (id: string, name: string) => `shares/${id}/f/${name}`;

/** A copy's longest side, in pixels. */
export const SHARE_PHOTO_SIZE = 2400;

/** A copy already in Storage, as its object says. */
export interface CopyInfo {
  size: number;
  /** Its stored type: a copy kept for an entry must be of that entry's kind. */
  contentType?: string;
  /** The attachment it was copied from, and that file's generation. */
  attachmentId?: string;
  sourceGeneration?: string;
}

export interface ShareFilesStore {
  /**
   * Share `id`'s document as it is now, and a version that changes with
   * every write to it, or undefined when it is not there.
   */
  share(id: string): Promise<{ data: Record<string, unknown>; version: string } | undefined>;
  /** The owner's attachment record, or undefined when it is not there. */
  attachment(uid: string, id: string): Promise<Record<string, unknown> | undefined>;
  /** A file's current generation and size, or undefined when it is not there. */
  source(path: string): Promise<{ generation: string; size: number } | undefined>;
  /** The first `n` bytes of that generation of a file. */
  head(path: string, generation: string, n: number): Promise<Uint8Array>;
  /** That generation of a file. */
  read(path: string, generation: string): Promise<Uint8Array>;
  /** The copies under `shares/{id}/f/`, by the name after `f/`. */
  copies(id: string): Promise<Map<string, CopyInfo>>;
  write(
    id: string,
    name: string,
    bytes: Uint8Array,
    contentType: string,
    metadata: Record<string, string>,
  ): Promise<void>;
  remove(id: string, name: string): Promise<void>;
  /** Every object under `shares/{id}/`. */
  removeAll(id: string): Promise<void>;
  /** The ids of the owner's shares that name attachment `attachmentId`. */
  sharesNaming(owner: string, attachmentId: string): Promise<string[]>;
}

/** A photo made fit to share: upright, at most SHARE_PHOTO_SIZE, no metadata. */
export type Cleaner = (
  bytes: Uint8Array,
  type: string,
) => Promise<{ bytes: Uint8Array; contentType: string }>;

export interface SyncReport {
  copied: number;
  kept: number;
  removed: number;
  skipped: number;
}

/** How often a share that keeps changing under the copy is read again. */
export const SYNC_PASSES = 3;

/**
 * A share's files as the server trusts them: each entry parsed through
 * `ShareFile` on its own, a refused one undefined in its place, so the
 * rest keep their numbers. Not an array names none. The rules check
 * each file loosely and a PDF's name not at all (PR 1's review), so
 * nothing here takes the document's word for more than this.
 */
export function shareFiles(value: unknown): (ShareFile | undefined)[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, SHARE_FILES_MAX).map((entry) => {
    const parsed = ShareFile.safeParse(entry);
    return parsed.success && isShareAttachmentId(parsed.data.attachmentId)
      ? parsed.data
      : undefined;
  });
}

/** Whether `path` is a file in attachment `id`'s own folder of `uid`'s. */
export function inOwnFolder(path: unknown, uid: string, id: string): path is string {
  if (typeof path !== 'string') return false;
  const place = placeOf(path);
  return (
    !!place && place.uid === uid && place.id === id && place.name !== '.' && place.name !== '..'
  );
}

/** A file just uploaded, for when its record has not reached the server yet. */
export interface Uploaded {
  attachmentId: string;
  path: string;
}

/**
 * Brings share `shareId`'s copies in step with its document: copies what
 * is missing or whose original changed, keeps what is current, and
 * removes what the share no longer names. Only for a share of the
 * deployment's owner (`ownerUid`), and only from that owner's own
 * attachments; a share that is gone has all its copies removed.
 *
 * With `only`, from an upload: only that attachment is copied anew;
 * the others are kept or removed as ever, never re-encoded here.
 */
export async function syncShareFiles(
  store: ShareFilesStore,
  clean: Cleaner,
  shareId: string,
  ownerUid: string | undefined,
  only?: Uploaded,
  warn: (message: string, detail?: unknown) => void = () => undefined,
): Promise<SyncReport | 'gone' | 'not-owner'> {
  if (!isShareId(shareId)) return 'not-owner';
  let share = await store.share(shareId);
  for (let pass = 0; ; pass++) {
    if (!share) {
      await store.removeAll(shareId);
      return 'gone';
    }
    if (!ownerUid || share.data['owner'] !== ownerUid) return 'not-owner';
    const report = await syncOnce(store, clean, shareId, ownerUid, share.data, only, warn);
    const now = await store.share(shareId);
    if (now?.version === share.version) return report;
    // Gone meanwhile: the next turn removes what was written, however
    // many passes it took (review of #380).
    if (now && pass + 1 >= SYNC_PASSES) {
      // Still changing: the trigger for the latest write copies it.
      warn('share changed while its files were copied', { shareId });
      return report;
    }
    share = now;
  }
}

async function syncOnce(
  store: ShareFilesStore,
  clean: Cleaner,
  shareId: string,
  owner: string,
  data: Record<string, unknown>,
  only: Uploaded | undefined,
  warn: (message: string, detail?: unknown) => void,
): Promise<SyncReport> {
  const report: SyncReport = { copied: 0, kept: 0, removed: 0, skipped: 0 };
  const entries = shareFiles(data['files']);
  const copies = await store.copies(shareId);
  const keep = new Set<string>();
  // Bytes of copies kept so far; earlier files win when the cap is
  // reached, so a share's first photos are the ones it shows.
  let used = 0;
  const fits = (size: number) => used + size <= SHARE_BYTES_MAX;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const name = String(i + 1);
    const have = copies.get(name);
    // Refused by the schema: that file is left out, the rest kept.
    if (!entry) {
      report.skipped++;
      continue;
    }
    // A copy of this attachment, of a type this entry's kind is served
    // as: one of another kind is never kept for it.
    const current =
      have?.attachmentId === entry.attachmentId && fitsKind(entry.kind, have.contentType)
        ? have
        : undefined;
    const keepCurrent = () => {
      if (current && fits(current.size)) {
        used += current.size;
        keep.add(name);
        report.kept++;
      } else report.skipped++;
    };
    const source = await sourceOf(store, owner, entry, only, warn);
    // Not a photo or PDF of the owner's to share: no copy, and any made
    // before goes.
    if (source === 'refused') {
      report.skipped++;
      continue;
    }
    // Not uploaded yet, or its record or file gone since: a copy made
    // before stays (the link keeps what was shared until Update), and
    // the upload's own trigger copies a new one once it lands.
    if (source === 'waiting') {
      keepCurrent();
      continue;
    }
    if (current && current.sourceGeneration === source.generation) {
      keepCurrent();
      continue;
    }
    // From an upload, only the file that landed is copied anew.
    if (only && only.attachmentId !== entry.attachmentId) {
      keepCurrent();
      continue;
    }
    const made =
      entry.kind === 'pdf' ? await pdfOf(store, source) : await copyOf(store, clean, source, warn);
    if (!made) {
      keepCurrent();
      continue;
    }
    if (!fits(made.bytes.byteLength)) {
      warn('share over its byte cap; a file is left out', { shareId, n: name });
      report.skipped++;
      continue;
    }
    await store.write(shareId, name, made.bytes, made.contentType, {
      attachmentId: entry.attachmentId,
      sourceGeneration: source.generation,
    });
    used += made.bytes.byteLength;
    keep.add(name);
    report.copied++;
  }
  for (const name of copies.keys()) {
    if (keep.has(name)) continue;
    await store.remove(shareId, name);
    report.removed++;
  }
  return report;
}

/** Whether a copy stored as `type` is one an entry of `kind` is served as. */
function fitsKind(kind: ShareFile['kind'], type: string | undefined): boolean {
  return kind === 'pdf' ? type === SHARE_PDF_TYPE : !!type && SHARE_PHOTO_TYPES.includes(type);
}

/**
 * Where `entry`'s file is, and its generation: from its record, which
 * must be of the entry's kind (`image` or `pdf`) and whose `path` must
 * be in the attachment's own folder of the owner's, or, while the
 * record has not reached the server, from the upload that woke this.
 * `waiting` when there is nothing to copy yet (no record and no upload,
 * or no file), `refused` when it is not a file of the owner's to share:
 * a PDF over SHARE_FILE_PDF_MAX_BYTES among them.
 */
async function sourceOf(
  store: ShareFilesStore,
  owner: string,
  entry: ShareFile,
  only: Uploaded | undefined,
  warn: (message: string, detail?: unknown) => void,
): Promise<{ path: string; generation: string; size: number } | 'waiting' | 'refused'> {
  const id = entry.attachmentId;
  const record = await store.attachment(owner, id);
  let path: string | undefined;
  if (record) {
    if (record['kind'] !== entry.kind) return 'refused';
    if (record['path'] !== undefined) {
      if (!inOwnFolder(record['path'], owner, id)) {
        warn('an attachment names a file outside its folder; not shared', { id });
        return 'refused';
      }
      path = record['path'];
    }
  }
  if (!path && only?.attachmentId === id && inOwnFolder(only.path, owner, id)) path = only.path;
  if (!path) return 'waiting';
  const object = await store.source(path);
  if (!object) return 'waiting';
  const cap = entry.kind === 'pdf' ? SHARE_FILE_PDF_MAX_BYTES : MAX_ATTACHMENT_BYTES;
  if (object.size > cap) return 'refused';
  return { path, ...object };
}

/**
 * The bytes to share for a PDF (2026-12-03, step 5): the file as it is,
 * byte for byte, when its bytes are a PDF's (`%PDF-`) and it is at most
 * SHARE_FILE_PDF_MAX_BYTES; else undefined, and it is not shared.
 * Nothing in it is removed (its author, other metadata, hidden layers):
 * the app says so before sharing. Read whole, at most 10 MB, which
 * the trigger's 1 GiB and the upload hook's 512 MiB both hold. A
 * failure to read Storage is thrown, as for a photo.
 */
async function pdfOf(
  store: ShareFilesStore,
  source: { path: string; generation: string },
): Promise<{ bytes: Uint8Array; contentType: string } | undefined> {
  const type = sniffType(await store.head(source.path, source.generation, SNIFF_BYTES));
  if (type !== SHARE_PDF_TYPE) return undefined;
  const bytes = await store.read(source.path, source.generation);
  // The generation is pinned, so this is the size checked; read again
  // all the same, as a file read is what is copied.
  if (bytes.byteLength > SHARE_FILE_PDF_MAX_BYTES || sniffType(bytes) !== SHARE_PDF_TYPE) {
    return undefined;
  }
  return { bytes, contentType: SHARE_PDF_TYPE };
}

/** The photos a share copies, each re-encoded by the cleaner. */
const PHOTO_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);

/**
 * The bytes to share for a photo: JPEG, PNG, WebP and GIF re-encoded,
 * which leaves every piece of metadata behind (location among it).
 * HEIC, which the image library here cannot decode, and anything that
 * is not a photo, are not shared.
 *
 * Only what says the file cannot be a copy (its bytes are no photo, or
 * the cleaner refuses them) is answered with undefined. A failure to
 * read Storage is thrown, so the try fails and the sync is tried again
 * (`retrying`, below): a transient error is never taken for a file
 * left out.
 */
async function copyOf(
  store: ShareFilesStore,
  clean: Cleaner,
  source: { path: string; generation: string },
  warn: (message: string, detail?: unknown) => void,
): Promise<{ bytes: Uint8Array; contentType: string } | undefined> {
  const type = sniffType(await store.head(source.path, source.generation, SNIFF_BYTES));
  if (!type || !PHOTO_TYPES.has(type)) return undefined;
  const bytes = await store.read(source.path, source.generation);
  try {
    return await clean(bytes, type);
  } catch (err) {
    // Bytes the library cannot read, or a GIF past its pixel bound.
    warn('a photo could not be re-encoded; not shared', { path: source.path, err: String(err) });
    return undefined;
  }
}

/**
 * The waits between tries of a share's sync (2026-12-02, replacing the
 * platform's `retry`, which a non-interactive deploy refuses without
 * `--force`; scripts/deploy-functions.sh says why that is not passed).
 * Three tries in all, inside the one run. Every step is idempotent and
 * reads the share afresh, so a later try, or any later write or upload,
 * finishes what a failed one left.
 */
export const SYNC_WAITS_MS: readonly number[] = [2_000, 8_000];

/**
 * `run`, tried again after each of `waits` while it throws; the last
 * error is thrown on. `sleep` is the wait, the spec's to replace.
 */
export async function retrying<T>(
  run: () => Promise<T>,
  waits: readonly number[],
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  failed: (err: unknown, tries: number) => void = () => undefined,
): Promise<T> {
  for (let tries = 1; ; tries++) {
    try {
      return await run();
    } catch (err) {
      if (tries > waits.length) throw err;
      failed(err, tries);
      await sleep(waits[tries - 1]!);
    }
  }
}

/**
 * A file landed in the owner's attachments: every share of the owner's
 * that names it gets its copy now (the photo or PDF was still uploading
 * when the share was written). The owner's shares are few, so they are read
 * by the owner filter and checked here; no index or extra field needed.
 */
export async function copyUploaded(
  store: ShareFilesStore,
  clean: Cleaner,
  ownerUid: string | undefined,
  path: string,
  warn: (message: string, detail?: unknown) => void = () => undefined,
): Promise<number> {
  const place = placeOf(path);
  if (!ownerUid || !place || place.uid !== ownerUid || !isShareAttachmentId(place.id)) return 0;
  const ids = await store.sharesNaming(ownerUid, place.id);
  for (const id of ids) {
    await syncShareFiles(store, clean, id, ownerUid, { attachmentId: place.id, path }, warn);
  }
  return ids.length;
}

/** Whether a share's document names attachment `id` among its files. */
export function namesAttachment(data: Record<string, unknown> | undefined, id: string): boolean {
  return shareFiles(data?.['files']).some((f) => f?.attachmentId === id);
}

/** A share was stopped: its copies go with it. */
export async function removeShareCopies(store: ShareFilesStore, shareId: string): Promise<boolean> {
  // Never a prefix that is not one share's own.
  if (!isShareId(shareId)) return false;
  await store.removeAll(shareId);
  return true;
}

/** What the daily sweep of copies reads. */
export interface CopySweepStore {
  /** A page of the share ids that have objects under `shares/`. */
  prefixes(pageToken: string | undefined): Promise<{ ids: string[]; next?: string }>;
  /** Which of `ids` have a share document. */
  existing(ids: string[]): Promise<Set<string>>;
  removeAll(id: string): Promise<void>;
}

/**
 * Daily, beside the share sweep: copies whose share is gone are removed,
 * the backstop for a stop whose trigger failed. Copies of a share that
 * is there are left to its trigger, whoever owns it.
 */
export async function sweepShareCopies(
  store: CopySweepStore,
): Promise<{ looked: number; removed: number }> {
  let looked = 0;
  let removed = 0;
  let token: string | undefined;
  do {
    const page = await store.prefixes(token);
    const ids = page.ids.filter(isShareId);
    looked += ids.length;
    const there = ids.length ? await store.existing(ids) : new Set<string>();
    for (const id of ids) {
      if (there.has(id)) continue;
      await store.removeAll(id);
      removed++;
    }
    token = page.next;
  } while (token);
  return { looked, removed };
}
