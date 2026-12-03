// NotesService's public-copy writes (DESIGN.md, Sharing a public copy),
// moved out of notes.service.ts unchanged (#349 pass 4, 2026-12-02):
// Share, Update the shared copy and Stop sharing, the one batch each
// that Trash and remove also use, and the record of the writes the
// server does not have yet (`goblin.publicCopyWrites`). NotesService
// stays the public face: its `share`, `updateShare` and `stopShare` are
// one-line delegations here, and it keeps the record's signal, what is
// shown from it (`sharesWaiting`, `shared`, `shareRefusal`) and the
// storage listener. Each function takes `SharesContext`, its part of
// the NotesContext the class builds (notes-context.ts): every write goes
// through its sealed api, the class's own, its storage is the record's
// key alone (`shareStore`), and nothing is written through Firestore
// here. Imports run one way: notes.service.ts to this file, never back
// at runtime (sealing-boundary.spec.ts checks).
import { newShareId, paths } from '@mossgoblin/schema';
import { type ShareMedia, shareCopyOf } from '../public-copy/share-copy';
import type { SharesContext } from './notes-context';
import type { BatchWrite } from './notes.service';

/**
 * Public-copy writes waiting for the server, kept on the device
 * (2026-11-26). Its own key: `goblin.pendingShares` is the share
 * sheet's (share-store.ts), and writing there emptied the shares
 * waiting to be filed (a full run caught it).
 */
export const PUBLIC_COPY_WRITES_KEY = 'goblin.publicCopyWrites';
/**
 * A public-copy write: what it does, to which note, for which account.
 * Waiting until the server has it; `failed` once the server refused it
 * (review of #343: a refused batch is never read as done).
 */
export interface PublicCopyWrite {
  uid: string;
  noteId: string;
  title: string;
  op: 'share' | 'update' | 'stop';
  at: number;
  failed?: true;
}

/** Whether a stored value is a public-copy write of today's shape. */
function isCopyWrite(v: unknown): v is PublicCopyWrite {
  const w = v as Partial<PublicCopyWrite> | null;
  return (
    !!w &&
    typeof w.uid === 'string' &&
    typeof w.noteId === 'string' &&
    typeof w.at === 'number' &&
    (w.op === 'share' || w.op === 'update' || w.op === 'stop')
  );
}

/**
 * Shares a public copy of note `id` (2026-11-26, Eric; DESIGN.md,
 * Sharing a public copy): a new `shares/{shareId}` document with the
 * note's title and body as they are now, and the id on the note, in
 * one batch through the persistent cache, so they never disagree:
 * offline the share is made here and its link works once it syncs. A
 * new id every time, made on this device: a link once stopped never
 * comes back. Returns the id, or undefined when the note cannot be
 * shared. `media` says which of the photos it shows are photos the
 * server copies (2026-12-02, #374): those go in the copy's `files`,
 * and the server copies them from the share's write; with none, no
 * photo is shared.
 */
export function share(ctx: SharesContext, id: string, media?: ShareMedia): string | undefined {
  const note = ctx.find(id);
  if (!ctx.uid || !note || note.shareId || ctx.shareRefusal(id)) return undefined;
  const copy = shareCopyOf(note, media);
  if (!copy) return undefined;
  const shareId = newShareId(ctx.random);
  const now = ctx.api.serverTime();
  const data = { owner: ctx.uid, noteId: id, ...copy, sharedAt: now, updatedAt: now };
  // The note's own fields stay as they were, its edited time too:
  // sharing is not an edit.
  shareWrite(ctx, shareId, id, 'share', [
    { path: paths.share(shareId), data },
    { path: paths.note(ctx.uid, id), data: { shareId }, merge: true },
  ]);
  return shareId;
}

/**
 * Writes note `id`'s title, body and photos as they are now over its
 * public copy (Update the shared copy): never on its own, only when
 * asked. The write is a merge, so a field the copy no longer has is
 * removed by name: a copy with no photos now clears `files` (review
 * of step 1, #374), or a photo taken out of the note would stay on
 * the link; the server then removes its copy.
 */
export function updateShare(ctx: SharesContext, id: string, media?: ShareMedia): void {
  const note = ctx.find(id);
  if (!ctx.uid || !note?.shareId || ctx.shareRefusal(id)) return;
  const copy = shareCopyOf(note, media);
  if (!copy) return;
  const data = {
    ...copy,
    ...(copy.source ? {} : { source: ctx.api.removeField() }),
    ...(copy.files ? {} : { files: ctx.api.removeField() }),
    updatedAt: ctx.api.serverTime(),
  };
  shareWrite(ctx, note.shareId, id, 'update', [
    { path: paths.share(note.shareId), data, merge: true },
  ]);
}

/**
 * Stops sharing note `id`: its public copy is deleted and the note
 * forgets the id, in one batch. Until the server has the batch (this
 * device offline) the copy is still public, and `sharesWaiting` says
 * so. Sharing again makes a new link. A locked note's copy is deleted
 * alone, since nothing is written to a locked note here; the server
 * then takes the id off the note (`shareDeleted`).
 */
export function stopShare(ctx: SharesContext, id: string): void {
  const note = ctx.find(id) ?? ctx.trashed(id);
  if (!ctx.uid || !note?.shareId) return;
  const writes: BatchWrite[] = [{ path: paths.share(note.shareId) }];
  if (!note.locked) {
    writes.push({
      path: paths.note(ctx.uid, id),
      data: { shareId: ctx.api.removeField() },
      merge: true,
    });
  }
  shareWrite(ctx, note.shareId, id, 'stop', writes);
}

/** Every account's writes as storage holds them now, any other window's included. */
export function storedCopyWrites(ctx: SharesContext): Record<string, PublicCopyWrite> {
  const raw = ctx.shareStore.get<Record<string, unknown>>(PUBLIC_COPY_WRITES_KEY) ?? {};
  return Object.fromEntries(
    Object.entries(raw).filter((e): e is [string, PublicCopyWrite] => isCopyWrite(e[1])),
  );
}

/**
 * Changes the record from what storage holds now, so two windows
 * writing it lose nothing of each other's.
 */
function changeCopyWrites(
  ctx: SharesContext,
  change: (all: Record<string, PublicCopyWrite>) => Record<string, PublicCopyWrite>,
): void {
  const next = change(storedCopyWrites(ctx));
  if (Object.keys(next).length) ctx.shareStore.set(PUBLIC_COPY_WRITES_KEY, next);
  else ctx.shareStore.remove(PUBLIC_COPY_WRITES_KEY);
  ctx.copyWrites.set(next);
}

/**
 * `writes` as one batch for share `shareId`. Said to wait until the
 * server has it; cleared only when the batch resolves; marked failed
 * when it is refused, and then the cache takes the batch back, so the
 * note shows as it truly is and the page says the act did not happen.
 */
export function shareWrite(
  ctx: SharesContext,
  shareId: string,
  noteId: string,
  op: PublicCopyWrite['op'],
  writes: BatchWrite[],
): void {
  const uid = ctx.uid!;
  const title = (ctx.find(noteId) ?? ctx.trashed(noteId))?.title ?? '';
  const entry: PublicCopyWrite = { uid, noteId, title, op, at: ctx.now() };
  const same = (w: PublicCopyWrite | undefined) => w?.at === entry.at && w.op === op;
  changeCopyWrites(ctx, (all) => {
    // A new act on the note replaces what was said of a refused one.
    const kept = Object.entries(all).filter(
      ([, w]) => !(w.failed && w.uid === uid && w.noteId === noteId),
    );
    return { ...Object.fromEntries(kept), [shareId]: entry };
  });
  ctx.api.commit(writes).then(
    () =>
      changeCopyWrites(ctx, (all) => {
        if (!same(all[shareId])) return all;
        const { [shareId]: _done, ...rest } = all;
        return rest;
      }),
    (err) => {
      changeCopyWrites(ctx, (all) =>
        same(all[shareId]) ? { ...all, [shareId]: { ...entry, failed: true } } : all,
      );
      ctx.report(err);
    },
  );
}

/**
 * The signed-in account's waiting writes from an earlier load: gone
 * once the server has every write this account made so far (Firestore
 * keeps them across a reload and sends them when it can). Never
 * another account's, and never a refused one.
 */
export function settlePendingShares(ctx: SharesContext): void {
  const uid = ctx.uid;
  if (!uid) return;
  const before = Object.entries(ctx.copyWrites()).filter(([, w]) => w.uid === uid && !w.failed);
  if (!before.length) return;
  ctx.api.synced().then(
    () =>
      changeCopyWrites(ctx, (all) => {
        const out = { ...all };
        for (const [id, w] of before) {
          const now = out[id];
          if (now && now.at === w.at && now.op === w.op && !now.failed) delete out[id];
        }
        return out;
      }),
    () => undefined,
  );
}
