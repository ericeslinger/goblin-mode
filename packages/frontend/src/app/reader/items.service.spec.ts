import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import type { User } from 'firebase/auth';
import { AuthService } from '../auth.service';
import { FIREBASE } from '../firebase';
import { ModulesService } from '../modules/modules.service';
import { NotesService } from '../notes/notes.service';
import { NOW, SESSION_STORAGE, STORAGE } from '../platform/platform';
import { ReadingService } from '../reading/reading.service';
import {
  FakeItemsApi,
  FakeModules,
  FakeNotes,
  FakeReaderApi,
  FakeSettingsApi,
  fakeFirebase,
  aServerTime,
  serveFeeds,
  serveItems,
} from '../testing/fakes';
import { DELETED, FakeDb, fakeStamp, provideFakeDb } from '../testing/fake-db';
import type { DocData, Query } from '../data/db';
import { SETTINGS_API } from '../theme/theme-sync.service';
import { QUEUE_MAX } from '@mossgoblin/schema';
import {
  ALL,
  ITEMS_API,
  ItemsService,
  QUEUE_FULL,
  QUEUE_QUERY,
  SAVED,
  SPLIT_KEY,
  type Shelf,
  type ShelfPart,
  VISITED_KEY,
  feedQuery,
  pageQuery,
  shelfQuery,
} from './items.service';
import { READER_API } from './reader.service';

const NOW_MS = Date.parse('2026-11-07T12:00:00Z');
const H = 3_600_000;
const stamp = (ms: number) => ({ toMillis: () => ms });

const item = (
  id: string,
  feedId: string,
  hoursAgo: number,
  more: Record<string, unknown> = {},
) => ({
  id,
  data: {
    feedId,
    title: `Article ${id}`,
    link: `https://x.test/${id}`,
    published: stamp(NOW_MS - hoursAgo * H),
    summary: 'First words',
    content: 'First words and more',
    read: false,
    saved: false,
    ...more,
  },
});

function memoryStorage(): Storage {
  const m = new Map<string, string>();
  return {
    get length() {
      return m.size;
    },
    clear: () => m.clear(),
    getItem: (k) => m.get(k) ?? null,
    key: (i) => [...m.keys()][i] ?? null,
    removeItem: (k) => void m.delete(k),
    setItem: (k, v) => void m.set(k, String(v)),
  };
}

const ITEMS = 'users/u1/feedItems';
const SHELF_KEYS = [
  'unread',
  'read',
  'saved',
  ...(['unread', 'read', 'saved'] as const).flatMap((s) =>
    (['reader', 'podcasts'] as const).map((p) => `${s}:${p}` as const),
  ),
] as const;
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * What a listener on the items is, by its query: a shelf's key
 * (`unread`, `unread:reader`), `feed:<id>` for a show's newest, or
 * `queue`.
 */
function nameOf(query: Query | undefined): string {
  const shelf = SHELF_KEYS.find((k) => {
    const [s, p] = k.split(':') as [Shelf, ShelfPart | undefined];
    return same(shelfQuery(s, p), query);
  });
  if (shelf) return shelf;
  if (same(QUEUE_QUERY, query)) return 'queue';
  const feedId = query?.where?.[0]?.[2];
  return typeof feedId === 'string' && same(feedQuery(feedId), query) ? `feed:${feedId}` : '?';
}

function setup(session: Storage | null = memoryStorage(), local: Storage | null = memoryStorage()) {
  const api = new FakeItemsApi();
  // Held: the feeds and the items are heard when a spec serves them.
  const db = new FakeDb({ held: true, now: () => NOW_MS });
  const feeds = (docs: DocData[]) => serveFeeds(db, docs);
  const modules = new FakeModules();
  modules.set('reader', true);
  const notes = new FakeNotes();
  const reading = { save: vi.fn((_url: string) => 'att1') };
  const user = signal<User | null | undefined>({ uid: 'u1' } as User);
  const settings = new FakeSettingsApi();
  TestBed.configureTestingModule({
    providers: [
      { provide: FIREBASE, useValue: fakeFirebase(true) },
      { provide: ITEMS_API, useValue: api },
      { provide: NotesService, useValue: notes },
      { provide: ReadingService, useValue: reading },
      ...provideFakeDb(db),
      { provide: READER_API, useValue: new FakeReaderApi() },
      { provide: SETTINGS_API, useValue: settings },
      { provide: ModulesService, useValue: modules },
      { provide: AuthService, useValue: { user } },
      { provide: NOW, useValue: () => NOW_MS },
      { provide: SESSION_STORAGE, useValue: session },
      { provide: STORAGE, useValue: local },
    ],
  });
  const items = TestBed.inject(ItemsService);
  TestBed.tick();
  feeds([
    { id: 'f1', data: { url: 'https://a.test/f', title: 'Design blog', folders: ['Design'] } },
    { id: 'f2', data: { url: 'https://b.test/f', title: 'Dice', folders: ['Games', 'Design'] } },
    { id: 'f3', data: { url: 'https://c.test/f', title: 'Loose', folders: [] } },
  ]);
  /** The listeners on the items started, in order, by name (`nameOf`). */
  const started = (which: (n: string) => boolean = () => true) =>
    db
      .listeners(ITEMS)
      .map((l) => nameOf(l.query))
      .filter(which);
  const isShelf = (n: string) => (SHELF_KEYS as readonly string[]).includes(n);
  /** The shelves listened to now, in the order they started. */
  const listening = () =>
    db
      .listeners(ITEMS)
      .filter((l) => !l.stopped)
      .map((l) => nameOf(l.query))
      .filter(isShelf);
  /** The shelves no longer listened to, in the order they started. */
  const stopped = () =>
    db
      .listeners(ITEMS)
      .filter((l) => l.stopped)
      .map((l) => nameOf(l.query))
      .filter(isShelf);
  /** The items the server holds, heard by every listener on them, or by one query's alone. */
  const serve = (docs: DocData[], query?: Query) => serveItems(db, docs, { query });
  /** One listener's answer as given, the store aside: a late or a cached answer. */
  const answer = (name: string, docs: DocData[], fromCache = false) => {
    const [s, p] = name.split(':') as [Shelf, ShelfPart | undefined];
    db.emit(ITEMS, docs, { query: shelfQuery(s, p), fromCache });
  };
  /** The server's note on the Reader (#248): stamped or not, from the server or the cache. */
  const note = (stamped: boolean, fromCache = false) => {
    const path = 'users/u1/settings/readerServer';
    const data = stamped ? { podcastStampedAt: fakeStamp(NOW_MS) } : undefined;
    if (fromCache) return db.emit(path, data, { fromCache: true });
    db.put(path, data);
    db.serve(path);
  };
  return {
    items,
    api,
    db,
    feeds,
    user,
    modules,
    notes,
    reading,
    settings,
    local,
    started,
    isShelf,
    listening,
    stopped,
    serve,
    answer,
    note,
  };
}

/** Read, `hoursAgo`: as the read shelf's query wants it, with when (#349, sixth change). */
const read = (hoursAgo: number) => ({ read: true, readAt: stamp(NOW_MS - hoursAgo * H) });

describe('ItemsService (#162)', () => {
  it('listens to three shelves and counts the unread per folder, feeds in two folders in both', () => {
    const { items, db, started, isShelf, serve } = setup();
    expect(started(isShelf)).toEqual(['unread', 'read', 'saved']);
    // Each with its limit and estimated times; only a module's own hears metadata (#248).
    expect(db.listeners(ITEMS).map((l) => l.opts)).toContainEqual({
      metadata: false,
      estimate: true,
    });
    expect(items.loaded()).toBe(false);
    serve([
      item('a', 'f1', 1),
      item('b', 'f2', 2),
      item('c', 'f3', 3),
      item('r', 'f2', 5, read(5)),
      item('s', 'f1', 30, { saved: true, ...read(30) }),
    ]);
    expect(items.loaded()).toBe(true);
    expect(items.unreadCounts()).toEqual({
      [ALL]: 3,
      [SAVED]: 0,
      Design: 2,
      Games: 1,
      Uncategorized: 1,
    });
    expect(items.items().map((i) => i.id)).toEqual(['a', 'b', 'c', 'r', 's']);
  });

  it('opens an article no shelf holds, one a search found, without counting it (#175)', () => {
    const { items, db, serve } = setup();
    // Only the unread shelf answers here: one read long ago is on none.
    serve([item('a', 'f1', 1)], shelfQuery('unread'));
    items.open('a');
    expect(db.listeners(`${ITEMS}/a`)).toEqual([]);
    expect(items.find('old')).toBeUndefined();
    items.open('old');
    items.open('old');
    expect(db.listeners(`${ITEMS}/old`)).toHaveLength(1);
    expect(db.listeners(`${ITEMS}/old`)[0].opts).toEqual({ estimate: true });
    db.put(`${ITEMS}/old`, item('old', 'f1', 9000, read(9000)).data);
    db.serve(`${ITEMS}/old`);
    expect(items.find('old')?.title).toBe('Article old');
    expect(items.unreadCounts()[ALL]).toBe(1);
    expect(items.inShelf({ kind: 'folder', name: ALL }, true).map((i) => i.id)).toEqual(['a']);
    // A mark shows at once; the document's echo takes over.
    items.setRead('old', false);
    expect(items.find('old')?.read).toBe(false);
    expect(db.server.get(`${ITEMS}/old`)?.['read']).toBe(false);
    db.put(`${ITEMS}/old`, undefined);
    expect(items.find('old')).toBeUndefined();
  });

  it('shows a shelf: a folder, All, Saved, one feed, read ones only when asked', () => {
    const { items, serve } = setup();
    serve([
      item('a', 'f1', 1),
      item('b', 'f2', 2),
      item('c', 'f3', 3),
      item('r', 'f2', 5, read(5)),
      item('s', 'f1', 30, { saved: true, ...read(30) }),
    ]);
    const ids = (list: { id: string }[]) => list.map((i) => i.id);
    expect(ids(items.inShelf({ kind: 'folder', name: 'Design' }, false))).toEqual(['a', 'b']);
    expect(ids(items.inShelf({ kind: 'folder', name: 'Design' }, true))).toEqual([
      'a',
      'b',
      'r',
      's',
    ]);
    expect(ids(items.inShelf({ kind: 'folder', name: 'Uncategorized' }, false))).toEqual(['c']);
    expect(ids(items.inShelf({ kind: 'folder', name: ALL }, false))).toEqual(['a', 'b', 'c']);
    expect(ids(items.inShelf({ kind: 'folder', name: SAVED }, false))).toEqual(['s']);
    expect(ids(items.inShelf({ kind: 'feed', id: 'f2' }, true))).toEqual(['b', 'r']);
    expect(items.find('r')?.read).toBe(true);
  });

  it('keeps a show in Podcasts out of every shelf, count and line of the Reader’s (#245)', () => {
    const { items, feeds, serve } = setup();
    feeds([
      { id: 'f1', data: { url: 'https://a.test/f', title: 'Design blog', folders: ['Design'] } },
      {
        id: 'p1',
        data: {
          url: 'https://pod.test/f',
          title: 'Kiln hour',
          folders: ['Design'],
          kind: 'podcast',
        },
      },
      { id: 'p2', data: { url: 'https://odd.test/f', title: 'Odd', folders: [], kind: 'video' } },
    ]);
    TestBed.tick();
    const audio = { url: 'https://pod.test/1.mp3', type: 'audio/mpeg', bytes: 10, seconds: 2530 };
    serve([
      item('a', 'f1', 1),
      item('e2', 'p1', 2, { enclosure: audio, image: 'https://pod.test/1.jpg', episode: 2 }),
      item('e1', 'p1', 50, { enclosure: { url: 'javascript:x', type: 'audio/mpeg' } }),
      item('o', 'p2', 3),
      item('e0', 'p1', 90, { ...read(90), saved: true }),
    ]);
    const ids = (list: { id: string }[]) => list.map((i) => i.id);
    // No shelf of the Reader's holds an episode, Saved and a show's own shelf included.
    expect(ids(items.inShelf({ kind: 'folder', name: ALL }, true))).toEqual(['a', 'o']);
    expect(ids(items.inShelf({ kind: 'folder', name: 'Design' }, true))).toEqual(['a']);
    expect(ids(items.inShelf({ kind: 'folder', name: SAVED }, true))).toEqual([]);
    expect(ids(items.inShelf({ kind: 'feed', id: 'p1' }, true))).toEqual([]);
    expect(items.unreadCounts()).toEqual({ [ALL]: 2, [SAVED]: 0, Design: 1, Uncategorized: 1 });
    expect(items.newSince()).toEqual([
      { folder: 'Design', count: 1 },
      { folder: 'Uncategorized', count: 1 },
    ]);
    // Podcasts has them, newest first, read or not.
    expect(ids(items.episodes())).toEqual(['e2', 'e1', 'e0']);
    expect(items.find('e2')).toMatchObject({
      enclosure: audio,
      image: 'https://pod.test/1.jpg',
      episode: 2,
    });
    // What is no web link is no audio; an article has none.
    expect(items.find('e1')).not.toHaveProperty('enclosure');
    expect(items.find('a')).not.toHaveProperty('enclosure');
  });

  it('listens to each show’s newest episodes, read or not, as shows come and go (#245)', () => {
    const { items, db, feeds, started, stopped, serve } = setup();
    const pod = (id: string) => ({
      id,
      data: { url: `https://${id}.test/f`, title: id, folders: [], kind: 'podcast' },
    });
    const shows = () => started((n) => n.startsWith('feed:'));
    const showsStopped = () =>
      db
        .listeners(ITEMS)
        .filter((l) => l.stopped)
        .map((l) => nameOf(l.query))
        .filter((n) => n.startsWith('feed:'));
    feeds([pod('p1'), pod('p2')]);
    TestBed.tick();
    expect(shows()).toEqual(['feed:p1', 'feed:p2']);
    expect(db.listeners(ITEMS).find((l) => nameOf(l.query) === 'feed:p1')?.opts).toEqual({
      estimate: true,
    });
    // An episode whose notes were read long ago, past the two hundred read at hand.
    serve([item('old', 'p1', 900, read(900))], feedQuery('p1'));
    expect(items.episodes().map((e) => e.id)).toEqual(['old']);
    // The same list again starts nothing; a show moved to the Reader is let go.
    feeds([pod('p1'), pod('p2')]);
    TestBed.tick();
    expect(shows()).toHaveLength(2);
    feeds([pod('p1'), { id: 'p2', data: { url: 'https://p2.test/f', title: 'p2', folders: [] } }]);
    TestBed.tick();
    expect(showsStopped()).toEqual(['feed:p2']);
    expect(shows()).toHaveLength(2);
    // Signed out: every one stops, and nothing is kept.
    TestBed.inject(AuthService).user.set(null);
    TestBed.tick();
    expect(showsStopped()).toEqual(['feed:p1', 'feed:p2']);
    expect(stopped()).toEqual(['unread', 'read', 'saved']);
    expect(items.episodes()).toEqual([]);
  });

  it('marks an episode heard, or new again, and leaves its notes read as they are (#245)', () => {
    const { items, db, feeds, serve } = setup();
    feeds([
      { id: 'p1', data: { url: 'https://p.test/f', title: 'Pod', folders: [], kind: 'podcast' } },
    ]);
    TestBed.tick();
    serve([item('e1', 'p1', 1, { ...read(1), position: 300 })], feedQuery('p1'));
    items.setPlayed('e1', true);
    expect(items.find('e1')).toMatchObject({ played: true, read: true });
    expect(db.set).toHaveBeenLastCalledWith(
      'users/u1/feedItems/e1',
      { played: true, updatedAt: aServerTime },
      { merge: true },
    );
    items.setPlayed('e1', false);
    // The echo, heard as it is written, carries played false, which the
    // item shows as no played mark at all.
    expect(items.find('e1')?.played).toBeFalsy();
    expect(db.server.get('users/u1/feedItems/e1')).toMatchObject({ played: false });
    expect(items.find('e1')?.position).toBeUndefined();
    expect(db.set).toHaveBeenLastCalledWith(
      'users/u1/feedItems/e1',
      { played: false, position: DELETED, updatedAt: aServerTime },
      { merge: true },
    );
  });

  it('loads a show’s older episodes on demand, a page at a time, and marks many heard (#246)', async () => {
    const { items, db, feeds, serve } = setup();
    feeds([
      { id: 'p1', data: { url: 'https://p.test/f', title: 'Pod', folders: [], kind: 'podcast' } },
    ]);
    TestBed.tick();
    // Only the show's listener answers here: no shelf holds its episodes.
    const show = feedQuery('p1');
    // Fewer than a hundred: nothing older to look for.
    serve([item('e1', 'p1', 1)], show);
    expect(items.mayHaveOlder('p1')).toBe(false);
    // A full hundred: there may be more, the next page asked for before the oldest.
    const hundred = Array.from({ length: 100 }, (_, n) => item(`e${n}`, 'p1', n + 1));
    serve([...hundred, item('old1', 'p1', 200), item('old2', 'p1', 300)], show);
    expect(items.mayHaveOlder('p1')).toBe(true);
    // The page starts at the oldest at hand, so it comes back too and
    // is dropped: episodes sharing its instant are not cut (#250).
    expect(await items.loadOlder('p1')).toBe(2);
    expect(db.getDocs).toHaveBeenCalledWith(
      'users/u1/feedItems',
      pageQuery('p1', fakeStamp(NOW_MS - 100 * H), 101),
      { estimate: true },
    );
    expect(items.olderEpisodes('p1').map((e) => e.id)).toEqual(['old1', 'old2']);
    // A short page: that was the last; the older ones open like any other.
    expect(items.mayHaveOlder('p1')).toBe(false);
    expect(items.find('old2')?.title).toBe('Article old2');
    // Not in the listened episodes, so the counts stay the newest hundred's.
    expect(items.episodes()).toHaveLength(100);
    // Mark all as heard: one batch, shown at once, older ones included.
    expect(items.setPlayedMany(['e0', 'old1'])).toBe(2);
    expect(items.find('old1')?.played).toBe(true);
    expect(db.commit).toHaveBeenLastCalledWith([
      {
        path: 'users/u1/feedItems/e0',
        data: { played: true, updatedAt: aServerTime },
        merge: true,
      },
      {
        path: 'users/u1/feedItems/old1',
        data: { played: true, updatedAt: aServerTime },
        merge: true,
      },
    ]);
    // Offline with nothing cached: said, and nothing lost.
    db.getDocs.mockRejectedValueOnce(new Error('unavailable'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await items.loadOlder('p1')).toMatch(/Could not load older episodes/);
    // The show moved to the Reader: its older pages go.
    feeds([{ id: 'p1', data: { url: 'https://p.test/f', title: 'Pod', folders: [] } }]);
    TestBed.tick();
    expect(items.olderEpisodes('p1')).toEqual([]);
  });

  it('keeps where an episode was left, lists the ones part-way, and marks one heard (#179)', () => {
    const { items, db, serve } = setup();
    const audio = { url: 'https://pod.test/1.mp3', type: 'audio/mpeg', seconds: 2530 };
    serve([
      item('a', 'f1', 1),
      item('e1', 'f3', 2, { enclosure: audio, position: 754.5, playedAt: stamp(NOW_MS - H) }),
      item('e2', 'f3', 3, { enclosure: audio, position: 60, playedAt: stamp(NOW_MS) }),
      item('e3', 'f3', 4, { enclosure: audio, position: 0 }),
      item('e4', 'f3', 5, { enclosure: audio, position: '12:34' }),
      item('e5', 'f3', 6, {
        enclosure: audio,
        position: 2530,
        played: true,
        ...read(6),
        playedAt: stamp(NOW_MS),
      }),
    ]);
    expect(items.find('e1')).toMatchObject({ position: 754.5, playedAt: NOW_MS - H });
    expect(items.find('e4')).not.toHaveProperty('position');
    expect(items.find('e5')?.played).toBe(true);
    // Part-way and not heard to the end, the latest played first.
    expect(items.listening().map((i) => i.id)).toEqual(['e2', 'e1']);

    // When is the device's clock at the write, and returned (Eric, 2026-11-07).
    expect(items.setProgress('e1', { position: 800 })).toBe(NOW_MS);
    expect(db.set.mock.lastCall).toEqual([
      'users/u1/feedItems/e1',
      { position: 800, playedAt: fakeStamp(NOW_MS), played: false, updatedAt: aServerTime },
      { merge: true },
    ]);
    // Heard to the end: the marks in a merge without playedAt, so a
    // refused place (#190) never loses them, then the place.
    const before = db.set.mock.calls.length;
    items.setProgress('e2', { position: 2530, played: true });
    expect(db.set.mock.calls.slice(before).map((c) => c.slice(0, 2))).toEqual([
      [
        'users/u1/feedItems/e2',
        { played: true, read: true, readAt: aServerTime, updatedAt: aServerTime },
      ],
      [
        'users/u1/feedItems/e2',
        { position: 2530, playedAt: fakeStamp(NOW_MS), updatedAt: aServerTime },
      ],
    ]);
    expect(items.find('e2')?.read).toBe(true);
    expect(items.clock(754.5)).toBe('12:34');
    expect(items.clock(3725)).toBe('1:02:05');
    expect(items.clock(NaN)).toBe('0:00');
  });

  it('says how long an episode is (#178)', () => {
    const { items } = setup();
    expect(items.duration(2530)).toBe('42 min');
    expect(items.duration(3900)).toBe('1 h 05 min');
    expect(items.duration(7200)).toBe('2 h');
    expect(items.duration(10)).toBe('1 min');
    expect(items.duration(0)).toBe('1 min');
  });

  it('marks read and saved at once, and the echo takes over from the local mark', () => {
    const { items, db, serve } = setup();
    serve([item('a', 'f1', 1), item('b', 'f2', 2)]);
    items.setRead('a', true);
    expect(items.find('a')?.read).toBe(true);
    expect(items.unreadCounts()[ALL]).toBe(1);
    expect(db.set.mock.lastCall).toEqual([
      'users/u1/feedItems/a',
      { read: true, readAt: aServerTime, updatedAt: aServerTime },
      { merge: true },
    ]);
    items.setRead('a', false);
    expect(db.set.mock.lastCall![1]).toEqual({
      read: false,
      readAt: DELETED,
      updatedAt: aServerTime,
    });
    items.setSaved('b', true);
    expect(items.find('b')?.saved).toBe(true);
    expect(db.set.mock.lastCall![1]).toEqual({
      saved: true,
      attachmentId: 'att1',
      expireAt: DELETED,
      updatedAt: aServerTime,
    });
    // The listener's echo carries the mark, as the write is made; the local copy goes.
    expect(db.server.get('users/u1/feedItems/b')).toMatchObject({ saved: true });
    expect(items.find('b')?.saved).toBe(true);
  });

  /**
   * The writes held in flight, as the server's word on them is: each
   * `set` returns a promise settled by `settle` (all, in order), so a
   * spec can say when the server has answered (2026-11-22). A held
   * write reaches no listener: FakeDb echoes a write as it is made, so
   * the late echoes these specs are about are staged with `answer`
   * (#349, sixth change).
   */
  function holdWrites(db: FakeDb) {
    const held: { resolve: () => void; reject: (e: unknown) => void }[] = [];
    db.set.mockImplementation(
      () => new Promise<void>((resolve, reject) => void held.push({ resolve, reject })),
    );
    return {
      settle: async (refuse = false) => {
        for (const h of held.splice(0)) {
          if (refuse) h.reject(new Error('permission-denied'));
          else h.resolve();
        }
        await Promise.resolve();
        await Promise.resolve();
      },
    };
  }

  it('keeps Keep unread then Mark read as pressed, though an echo of the first comes late (2026-11-22)', () => {
    const { items, db, serve, answer } = setup();
    serve([item('a', 'f1', 1, read(1))]);
    holdWrites(db);
    // Keep unread, then Mark read at once.
    items.setRead('a', false);
    items.setRead('a', true);
    expect(items.find('a')?.read).toBe(true);
    // The first press's echo arrives after the second: the read shelf
    // without it, the unread shelf with it unread.
    answer('read', []);
    answer('unread', [item('a', 'f1', 1)]);
    expect(items.find('a')?.read).toBe(true);
    // And from the shelf that holds it (saved too), its copy unread.
    answer('saved', [item('a', 'f1', 1, { saved: true })]);
    expect(items.find('a')?.read).toBe(true);
    // The second press's echo agrees: the server's copy takes over.
    answer('unread', []);
    answer('read', [item('a', 'f1', 1, read(1))]);
    answer('saved', [item('a', 'f1', 1, { ...read(1), saved: true })]);
    expect(items.find('a')?.read).toBe(true);
  });

  it('keeps Unsave then Save as pressed, though an echo of the first comes late (2026-11-22)', () => {
    const { items, db, serve, answer } = setup();
    serve([item('b', 'f2', 2, { saved: true, attachmentId: 'att0' })]);
    holdWrites(db);
    items.setSaved('b', false);
    items.setSaved('b', true);
    expect(items.find('b')?.saved).toBe(true);
    // The unsave's echo, late: gone from Saved, on the unread shelf unsaved.
    answer('saved', []);
    answer('unread', [item('b', 'f2', 2, { attachmentId: 'att0' })]);
    expect(items.find('b')?.saved).toBe(true);
    answer('unread', [item('b', 'f2', 2, { saved: true, attachmentId: 'att0' })]);
    expect(items.find('b')?.saved).toBe(true);
  });

  it('lets the server’s word win once the writes are answered, or at once when refused (2026-11-22)', async () => {
    const { items, db, serve, answer } = setup();
    serve([item('a', 'f1', 1), item('b', 'f2', 2)]);
    const writes = holdWrites(db);
    items.setRead('a', true);
    items.setSaved('b', true);
    // Still in flight: a copy that disagrees leaves the marks.
    answer('unread', [item('a', 'f1', 1), item('b', 'f2', 2)]);
    expect(items.find('a')?.read).toBe(true);
    expect(items.find('b')?.saved).toBe(true);
    // Answered; another device then put it back: the next copy wins.
    // Its writes change each item on the server (`updatedAt`), so it is
    // a new snapshot, as the SDK raises one; `db.set` is held here, so
    // the fake never saw this device's writes (review of #384: the fake
    // no longer repeats a snapshot whose data is unchanged).
    await writes.settle();
    expect(items.find('a')?.read).toBe(true);
    const back = { updatedAt: stamp(NOW_MS + 1) };
    answer('unread', [item('a', 'f1', 1, back), item('b', 'f2', 2, back)]);
    expect(items.find('a')?.read).toBe(false);
    expect(items.find('b')?.saved).toBe(false);
    // A refused write: its mark goes at once, the shelf's copy shows.
    items.setRead('a', true);
    expect(items.find('a')?.read).toBe(true);
    await writes.settle(true);
    expect(items.find('a')?.read).toBe(false);
  });

  it('saving puts the link in the reading queue once; unsaving leaves it', () => {
    const { items, db, reading, serve } = setup();
    serve([item('a', 'f1', 1), item('b', 'f2', 2, { attachmentId: 'old' })]);
    items.setSaved('a', true);
    expect(reading.save).toHaveBeenCalledWith('https://x.test/a');
    expect(items.find('a')?.attachmentId).toBe('att1');
    items.setSaved('a', false);
    expect(db.set.mock.lastCall![1]).toEqual({ saved: false, updatedAt: aServerTime });
    items.setSaved('b', true);
    expect(reading.save).toHaveBeenCalledTimes(1);
  });

  it('files an article in the garden as a clipping, once, and asks for reader mode', async () => {
    const { items, api, db, notes, serve } = setup();
    serve([item('a', 'f1', 1, { author: 'Ann', content: 'Words *here*' })]);
    const noteId = items.fileInGarden('a');
    expect(noteId).toBe('clip1');
    expect(notes.clip).toHaveBeenCalledWith(
      '_From [Design blog](https://x.test/a), by Ann, 2026-11-07._\n\nWords *here*',
      'Article a',
      { url: 'https://x.test/a', feedItemId: 'a' },
    );
    expect(db.set.mock.lastCall).toEqual([
      'users/u1/feedItems/a',
      { noteId: 'clip1', expireAt: DELETED, updatedAt: aServerTime },
      { merge: true },
    ]);
    expect(items.fileInGarden('a')).toBe('clip1');
    expect(notes.clip).toHaveBeenCalledTimes(1);
    expect(await items.readerMode('a')).toBeUndefined();
    expect(api.fetchArticle).toHaveBeenCalledWith('a');
    api.fetchArticle.mockRejectedValueOnce(
      new Error('Could not fetch the page: the page is not HTML'),
    );
    expect(await items.readerMode('a')).toBe('Could not fetch the page: the page is not HTML');
    api.fetchArticle.mockRejectedValueOnce(new Error('internal'));
    expect(await items.readerMode('a')).toBe('Could not fetch the page. Are you online?');
  });

  it('marks several read or unread in one batch, at once (#172)', () => {
    const { items, db, serve } = setup();
    serve([item('a', 'f1', 1), item('b', 'f2', 2), item('c', 'f3', 3)]);
    expect(items.setReadMany(['a', 'b'], true)).toBe(2);
    expect(items.unreadCounts()[ALL]).toBe(1);
    expect(items.find('a')?.read).toBe(true);
    expect(db.commit).toHaveBeenCalledTimes(1);
    expect(db.commit.mock.lastCall![0]).toEqual([
      {
        path: 'users/u1/feedItems/a',
        data: { read: true, readAt: aServerTime, updatedAt: aServerTime },
        merge: true,
      },
      {
        path: 'users/u1/feedItems/b',
        data: { read: true, readAt: aServerTime, updatedAt: aServerTime },
        merge: true,
      },
    ]);
    expect(items.setReadMany(['a', 'b'], false)).toBe(2);
    expect(items.unreadCounts()[ALL]).toBe(3);
    expect(db.commit.mock.lastCall![0][0]).toEqual({
      path: 'users/u1/feedItems/a',
      data: { read: false, readAt: DELETED, updatedAt: aServerTime },
      merge: true,
    });
    expect(items.setReadMany([], true)).toBe(0);
    expect(db.commit).toHaveBeenCalledTimes(2);
  });

  it('writes a batch of more than four hundred as batches of four hundred, one after another', async () => {
    const { items, db, serve } = setup();
    const many = Array.from({ length: 850 }, (_, n) => item(`i${n}`, 'f1', n + 1));
    serve(many);
    db.offline();
    expect(
      items.setReadMany(
        many.map((i) => i.id),
        true,
      ),
    ).toBe(850);
    // The next batch waits for the one before it.
    expect(db.commit.mock.calls.map((c) => c[0].length)).toEqual([400]);
    db.online();
    await vi.waitFor(() =>
      expect(db.commit.mock.calls.map((c) => c[0].length)).toEqual([400, 400, 50]),
    );
    expect(items.unreadCounts()[ALL]).toBe(0);
  });

  it('counts what is new per folder since its list was opened, and notes it seen (#173)', () => {
    const { items, settings, serve } = setup();
    settings.push({
      folderOrder: [],
      images: true,
      seenAt: { Design: NOW_MS - 2.5 * H },
      updatedAt: 1,
    });
    serve([
      item('a', 'f1', 1),
      item('b', 'f2', 2),
      item('c', 'f1', 3),
      item('d', 'f3', 4),
      item('e', 'f2', 5),
      item('r', 'f2', 0.5, read(0.5)),
    ]);
    // Design was seen between b and c; Games and Uncategorized never were.
    expect(items.newSince()).toEqual([
      { folder: 'Design', count: 2 },
      { folder: 'Games', count: 2 },
      { folder: 'Uncategorized', count: 1 },
    ]);
    items.markSeen('Games');
    expect(settings.set).toHaveBeenCalledTimes(1);
    expect(settings.set.mock.lastCall![1]['seenAt']).toEqual({
      Design: NOW_MS - 2.5 * H,
      Games: NOW_MS,
    });
    expect(items.newSince()).toEqual([
      { folder: 'Design', count: 2 },
      { folder: 'Uncategorized', count: 1 },
    ]);
    // Nothing newer since: no write.
    items.markSeen('Games');
    expect(settings.set).toHaveBeenCalledTimes(1);
    // A folder with nothing unread is not written either.
    items.markSeen('Apple');
    expect(settings.set).toHaveBeenCalledTimes(1);
    // One dated ahead of this clock is seen too.
    serve([item('z', 'f3', -2)]);
    items.markSeen('Uncategorized');
    expect(
      (settings.set.mock.lastCall![1]['seenAt'] as Record<string, number>)['Uncategorized'],
    ).toBe(NOW_MS + 2 * H);
    expect(items.newSince()).toEqual([]);
  });

  it('counts each new article once, though its feed is in two folders (#288)', () => {
    const { items, serve } = setup();
    // Dice (f2) is filed in Games and Design: one article, new in both.
    serve([item('b', 'f2', 2), item('r', 'f2', 1, read(1))]);
    expect(items.newSince()).toEqual([
      { folder: 'Design', count: 1 },
      { folder: 'Games', count: 1 },
    ]);
    expect(items.newSinceTotal()).toBe(1);
    expect(items.unreadCounts()[ALL]).toBe(1);
    // One more, in Loose (Uncategorized): two in all.
    serve([item('b', 'f2', 2), item('d', 'f3', 3)]);
    expect(items.newSinceTotal()).toBe(2);
  });

  it('says how old an article is, in words', () => {
    const { items } = setup();
    expect(items.age(NOW_MS - 30_000)).toBe('just now');
    expect(items.age(NOW_MS - 5 * 60_000)).toBe('5 min ago');
    expect(items.age(NOW_MS - 3 * H)).toBe('3 h ago');
    expect(items.age(NOW_MS - 26 * H)).toBe('yesterday');
    expect(items.age(NOW_MS - 3 * 24 * H)).toBe('3 days ago');
    expect(items.age(NOW_MS - 30 * 24 * H)).toMatch(/Oct/);
  });

  it('keeps the articles opened on a shelf; another shelf, or signing out, starts afresh (#188)', () => {
    const session = memoryStorage();
    const { items, user } = setup(session);
    const design = { kind: 'folder', name: 'Design' } as const;
    const feed = { kind: 'feed', id: 'f1' } as const;
    expect([...items.visitedIn(design)]).toEqual([]);
    items.visit(design, 'a');
    items.visit(design, 'b');
    items.visit(design, 'a');
    expect([...items.visitedIn(design)]).toEqual(['a', 'b']);
    expect([...items.visitedIn({ kind: 'folder', name: 'Design' })]).toEqual(['a', 'b']);
    // Asking after another shelf changes nothing; opening one on it does.
    expect([...items.visitedIn(feed)]).toEqual([]);
    expect([...items.visitedIn(design)]).toEqual(['a', 'b']);
    items.visit(feed, 'c');
    expect([...items.visitedIn(feed)]).toEqual(['c']);
    expect([...items.visitedIn(design)]).toEqual([]);
    items.visit(design, 'a');
    expect([...items.visitedIn(design)]).toEqual(['a']);
    user.set(null);
    TestBed.tick();
    expect([...items.visitedIn(design)]).toEqual([]);
    expect(session.getItem(VISITED_KEY)).toBeNull();
  });

  it("keeps them in this tab's storage, so a fresh service after a reload has them (#188)", () => {
    const session = memoryStorage();
    const design = { kind: 'folder', name: 'Design' } as const;
    const first = setup(session).items;
    first.visit(design, 'a');
    first.visit(design, 'b');
    expect(JSON.parse(session.getItem(VISITED_KEY)!)).toEqual({
      shelf: 'f:Design',
      ids: ['a', 'b'],
    });
    TestBed.resetTestingModule();
    const { items } = setup(session);
    expect([...items.visitedIn(design)]).toEqual(['a', 'b']);
    expect([...items.visitedIn({ kind: 'feed', id: 'f1' })]).toEqual([]);
  });

  it('carries on without storage, or with storage that throws or holds junk (#188)', () => {
    const design = { kind: 'folder', name: 'Design' } as const;
    const none = setup(null).items;
    none.visit(design, 'a');
    expect([...none.visitedIn(design)]).toEqual(['a']);
    TestBed.resetTestingModule();
    const throwing = {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('denied');
      },
      removeItem: () => {
        throw new Error('denied');
      },
    } as unknown as Storage;
    const { items, user } = setup(throwing);
    items.visit(design, 'a');
    expect([...items.visitedIn(design)]).toEqual(['a']);
    user.set(null);
    TestBed.tick();
    expect([...items.visitedIn(design)]).toEqual([]);
    TestBed.resetTestingModule();
    const junk = memoryStorage();
    junk.setItem(VISITED_KEY, '{not json');
    expect([...setup(junk).items.visitedIn(design)]).toEqual([]);
  });

  it('listens to nothing while the module is off', () => {
    const { modules, started, isShelf, listening } = setup();
    modules.set('reader', false);
    TestBed.tick();
    expect(started(isShelf)).toHaveLength(3);
    expect(listening()).toEqual([]);
  });
});

describe('the listening queue (#249)', () => {
  const audio = { enclosure: { url: 'https://p.test/a.mp3', type: 'audio/mpeg', seconds: 600 } };
  const episode = (id: string, more: Record<string, unknown> = {}) =>
    item(id, 'p1', 1, { ...audio, ...more });

  function queueSetup() {
    const s = setup();
    s.feeds([
      { id: 'p1', data: { url: 'https://p.test/f', title: 'Pod', folders: [], kind: 'podcast' } },
      { id: 'f1', data: { url: 'https://a.test/f', title: 'Design blog', folders: [] } },
    ]);
    TestBed.tick();
    /** The queue's writes, one place each, in order. */
    const places = () =>
      s.db.set.mock.calls
        .filter((c) => 'queue' in c[1])
        .map((c) => [c[0].split('/').at(-1), c[1]['queue']]);
    return { ...s, places };
  }

  it('listens to the queued items, ascending, the shows’ in Podcasts only', () => {
    const { items, db, started, serve } = queueSetup();
    expect(started((n) => n === 'queue')).toEqual(['queue']);
    expect(db.listeners(ITEMS).find((l) => nameOf(l.query) === 'queue')?.opts).toEqual({
      estimate: true,
    });
    // The queue's listener alone answers: what the shelves hold aside.
    serve(
      [
        episode('b', { queue: 2000 }),
        episode('a', { queue: 1000 }),
        episode('tie', { queue: 2000 }),
        // A Reader feed's item, its show moved: not the queue's.
        item('reader', 'f1', 1, { ...audio, queue: 500 }),
        // A place that is no number.
        episode('junk', { queue: 'first' }),
        // Not queued: not the listener's.
        episode('off'),
      ],
      QUEUE_QUERY,
    );
    expect(items.queue().map((i) => i.id)).toEqual(['a', 'b', 'tie']);
    expect(items.queued('b')).toBe(true);
    expect(items.queued('reader')).toBe(false);
    expect(items.readerItems().map((i) => i.id)).not.toContain('reader');
    expect(items.find('off')).toBeUndefined();
    // Older than the show's newest hundred, and read: still in the queue.
    expect(items.find('a')?.queue).toBe(1000);
  });

  it('moves a show to the Reader with its episodes off the queue, in one batch (#251)', () => {
    const { items, db, feeds, serve } = queueSetup();
    feeds([
      { id: 'p1', data: { url: 'https://p.test/f', title: 'Pod', folders: [], kind: 'podcast' } },
      { id: 'p2', data: { url: 'https://q.test/f', title: 'Other', folders: [], kind: 'podcast' } },
    ]);
    TestBed.tick();
    serve(
      [
        episode('a', { queue: 1000 }),
        item('other', 'p2', 1, { ...audio, queue: 1500 }),
        episode('b', { queue: 2000 }),
      ],
      QUEUE_QUERY,
    );
    expect(items.moveToReader('p1')).toBe(2);
    expect(db.commit).toHaveBeenCalledTimes(1);
    // The show's write is ReaderService's, with DB's sentinels (#349, fifth change).
    expect(db.commit.mock.calls[0][0]).toEqual([
      { path: 'users/u1/feeds/p1', data: { kind: DELETED, updatedAt: aServerTime }, merge: true },
      {
        path: 'users/u1/feedItems/a',
        data: { queue: DELETED, updatedAt: aServerTime },
        merge: true,
      },
      {
        path: 'users/u1/feedItems/b',
        data: { queue: DELETED, updatedAt: aServerTime },
        merge: true,
      },
    ]);
    expect(items.queue().map((i) => i.id)).toEqual(['other']);
    // Nothing queued: the move alone, still one batch.
    expect(items.moveToReader('p2')).toBe(1);
    expect(items.moveToReader('p2')).toBe(0);
    expect(db.commit.mock.calls.at(-1)![0]).toEqual([
      { path: 'users/u1/feeds/p2', data: { kind: DELETED, updatedAt: aServerTime }, merge: true },
    ]);
  });

  it('leaves out a queued episode whose show is gone (#251)', () => {
    const { items, feeds, serve } = queueSetup();
    serve(
      [episode('a', { queue: 1000 }), item('gone', 'p9', 1, { ...audio, queue: 500 })],
      QUEUE_QUERY,
    );
    expect(items.queue().map((i) => i.id)).toEqual(['a']);
    feeds([]);
    TestBed.tick();
    expect(items.queue()).toEqual([]);
    expect(items.find('gone')).toBeUndefined();
  });

  it('clears the keep-for expiry in the same write as a place, never on taking one off (review on #252)', () => {
    const { items, db, serve } = queueSetup();
    serve([episode('a'), episode('b')], feedQuery('p1'));
    items.addToQueue('a');
    expect(db.set.mock.calls.at(-1)![1]).toEqual({
      queue: NOW_MS,
      expireAt: DELETED,
      updatedAt: aServerTime,
    });
    items.playNext('b');
    expect(db.set.mock.calls.at(-1)![1]).toEqual({
      queue: NOW_MS - 1000,
      expireAt: DELETED,
      updatedAt: aServerTime,
    });
    // Off again: no expiry put back, as unsaving puts none back.
    items.removeFromQueue('a');
    expect(db.set.mock.calls.at(-1)![1]).toEqual({ queue: DELETED, updatedAt: aServerTime });
  });

  it('refuses a new episode past the queue’s cap, and still moves one in it (review on #252)', () => {
    const { items, db, serve } = queueSetup();
    const full = Array.from({ length: QUEUE_MAX }, (_, n) => episode(`q${n}`, { queue: n * 1000 }));
    serve(full, QUEUE_QUERY);
    serve([...full, episode('new')], feedQuery('p1'));
    const writes = db.set.mock.calls.length;
    expect(items.addToQueue('new')).toBe(QUEUE_FULL);
    expect(items.playNext('new')).toBe(QUEUE_FULL);
    expect(QUEUE_FULL).toBe('The queue is full: 500 episodes. Take some off to add more.');
    expect(db.set.mock.calls.length).toBe(writes);
    expect(items.queued('new')).toBe(false);
    // One already in the queue moves to the front.
    expect(items.playNext('q9')).toBeUndefined();
    expect(items.queue()[0].id).toBe('q9');
    // A place freed (its echo the queue's listener hears), a new one fits.
    items.removeFromQueue('q1');
    expect(items.addToQueue('new')).toBeUndefined();
    expect(items.queued('new')).toBe(true);
  });

  it('adds at the end, never before now, plays next a step before the first, and removes', () => {
    const { items, db, places, serve } = queueSetup();
    serve([episode('a'), episode('b'), episode('c')], feedQuery('p1'));
    items.addToQueue('a');
    expect(places()).toEqual([['a', NOW_MS]]);
    expect(items.queue().map((i) => i.id)).toEqual(['a']);
    items.addToQueue('b');
    items.addToQueue('b');
    expect(places().at(-1)).toEqual(['b', NOW_MS + 1000]);
    expect(places()).toHaveLength(2);
    items.playNext('c');
    expect(places().at(-1)).toEqual(['c', NOW_MS - 1000]);
    expect(items.queue().map((i) => i.id)).toEqual(['c', 'a', 'b']);
    items.removeFromQueue('a');
    expect(places().at(-1)).toEqual(['a', DELETED]);
    expect(items.queue().map((i) => i.id)).toEqual(['c', 'b']);
    expect(db.set.mock.calls.at(-1)![1]).toEqual({ queue: DELETED, updatedAt: aServerTime });
  });

  it('moves to the midpoint of its new neighbours, or past an end', () => {
    const { items, db, places, serve } = queueSetup();
    serve(
      [episode('a', { queue: 1000 }), episode('b', { queue: 2000 }), episode('c', { queue: 3000 })],
      QUEUE_QUERY,
    );
    items.moveInQueue('c', ['a', 'c', 'b']);
    expect(places().at(-1)).toEqual(['c', 1500]);
    expect(items.queue().map((i) => i.id)).toEqual(['a', 'c', 'b']);
    items.moveInQueue('b', ['b', 'a', 'c']);
    expect(places().at(-1)).toEqual(['b', 0]);
    items.moveInQueue('b', ['a', 'c', 'b']);
    expect(places().at(-1)).toEqual(['b', NOW_MS]);
    expect(db.commit).not.toHaveBeenCalled();
  });

  it('renumbers the whole queue in one batch when neighbours are too close', () => {
    const { items, db, serve } = queueSetup();
    serve(
      [
        episode('a', { queue: 1000 }),
        episode('b', { queue: 1000.0001 }),
        episode('c', { queue: 3000 }),
      ],
      QUEUE_QUERY,
    );
    items.moveInQueue('c', ['a', 'c', 'b']);
    expect(db.commit).toHaveBeenCalledTimes(1);
    expect(db.commit.mock.calls[0][0]).toEqual([
      {
        path: 'users/u1/feedItems/a',
        data: { queue: 1000, expireAt: DELETED, updatedAt: aServerTime },
        merge: true,
      },
      {
        path: 'users/u1/feedItems/c',
        data: { queue: 2000, expireAt: DELETED, updatedAt: aServerTime },
        merge: true,
      },
      {
        path: 'users/u1/feedItems/b',
        data: { queue: 3000, expireAt: DELETED, updatedAt: aServerTime },
        merge: true,
      },
    ]);
    expect(items.queue().map((i) => i.id)).toEqual(['a', 'c', 'b']);
  });

  it('takes an episode off the queue once heard: to the end, marked, or all marked', () => {
    const { items, db, serve } = queueSetup();
    serve(
      [
        episode('a', { queue: 1 }),
        episode('b', { queue: 2 }),
        episode('c', { queue: 3 }),
        episode('d', { queue: 4 }),
      ],
      QUEUE_QUERY,
    );
    items.setProgress('a', { position: 600, played: true });
    expect(db.set.mock.calls.find((c) => c[1]['played'] === true)![1]).toMatchObject({
      queue: DELETED,
    });
    items.setPlayed('b', true);
    expect(db.set.mock.calls.at(-1)![1]).toEqual({
      played: true,
      queue: DELETED,
      updatedAt: aServerTime,
    });
    items.setPlayedMany(['c']);
    expect(db.commit.mock.calls[0][0][0]).toEqual({
      path: 'users/u1/feedItems/c',
      data: { played: true, queue: DELETED, updatedAt: aServerTime },
      merge: true,
    });
    expect(items.queue().map((i) => i.id)).toEqual(['d']);
    // Mark as new leaves the queue alone, and so does a place kept.
    items.setPlayed('d', false);
    items.setProgress('d', { position: 30 });
    expect(items.queue().map((i) => i.id)).toEqual(['d']);
    // Not queued: a heard mark writes no place.
    db.put(`${ITEMS}/e`, episode('e').data);
    db.serve(ITEMS, { query: feedQuery('p1') });
    items.setPlayed('e', true);
    expect(db.set.mock.calls.at(-1)![1]).not.toHaveProperty('queue');
  });
});

describe('each module’s own shelves (#248)', () => {
  const audio = { enclosure: { url: 'https://p.test/a.mp3', type: 'audio/mpeg', seconds: 600 } };
  const SPLIT = [
    'unread:reader',
    'unread:podcasts',
    'read:reader',
    'read:podcasts',
    'saved:reader',
    'saved:podcasts',
  ] as const;
  const STAMP = 'users/u1/settings/readerServer';

  function stampSetup(local: Storage | null = memoryStorage()) {
    const s = setup(memoryStorage(), local);
    s.feeds([
      { id: 'f1', data: { url: 'https://a.test/f', title: 'Design blog', folders: ['Design'] } },
      { id: 'p1', data: { url: 'https://p.test/f', title: 'Pod', folders: [], kind: 'podcast' } },
    ]);
    TestBed.tick();
    return s;
  }
  const ids = (list: { id: string }[]) => list.map((i) => i.id);

  it('keeps the shared shelves until the server’s note, and asks for the backfill once', async () => {
    const { api, db, started, isShelf, listening, note } = stampSetup();
    expect(started(isShelf)).toEqual(['unread', 'read', 'saved']);
    // Metadata changes, without estimated times: a pending stamp reads null.
    expect(db.listeners(STAMP).map((l) => l.opts)).toEqual([{ metadata: true }]);
    // The cache's "not yet" asks for nothing; the server's does, once a sitting.
    note(false, true);
    expect(api.stampFeedItems).not.toHaveBeenCalled();
    note(false);
    db.emit(STAMP, undefined);
    await Promise.resolve();
    expect(api.stampFeedItems).toHaveBeenCalledTimes(1);
    TestBed.tick();
    expect(listening()).toEqual(['unread', 'read', 'saved']);
  });

  it('asks again while a run says more is left, a few runs at most', async () => {
    const { api, note } = stampSetup();
    api.stampFeedItems.mockResolvedValue({ done: false, more: true });
    note(false);
    await vi.waitFor(() => expect(api.stampFeedItems).toHaveBeenCalledTimes(5));
    await new Promise((r) => setTimeout(r));
    expect(api.stampFeedItems).toHaveBeenCalledTimes(5);
  });

  it('splits on the note, keeping the shared shelves beside until the server answers every split one', () => {
    const { db, items, local, started, isShelf, listening, stopped, serve, answer, note } =
      stampSetup();
    // From before the backfill: a and e carry no stamp. The shared unread shelf answers.
    serve(
      [item('a', 'f1', 1), item('e', 'p1', 2, audio), item('b', 'f1', 3, { podcast: false })],
      shelfQuery('unread'),
    );
    note(true);
    TestBed.tick();
    expect(started(isShelf).slice(3)).toEqual([...SPLIT]);
    expect(listening()).toEqual(['unread', 'read', 'saved', ...SPLIT]);
    // Each module's own with metadata changes, so the server's word that a cached answer stands is heard.
    expect(
      db
        .listeners(ITEMS)
        .filter((l) => (SPLIT as readonly string[]).includes(nameOf(l.query)))
        .map((l) => l.opts),
    ).toEqual(SPLIT.map(() => ({ metadata: true, estimate: true })));
    // From the cache, the Reader's own lacks an item it holds from before
    // the backfill: the shared shelf still shows it.
    answer('unread:reader', [item('b', 'f1', 3, { podcast: false })], true);
    expect(ids(items.inShelf({ kind: 'folder', name: ALL }, false))).toEqual(['a', 'b']);
    expect(ids(items.episodes())).toEqual(['e']);
    for (const key of SPLIT) answer(key, [], true);
    expect(listening()).toContain('unread');
    // The backfill lands; the server's answers, every split shelf: the shared ones go.
    serve([
      item('a', 'f1', 1, { podcast: false }),
      item('b', 'f1', 3, { podcast: false }),
      item('e', 'p1', 2, { ...audio, podcast: true }),
    ]);
    expect(stopped()).toEqual(['unread', 'read', 'saved']);
    expect(listening()).toEqual([...SPLIT]);
    expect(local?.getItem(`${SPLIT_KEY}.u1`)).toBe('1');
    expect(ids(items.inShelf({ kind: 'folder', name: ALL }, false))).toEqual(['a', 'b']);
    expect(ids(items.episodes())).toEqual(['e']);
    expect(items.unreadCounts()[ALL]).toBe(2);
  });

  it('starts on the split shelves on a device that had them from the server before', () => {
    const local = memoryStorage();
    local.setItem(`${SPLIT_KEY}.u1`, '1');
    const { items, listening, answer, note } = stampSetup(local);
    expect(listening()).toEqual([...SPLIT]);
    // The cache's "not yet" leaves them as they are.
    note(false, true);
    TestBed.tick();
    expect(listening()).toEqual([...SPLIT]);
    // Loaded once both modules' unread are heard.
    answer('unread:reader', [item('a', 'f1', 1, { podcast: false })], true);
    expect(items.loaded()).toBe(false);
    answer('unread:podcasts', [], true);
    expect(items.loaded()).toBe(true);
    expect(ids(items.inShelf({ kind: 'folder', name: ALL }, false))).toEqual(['a']);
  });

  it('shows a moved show’s items where the feed is now, before their restamp lands', () => {
    const local = memoryStorage();
    local.setItem(`${SPLIT_KEY}.u1`, '1');
    const { items, feeds, serve } = stampSetup(local);
    serve([
      item('a', 'f1', 1, { podcast: false }),
      item('e', 'p1', 2, { ...audio, podcast: true }),
    ]);
    // Moved to the Reader: still stamped Podcasts' until the trigger runs.
    feeds([
      { id: 'f1', data: { url: 'https://a.test/f', title: 'Design blog', folders: ['Design'] } },
      { id: 'p1', data: { url: 'https://p.test/f', title: 'Pod', folders: [] } },
    ]);
    TestBed.tick();
    expect(ids(items.inShelf({ kind: 'folder', name: ALL }, false))).toEqual(['a', 'e']);
    expect(items.episodes()).toEqual([]);
    // An episode in the Reader's own (the device ahead of the stamp) is
    // still kept off the Reader while its feed is a show.
    feeds([
      { id: 'f1', data: { url: 'https://a.test/f', title: 'Design blog', folders: ['Design'] } },
      { id: 'p1', data: { url: 'https://p.test/f', title: 'Pod', folders: [], kind: 'podcast' } },
    ]);
    serve([
      item('a', 'f1', 1, { podcast: false }),
      item('e', 'p1', 2, { ...audio, podcast: false }),
    ]);
    TestBed.tick();
    expect(ids(items.inShelf({ kind: 'folder', name: ALL }, false))).toEqual(['a']);
    expect(ids(items.episodes())).toEqual(['e']);
  });

  it('runs the shared shelves beside every time when the device cannot keep the mark', () => {
    const { listening, serve, note } = stampSetup(null);
    note(true);
    TestBed.tick();
    serve([]);
    expect(listening()).toEqual([...SPLIT]);
    TestBed.resetTestingModule();
    const again = stampSetup(null);
    expect(again.listening()).toEqual(['unread', 'read', 'saved']);
  });
});
