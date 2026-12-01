// What an assistant can do through the MCP connector (DESIGN.md, MCP
// server), as plain functions over the owner's Firestore data. Every
// write is checked against the zod contract before it lands; notes an
// assistant writes carry updatedBy 'claude', its name in `agent` (#142)
// and its own deviceId, so noteHistory keeps the version it replaced.
// Every write also records an activity entry in the same commit, shown
// in the app as What assistants changed.
import { driveFiles, parseNote } from '@mossgoblin/editor/grammar';
import {
  Activity,
  Note,
  type FieldBefore,
  type Touched,
  CONTEXT_ID,
  CONTEXT_MAX,
  planSlots,
  type Slot,
  MODULES,
  type ModuleId,
  moduleOn,
  contextForClaude,
  firstWordsTitle,
  matchesSearch,
  nameIndex,
  normalizeName,
  paths,
  resolveLinks,
  templateParts,
  cleanAgentName,
  answerItem,
  effectiveMode,
  modeBrief,
  takesInstructions,
  type Takes,
  formsFound,
  recordForm,
  SEALED_FORMS,
  isShareId,
  millisOf as millis,
} from '@mossgoblin/schema';
import {
  type DocumentReference,
  FieldValue,
  type Firestore,
  type Query,
  type Transaction,
  Timestamp,
  type WriteBatch,
} from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';
import { publicFetch } from '../attachments/import';
import { type ImportedRecipe, readRecipe } from '../kitchen/recipe-import';
import { dataKeyFor } from '../note-keys/client';
import { addLines, setItem } from './lines';
import {
  type KeyFor,
  NoteCodec,
  NoteSnap,
  SEALED_LEFT_OUT,
  SEALED_TITLE,
  sealFields,
  shownTitle,
} from './note-text';
import { ToolError } from './tool-error';
import type { ToolsContext } from './tools/context';
import {
  addAttachment,
  getAttachmentText,
  listReadingQueue,
  searchAttachments,
} from './tools/attachments';
import { createHabit, listHabits, logHabit, todaysHabits, updateHabit } from './tools/habits';
import {
  createRecipe,
  finishPastedImport,
  finishRecipeImport,
  getMealPlan,
  getPantry,
  importRecipe,
  logMeal,
  planMeal,
  suggestRecipes,
  updatePantry,
  useUp,
} from './tools/kitchen';
import {
  archiveNote,
  createConcept,
  getBacklinks,
  linkNotes,
  listConcepts,
  mergeNotes,
  refile,
  splitNote,
  suggestChanges,
} from './tools/organize';
import { finishQueued, listQueue } from './tools/queue';
import { clipFeedItem, getFeedItem, listFeedItems, searchFeedItems } from './tools/reader';
import { createReminder, listReminders, reminderView, updateReminder } from './tools/reminders';
import {
  type Data,
  MAX_NAME,
  inTrash,
  iso,
  newId,
  parseTime,
  plural,
  targetsOf,
  skippedNote,
  titleIn,
  touched,
  touchedNew,
  trashError,
  linkable,
  nameOf,
  named,
  webLabel,
  withSkipped,
  withoutDeletes,
} from './tools/shared';

export { ToolError } from './tool-error';
export { SealedNoteError } from './note-text';
export { checkParent, linkName, withSeeAlso } from './tools/organize';
export { type FeedIndex, type QueueRanks, feedItemView, queueRanks } from './tools/feed-view';

export const CLAUDE_DEVICE = 'claude';
/** Who writes when no assistant is named: the server's own Claude calls. */
export const DEFAULT_AGENT = 'Claude';

/** An assistant's deviceId: Claude's as before #142, another's its own. */
export function agentDevice(agent: string): string {
  return agent === DEFAULT_AGENT ? CLAUDE_DEVICE : `agent:${agent}`;
}
const LIST_LIMIT = 50;

function snippet(body: string, length = 200): string {
  const flat = body.replace(/\s+/g, ' ').trim();
  return flat.length > length ? `${flat.slice(0, length - 1)}…` : flat;
}

/**
 * A note whose fields the run changed, with the value each had before,
 * null where it was absent, so putting the run back restores them
 * (#206). The text is History's; a run that rewrote it keeps only the
 * hash History knows the text before by, as `body`.
 */
export const touchedFields = (
  id: string,
  d: Data,
  update: Data,
  /**
   * The hash of the body before, as `NoteCodec.hashText` made it (keyed
   * for a sealed note, 2026-11-14); needed when the run rewrote it.
   */
  bodyHash?: string,
): Touched => {
  if ('body' in update && bodyHash === undefined) {
    throw new Error('touchedFields needs the hash of the body before');
  }
  return {
    // Named by the caller, as its own rule says; never in the clear here.
    id,
    title: SEALED_TITLE,
    before: Object.fromEntries(
      Object.keys(update)
        .filter((k) => k !== 'baseHash')
        .map((k) => [k, k === 'body' ? bodyHash! : ((d[k] as FieldBefore) ?? null)]),
    ),
  };
};

/** The kinds whose names a new concept or recipe could take. */
const NAMED_KINDS: readonly string[] = ['concept', 'recipe'];

/**
 * `links` with every id in `stored` (a note's links as stored) whose
 * note is in `locked` added back: a sealed note that did not open has no
 * name to resolve, so a link to it is kept rather than dropped (step 3c,
 * 2026-11-13). Put back uses it too.
 */
export function keepLockedLinks(
  links: readonly string[],
  stored: unknown,
  locked: { has(id: string): boolean },
): string[] {
  const kept = Array.isArray(stored)
    ? stored.filter((id): id is string => typeof id === 'string' && locked.has(id))
    : [];
  return [...new Set([...links, ...kept])];
}

/**
 * Where a note came from and how its import went (2026-11-15), as
 * get_note shows them: its source link, and a recipe's import state
 * and error. `d` is the note opened, so a sealed error is its words.
 */
function importView(d: Data) {
  const url = (d['source'] as { url?: unknown } | undefined)?.url;
  return {
    ...(typeof url === 'string' && url ? { source: { url } } : {}),
    ...(typeof d['importState'] === 'string' ? { importState: d['importState'] } : {}),
    ...(typeof d['importError'] === 'string' ? { importError: d['importError'] } : {}),
  };
}

function noteSummary(id: string, d: Data) {
  return {
    id,
    title: String(d['title'] ?? ''),
    kind: String(d['kind'] ?? 'text'),
    snippet: snippet(String(d['body'] ?? '')),
    tags: (d['tags'] as string[]) ?? [],
    updatedAt: iso(d['updatedAt']),
    updatedBy: d['updatedBy'],
    archived: d['archived'] === true,
    ...webLabel(d),
  };
}

/**
 * A sealed note a list met but could not open (2026-11-12): what is
 * stored plain, and `sealed` in place of the text that did not open.
 */
function sealedSummary(doc: NoteSnap) {
  const d = doc.known()!;
  return {
    id: doc.id,
    // Its title when that is plain, or opened; never the sealed one.
    ...(typeof d['title'] === 'string' ? { title: d['title'] } : {}),
    kind: String(d['kind'] ?? 'text'),
    sealed: SEALED_LEFT_OUT,
    tags: (d['tags'] as string[]) ?? [],
    updatedAt: iso(d['updatedAt']),
    updatedBy: d['updatedBy'],
    archived: d['archived'] === true,
  };
}

/**
 * How a note takes new material (#231), as get_note and use_template
 * show it under `takes`: the mode, set or inherited from its living
 * template, and the preset words with its instructions in `modeBrief`.
 */
function takesView(takes: Takes | undefined, fromTemplate?: unknown) {
  if (!takes) return {};
  return {
    takes: {
      ...(takes.mode ? { mode: takes.mode } : {}),
      modeBrief: modeBrief(takes.mode, takes.instructions),
      ...(takes.inherited ? { inheritedFrom: String(fromTemplate) } : {}),
    },
  };
}

export class NotesTools {
  constructor(
    private readonly db: Firestore,
    private readonly uid: string,
    private readonly now: () => number = () => Date.now(),
    /** Reads a text file from Storage (an attachment's extracted text, #45). */
    private readonly readText: (path: string) => Promise<string> = async (path) =>
      String((await getStorage().bucket().file(path).download())[0]),
    /**
     * Reads the recipe at a link (#128). Here the page's schema.org data
     * only: Claude in a chat reads a page without it itself.
     */
    private readonly fetchRecipe: (url: string) => Promise<ImportedRecipe> = (url) =>
      readRecipe(url, publicFetch, null),
    /**
     * The gardener's data key, for sealed notes (2026-11-12): asked for
     * only when one is met, once per NotesTools (one request) at most.
     */
    keyFor: KeyFor = dataKeyFor,
  ) {
    this.codec = new NoteCodec(uid, keyFor);
    this.ctx = this.context();
  }

  /** Opens and seals note text for this request (DESIGN.md, Note encryption). */
  private readonly codec: NoteCodec;

  /** What the modules under tools/ use of this class (#349 pass 4). */
  private readonly ctx: ToolsContext;

  /**
   * The context the modules get (tools/context.ts): this class's own
   * members, private as they are, so the tool methods stay the only
   * public ones (server.ts's ToolsApi is keyof NotesTools). Nothing is
   * copied that can change: `agent` is read when it is used.
   */
  private context(): ToolsContext {
    const self = this;
    return {
      db: this.db,
      uid: this.uid,
      now: this.now,
      codec: this.codec,
      get agent() {
        return self.agent;
      },
      notes: () => this.notes(),
      reminders: () => this.reminders(),
      readNote: (id, tx) => this.readNote(id, tx),
      readNotes: (ids, tx) => this.readNotes(ids, tx),
      queryNotes: (q) => this.queryNotes(q),
      writeNote: (w, how, ref, data) => this.writeNote(w, how, ref, data),
      bodyHash: (note, text) => this.bodyHash(note, text),
      names: () => this.names(),
      garden: () => this.garden(),
      touchedFieldsOf: (note, update) => this.touchedFieldsOf(note, update),
      unnamedKnown: () => this.unnamedKnown(),
      refuseWhileUnnamed: (what) => this.refuseWhileUnnamed(what),
      relink: (body, index, stored) => this.relink(body, index, stored),
      by: () => this.by(),
      stamp: () => this.stamp(),
      editBody: (id, tool, edit, opts) => this.editBody(id, tool, edit, opts),
      readText: this.readText,
      fetchRecipe: this.fetchRecipe,
      requireModule: (id, what) => this.requireModule(id, what),
      checkStage: (parent, stage, tx, tags) => this.checkStage(parent, stage, tx, tags),
      activity: (tool, summary, notes, reminders) => this.activity(tool, summary, notes, reminders),
    };
  }

  // The note text boundary (2026-11-12). Every note document the tools
  // read comes through readNote, readNotes or queryNotes, which open its
  // text; every write to one goes through writeNote, which seals its
  // sealed fields (body, title and, since 2026-11-13, the rest) as
  // `forms` says. No other code here reads or writes a
  // note document (note-boundary.spec.ts checks the source).

  /** Note `id`, its text opened; in `tx` when given. */
  private async readNote(id: string, tx?: Transaction): Promise<NoteSnap> {
    const ref = this.notes().doc(id);
    return this.seen(await NoteSnap.open(this.codec, tx ? await tx.get(ref) : await ref.get()));
  }

  /** Notes `ids` in `tx`, in order, their text opened. */
  private async readNotes(ids: readonly string[], tx: Transaction): Promise<NoteSnap[]> {
    const snaps = await tx.getAll(...ids.map((id) => this.notes().doc(id)));
    return Promise.all(snaps.map(async (s) => this.seen(await NoteSnap.open(this.codec, s))));
  }

  /** The notes `q` (over this gardener's notes) finds, their text opened. */
  private async queryNotes(q: Query = this.notes()): Promise<NoteSnap[]> {
    const snap = await q.get();
    return Promise.all(snap.docs.map(async (d) => this.seen(await NoteSnap.open(this.codec, d))));
  }

  /**
   * Notes read in this request that are sealed and did not open, by id:
   * their kind, and whether their name is unknown here (a live note
   * whose title or other names did not open). Links to them are kept, never dropped,
   * and a concept or recipe is not made while one's name is unknown
   * (step 3c, 2026-11-13).
   */
  private readonly lockedSeen = new Map<string, { kind: string; unnamed: boolean }>();

  /** Notes `snap` among the locked ones when it is; gives it back. */
  private seen(snap: NoteSnap): NoteSnap {
    if (!snap.locked) return snap;
    const d = snap.known() ?? {};
    const kind = typeof d['kind'] === 'string' ? d['kind'] : 'text';
    const live = d['archived'] !== true && !inTrash(d);
    const had = this.lockedSeen.get(snap.id);
    // A field select may leave the title out: unknown once is unknown.
    // Other names that did not open leave its names unknown too (step 3d).
    const unnamed =
      (live && (d['title'] === undefined || snap.unopened('synonyms'))) || had?.unnamed === true;
    this.lockedSeen.set(snap.id, { kind, unnamed });
    return snap;
  }

  /**
   * Writes `data` to note `ref` in `w` (a transaction or batch; none for
   * a direct update), each sealed field in it sealed (`sealFields`, as
   * every write is since 2026-11-15).
   */
  private async writeNote(
    w: Transaction | WriteBatch | null,
    how: 'set' | 'update',
    ref: DocumentReference,
    data: Data,
  ): Promise<void> {
    const out = await sealFields(this.codec, ref.id, data);
    if (!w) {
      if (how === 'set') await ref.set(out);
      else await ref.update(out);
      return;
    }
    const writer = w as unknown as { set(r: DocumentReference, d: Data): unknown } & {
      update(r: DocumentReference, d: Data): unknown;
    };
    if (how === 'set') writer.set(ref, out);
    else writer.update(ref, out);
  }

  /**
   * touchedFields for a note read here: the text hash of its opened
   * body, other fields' values before as stored (a sealed value goes
   * back to the same note, where it opens), its title as touched names
   * it.
   */
  private async touchedFieldsOf(note: NoteSnap, update: Data): Promise<Touched> {
    const d = note.data()!;
    const hash = 'body' in update ? await this.bodyHash(note, d['body']) : undefined;
    return {
      ...touchedFields(note.id, { ...note.stored(), body: d['body'] }, update, hash),
      title: shownTitle(d['title'], recordForm(note.forms)),
    };
  }

  /**
   * `before` for an activity entry (2026-11-15): each of `keys` that
   * `update` changes, as stored (a sealed value goes back to the same
   * note, where it opens), null where absent (#206); else nothing.
   */
  private beforeOf(note: NoteSnap, update: Data, keys: readonly string[]) {
    const changed = keys.filter((k) => k in update);
    if (!changed.length) return {};
    const stored = note.stored() ?? {};
    return {
      before: Object.fromEntries(changed.map((k) => [k, (stored[k] as FieldBefore) ?? null])),
    };
  }

  /**
   * The hash of `text`, a body of note `note`, as a `baseHash` or an
   * activity entry's `before.body` holds it: keyed (2026-11-14, always
   * since 2026-11-15), so a note's text is never stored as a hash a
   * guess can be checked against.
   */
  private bodyHash(note: NoteSnap, text: unknown): Promise<string> {
    return this.codec.hashText(note.id, String(text ?? ''));
  }

  // End of the note text boundary.

  /** The assistant these tools write as (#142); Claude unless named. */
  private agent = DEFAULT_AGENT;

  /** Names the assistant these tools write as, from its OAuth client. */
  as(agent: string): this {
    this.agent = cleanAgentName(agent) || DEFAULT_AGENT;
    return this;
  }

  /** Who wrote a note: an assistant, which one, and its device. */
  private by(): { updatedBy: 'claude'; agent: string; deviceId: string } {
    return { updatedBy: 'claude', agent: this.agent, deviceId: agentDevice(this.agent) };
  }

  private notes() {
    return this.db.collection(paths.notes(this.uid));
  }
  /**
   * The links of `body` as `index` resolves them, keeping any link in
   * `stored` (the note's links now) to a note this request could not
   * open: its name cannot be read here, so the link cannot be checked,
   * and it is kept rather than dropped (review of step 3b).
   */
  private relink(body: string, index: Map<string, string>, stored: unknown): string[] {
    return keepLockedLinks(resolveLinks(targetsOf(body), index), stored, this.lockedSeen);
  }

  /**
   * Refuses to make a concept or recipe (`what`) while a sealed one that
   * did not open here has a name nothing can read: the new note might
   * take its name. Called after names() or garden(), which read every
   * note. The model is told to make no note in a sealed note's place.
   */
  private refuseWhileUnnamed(what: string): void {
    const n = this.unnamedKnown();
    if (!n) return;
    throw new ToolError(
      `${what} is refused for now: ${
        n === 1 ? 'a sealed concept or recipe' : `${n} sealed concepts or recipes`
      } cannot be opened here (its key is not available), so whether the name is taken ` +
        'cannot be checked. Make no note in its place; try again once it opens.',
    );
  }

  /** How many sealed concepts or recipes seen here have a name that did not open. */
  private unnamedKnown(): number {
    return [...this.lockedSeen.values()].filter((l) => l.unnamed && NAMED_KINDS.includes(l.kind))
      .length;
  }

  /** Names to ids across the gardener's notes (schema, concepts.ts). */
  private async names(): Promise<Map<string, string>> {
    // Names only: no bodies. A sealed title that does not open answers
    // to no name here, as in the app; its other names still do.
    const notes = await this.queryNotes(
      this.notes().select('title', 'kind', 'synonyms', 'archived', 'deletedAt'),
    );
    return nameIndex(notes.map((n) => named(n.id, n.known()!)));
  }

  private reminders() {
    return this.db.collection(paths.reminders(this.uid));
  }

  /**
   * Refuses `stage` unless project `parent` lists it among its stages
   * (2026-10-17), naming the ones it has. Read in `tx` when given.
   */
  private async checkStage(
    parent: string | undefined,
    stage: string | undefined,
    tx?: Transaction,
    tags?: string[],
  ) {
    if (!parent) throw new ToolError('a stage is a place in a project’s stages; give its project');
    const doc = await this.readNote(parent, tx);
    const itemTags = (doc.get('itemTags') as string[] | undefined) ?? [];
    const unknown = (tags ?? []).filter((t) => !itemTags.includes(t));
    if (unknown.length)
      throw new ToolError(
        `${parent} has the item tags ${itemTags.join(', ') || '(none)'}; add ${unknown.join(', ')} with refile first`,
      );
    if (stage === undefined) return;
    const stages = (doc.get('stages') as string[] | undefined) ?? [];
    if (!stages.includes(stage))
      throw new ToolError(
        stages.length
          ? `${parent} has the stages ${stages.join(', ')}; add ${stage} with refile first`
          : `${parent} has no stages yet; set them with refile`,
      );
  }

  /**
   * Every note but those in Trash, with the name index over them (bodies
   * included). A sealed note that does not open is `locked`, its text
   * left out of `data`.
   */
  private async garden() {
    const notes = await this.queryNotes();
    const docs = notes
      .map((n) => ({
        id: n.id,
        data: n.known()!,
        locked: n.locked,
        namesLeftOut: n.unopened('title') || n.unopened('synonyms'),
      }))
      .filter((d) => !inTrash(d.data));
    return { docs, index: nameIndex(docs.map((d) => named(d.id, d.data))) };
  }

  /**
   * The activity entry for a run, as a `set` for the run's own batch or
   * transaction, so the change and its record land together.
   */
  private activity(
    tool: string,
    summary: string,
    notes: Touched[],
    reminders: Touched[] = [],
  ): [DocumentReference, Data] {
    const data = Activity.parse({
      at: Timestamp.fromMillis(this.now()),
      tool,
      summary,
      notes,
      reminders,
      agent: this.agent,
    });
    return [this.db.collection(paths.activity(this.uid)).doc(newId()), data];
  }

  /** The fields every note write by Claude carries. */
  private stamp(): Data {
    return {
      updatedAt: Timestamp.fromMillis(this.now()),
      ...this.by(),
    };
  }

  async searchNotes(args: { query: string; includeArchived?: boolean; limit?: number }) {
    const notes = await this.queryNotes(this.notes().orderBy('updatedAt', 'desc'));
    let skipped = 0;
    const hits = notes.filter((doc) => {
      const d = doc.known()!;
      if (inTrash(d)) return false;
      if (d['archived'] === true && !args.includeArchived) return false;
      // A sealed note that does not open is not searched, and is counted.
      if (doc.locked) {
        skipped++;
        return false;
      }
      return matchesSearch(
        {
          title: String(d['title'] ?? ''),
          body: String(d['body'] ?? ''),
          synonyms: d['synonyms'] as string[] | undefined,
        },
        args.query,
      );
    });
    const items = hits
      .slice(0, args.limit ?? LIST_LIMIT)
      .map((doc) => noteSummary(doc.id, doc.data()!));
    return withSkipped(items, skipped);
  }

  async listNotes(args: {
    since?: string;
    limit?: number;
    includeArchived?: boolean;
    /** Only notes of this kind, e.g. 'recipe' (#127). */
    kind?: string;
  }) {
    let q = this.notes().orderBy('updatedAt', 'desc');
    if (args.since)
      q = q.where('updatedAt', '>=', Timestamp.fromMillis(parseTime(args.since, 'since')));
    const notes = await this.queryNotes(q);
    return notes
      .filter((doc) => !inTrash(doc.known()))
      .filter((doc) => args.includeArchived || doc.get('archived') !== true)
      .filter((doc) => !args.kind || (doc.get('kind') ?? 'text') === args.kind)
      .slice(0, args.limit ?? LIST_LIMIT)
      .map((doc) => (doc.locked ? sealedSummary(doc) : noteSummary(doc.id, doc.data()!)));
  }

  async getNote(args: { id: string }) {
    const doc = await this.readNote(args.id);
    if (!doc.exists) throw new ToolError(`no note ${args.id}`);
    if (inTrash(doc.known())) throw trashError(args.id);
    // A sealed note that does not open says so: never its sealed text, never empty.
    const d = doc.data()!;
    // Read from bodies, not stored links, so notes written before links
    // were stored (#28) count too. Every body is parsed: fine for one
    // gardener's notes; once all notes carry links, an array-contains
    // query on `links` can replace the scan.
    const all = await this.queryNotes();
    const index = nameIndex(all.map((n) => named(n.id, n.known()!)));
    let skipped = 0;
    const backlinks = all.filter((n) => {
      if (n.id === args.id || inTrash(n.known())) return false;
      if (n.locked) {
        skipped++;
        return false;
      }
      return resolveLinks(targetsOf(String(n.get('body') ?? '')), index).includes(args.id);
    });
    const template = all.find((n) => n.id === d['fromTemplate'] && !n.locked);
    const takes = effectiveMode(
      { id: doc.id, ...d },
      template && { id: template.id, ...template.data() },
    );
    return {
      id: doc.id,
      kind: String(d['kind'] ?? 'text'),
      title: d['title'],
      titleSource: d['titleSource'],
      ...importView(d),
      body: d['body'],
      tags: d['tags'] ?? [],
      links: d['links'] ?? [],
      // Drive files the note links to (#50): open them by id through the
      // Google Drive connector.
      driveFiles: driveFiles(parseNote(String(d['body'] ?? ''))),
      backlinks: backlinks.map((b) => ({ id: b.id, title: b.get('title') })),
      // Sealed notes that did not open, so were not read for links to this one.
      ...(skipped ? skippedNote(skipped, 'read for links to this note') : {}),
      archived: d['archived'] === true,
      createdAt: iso(d['createdAt']),
      updatedAt: iso(d['updatedAt']),
      updatedBy: d['updatedBy'],
      // Leave this note alone (#229): Eric's alone; read it, keep its
      // text and filing as they are unless he asks otherwise.
      ...(d['gardenHold'] === true
        ? {
            held:
              'Eric holds this note as his alone: read it, but leave its text and filing ' +
              'as they are unless he asks you to change them.',
          }
        : {}),
      ...takesView(takes, d['fromTemplate']),
      // Eric shared a public copy of it (2026-11-26). Only that it is: no
      // tool gives the link, or makes, changes or stops a share.
      ...(isShareId(d['shareId']) ? { shared: true } : {}),
      ...webLabel(d),
    };
  }

  /**
   * Note `id`'s text, opened, for a trigger working on the note with
   * these tools (agentRun's assigned item): undefined when it is not
   * there or in Trash (#217); throws SealedNoteError when it is sealed
   * and did not open.
   */
  async noteBody(id: string): Promise<string | undefined> {
    const doc = await this.readNote(id);
    if (!doc.exists || inTrash(doc.known())) return undefined;
    return String(doc.get('body') ?? '');
  }

  /** How note `id` takes new material (#231), read with its template; none if absent. */
  private async takesOf(id: string): Promise<Takes | undefined> {
    const doc = await this.readNote(id);
    const d = doc.data();
    if (!d) return undefined;
    const from = typeof d['fromTemplate'] === 'string' ? d['fromTemplate'] : undefined;
    const template = from ? await this.readNote(from) : undefined;
    return effectiveMode(
      { id, ...d },
      template?.exists ? { id: template.id, ...template.data() } : undefined,
    );
  }

  async createNote(args: { body: string; title?: string; tags?: string[] }) {
    if (!args.body.trim()) throw new ToolError('body must not be empty');
    const now = Timestamp.fromMillis(this.now());
    const data = Note.parse({
      kind: 'text',
      body: args.body,
      title: args.title?.trim() || firstWordsTitle(args.body),
      titleSource: args.title?.trim() ? 'llm' : 'words',
      links: resolveLinks(targetsOf(args.body), await this.names()),
      tags: args.tags ?? [],
      archived: false,
      createdAt: now,
      updatedAt: now,
      ...this.by(),
    });
    const id = newId();
    const batch = this.db.batch();
    // Born sealed, as every note is (2026-11-15).
    const forms = SEALED_FORMS;
    await this.writeNote(batch, 'set', this.notes().doc(id), data);
    batch.set(...this.activity('create_note', 'Wrote a new note', [touchedNew(id, data, forms)]));
    await batch.commit();
    return { id, title: data.title };
  }

  async updateNote(args: {
    id: string;
    body?: string;
    title?: string;
    tags?: string[];
    archived?: boolean;
    /** Instructions for Claude: a template's (#111), or any note's that takes them (#231). */
    instructions?: string;
    /** Clears a recipe's failed import, as the app's Dismiss does (2026-11-15). */
    dismissImport?: boolean;
  }) {
    const ref = this.notes().doc(args.id);
    const names =
      args.body === undefined && args.title === undefined ? undefined : await this.names();
    return this.db.runTransaction(async (tx) => {
      const doc = await this.readNote(args.id, tx);
      if (!doc.exists) throw new ToolError(`no note ${args.id}`);
      if (inTrash(doc.known())) throw trashError(args.id);
      const current = doc.data()!;
      const update: Data = {
        updatedAt: Timestamp.fromMillis(this.now()),
        ...this.by(),
      };
      if (args.body !== undefined) {
        if (!args.body.trim())
          throw new ToolError('body must not be empty; archive the note instead');
        update['body'] = args.body;
        update['baseHash'] = await this.bodyHash(doc, current['body']);
        update['links'] = this.relink(args.body, names!, current['links']);
        if (current['titleSource'] === 'words' && args.title === undefined) {
          update['title'] = firstWordsTitle(args.body);
        }
      }
      if (args.title !== undefined) {
        // Asked, a tool renames any note, a title Eric set too (Eric,
        // 2026-11-15); that it is asked is the instructions' to say.
        // Kept as `user`, the title he asked for: the titler never
        // replaces it, as it would an `llm` one at the next settle.
        const name = args.title.trim();
        if (!name) throw new ToolError('title must not be empty');
        const kind = String(current['kind'] ?? 'text');
        if (NAMED_KINDS.includes(kind)) {
          // A concept's or recipe's name is what links answer to.
          if (name.length > MAX_NAME)
            throw new ToolError(`a name is at most ${MAX_NAME} characters`);
          const owner = names!.get(normalizeName(name));
          if (owner !== undefined && owner !== args.id)
            throw new ToolError(`already a name in the garden: ${name} (${owner})`);
          // A sealed concept or recipe that did not open may have it.
          this.refuseWhileUnnamed(`renaming to ${name}`);
        }
        const old = String(current['title'] ?? '');
        const synonyms = (current['synonyms'] as string[] | undefined) ?? [];
        if (kind === 'concept' && normalizeName(old) !== normalizeName(name)) {
          // As the app renames one: the old name stays another name, so
          // links to it still reach it; the new one is no longer one.
          const others = synonyms.filter((n) => normalizeName(n) !== normalizeName(name));
          if (old.trim() && !others.some((n) => normalizeName(n) === normalizeName(old)))
            others.push(old);
          update['synonyms'] = others;
        }
        update['title'] = name;
        update['titleSource'] = 'user';
      }
      if (args.tags !== undefined) update['tags'] = args.tags;
      if (args.archived !== undefined) update['archived'] = args.archived;
      if (args.instructions !== undefined) {
        // A template's since #111; any note's that takes them since #231.
        if (!takesInstructions(current['kind'] as string | undefined))
          throw new ToolError(`a ${current['kind']} note has no Instructions for Claude`);
        update['instructions'] = args.instructions.trim();
      }
      if (args.dismissImport === true) {
        // As the app's Dismiss (2026-11-15): an ordinary recipe again,
        // its link kept as its source.
        if (current['kind'] !== 'recipe' || current['importState'] !== 'failed')
          throw new ToolError('only a recipe whose import failed has an import to dismiss');
        update['importState'] = FieldValue.delete();
        update['importError'] = FieldValue.delete();
      }
      Note.parse(withoutDeletes({ ...current, ...update }));
      // Each field stays in the form it was found in.
      await this.writeNote(tx, 'update', ref, update);
      const changed = [
        args.body !== undefined && 'text',
        args.title !== undefined && 'title',
        args.tags !== undefined && 'tags',
        args.instructions !== undefined && 'Instructions for Claude',
      ].filter((x): x is string => !!x);
      const parts = [
        changed.length > 0 &&
          `Changed a note's ${changed.join(' and ').replace(/ and (?=.* and )/, ', ')}`,
        args.archived === true && 'Archived a note',
        args.archived === false && 'Restored a note',
        args.dismissImport === true && "Dismissed a recipe's failed import",
      ].filter((x): x is string => !!x);
      tx.set(
        ...this.activity('update_note', parts.join('; ') || 'Touched a note', [
          {
            ...touched(args.id, { ...current, ...update }, doc.forms),
            // What a rename or a dismiss replaced (2026-11-15), as
            // stored: a sealed title goes back to this note, sealed.
            ...this.beforeOf(doc, update, [
              ...(args.title !== undefined ? ['title', 'titleSource', 'synonyms'] : []),
              ...(args.dismissImport === true ? ['importState', 'importError'] : []),
            ]),
          },
        ]),
      );
      return {
        id: args.id,
        updated: Object.keys(update).filter((k) => !k.startsWith('updated') && k !== 'deviceId'),
      };
    });
  }

  /**
   * Eric's Context for Claude (#113): the context note's text as Claude
   * is given it, cut at CONTEXT_MAX; empty when there is none yet.
   */
  async getContext(args: { habits?: boolean } = {}) {
    const doc = await this.readNote(CONTEXT_ID);
    const live = doc.exists && doc.get('archived') !== true && !inTrash(doc.known());
    const body = live ? String(doc.get('body') ?? '') : '';
    // Today's habits (#324 step 3) for the get_context tool only, not for
    // the instructions read on connecting, and only with Habits on.
    const habits =
      args.habits && (await this.getModules()).includes('habits')
        ? { habits: await this.todaysHabits() }
        : {};
    return {
      id: CONTEXT_ID,
      exists: doc.exists,
      text: contextForClaude(body),
      length: body.trim().length,
      max: CONTEXT_MAX,
      ...habits,
    };
  }

  /** The modules Eric has on (#126), from `settings/modules`. */
  async getModules(_args: object = {}): Promise<ModuleId[]> {
    const doc = await this.db.doc(paths.modules(this.uid)).get();
    const stored = doc.data() as Parameters<typeof moduleOn>[0];
    return MODULES.filter((m) => moduleOn(stored, m.id)).map((m) => m.id);
  }

  /** Refuses a write that belongs to a module Eric has switched off. */
  private async requireModule(id: ModuleId, what: string): Promise<void> {
    if ((await this.getModules()).includes(id)) return;
    const label = MODULES.find((m) => m.id === id)?.label ?? id;
    throw new ToolError(
      `${label} is switched off in Eric's settings (Settings, Modules), so ${what} is refused`,
    );
  }

  /** The templates, each with its instructions, mode and schedule (#38). */
  async listTemplates(_args: object = {}) {
    const templates = await this.queryNotes(this.notes().where('kind', '==', 'template'));
    const schedules = await this.reminders().where('template', '!=', '').get();
    const scheduleOf = (id: string) =>
      schedules.docs
        .filter((r) => r.get('template') === id)
        .map((r) => reminderView(r.id, r.data()));
    return templates
      .filter((d) => d.get('archived') !== true && !inTrash(d.known()))
      .map((d) => {
        // A sealed template that does not open: its name and text left out, and said.
        if (d.locked) {
          return {
            id: d.id,
            sealed: SEALED_LEFT_OUT,
            mode: d.get('templateMode') === 'living' ? 'living' : 'entry',
            schedule: scheduleOf(d.id),
          };
        }
        const field = d.get('instructions') as string | undefined;
        const { skeleton, instructions } = templateParts(String(d.get('body') ?? ''), field);
        return {
          id: d.id,
          title: String(d.get('title') ?? ''),
          mode: d.get('templateMode') === 'living' ? 'living' : 'entry',
          instructions,
          // How its living note takes new material (#231), when set.
          ...(d.get('mode') ? takesView(effectiveMode({ id: d.id, ...d.data() })) : {}),
          skeleton,
          schedule: scheduleOf(d.id),
        };
      })
      .sort((a, b) => nameOf(a).localeCompare(nameOf(b)));
  }

  /**
   * The note to work in for a template, with its instructions (#38): a
   * living template's one note (made the first time), or a new entry
   * from the skeleton. Notes made here record the template.
   */
  async useTemplate(args: { id: string }) {
    const doc = await this.readNote(args.id);
    if (
      !doc.exists ||
      doc.get('kind') !== 'template' ||
      doc.get('archived') === true ||
      inTrash(doc.known())
    )
      throw new ToolError(`no template ${args.id}`);
    const template = doc.data()!;
    const { skeleton, instructions } = templateParts(
      String(template['body'] ?? ''),
      template['instructions'] as string | undefined,
    );
    const mode = template['templateMode'] === 'living' ? 'living' : 'entry';
    const about = { id: doc.id, title: String(template['title'] ?? ''), mode };
    if (mode === 'living') {
      const made = await this.queryNotes(this.notes().where('fromTemplate', '==', doc.id));
      const living = made
        .filter((d) => d.get('archived') !== true && !inTrash(d.known()))
        .sort((a, b) => (millis(b.get('updatedAt')) ?? 0) - (millis(a.get('updatedAt')) ?? 0))[0];
      if (living) {
        return {
          template: about,
          instructions,
          created: false,
          note: { id: living.id, title: living.get('title'), body: living.get('body') },
          ...takesView(
            effectiveMode({ id: living.id, ...living.data() }, { id: doc.id, ...template }),
            doc.id,
          ),
        };
      }
    }
    if (!skeleton.trim()) throw new ToolError('the template has no text to start a note from');
    const now = Timestamp.fromMillis(this.now());
    const data = Note.parse({
      kind: 'text',
      body: skeleton,
      title: firstWordsTitle(skeleton),
      titleSource: 'words',
      links: resolveLinks(targetsOf(skeleton), await this.names()),
      tags: [],
      // A living note takes new material as its template does (#231),
      // read through fromTemplate, so a template changed later is followed.
      fromTemplate: doc.id,
      archived: false,
      createdAt: now,
      updatedAt: now,
      ...this.by(),
    });
    const id = newId();
    const batch = this.db.batch();
    // The template's text, opened under its id, sealed again under the
    // new note's when the template was sealed.
    const forms = SEALED_FORMS;
    await this.writeNote(batch, 'set', this.notes().doc(id), data);
    batch.set(
      ...this.activity(
        'use_template',
        `Started a note from ${titleIn(about.title, doc.forms) || 'a template'}`,
        [touchedNew(id, data, forms)],
      ),
    );
    await batch.commit();
    return {
      template: about,
      instructions,
      created: true,
      note: { id, title: data.title, body: skeleton },
      ...takesView(effectiveMode({ id, ...data }, { id: doc.id, ...template }), doc.id),
    };
  }

  /**
   * Changes a note's text in a transaction against its current text, so
   * a write made meanwhile (Eric ticking items) is never replaced (#37).
   * `edit` returns the new body and the run's summary, or nothing to do.
   */
  private async editBody(
    id: string,
    tool: string,
    edit: (body: string, title: string) => { body: string; summary: string } | undefined,
    /**
     * Names known before the run, writes that land with it (capture),
     * and whether the run made the note (a week's plan, the pantry).
     */
    opts: {
      names?: Map<string, string>;
      also?: (tx: Transaction) => Promise<void>;
      made?: boolean;
    } = {},
  ) {
    const ref = this.notes().doc(id);
    const names = opts.names ?? (await this.names());
    return this.db.runTransaction(async (tx) => {
      const doc = await this.readNote(id, tx);
      if (!doc.exists) throw new ToolError(`no note ${id}`);
      if (inTrash(doc.known())) throw trashError(id);
      const current = doc.data()!;
      if (current['archived'] === true) throw new ToolError(`note ${id} is archived`);
      // The title is the summary's only: a sealed one goes in as "a sealed note".
      const result = edit(String(current['body'] ?? ''), titleIn(current['title'], doc.forms));
      if (!result) return { id, changed: false };
      const update: Data = {
        ...this.stamp(),
        body: result.body,
        baseHash: await this.bodyHash(doc, current['body']),
        links: this.relink(result.body, names, current['links']),
      };
      if (current['titleSource'] === 'words') update['title'] = firstWordsTitle(result.body);
      Note.parse({ ...current, ...update });
      await opts.also?.(tx);
      // The text stays in the form it was found in.
      await this.writeNote(tx, 'update', ref, update);
      const entry = opts.made
        ? touchedNew(id, current, doc.forms)
        : touched(id, current, doc.forms);
      // A summary can quote the lines it wrote: for a sealed note, which
      // every note is since 2026-11-15, it says only how many lines it
      // added (the digest counts them, as the migration's relabel kept
      // them), else only that it changed one.
      const added = /^Added (\d+) (lines?)\b/.exec(result.summary);
      const summary =
        doc.forms.body !== 'sealed'
          ? result.summary
          : added
            ? `Added ${added[1]} ${added[2]} to a sealed note`
            : 'Changed a sealed note';
      tx.set(...this.activity(tool, summary, [entry]));
      return { id, changed: true, body: result.body };
    });
  }

  /**
   * add_lines as Claude calls it: on a Log note (#231, its own mode or
   * its living template's) the lines go under a heading for today's
   * date in `timeZone`, made if missing, newest last, whatever heading
   * was asked for.
   */
  async addLines(args: { id: string; lines: string[]; heading?: string; timeZone?: string }) {
    const log = (await this.takesOf(args.id))?.mode === 'log';
    const heading = log ? this.today(args.timeZone) : args.heading;
    const result = await this.linesUnder(args.id, args.lines, heading);
    return log ? { ...result, heading } : result;
  }

  /** Adds lines under `heading`, or at the end, whatever the note's mode. */
  private async linesUnder(id: string, add: string[], heading?: string) {
    const lines = add.flatMap((l) => l.split('\n'));
    if (!lines.some((l) => l.trim())) throw new ToolError('lines must have some text');
    return this.editBody(id, 'add_lines', (body, title) => ({
      body: addLines(body, lines, heading),
      summary: `Added ${plural(lines.length, 'line')} to ${title || 'a note'}${
        heading ? `, under ${heading.replace(/^#+\s*/, '')}` : ''
      }`,
    }));
  }

  /**
   * The assistant's answer under an item assigned to it (#144 step 4):
   * the server's, not a tool Claude has. Writes `lines` indented under
   * the item named by `key` and ticks it when `tick`; the item gone or
   * ticked meanwhile, nothing changes. Eric's lines stay as written.
   */
  async answerItem(args: { id: string; key: string; lines: string[]; tick: boolean }) {
    return this.editBody(args.id, 'answer_item', (body, title) => {
      const next = answerItem(body, args.key, args.lines, args.tick);
      if (!next.changed) return undefined;
      return {
        body: next.body,
        summary: `${args.tick ? 'Answered' : 'Could not answer'} an item in ${title || 'a note'}`,
      };
    });
  }

  /**
   * Files something said in a chat under a project (#42), keeping the
   * words verbatim. An idea or a question becomes its own note, a
   * summary line marked as Claude's above the words and the source
   * below, listed under the project's Ideas or Open questions (#119),
   * so Eric can reply to it; a decision is a dated line under
   * Decisions. `remind` adds a reminder linked to the project.
   */
  async capture(args: {
    project: string;
    kind: 'idea' | 'decision' | 'question';
    text: string;
    summary?: string;
    source?: string;
    timeZone?: string;
    remind?: { text: string; dueAt?: string };
  }) {
    const text = args.text.trim();
    if (!text) throw new ToolError('text must not be empty');
    const index = await this.names();
    await this.requireModule('projects', 'filing under a project');
    const projectId = index.get(normalizeName(args.project)) ?? args.project;
    const snap = await this.readNote(projectId);
    const known = snap.known();
    if (
      !snap.exists ||
      known?.['conceptType'] !== 'project' ||
      known['archived'] === true ||
      inTrash(known)
    )
      throw new ToolError(`no project ${args.project}; list_concepts with type project names them`);
    const project = snap.data()!;
    const projectTitle = String(project['title'] ?? '');
    const done: Data = { project: { id: projectId, title: projectTitle } };
    if (args.kind === 'idea' || args.kind === 'question') {
      const heading = args.kind === 'idea' ? 'Ideas' : 'Open questions';
      // Brackets, bars and line breaks would break the [[link]] to it.
      const summary = args.summary
        ?.replace(/\[\[|\]\]|[[\]|]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
      const base =
        summary ||
        firstWordsTitle(text)
          .replace(/[[\]|]/g, '')
          .trim() ||
        (args.kind === 'idea' ? 'Idea' : 'Question');
      let title = base;
      for (let n = 1; index.has(normalizeName(title)); n++) {
        title = `${base} (${this.today(args.timeZone)}${n > 1 ? ` ${n}` : ''})`;
      }
      const body = [
        ...(summary ? [`✳ ${this.agent}: ${summary}`, ''] : []),
        text,
        '',
        ...(args.source ? [`From: ${args.source.trim()}`, ''] : []),
        ...(linkable(projectTitle) ? [`Part of [[${projectTitle}]].`] : []),
      ].join('\n');
      const now = Timestamp.fromMillis(this.now());
      const id = newId();
      const data = Note.parse({
        kind: 'text',
        body,
        title,
        titleSource: 'llm',
        links: resolveLinks(targetsOf(body), index),
        tags: [],
        archived: false,
        createdAt: now,
        updatedAt: now,
        ...this.by(),
      });
      // The note and its line under the heading land together, or neither
      // does, so a retry never makes a second copy (review on #97). It
      // names the project, so it takes a sealed project's form.
      const names = new Map(index).set(normalizeName(title), id);
      const forms = SEALED_FORMS;
      await this.editBody(
        projectId,
        'capture',
        (current, shown) => ({
          body: addLines(current, [`- [[${title}]]`], heading),
          summary: `Gardened ${args.kind === 'idea' ? 'an idea' : 'a question'} under ${shown}: ${titleIn(title, forms)}`,
        }),
        {
          names,
          also: async (tx) => {
            await this.writeNote(tx, 'set', this.notes().doc(id), data);
            tx.set(...this.activity('capture', 'Wrote a new note', [touchedNew(id, data, forms)]));
          },
        },
      );
      done['note'] = { id, title };
    } else {
      const [first, ...rest] = text.split('\n');
      const dated = [`- ${this.today(args.timeZone)}: ${first}`, ...rest.map((l) => `  ${l}`)];
      // Decisions go under Decisions, whatever the page's mode (#231).
      await this.linesUnder(projectId, dated, 'Decisions');
    }
    if (args.remind) {
      // Filed already: a reminder that fails is said, not thrown, so a
      // retry does not file the words twice.
      try {
        done['reminder'] = await this.createReminder({
          text: args.remind.text,
          dueAt: args.remind.dueAt,
          timeZone: args.timeZone,
          noteId: projectId,
        });
      } catch (err) {
        if (!(err instanceof ToolError)) throw err;
        done['reminderFailed'] = `filed, but the reminder was not made: ${err.message}`;
      }
    }
    return done;
  }

  /** Today's date, YYYY-MM-DD, in `timeZone` (UTC if none). */
  private today(timeZone?: string): string {
    try {
      return new Intl.DateTimeFormat('en-CA', { timeZone: timeZone ?? 'UTC' }).format(this.now());
    } catch {
      throw new ToolError(`unknown time zone ${timeZone}`);
    }
  }

  async checkItem(args: { id: string; item: string }) {
    let before = '';
    const result = await this.setItem(args, true, (body) => (before = body));
    // A dinner ticked made on a meal plan uses up what is on hand (#131).
    if (result.changed && result.body !== undefined) {
      const plan = await this.readNote(args.id);
      const start = plan.get('periodStart');
      if (plan.get('kind') === 'mealplan' && typeof start === 'string') {
        const was = new Set(
          planSlots(before, start)
            .filter((s) => s.made)
            .map((s) => s.line),
        );
        const made = planSlots(result.body, start).filter((s) => s.made && !was.has(s.line));
        const used = await this.useUp(made);
        return { ...result, ...(used.length ? { usedUp: used } : {}) };
      }
    }
    return result;
  }

  async uncheckItem(args: { id: string; item: string }) {
    return this.setItem(args, false);
  }

  private setItem(
    args: { id: string; item: string },
    done: boolean,
    saw: (body: string) => void = () => undefined,
  ) {
    return this.editBody(args.id, done ? 'check_item' : 'uncheck_item', (body) => {
      saw(body);
      const result = setItem(body, args.item, done);
      if (typeof result === 'string') throw new ToolError(result);
      if (!result.changed) return undefined;
      return { body: result.body, summary: `${done ? 'Ticked' : 'Unticked'} ${result.text}` };
    });
  }

  // Organizing (#34, #35, #41, stages and items) and the send queue
  // (#143): their tools are in tools/organize.ts and tools/queue.ts
  // (#349 pass 4, fourth slice, 2026-12-01).

  createConcept(args: Parameters<typeof createConcept>[1]) {
    return createConcept(this.ctx, args);
  }

  listConcepts(args: Parameters<typeof listConcepts>[1]) {
    return listConcepts(this.ctx, args);
  }

  getBacklinks(args: Parameters<typeof getBacklinks>[1]) {
    return getBacklinks(this.ctx, args);
  }

  linkNotes(args: Parameters<typeof linkNotes>[1], opts?: Parameters<typeof linkNotes>[2]) {
    return linkNotes(this.ctx, args, opts);
  }

  splitNote(args: Parameters<typeof splitNote>[1]) {
    return splitNote(this.ctx, args);
  }

  mergeNotes(args: Parameters<typeof mergeNotes>[1], opts?: Parameters<typeof mergeNotes>[2]) {
    return mergeNotes(this.ctx, args, opts);
  }

  refile(args: Parameters<typeof refile>[1]) {
    return refile(this.ctx, args);
  }

  suggestChanges(args: Parameters<typeof suggestChanges>[1]) {
    return suggestChanges(this.ctx, args);
  }

  archiveNote(args: Parameters<typeof archiveNote>[1]) {
    return archiveNote(this.ctx, args);
  }

  listQueue(args: Parameters<typeof listQueue>[1]) {
    return listQueue(this.ctx, args);
  }

  finishQueued(args: Parameters<typeof finishQueued>[1]) {
    return finishQueued(this.ctx, args);
  }

  // Attachments (#45, #48, #49) and the Reader (#163, #176, #245, #249):
  // their tools are in tools/attachments.ts and tools/reader.ts (#349
  // pass 4, third slice, 2026-12-01).

  addAttachment(args: Parameters<typeof addAttachment>[1]) {
    return addAttachment(this.ctx, args);
  }

  listReadingQueue(args: Parameters<typeof listReadingQueue>[1]) {
    return listReadingQueue(this.ctx, args);
  }

  getAttachmentText(args: Parameters<typeof getAttachmentText>[1]) {
    return getAttachmentText(this.ctx, args);
  }

  searchAttachments(args: Parameters<typeof searchAttachments>[1]) {
    return searchAttachments(this.ctx, args);
  }

  listFeedItems(args: Parameters<typeof listFeedItems>[1]) {
    return listFeedItems(this.ctx, args);
  }

  getFeedItem(args: Parameters<typeof getFeedItem>[1]) {
    return getFeedItem(this.ctx, args);
  }

  searchFeedItems(args: Parameters<typeof searchFeedItems>[1]) {
    return searchFeedItems(this.ctx, args);
  }

  clipFeedItem(args: Parameters<typeof clipFeedItem>[1]) {
    return clipFeedItem(this.ctx, args);
  }

  // Kitchen (#127 to #132, #207): its tools are in tools/kitchen.ts (#349
  // pass 4, second slice, 2026-12-01).

  createRecipe(args: Parameters<typeof createRecipe>[1]) {
    return createRecipe(this.ctx, args);
  }

  importRecipe(args: Parameters<typeof importRecipe>[1]) {
    return importRecipe(this.ctx, args);
  }

  /** Called by the recipeImport trigger (kitchen/triggers.ts). */
  finishRecipeImport(id: string, read?: (url: string) => Promise<ImportedRecipe>) {
    return finishRecipeImport(this.ctx, id, read);
  }

  /** Called by the pasted-page callable (kitchen/callables.ts). */
  finishPastedImport(id: string, read: (url: string) => Promise<ImportedRecipe>) {
    return finishPastedImport(this.ctx, id, read);
  }

  getMealPlan(args: Parameters<typeof getMealPlan>[1]) {
    return getMealPlan(this.ctx, args);
  }

  planMeal(args: Parameters<typeof planMeal>[1]) {
    return planMeal(this.ctx, args);
  }

  logMeal(args: Parameters<typeof logMeal>[1]) {
    return logMeal(this.ctx, args);
  }

  suggestRecipes(args: Parameters<typeof suggestRecipes>[1]) {
    return suggestRecipes(this.ctx, args);
  }

  getPantry(_args: object = {}) {
    return getPantry(this.ctx, _args);
  }

  updatePantry(args: Parameters<typeof updatePantry>[1]) {
    return updatePantry(this.ctx, args);
  }

  /** What dinners just made used, for check_item (#131). */
  private useUp(made: readonly Slot[]) {
    return useUp(this.ctx, made);
  }

  // Habits (#324; DESIGN.md, Habits) and reminders: their tools are in
  // tools/habits.ts and tools/reminders.ts (#349 pass 4, 2026-12-01).

  createHabit(args: Parameters<typeof createHabit>[1]) {
    return createHabit(this.ctx, args);
  }

  listHabits(args: Parameters<typeof listHabits>[1]) {
    return listHabits(this.ctx, args);
  }

  updateHabit(args: Parameters<typeof updateHabit>[1]) {
    return updateHabit(this.ctx, args);
  }

  logHabit(args: Parameters<typeof logHabit>[1]) {
    return logHabit(this.ctx, args);
  }

  /** Today's habits for get_context (#324). */
  private todaysHabits() {
    return todaysHabits(this.ctx);
  }

  listReminders(args: Parameters<typeof listReminders>[1]) {
    return listReminders(this.ctx, args);
  }

  createReminder(args: Parameters<typeof createReminder>[1]) {
    return createReminder(this.ctx, args);
  }

  updateReminder(args: Parameters<typeof updateReminder>[1]) {
    return updateReminder(this.ctx, args);
  }
}
