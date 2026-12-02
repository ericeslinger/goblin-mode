// What the modules under notes/ use of NotesService (#349 pass 4,
// 2026-12-02; DESIGN.md, Sharing a public copy, and Data model, Note):
// every member the moved code needs, and no other, as
// mcp/tools/context.ts is for NotesTools. The class builds it from its
// own private members (`context()` in notes.service.ts) and keeps them
// private. It holds no state of its own: every member reads the class
// when it is used, so a sign-in, a new snapshot or a signal set after
// construction is seen at once. The sealed seam is reached only
// through `api`, the class's wrapped one (locked notes refused, note
// text sealed), narrowed to the calls the modules make and with the
// Firestore bound in by the class (review of #368), so a module holds
// no handle on the database; the raw NOTES_API is never handed out,
// and text is sealed only by the class (`inForm`). A member is added
// here only when module code needs it, as a deliberate change. Types
// only: nothing here runs.
//
// Each module takes only its part (review of #369, 2026-12-02): a named
// `Pick` of the members it uses, below, so what a module can touch is
// in one line and the compiler holds it there. The class still builds
// one context; each module's storage is its own keys alone
// (keyed-store.ts). sealing-boundary.spec.ts accepts a module's context
// parameter only as one of these aliases, each a `Pick<NotesContext,
// ...>` of named members.
import type { WritableSignal } from '@angular/core';
import type { SealedField } from '@mossgoblin/schema';
import type { PENDING_CONCEPTS_KEY, PENDING_ITEMS_KEY, PENDING_MOODS_KEY } from './concept-writes';
import type { KeyedStore } from './keyed-store';
import type { NoteRecord } from './note-record';
import type { PUBLIC_COPY_WRITES_KEY, PublicCopyWrite } from './note-shares';
import type { BatchWrite } from './notes.service';

export interface NotesContext {
  /** The signed-in gardener, undefined when signed out; read when used. */
  readonly uid: string | undefined;
  /**
   * The class's sealed seam (`refusingLocked(sealingNotes(...))`), with
   * only the calls the modules make and the Firestore bound in: a
   * write, a create only where nothing is (needs the server), one
   * batch, the wait for the server, and the two field values.
   */
  readonly api: {
    set(path: string, data: Record<string, unknown>, merge: boolean): Promise<void>;
    createIfAbsent(path: string, data: Record<string, unknown>): Promise<boolean>;
    commit(writes: BatchWrite[]): Promise<void>;
    synced(): Promise<void>;
    serverTime(): unknown;
    removeField(): unknown;
  };
  /** The device's storage, the public copy's record alone. */
  readonly shareStore: KeyedStore<typeof PUBLIC_COPY_WRITES_KEY>;
  /** The device's storage, the names waiting to be made alone. */
  readonly conceptStore: KeyedStore<
    typeof PENDING_CONCEPTS_KEY | typeof PENDING_MOODS_KEY | typeof PENDING_ITEMS_KEY
  >;
  /** Random bytes, for an id made on this device. */
  readonly random: (bytes: Uint8Array<ArrayBuffer>) => void;
  /** The clock, in milliseconds. */
  readonly now: () => number;
  /**
   * The public-copy writes the server does not have yet, as this window
   * knows them (the class's signal; `sharesWaiting` reads it).
   */
  readonly copyWrites: WritableSignal<Record<string, PublicCopyWrite>>;
  /** Whether writes can happen yet (`NotesService.ready`); read when used. */
  readonly ready: boolean;
  /** Whether the device is online now. */
  online(): boolean;
  /** The concepts being made right now (the class's), so a second ask waits. */
  readonly making: Pick<Set<string>, 'has' | 'add' | 'delete'>;
  /** Names to ids, for resolving `[[links]]`. */
  names(): Map<string, string>;
  /** The notes but those in Trash. */
  notes(): NoteRecord[];
  /** Note `id`, unless it is in Trash or not there. */
  find(id: string): NoteRecord | undefined;
  /** Note `id` if it is in Trash. */
  trashed(id: string): NoteRecord | undefined;
  /** Whether note `id` exists, written here or seen in a snapshot. */
  exists(id: string): boolean;
  /** Puts note `id` in Trash or brings it back (`NotesService.setDeleted`). */
  setDeleted(id: string, deleted: boolean): void;
  /** This device's id, recorded on each write. */
  deviceId(): string;
  /**
   * `text` in the form note `id` keeps `field` in: sealed by the class,
   * or it throws (the class's `inForm`).
   */
  inForm<T extends string | string[]>(id: string, field: SealedField, text: T): T;
  /** Why note `id` cannot be shared now, or undefined when it can. */
  shareRefusal(id: string): string | undefined;
  /** Says a write failed, as every NotesService write does. */
  report(err: unknown): void;
}

/** What note-shares.ts uses of the context. */
export type SharesContext = Pick<
  NotesContext,
  | 'uid'
  | 'api'
  | 'shareStore'
  | 'random'
  | 'now'
  | 'copyWrites'
  | 'find'
  | 'trashed'
  | 'shareRefusal'
  | 'report'
>;

/** What concept-writes.ts uses of the context. */
export type ConceptsContext = Pick<
  NotesContext,
  | 'uid'
  | 'api'
  | 'conceptStore'
  | 'ready'
  | 'online'
  | 'making'
  | 'names'
  | 'notes'
  | 'find'
  | 'trashed'
  | 'exists'
  | 'setDeleted'
  | 'deviceId'
  | 'inForm'
  | 'report'
>;
