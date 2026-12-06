// Spec-support helpers; never imported from production code.
import { computed, signal } from '@angular/core';
import {
  type DataKey,
  type HabitsConfig,
  type KitchenConfig,
  type ModuleId,
  byQueue,
  conceptId,
  habitsConfig,
  ingredientSections,
  itemKeyer,
  kitchenConfig,
  madeHistory,
  matchKey,
  moduleOn,
  nameIndex,
  namesIndex,
  neverBought,
  orderAfter,
  orderBefore,
  paths,
  planId,
  type StockWrite,
  stockOnHand,
} from '@mossgoblin/schema';
import type { User } from 'firebase/auth';
import { RunsService } from '../agent/runs.service';
import { FIREBASE, type FirebaseHandles } from '../firebase';
import type { Query } from '../data/db';
import { type FakeDb, isServerTime, provideFakeDb } from './fake-db';
import { KeysService } from '../keys/keys.service';
import { NoteKeyService } from '../notes/note-key.service';
import { ModulesService } from '../modules/modules.service';
import { NOW, TIME_ZONE } from '../platform/platform';
import { type PushState, PushService } from '../push/push.service';
import { ITEMS_API, type ItemRecord, type ItemsApi } from '../reader/items.service';
import type {
  ConnectionInfo,
  DownloadProgress,
  DownloadRecord,
  DownloadsApi,
  EpisodeCache,
} from '../reader/downloads.service';
import type { FeedlyEntry } from '../reader/feedly';
import type { AudioLike } from '../reader/player.service';
import {
  type DiscoveredFeed,
  type FeedRecord,
  READER_API,
  type ReaderApi,
  type SearchOutcome,
  type Switched,
} from '../reader/reader.service';
import { SETTINGS_API, type SettingsApi } from '../theme/theme-sync.service';
import type { ProposalRecord } from '../claude/proposals.service';
import type { NoteRecord, NotesService, PublicCopyWrite } from '../notes/notes.service';
import type { Transcription } from '../attachments/attachments.service';
import type { ShareMedia } from '../public-copy/share-copy';
import type { IngredientChange, IngredientRow } from '../kitchen/ingredients.service';

export function fakeFirebase(usingEmulators: boolean): FirebaseHandles {
  return {
    app: {},
    auth: {},
    db: {},
    storage: {},
    functions: {},
    usingEmulators,
  } as unknown as FirebaseHandles;
}

/** A stand-in for AuthService with a settable user. */
export class FakeAuthService {
  readonly user = signal<User | null | undefined>(null);
  readonly signedInBefore = signal(false);
  usingEmulators = true;
  signInWithGoogle = vi.fn(() => Promise.resolve());
  signInForDev = vi.fn((_email: string, _password: string) => Promise.resolve());
  signOut = vi.fn(() => Promise.resolve());

  signInAs(email: string): void {
    this.user.set({ email } as User);
  }
}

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
  /** Never made over one in Trash (#364), as NotesService. */
  ensurePlan = vi.fn((start: string, _config: KitchenConfig) =>
    this.trashed(planId(start)) ? undefined : planId(start),
  );
  addRecipeNote = vi.fn((_id: string, _line: string) => undefined);
  /** A recipe item pinned to an ingredient (#392 stage 2b), as NotesService. */
  pinRecipeItem = vi.fn((id: string, _item: string, _ingredient: string) => !this.locked(id));
  /** The pantry note's edit times on this device (review of #398). */
  readonly pantryEditTimes = signal<number[]>([]);
  pantryEdits = vi.fn(() => this.pantryEditTimes());
  forgetPantryEdits = vi.fn(() => this.pantryEditTimes.set([]));
  ensurePantry = vi.fn(() => {
    if (this.trashed('pantry')) return undefined;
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
  share = vi.fn((id: string, _media?: ShareMedia) => {
    const shareId = `S${String(++this.n).padStart(31, '0')}`;
    this.notes.update((list) => list.map((n) => (n.id === id ? { ...n, shareId } : n)));
    this.waitFor(shareId, id, 'share');
    return shareId as string | undefined;
  });
  updateShare = vi.fn((id: string, _media?: ShareMedia) => {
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
  nameFromText = vi.fn((_id: string) => undefined);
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

/** A day's check-in as a spec gives it: `at` in ms, the epoch unless given. */
export interface HabitDay {
  state: 'done' | 'skipped';
  at?: number;
  answer?: string;
  noteId?: string;
}

/** A stored month log from its days; none: there is no log. */
export function habitLogData(days?: Record<string, HabitDay>): Record<string, unknown> | undefined {
  return (
    days && {
      days: Object.fromEntries(
        Object.entries(days).map(([k, e]) => [k, { ...e, at: stamp(e.at ?? 0) }]),
      ),
    }
  );
}

/**
 * The server's side of HabitsService's reads, over a `FakeDb` made
 * `held` (#349, 2026-12-01): a listener hears nothing until it is
 * answered here, so a spec says when the habits and each month log are
 * heard; once answered, it hears every write as the cache gives it
 * back, this device's own included.
 */
export function habitsServer(db: FakeDb, uid = 'u1') {
  const logs = (stopped: boolean) =>
    db
      .listeners()
      .filter((l) => l.stopped === stopped && l.path.startsWith(`${paths.habitLogs(uid)}/`))
      .map((l) => l.path.slice(paths.habitLogs(uid).length + 1));
  const log = (id: string, days?: Record<string, HabitDay>) => {
    db.put(paths.habitLog(uid, id), habitLogData(days));
    db.serve(paths.habitLog(uid, id));
  };
  return {
    /** The habits the server holds, heard. */
    habits(docs: { id: string; data: Record<string, unknown> }[]): void {
      db.load(paths.habits(uid), docs);
      db.serve(paths.habits(uid));
    },
    /** A month log the server holds, by its id, heard; no days: there is none. */
    log,
    /** Every month log listened to, heard as given, else as none. */
    allLogs(given: Record<string, Record<string, HabitDay>> = {}): void {
      for (const id of logs(false)) log(id, given[id]);
    },
    /** The month logs listened to now, by id, in the order they were asked for. */
    logs: () => logs(false),
    /** The month logs no longer listened to. */
    stopped: () => logs(true),
  };
}

/**
 * A stored habit as a snapshot doc: daily and done-only unless given,
 * made at `createdAt` (milliseconds; the epoch unless given).
 */
export function habitDoc(
  id: string,
  fields: { name: string; createdAt?: number; [k: string]: unknown },
): { id: string; data: Record<string, unknown> } {
  const { createdAt = 0, ...rest } = fields;
  return {
    id,
    data: {
      schedule: 'daily',
      answer: 'done',
      tz: 'America/New_York',
      nudge: false,
      archived: false,
      createdBy: 'user',
      createdAt: stamp(createdAt),
      updatedAt: stamp(createdAt),
      ...rest,
    },
  };
}

/** A Firestore Timestamp as a snapshot gives one: its parts, and toMillis. */
export function stamp(ms: number) {
  return {
    seconds: Math.floor(ms / 1000),
    nanoseconds: (ms % 1000) * 1e6,
    toMillis: () => ms,
  };
}

/** A stored reminder as a snapshot doc; times in milliseconds. */
export function reminderDoc(
  id: string,
  fields: { text: string; dueAt?: number; snoozedUntil?: number; [k: string]: unknown },
): { id: string; data: Record<string, unknown> } {
  const stamp = (ms?: number) => (ms === undefined ? undefined : { toMillis: () => ms });
  const { dueAt, snoozedUntil, ...rest } = fields;
  const data: Record<string, unknown> = { status: 'open', createdBy: 'user', ...rest };
  if (dueAt !== undefined) data['dueAt'] = stamp(dueAt);
  if (snoozedUntil !== undefined) data['snoozedUntil'] = stamp(snoozedUntil);
  return { id, data };
}

/** A stand-in ModulesService: every module at its default until set (#126). */
export class FakeModules {
  private readonly stored = signal<Partial<Record<ModuleId, boolean>>>({});
  readonly projects = computed(() => this.on('projects'));
  readonly kitchen = computed(() => this.on('kitchen'));
  readonly reader = computed(() => this.on('reader'));
  readonly podcasts = computed(() => this.on('podcasts'));
  readonly habits = computed(() => this.on('habits'));
  readonly habitsSetting = signal<Partial<HabitsConfig>>({});
  readonly habitsConfig = computed(() => habitsConfig(this.habitsSetting()));
  configureHabits = vi.fn((change: Partial<HabitsConfig>) =>
    this.habitsSetting.update((c) => ({ ...c, ...change })),
  );
  readonly config = signal<Partial<KitchenConfig>>({});
  readonly kitchenConfig = computed(() => kitchenConfig(this.config()));
  readonly loaded = signal(true);
  configureKitchen = vi.fn((change: Partial<KitchenConfig>) =>
    this.config.update((c) => ({ ...c, ...change })),
  );
  on(id: ModuleId): boolean {
    const stored = Object.fromEntries(
      Object.entries(this.stored()).map(([m, enabled]) => [m, { enabled }]),
    );
    return moduleOn(stored, id);
  }
  set = vi.fn((id: ModuleId, enabled: boolean) =>
    this.stored.update((s) => ({ ...s, [id]: enabled })),
  );
}

/**
 * A stand-in IngredientsService (#392 stage 2b): the ingredients set in
 * `list`, read at once, indexed as the service indexes them. With none,
 * Kitchen keys lines by `matchKey`, as before ingredients.
 */
export class FakeIngredients {
  readonly list = signal<IngredientRow[]>([]);
  readonly heard = signal(true);
  readonly reads = computed(() => this.list().map((value) => ({ id: value.id, value })));
  readonly all = computed(() =>
    [...this.list()].sort((a, b) => a.names[0].localeCompare(b.names[0])),
  );
  readonly unreadable = signal(0);
  readonly index = computed(() => namesIndex(this.all()));
  readonly itemKey = computed(() => itemKeyer(this.index()));
  readonly sections = computed(() => ingredientSections(this.index(), this.all()));
  readonly failed = signal<{ key: string; collection: string; failed: string }[]>([]);
  readonly waiting = signal(false);
  find = (id: string) => this.all().find((i) => i.id === id);
  named = (name: string) => {
    const id = this.index().byKey.get(matchKey(name));
    return id === undefined ? undefined : this.find(id);
  };
  private n = 0;
  add = vi.fn((name: string, extra: readonly string[] = []) => {
    if (this.named(name)) return { refused: `${name} is here already.` };
    const id = `i-${String(++this.n).padStart(22, '0')}`;
    this.list.update((l) => [...l, { id, names: [name, ...extra], held: false } as IngredientRow]);
    return { id };
  });
  update = vi.fn((id: string, change: IngredientChange): string | undefined => {
    this.list.update((l) =>
      l.map((i) => (i.id === id && change.names ? { ...i, names: [...change.names] } : i)),
    );
    return undefined;
  });
  retry = vi.fn((_key: string) => undefined);
  discard = vi.fn((_key: string) => undefined);
  readonly uid = signal<string | undefined>('u1');
  readonly movedAt = signal<number | undefined>(undefined);
  /** Whether the pantry has moved to stock (#392 stage 3): not, unless a spec says so. */
  readonly pantryMoved = signal<boolean | undefined>(false);
  /** Whether the list is computed (#392 stage 4a): not, unless a spec says so. */
  readonly listMovedAt = signal<number | undefined>(undefined);
  readonly listMoved = signal<boolean | undefined>(false);
  /** The plan's move (#392 stage 4b): not moved unless a spec says. */
  readonly planMoved = signal<boolean | undefined>(false);
  readonly onHand = computed(() => stockOnHand(this.all(), this.index()));
  readonly never = computed(() => neverBought(this.all(), this.index()));
  readonly idOf = signal<((name: string) => string) | undefined>(
    (name: string) =>
      `i-${matchKey(name)
        .replace(/[^a-z0-9]/g, '')
        .padEnd(22, '0')
        .slice(0, 22)}`,
  );
  readonly pinKey = signal<((text: string) => string) | undefined>(undefined);
  /** Stock writes, laid over the list as the records store would. */
  applyStock = vi.fn((writes: readonly StockWrite[]): string | undefined => {
    this.list.update((l) => {
      let next = [...l];
      for (const w of writes) {
        if (w.create && !next.some((i) => i.id === w.id)) {
          next.push({
            id: w.id,
            names: [...w.create.names],
            ...(w.create.section ? { section: w.create.section } : {}),
            held: false,
          } as IngredientRow);
        }
        next = next.map((i) => {
          if (i.id !== w.id) return i;
          const out = { ...i } as IngredientRow & Record<string, unknown>;
          if (w.stock) out.stock = w.stock;
          if (w.amount === null) delete out.amount;
          else if (w.amount !== undefined) out.amount = w.amount;
          if (w.section) out.section = w.section;
          return out;
        });
      }
      return next;
    });
    return undefined;
  });
  readonly losers = computed(() => {
    const out = new Map<string, string>();
    for (const ids of this.index().clashes.values()) {
      for (const id of ids.slice(1)) if (!out.has(id)) out.set(id, ids[0]);
    }
    return out;
  });
  merge = vi.fn((keep: string, gone: string): string | undefined => {
    const k = this.find(keep);
    const g = this.find(gone);
    if (!k || !g) return 'Those two are not here to merge.';
    this.list.update((l) =>
      l
        .filter((i) => i.id !== gone)
        .map((i) => (i.id === keep ? { ...i, names: [...new Set([...k.names, ...g.names])] } : i)),
    );
    return undefined;
  });
}

/**
 * A stand-in NoteKeyService: no note key on this device until `key` is
 * set (habit answers, #324 step 6).
 */
export class FakeNoteKeys {
  readonly key = signal<DataKey | undefined>(undefined);
  readonly unconfigured = signal(false);
}

/** A stand-in KeysService: no keys kept until set (#144). */
export class FakeKeys {
  readonly keys = signal<Record<string, { masked: string; broken: boolean }> | undefined>({});
  save = vi.fn(async (_provider: string, _key: string) => ({ masked: 'sk-ant-…0123' }));
  remove = vi.fn(async (_provider: string) => undefined);
}

/** A stand-in RunsService: starts nothing, watches nothing (#144 step 3). */
export class FakeRuns {
  start = vi.fn(async (_noteId: string) => ({ runId: 'r1' }));
  watch = vi.fn((_runId: string, _next: (run: unknown) => void) => () => undefined);
}

/** This device's notifications, as a habit's Nudge me sees them (step 4 of #324). */
export class FakePush {
  readonly state = signal<PushState>('on');
  readonly error = signal('');
  enable = vi.fn(async () => this.state.set('on'));
  disable = vi.fn(async () => this.state.set('off'));
  beforeSignOut = vi.fn(async () => undefined);
}

/**
 * Providers for the real RemindersService (and HabitsService) over
 * `db`, with the clock and time zone fixed. Auth is provided by each
 * spec.
 */
export function remindersTestProviders(db: FakeDb, now: () => number) {
  return [
    ...provideFakeDb(db),
    { provide: PushService, useValue: new FakePush() },
    { provide: ModulesService, useValue: new FakeModules() },
    { provide: KeysService, useValue: new FakeKeys() },
    { provide: NoteKeyService, useValue: new FakeNoteKeys() },
    { provide: RunsService, useValue: new FakeRuns() },
    { provide: FIREBASE, useValue: fakeFirebase(true) },
    { provide: READER_API, useValue: new FakeReaderApi() },
    { provide: ITEMS_API, useValue: new FakeItemsApi() },
    { provide: SETTINGS_API, useValue: new FakeSettingsApi() },
    { provide: NOW, useValue: now },
    { provide: TIME_ZONE, useValue: 'America/New_York' },
  ];
}

/** Matches a `FakeDb.serverTime()` inside `toEqual`, `toMatchObject` and `toHaveBeenCalledWith`. */
export const aServerTime = { asymmetricMatch: isServerTime, toString: () => 'aServerTime' };

/**
 * The feeds the server holds, heard by ReaderService's listener: a
 * `held` FakeDb answers it now, and once heard, each later call
 * replaces them, as `FakeReaderApi.push` did (#349, fifth change).
 */
export function serveFeeds(
  db: FakeDb,
  docs: { id: string; data: Record<string, unknown> }[],
  uid = 'u1',
): void {
  db.load(paths.feeds(uid), docs);
  db.serve(paths.feeds(uid));
}

/** A stand-in for ReaderService's callables (#159); its feeds are FakeDb's. */
export class FakeReaderApi implements ReaderApi {
  refresh = vi.fn(async () => ({ fetched: 2, added: 5, failed: 0, skipped: 0 }));
  applyRetention = vi.fn(async (_keepMonths: number | null) => ({ touched: 7 }));
  sweep = vi.fn(async () => ({ removed: 3 }));
  /**
   * Every entry new unless its link is in `known` (#176); its id one a
   * document can have (no slashes), as the server's are.
   */
  readonly knownLinks = new Set<string>();
  importFeedlySaves = vi.fn(async (entries: FeedlyEntry[]) => {
    const fresh = entries
      .filter((e) => !this.knownLinks.has(e.url))
      .map((e) => ({
        id: `i-${e.url.replace(/\W+/g, '-')}`,
        link: e.url,
        published: e.published ?? 0,
      }));
    return { added: fresh.length, known: entries.length - fresh.length, skipped: 0, fresh };
  });
  discoverFeeds = vi.fn(async (_url: string) => [
    { url: 'https://site.test/posts.xml', title: 'Posts' },
    { url: 'https://site.test/games.atom', title: 'Dice' },
  ]);
  searchArticles = vi.fn(async (_q: string, _limit: number): Promise<SearchOutcome> => ({
    items: [],
    truncated: false,
  }));
  indexArticles = vi.fn(async () => ({ indexed: 4 }));
}

/** A stand-in for the settings-doc seam (theme, modules, reader settings). */
export class FakeSettingsApi implements SettingsApi {
  private next: (
    data: Record<string, unknown> | undefined,
    fromCache: boolean,
    local: boolean,
  ) => void = () => undefined;
  readonly stop = vi.fn();
  listen = vi.fn(
    (
      _path: string,
      next: (data: Record<string, unknown> | undefined, fromCache: boolean, local: boolean) => void,
    ) => {
      this.next = next;
      return this.stop;
    },
  );
  set = vi.fn((_path: string, _data: Record<string, unknown>, _merge?: boolean) =>
    Promise.resolve(),
  );
  now = () => 'SERVER_TIME';

  push(data: Record<string, unknown> | undefined, fromCache = false, local = false): void {
    this.next(data, fromCache, local);
  }
}

/**
 * The articles the server holds, heard by ItemsService's listeners
 * (#349, sixth change): a `held` FakeDb answers every listener on the
 * items now, each by its own query (the shelves, each show's newest,
 * the queue), and once heard, each later call replaces them, as the
 * old fake's push did shelf by shelf. With `query`, only the listeners
 * with that query are answered.
 */
export function serveItems(
  db: FakeDb,
  docs: { id: string; data: Record<string, unknown> }[],
  at: { query?: Query; uid?: string } = {},
): void {
  const uid = at.uid ?? 'u1';
  db.load(paths.feedItems(uid), docs);
  db.serve(paths.feedItems(uid), { query: at.query });
}

/** A stand-in for ItemsService's callables (#162); its items are FakeDb's. */
export class FakeItemsApi implements ItemsApi {
  stampFeedItems = vi.fn(async () => ({ done: false, more: false }));
  fetchArticle = vi.fn(async (_itemId: string) => ({ state: 'done' }));
}

/** A stand-in for the player's audio element (#179): set fields, then `emit` its events. */
export class FakeAudio implements AudioLike {
  src = '';
  preload = '';
  currentTime = 0;
  duration = NaN;
  paused = true;
  ended = false;
  playbackRate = 1;
  defaultPlaybackRate = 1;
  private readonly listeners = new Map<string, (() => void)[]>();
  play = vi.fn(async () => {
    this.paused = false;
    this.ended = false;
    this.emit('play');
  });
  pause = vi.fn(() => {
    if (this.paused) return;
    this.paused = true;
    this.emit('pause');
  });
  load = vi.fn();
  removeAttribute = vi.fn((name: string) => {
    if (name === 'src') this.src = '';
  });
  addEventListener(type: string, listener: () => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  emit(type: string): void {
    for (const l of this.listeners.get(type) ?? []) l();
  }
  /** The metadata landing: its length known. */
  meta(duration: number): void {
    this.duration = duration;
    this.emit('loadedmetadata');
  }
  /** Playing on to a time. */
  tick(at: number): void {
    this.currentTime = at;
    this.emit('timeupdate');
  }
  /** Played out. */
  end(): void {
    this.currentTime = this.duration;
    this.paused = true;
    this.ended = true;
    this.emit('pause');
    this.emit('ended');
  }
}

/** A Cache Storage cache in memory (#180): bodies read in full on put, as the browser does. */
export class FakeEpisodeCache implements EpisodeCache {
  readonly stored = new Map<string, { body: Uint8Array; headers: Headers }>();
  keys = vi.fn(async () => [...this.stored.keys()].map((url) => ({ url })));
  match = vi.fn(async (url: string) => {
    const hit = this.stored.get(url);
    return hit ? new Response(hit.body.slice(), { headers: hit.headers }) : undefined;
  });
  put = vi.fn(async (url: string, res: Response) => {
    const body = new Uint8Array(await res.arrayBuffer());
    this.stored.set(url, { body, headers: new Headers(res.headers) });
  });
  delete = vi.fn(async (url: string) => this.stored.delete(url));
}

/**
 * The downloads' browser seam (#180): the memory cache, a fetch that
 * answers `bytes` of audio for any link (or `answer`'s response), and
 * the connection the browser reports.
 */
export class FakeDownloadsApi implements DownloadsApi {
  readonly cache = new FakeEpisodeCache();
  conn: ConnectionInfo | undefined = undefined;
  /** Bytes the fake fetch answers per link, by enclosure link; 1000 when unlisted. */
  sizes: Record<string, number> = {};
  /** Whether the answer states its length. */
  stateLength = true;
  open = vi.fn(async () => this.cache);
  fetch = vi.fn(async (url: string, _init: RequestInit) => {
    const link = decodeURIComponent(url.split('url=')[1] ?? '');
    const n = this.sizes[link] ?? 1000;
    return new Response(new Uint8Array(n), {
      headers: {
        'content-type': 'audio/mpeg',
        ...(this.stateLength ? { 'content-length': String(n) } : {}),
      },
    });
  });
  connection = () => this.conn;
}

/**
 * A stand-in for DownloadsService (#180): nothing downloaded until
 * `download` is called, which keeps it at once; plays the enclosure's
 * link otherwise, as the real one does.
 */
export class FakeDownloads {
  readonly records = signal<DownloadRecord[]>([]);
  readonly available = signal(true);
  readonly loaded = signal(true);
  readonly progress = signal<Record<string, DownloadProgress>>({});
  readonly list = computed(() => this.records());
  readonly total = computed(() => this.records().reduce((sum, r) => sum + r.bytes, 0));
  has = (id: string) => this.records().some((r) => r.id === id);
  record = (id: string) => this.records().find((r) => r.id === id);
  source = (item: ItemRecord) =>
    this.has(item.id)
      ? `/api/episode?url=${encodeURIComponent(item.enclosure?.url ?? '')}`
      : item.enclosure?.url;
  mayDownload = () => true;
  download = vi.fn(async (item: ItemRecord) => {
    this.records.update((l) => [
      ...l,
      {
        id: item.id,
        feedId: item.feedId,
        title: item.title,
        published: item.published,
        url: item.enclosure?.url ?? '',
        bytes: 1000,
        auto: false,
      },
    ]);
    return undefined as string | undefined;
  });
  remove = vi.fn(async (id: string) => this.records.update((l) => l.filter((r) => r.id !== id)));
  forgetIfGone = vi.fn(async (_id: string) => undefined);
  settled = async () => undefined;
}

/** A stand-in for ReaderService (#159): no feeds, images on. */
export class FakeReader {
  readonly feeds = signal<FeedRecord[]>([]);
  /** The Reader's feeds and the shows in Podcasts (#245), as the service splits them. */
  readonly readerFeeds = computed(() => this.feeds().filter((f) => f.kind !== 'podcast'));
  readonly podcastFeeds = computed(() => this.feeds().filter((f) => f.kind === 'podcast'));
  readonly podcastFolderNames = signal<string[]>([]);
  isPodcast = (id: string) => this.podcastFeeds().some((f) => f.id === id);
  setPodcast = vi.fn((id: string, podcast: boolean) =>
    this.feeds.update((l) =>
      l.map((f) => {
        if (f.id !== id) return f;
        const { kind: _, ...rest } = f;
        return podcast ? { ...rest, kind: 'podcast' as const } : rest;
      }),
    ),
  );
  removeFeed = vi.fn((id: string) => this.feeds.update((l) => l.filter((f) => f.id !== id)));
  setFolders = vi.fn((id: string, folders: string[]) =>
    this.feeds.update((l) => l.map((f) => (f.id === id ? { ...f, folders } : f))),
  );
  setAutoQueue = vi.fn((id: string, on: boolean) =>
    this.feeds.update((l) => l.map((f) => (f.id === id ? { ...f, autoQueue: on } : f))),
  );
  retry = vi.fn();
  setTitle = vi.fn((id: string, title: string) => {
    this.feeds.update((l) => l.map((f) => (f.id === id ? { ...f, title } : f)));
    return title;
  });
  followed = vi.fn((_url: string): FeedRecord | undefined => undefined);
  discover = vi.fn(async (_url: string): Promise<DiscoveredFeed[] | string> => [
    { url: 'https://site.test/new.xml', title: 'New' },
  ]);
  switchFeed = vi.fn((_oldId: string, _found: DiscoveredFeed): Switched | string => ({
    id: 'moved-to',
    title: 'New',
    known: false,
  }));
  readonly loaded = signal(true);
  readonly folders = computed(() => [] as { name: string; feeds: never[] }[]);
  readonly folderNames = computed(() => [] as string[]);
  readonly images = signal(true);
  readonly keepMonths = signal<number | undefined>(undefined);
  readonly readOnScroll = signal(false);
  readonly seenAt = signal<Record<string, number>>({});
  readonly settingsLoaded = signal(true);
  markSeen = vi.fn((folder: string, at: number) =>
    this.seenAt.update((s) => ({ ...s, [folder]: at })),
  );
  setImages = vi.fn((images: boolean) => this.images.set(images));
  setReadOnScroll = vi.fn((v: boolean) => this.readOnScroll.set(v));
  setKeepMonths = vi.fn(async (months: number | undefined) => {
    this.keepMonths.set(months);
    return 'Keeping everything; 0 articles will no longer expire.';
  });
  sweep = vi.fn(async () => 'Removed 0 old unread articles.');
  refresh = vi.fn(async () => 'Looked at 0 feeds: 0 new articles.');
  indexArticles = vi.fn(async () => 'Indexed 0 articles.');
  search = vi.fn(
    async (_text: string) => ({ items: [], truncated: false }) as SearchOutcome | string,
  );
}

/** A stand-in for ItemsService (#162): nothing unread. */
export class FakeItems {
  readonly loaded = signal(true);
  readonly items = signal<never[]>([]);
  readonly readerItems = signal<never[]>([]);
  readonly episodes = signal<ItemRecord[]>([]);
  readonly unreadCounts = signal<Record<string, number>>({ all: 0, saved: 0 });
  readonly newSince = signal<{ folder: string; count: number }[]>([]);
  /** Each new article once (`ItemsService.newSinceTotal`): set by a spec, as the folders' counts are. */
  readonly newSinceTotal = signal(0);
  markSeen = vi.fn((_folder: string) => undefined);
  inShelf = () => [];
  find = () => undefined;
  setRead = vi.fn();
  setSaved = vi.fn();
  setReadMany = vi.fn((ids: string[], _read: boolean) => ids.length);
  fileInGarden = vi.fn(() => 'clip1');
  readerMode = vi.fn(async () => undefined);
  open = vi.fn((_id: string) => undefined);
  age = () => 'just now';
  duration = (seconds: number) => `${Math.max(1, Math.round(seconds / 60))} min`;
  setPlayed = vi.fn();
  /** A show's older pages (#246), by feed id, and whether more may come. */
  readonly older = signal<Record<string, ItemRecord[]>>({});
  readonly more = signal<Record<string, boolean>>({});
  olderEpisodes = (feedId: string) => this.older()[feedId] ?? [];
  mayHaveOlder = (feedId: string) => this.more()[feedId] ?? false;
  loadOlder = vi.fn(async (_feedId: string): Promise<number | string> => 0);
  setPlayedMany = vi.fn((ids: string[]) => ids.length);
  /**
   * The listening queue (#249): the episodes set in `episodes` with a
   * `queue`, in order; the writes change `episodes` as the real one's
   * local marks do. Ordered and placed with schema's helpers, as the
   * real one is (#349, 2026-12-01), on `now`, which a spec may set.
   */
  now = () => Date.now();
  readonly queue = computed(() =>
    this.episodes()
      .filter((e): e is ItemRecord & { queue: number } => typeof e.queue === 'number')
      .sort(byQueue),
  );
  queued = (id: string) => this.queue().some((e) => e.id === id);
  private place(id: string, queue: number | undefined): void {
    this.episodes.update((l) => l.map((e) => (e.id === id ? { ...e, queue } : e)));
  }
  /** The real ones answer the words to show when the queue is full (review on #252). */
  addToQueue = vi.fn((id: string): string | undefined => {
    if (!this.queued(id)) this.place(id, orderAfter(this.queue().at(-1)?.queue, this.now()));
    return undefined;
  });
  playNext = vi.fn((id: string): string | undefined => {
    this.place(id, orderBefore(this.queue().find((e) => e.id !== id)?.queue, this.now()));
    return undefined;
  });
  removeFromQueue = vi.fn((id: string) => this.place(id, undefined));
  /**
   * Move to the Reader (#251): the show's queued episodes off the
   * queue, then `moved` (a spec points it at FakeReader's setPodcast);
   * how many left.
   */
  moveToReader = vi.fn((feedId: string) => {
    const ids = this.queue()
      .filter((e) => e.feedId === feedId)
      .map((e) => e.id);
    for (const id of ids) this.place(id, undefined);
    this.moved(feedId);
    return ids.length;
  });
  moved: (feedId: string) => void = () => undefined;
  moveInQueue = vi.fn((_id: string, order: readonly string[]) => {
    const by = new Map(this.queue().map((e) => [e.id, e.queue]));
    const values = order.map((x) => by.get(x)!).sort((a, b) => a - b);
    order.forEach((x, n) => this.place(x, values[n]));
  });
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
