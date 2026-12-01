// Spec-support helpers; never imported from production code.
import { computed, signal } from '@angular/core';
import {
  type DataKey,
  type KitchenConfig,
  conceptId,
  madeHistory,
  nameIndex,
  planId,
} from '@mossgoblin/schema';
import type { Transcription } from '../attachments/attachments.service';
import type { ProposalRecord } from '../claude/proposals.service';
import type { HistoryApi } from '../history/history';
import type { NoteRecord, NotesService, PublicCopyWrite } from '../notes/notes.service';

/** A stand-in for NotesService: an in-memory list and recorded writes. */
export class FakeNotes {
  readonly notes = signal<NoteRecord[]>([]);
  /** Notes in Trash (#217), the last deleted first. */
  readonly trash = signal<NoteRecord[]>([]);
  readonly loaded = signal(false);
  get ready(): boolean {
    return this.loaded();
  }
  /** Words held on the device for the key (2026-11-15), by note id. */
  readonly held = signal<Record<string, string>>({});
  readonly waitingForKey = computed(() => Object.keys(this.held()).length > 0);
  heldForKey = (id: string) => id in this.held();
  /** Bases of held saves, by note id; none for a note not on the server. */
  readonly heldBases = signal<Record<string, string>>({});
  heldSave = (id: string): { value: string; base?: string } | undefined =>
    id in this.held()
      ? {
          value: this.held()[id],
          ...(id in this.heldBases() ? { base: this.heldBases()[id] } : {}),
        }
      : undefined;
  /** The note key service answered its own 503: not set up (2026-11-15). */
  readonly keyServiceMissing = signal(false);
  private n = 0;
  readonly written = new Set<string>();
  save = vi.fn(
    (id: string, _body: string, _opts?: { restore?: boolean }) => void this.written.add(id),
  );
  remove = vi.fn((id: string) => void this.written.delete(id));
  settle = vi.fn((_id: string, _opts?: { edited?: boolean }) => undefined);
  readonly names = computed(() => nameIndex(this.notes()));
  readonly made = computed(() =>
    madeHistory(this.notes().filter((n) => n.kind === 'mealplan' && !n.archived)),
  );
  ensurePlan = vi.fn((start: string, _config: KitchenConfig) => planId(start));
  addRecipeNote = vi.fn((_id: string, _line: string) => undefined);
  ensurePantry = vi.fn(() => {
    this.written.add('pantry');
    return 'pantry';
  });
  plantConcepts = vi.fn((_body: string) => undefined);
  createConcept = vi.fn((name: string, _type?: 'other' | 'mood') => conceptId(name));
  createItem = vi.fn((_parent: string, name: string, _stage?: string) => conceptId(name));
  updateConcept = vi.fn(
    (_id: string, _change: Parameters<NotesService['updateConcept']>[1]) => [] as string[],
  );
  create = vi.fn(
    (
      id: string,
      body: string,
      fields: { kind?: string; templateMode?: string; fromTemplate?: string } = {},
    ) => {
      this.written.add(id);
      this.notes.update((list) => [{ ...noteRecord(id, body), ...fields }, ...list]);
    },
  );
  setTemplateMode = vi.fn((_id: string, _mode: 'living' | 'entry') => undefined);
  setNoteMode = vi.fn((_id: string, _mode: string | undefined) => undefined);
  setArchived = vi.fn((_id: string, _archived: boolean) => undefined);
  setDeleted = vi.fn((_id: string, _deleted: boolean) => undefined);
  setGardenHold = vi.fn((_id: string, _held: boolean) => undefined);
  /** Public copies (2026-11-26): the notes carrying a share id. */
  readonly shared = computed(() => this.notes().filter((n) => n.shareId !== undefined));
  /** Share writes the server does not have yet, by share id (2026-11-26). */
  readonly sharesWaiting = signal<Record<string, PublicCopyWrite>>({});
  /** Set to make the next share writes wait, as offline: they stay in `sharesWaiting`. */
  offline = false;
  private waitFor(shareId: string, noteId: string, op: PublicCopyWrite['op']): void {
    if (!this.offline) return;
    const title = this.find(noteId)?.title ?? '';
    this.sharesWaiting.update((w) => ({
      ...w,
      [shareId]: { uid: 'u1', noteId, title, op, at: 1 },
    }));
  }
  /** The server refused share `shareId`'s write: marked failed, as NotesService marks it. */
  refuse(shareId: string): void {
    this.sharesWaiting.update((w) => ({ ...w, [shareId]: { ...w[shareId], failed: true } }));
  }
  shareRefusal = vi.fn((_id: string): string | undefined => undefined);
  share = vi.fn((id: string) => {
    const shareId = `S${String(++this.n).padStart(31, '0')}`;
    this.notes.update((list) => list.map((n) => (n.id === id ? { ...n, shareId } : n)));
    this.waitFor(shareId, id, 'share');
    return shareId as string | undefined;
  });
  updateShare = vi.fn((id: string) => {
    const shareId = this.find(id)?.shareId;
    if (shareId) this.waitFor(shareId, id, 'update');
  });
  stopShare = vi.fn((id: string) => {
    const shareId = this.find(id)?.shareId;
    if (shareId) this.waitFor(shareId, id, 'stop');
    this.notes.update((list) => list.map((n) => (n.id === id ? { ...n, shareId: undefined } : n)));
  });
  setWeek = vi.fn((_id: string, _start: string) => undefined);
  createRecipe = vi.fn((name: string) =>
    this.names().has(name.trim().toLowerCase()) ? undefined : `new${++this.n}`,
  );
  updateRecipe = vi.fn(
    (_id: string, _change: Parameters<NotesService['updateRecipe']>[1]) => undefined,
  );
  importRecipe = vi.fn((url: string) => (/^https?:\/\//.test(url) ? `new${++this.n}` : undefined));
  sharedRecipe = vi.fn((url: string, id: string): Promise<void> | undefined => {
    if (!/^https?:\/\//.test(url)) return undefined;
    this.written.add(id);
    return Promise.resolve();
  });
  importFailed = vi.fn((_id: string, _why: string) => undefined);
  dismissImport = vi.fn((_id: string) => undefined);
  dropSharedRecipe = vi.fn((_id: string, _url: string) => true);
  setInstructions = vi.fn((_id: string, _text: string) => undefined);
  holdInstructions = vi.fn((_id: string, _text: string) => true);
  holdName = vi.fn((_id: string, name: string) => !!name.trim());
  rename = vi.fn((_id: string, _name: string) => [] as string[]);
  sendToAssistant = vi.fn((_id: string, _ask: string) => undefined);
  clip = vi.fn((_body: string, _title: string, _source: { url?: string; feedItemId: string }) => {
    const id = `clip${++this.n}`;
    this.written.add(id);
    return id;
  });
  unsend = vi.fn((_id: string) => undefined);
  makeContext = vi.fn(async () => undefined);
  newId = () => `new${++this.n}`;
  deviceId = () => 'here';
  find = (id: string) => this.notes().find((x) => x.id === id);
  exists = (id: string) => this.written.has(id) || !!this.find(id);
  trashed = (id: string) => this.trash().find((x) => x.id === id);
  locked = (id: string) => (this.find(id) ?? this.trashed(id))?.locked === true;

  signIn(list: NoteRecord[] = []): void {
    this.notes.set(list);
    this.loaded.set(true);
  }
}

export function noteRecord(id: string, body: string): NoteRecord {
  return {
    id,
    body,
    title: body.split('\n')[0],
    titleSource: 'words',
    kind: 'text',
    links: [],
    archived: false,
  };
}

/**
 * A stand-in NoteKeyService: no note key on this device until `key` is
 * set (habit answers, #324 step 6).
 */
export class FakeNoteKeys {
  readonly key = signal<DataKey | undefined>(undefined);
  readonly unconfigured = signal(false);
}

/**
 * A stand-in HistoryApi (#241): each note's kept versions by path,
 * answered when a listener starts; `fail` makes the next start error.
 */
export class FakeHistoryApi implements HistoryApi {
  readonly versions = new Map<string, { id: string; data: Record<string, unknown> }[]>();
  fail: Error | undefined;
  readonly stops: ReturnType<typeof vi.fn>[] = [];
  listen = vi.fn(
    (
      _db: unknown,
      path: string,
      next: (docs: { id: string; data: Record<string, unknown> }[]) => void,
      error: (err: unknown) => void,
    ) => {
      if (this.fail) error(this.fail);
      else next(this.versions.get(path) ?? []);
      const stop = vi.fn();
      this.stops.push(stop);
      return stop;
    },
  );
}

/** A stand-in for ProposalsService: set `list`, watch accept and dismiss. */
export class FakeProposals {
  readonly list = signal<ProposalRecord[]>([]);
  readonly loaded = signal(true);
  readonly shown = computed(() => this.list());
  readonly open = computed(() => this.list().filter((p) => p.status === 'open').length);
  accept = vi.fn((_id: string) => undefined);
  dismiss = vi.fn((_id: string) => undefined);
}

/** A stand-in for AttachmentsService: nothing queued, no files. */
export class FakeAttachments {
  readonly waiting = signal<ReadonlySet<string>>(new Set());
  readonly arrived = signal(0);
  readonly urls = new Map<string, string>();
  resolve = (id: string) => this.urls.get(id);
  full = vi.fn(async (id: string): Promise<string | undefined> => this.urls.get(id));
  readonly struggling = signal(false);
  readonly inMemory = signal(false);
  inspect = vi.fn(
    async (
      _file: File,
      _want?: 'photo' | 'pdf',
    ): Promise<{ type: string } | { error: string }> => ({
      type: 'image/png',
    }),
  );
  newId = () => 'img1';
  attach = vi.fn(
    async (_file: File, _id: string, _type: string, _noteId?: string): Promise<void> => undefined,
  );
  transcribe = vi.fn((_id: string, _update: (state: Transcription) => void) => () => undefined);
}
