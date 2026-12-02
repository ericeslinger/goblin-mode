// What the modules under notes/ use of NotesService (#349 pass 4,
// 2026-12-02; DESIGN.md, Sharing a public copy): every member the moved
// code needs, and no other, as mcp/tools/context.ts is for NotesTools.
// The class builds it from its own private members (`context()` in
// notes.service.ts) and keeps them private. It holds no state of its
// own: every member reads the class when it is used, so a sign-in, a
// new snapshot or a signal set after construction is seen at once. The
// sealed seam is reached only through `api`, the class's wrapped one
// (locked notes refused, note text sealed), narrowed to the calls the
// modules make; the raw NOTES_API is never handed out. A member is
// added here only when module code needs it, as a deliberate change.
// Types only: nothing here runs.
import type { WritableSignal } from '@angular/core';
import type { FirebaseHandles } from '../firebase';
import type { LocalStore } from '../platform/local-store';
import type { NoteRecord } from './note-record';
import type { PublicCopyWrite } from './note-shares';
import type { NotesApi } from './notes.service';

export interface NotesContext {
  /** The signed-in gardener, undefined when signed out; read when used. */
  readonly uid: string | undefined;
  /** The Firestore the writes go to. */
  readonly fb: { readonly db: FirebaseHandles['db'] };
  /**
   * The class's sealed seam (`refusingLocked(sealingNotes(...))`), with
   * only the calls the modules make: one batch, the wait for the
   * server, and the two field values.
   */
  readonly api: Pick<NotesApi, 'commit' | 'synced' | 'serverTime' | 'removeField'>;
  /** The device's storage, for the records kept on it. */
  readonly store: Pick<LocalStore, 'get' | 'set' | 'remove'>;
  /** Random bytes, for an id made on this device. */
  readonly random: (bytes: Uint8Array<ArrayBuffer>) => void;
  /** The clock, in milliseconds. */
  readonly now: () => number;
  /**
   * The public-copy writes the server does not have yet, as this window
   * knows them (the class's signal; `sharesWaiting` reads it).
   */
  readonly copyWrites: WritableSignal<Record<string, PublicCopyWrite>>;
  /** Note `id`, unless it is in Trash or not there. */
  find(id: string): NoteRecord | undefined;
  /** Note `id` if it is in Trash. */
  trashed(id: string): NoteRecord | undefined;
  /** Why note `id` cannot be shared now, or undefined when it can. */
  shareRefusal(id: string): string | undefined;
  /** Says a write failed, as every NotesService write does. */
  report(err: unknown): void;
}
