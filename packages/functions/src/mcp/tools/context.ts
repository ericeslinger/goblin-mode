// What a tools module under mcp/tools/ uses of NotesTools (#349 pass 4,
// 2026-12-01; DESIGN.md, MCP server). NotesTools stays the public face:
// each tool moved here is a one-line method there that hands this
// context and its arguments to a free function in its module. The
// context holds no state of its own: its methods are the class's, so
// a note read through it is seen by the same request, and `agent` is
// the one `as()` names. A later slice adds what its moved code needs.
import type { ModuleId, Touched } from '@mossgoblin/schema';
import type {
  CollectionReference,
  DocumentReference,
  Firestore,
  Query,
  Transaction,
} from 'firebase-admin/firestore';
import type { NoteCodec, NoteSnap } from '../note-text';
import type { Data } from './shared';

export interface ToolsContext {
  /** The Firestore the tools read and write. */
  readonly db: Firestore;
  /** The gardener whose data this is. */
  readonly uid: string;
  /** The clock, in milliseconds (a spec's fixed one). */
  readonly now: () => number;
  /** Opens and seals note text and habit answers for this request. */
  readonly codec: NoteCodec;
  /** The assistant these tools write as (#142); Claude unless named. */
  readonly agent: string;
  /** The gardener's notes collection; read only through the boundary. */
  notes(): CollectionReference;
  /** The gardener's reminders collection. */
  reminders(): CollectionReference;
  /** Note `id`, its text opened; in `tx` when given (the note text boundary). */
  readNote(id: string, tx?: Transaction): Promise<NoteSnap>;
  /** The notes `q` finds, their text opened (the note text boundary). */
  queryNotes(q?: Query): Promise<NoteSnap[]>;
  /** Refuses a write that belongs to a module Eric has switched off. */
  requireModule(id: ModuleId, what: string): Promise<void>;
  /** Refuses a stage or tags project `parent` does not list (2026-10-17). */
  checkStage(
    parent: string | undefined,
    stage: string | undefined,
    tx?: Transaction,
    tags?: string[],
  ): Promise<void>;
  /** The activity entry for a run, as a `set` for its batch or transaction. */
  activity(
    tool: string,
    summary: string,
    notes: Touched[],
    reminders?: Touched[],
  ): [DocumentReference, Data];
}
