// Spec-support helpers; never imported from production code.
import { computed, signal } from '@angular/core';
import type {
  ConnectionInfo,
  DownloadProgress,
  DownloadRecord,
  DownloadsApi,
  EpisodeCache,
} from '../reader/downloads.service';
import type { FeedlyEntry } from '../reader/feedly';
import type { ItemRecord, ItemsApi, Shelf, ShelfPart } from '../reader/items.service';
import type { AudioLike } from '../reader/player.service';
import type {
  DiscoveredFeed,
  FeedRecord,
  FeedWrite,
  ReaderApi,
  SearchOutcome,
  Switched,
} from '../reader/reader.service';
import type { ReadingApi } from '../reading/reading.service';

/** A stand-in Firestore seam for ReadingService; `push` is a snapshot. */
export class FakeReadingApi implements ReadingApi {
  private next: (docs: { id: string; data: Record<string, unknown> }[]) => void = () => undefined;
  listen = vi.fn(
    (
      _db: unknown,
      _path: string,
      next: (docs: { id: string; data: Record<string, unknown> }[]) => void,
    ) => {
      this.next = next;
      return vi.fn();
    },
  );
  set = vi.fn((_db: unknown, _path: string, _data: Record<string, unknown>, _merge: boolean) =>
    Promise.resolve(),
  );
  serverTime = () => 'SERVER_TIME';

  push(docs: { id: string; data: Record<string, unknown> }[]): void {
    this.next(docs);
  }
}

/** A stand-in Firestore seam for ReaderService (#159); `push` is a snapshot. */
export class FakeReaderApi implements ReaderApi {
  private next: (docs: { id: string; data: Record<string, unknown> }[]) => void = () => undefined;
  listen = vi.fn(
    (
      _db: unknown,
      _path: string,
      next: (docs: { id: string; data: Record<string, unknown> }[]) => void,
    ) => {
      this.next = next;
      return vi.fn();
    },
  );
  set = vi.fn((_db: unknown, _path: string, _data: Record<string, unknown>, _merge: boolean) =>
    Promise.resolve(),
  );
  remove = vi.fn((_db: unknown, _path: string) => Promise.resolve());
  batch = vi.fn((_db: unknown, _writes: FeedWrite[]) => Promise.resolve());
  serverTime = () => 'SERVER_TIME';
  clear = () => 'CLEAR';
  refresh = vi.fn(async () => ({ fetched: 2, added: 5, failed: 0, skipped: 0 }));
  applyRetention = vi.fn(async (_keepMonths: number | null) => ({ touched: 7 }));
  sweep = vi.fn(async () => ({ removed: 3 }));
  /** Every entry new unless its link is in `known` (#176). */
  readonly knownLinks = new Set<string>();
  importFeedlySaves = vi.fn(async (entries: FeedlyEntry[]) => {
    const fresh = entries
      .filter((e) => !this.knownLinks.has(e.url))
      .map((e) => ({ id: `i-${e.url}`, link: e.url, published: e.published ?? 0 }));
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

  push(docs: { id: string; data: Record<string, unknown> }[]): void {
    this.next(docs);
  }
}

/**
 * A stand-in Firestore seam for ItemsService (#162); `push` is one
 * shelf's snapshot, by its shelf, or `shelf:part` for a module's own
 * (#248).
 */
export class FakeItemsApi implements ItemsApi {
  private readonly nexts = new Map<
    string,
    (docs: { id: string; data: Record<string, unknown> }[], fromCache: boolean) => void
  >();
  /** The shelf listeners stopped, by key (#248). */
  readonly stopped: string[] = [];
  listen = vi.fn(
    (
      _db: unknown,
      _path: string,
      shelf: Shelf,
      next: (docs: { id: string; data: Record<string, unknown> }[], fromCache: boolean) => void,
      _error: (err: unknown) => void,
      part?: ShelfPart,
    ) => {
      const key = part ? `${shelf}:${part}` : shelf;
      this.nexts.set(key, next);
      return () => {
        this.nexts.delete(key);
        this.stopped.push(key);
      };
    },
  );
  /** The shelf listeners running now, by key (#248). */
  listening(): string[] {
    return [...this.nexts.keys()];
  }
  private stampNext?: (stamped: boolean, fromCache: boolean) => void;
  listenStamp = vi.fn(
    (_db: unknown, _path: string, next: (stamped: boolean, fromCache: boolean) => void) => {
      this.stampNext = next;
      return vi.fn();
    },
  );
  /** The server's note on the Reader (#248), as its listener hears it. */
  pushStamp(stamped: boolean, fromCache = false): void {
    this.stampNext?.(stamped, fromCache);
  }
  stampFeedItems = vi.fn(async () => ({ done: false, more: false }));
  set = vi.fn((_db: unknown, _path: string, _data: Record<string, unknown>, _merge?: boolean) =>
    Promise.resolve(),
  );
  setMany = vi.fn((_db: unknown, _writes: { path: string; data: Record<string, unknown> }[]) =>
    Promise.resolve(),
  );
  serverTime = () => 'SERVER_TIME';
  timestamp = (ms: number) => `TIME:${ms}`;
  clear = () => 'CLEAR';
  fetchArticle = vi.fn(async (_itemId: string) => ({ state: 'done' }));
  private readonly ones = new Map<string, (data: Record<string, unknown> | undefined) => void>();
  readonly stopOne = vi.fn();
  /** One show's episodes listener per feed (#245), and its stop. */
  private readonly feeds = new Map<
    string,
    (docs: { id: string; data: Record<string, unknown> }[]) => void
  >();
  readonly stopFeed = vi.fn();
  /** Show older episodes (#246): the page answered, by default none. */
  pageFeed = vi.fn(
    async (
      _db: unknown,
      _path: string,
      _feedId: string,
      _before: number,
      _count: number,
    ): Promise<{ id: string; data: Record<string, unknown> }[]> => [],
  );
  listenFeed = vi.fn(
    (
      _db: unknown,
      _path: string,
      feedId: string,
      next: (docs: { id: string; data: Record<string, unknown> }[]) => void,
    ) => {
      this.feeds.set(feedId, next);
      return () => {
        this.feeds.delete(feedId);
        this.stopFeed(feedId);
      };
    },
  );

  /** The listening queue's listener (#249), once started. */
  private queueNext?: (docs: { id: string; data: Record<string, unknown> }[]) => void;
  listenQueue = vi.fn(
    (
      _db: unknown,
      _path: string,
      next: (docs: { id: string; data: Record<string, unknown> }[]) => void,
    ) => {
      this.queueNext = next;
      return vi.fn();
    },
  );

  /** The queued items, for the `listenQueue` listener (#249). */
  pushQueue(docs: { id: string; data: Record<string, unknown> }[]): void {
    this.queueNext?.(docs);
  }

  /** A show's newest episodes, for its `listenFeed` listener (#245). */
  pushFeed(feedId: string, docs: { id: string; data: Record<string, unknown> }[]): void {
    this.feeds.get(feedId)?.(docs);
  }
  listenOne = vi.fn(
    (_db: unknown, path: string, next: (data: Record<string, unknown> | undefined) => void) => {
      this.ones.set(path, next);
      return this.stopOne;
    },
  );

  push(
    shelf: Shelf | `${Shelf}:${ShelfPart}`,
    docs: { id: string; data: Record<string, unknown> }[],
    fromCache = false,
  ): void {
    this.nexts.get(shelf)?.(docs, fromCache);
  }

  /** One article's document, for a listener `listenOne` started (#175). */
  pushOne(path: string, data: Record<string, unknown> | undefined): void {
    this.ones.get(path)?.(data);
  }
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
   * local marks do.
   */
  readonly queue = computed(() =>
    this.episodes()
      .filter((e): e is ItemRecord & { queue: number } => typeof e.queue === 'number')
      .sort((a, b) => a.queue - b.queue || (a.id < b.id ? -1 : 1)),
  );
  queued = (id: string) => this.queue().some((e) => e.id === id);
  private place(id: string, queue: number | undefined): void {
    this.episodes.update((l) => l.map((e) => (e.id === id ? { ...e, queue } : e)));
  }
  /** The real ones answer the words to show when the queue is full (review on #252). */
  addToQueue = vi.fn((id: string): string | undefined => {
    if (!this.queued(id)) this.place(id, (this.queue().at(-1)?.queue ?? 0) + 1000);
    return undefined;
  });
  playNext = vi.fn((id: string): string | undefined => {
    this.place(id, (this.queue().find((e) => e.id !== id)?.queue ?? 0) - 1000);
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
