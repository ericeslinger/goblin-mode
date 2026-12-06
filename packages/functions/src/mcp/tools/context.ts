// What the tools modules under mcp/tools/ use of NotesTools (#349 pass
// 4, 2026-12-01; DESIGN.md, MCP server): every member the moved code
// needs, and no other. NotesTools stays the public face: each tool there
// is a one-line method that hands this context and its arguments to a
// free function in its module. The context holds no state of its own:
// its methods are the class's, so a note read through it is seen by the
// same request, and `agent` is the one `as()` names. A member is added
// here only when module code needs it, as a deliberate change.
import type { ModuleId, RecordDef, RecordValue, Takes, Touched } from '@mossgoblin/schema';
import type {
  CollectionReference,
  DocumentReference,
  Firestore,
  Query,
  Transaction,
  WriteBatch,
} from 'firebase-admin/firestore';
import type { ImportedRecipe } from '../../kitchen/recipe-import';
import type { NoteCodec, NoteSnap } from '../note-text';
import type { RecordAccess, RecordsBatch, RecordsInTransaction } from '../records';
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
  /**
   * Note `id`, its text opened; in `tx` when given (the note text
   * boundary).
   */
  readNote(id: string, tx?: Transaction): Promise<NoteSnap>;
  /**
   * Notes `ids` in `tx`, in order, their text opened (the note text
   * boundary).
   */
  readNotes(ids: readonly string[], tx: Transaction): Promise<NoteSnap[]>;
  /** The notes `q` finds, their text opened (the note text boundary). */
  queryNotes(q?: Query): Promise<NoteSnap[]>;
  /** Writes a note, its sealed fields sealed (the note text boundary). */
  writeNote(
    w: Transaction | WriteBatch | null,
    how: 'set' | 'update',
    ref: DocumentReference,
    data: Data,
  ): Promise<void>;
  /**
   * A body's keyed hash, as `baseHash` holds it (the note text boundary).
   */
  bodyHash(note: NoteSnap, text: unknown): Promise<string>;
  /**
   * How note `id` takes new material (#231): its mode and instructions, or
   * its template's.
   */
  takesOf(id: string): Promise<Takes | undefined>;
  /** Names to ids across the gardener's notes. */
  names(): Promise<Map<string, string>>;
  /**
   * Every note but those in Trash, with the name index over them (bodies
   * included).
   */
  garden(): Promise<{
    docs: { id: string; data: Data; locked: boolean; namesLeftOut: boolean }[];
    index: Map<string, string>;
  }>;
  /** touchedFields for a note read here (the note text boundary). */
  touchedFieldsOf(note: NoteSnap, update: Data): Promise<Touched>;
  /**
   * How many sealed concepts or recipes seen here have a name that did not
   * open.
   */
  unnamedKnown(): number;
  /**
   * Refuses to make a concept or recipe while a sealed one's name is
   * unknown.
   */
  refuseWhileUnnamed(what: string): void;
  /**
   * A body's links as `index` resolves them, keeping those to notes that
   * did not open.
   */
  relink(body: string, index: Map<string, string>, stored: unknown): string[];
  /** Who wrote a note: an assistant, which one, and its device. */
  by(): { updatedBy: 'claude'; agent: string; deviceId: string };
  /** The fields every note write by Claude carries. */
  stamp(): Data;
  /**
   * Rewrites a note's body in one transaction, recording the run (`edit`
   * decides).
   */
  editBody(
    id: string,
    tool: string,
    edit: (body: string, title: string) => { body: string; summary: string } | undefined,
    opts?: {
      names?: Map<string, string>;
      also?: (tx: Transaction) => Promise<void>;
      made?: boolean;
    },
  ): Promise<{ id: string; changed: boolean; body?: string }>;
  /**
   * Reads a text file from Storage: an attachment's extracted text (#45).
   */
  readonly readText: (path: string) => Promise<string>;
  /**
   * Reads the recipe at a link, for an import the trigger finishes (#128).
   */
  readonly fetchRecipe: (url: string) => Promise<ImportedRecipe>;
  /** Refuses a write that belongs to a module Eric has switched off. */
  requireModule(id: ModuleId, what: string): Promise<void>;
  /**
   * Refuses a stage or tags project `parent` does not list (2026-10-17).
   */
  checkStage(
    parent: string | undefined,
    stage: string | undefined,
    tx?: Transaction,
    tags?: string[],
  ): Promise<void>;
  /**
   * A registered record's reads and writes (2026-12-05, #392; records.ts):
   * opened as the app opens them, written as sealed merges with an
   * activity entry. The only way a module reaches a record not declared
   * before the registry (note-boundary.spec.ts).
   */
  records<D extends RecordDef>(def: D): RecordAccess<RecordValue<D>>;
  /**
   * Writes across registered records (2026-12-05, review of #395), all
   * or none: one transaction, each write a merge made as `records(def)
   * .update` makes it, and one activity entry for them all.
   */
  recordsBatch: RecordsBatch;
  /**
   * Writes across registered records inside the caller's transaction
   * (#392 stage 2c, 2026-12-05): the migration's new ingredients in the
   * commit that ties its recipe. The caller records the activity entry.
   */
  recordsIn: RecordsInTransaction;
  /**
   * The activity entry for a run, as a `set` for its batch or transaction.
   */
  activity(
    tool: string,
    summary: string,
    notes: Touched[],
    reminders?: Touched[],
    extra?: { migration?: string },
  ): [DocumentReference, Data];
}
