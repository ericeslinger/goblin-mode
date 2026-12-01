import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { of } from 'rxjs';
import type { User } from 'firebase/auth';
import { AuthService } from '../auth.service';
import { FIREBASE } from '../firebase';
import { ModulesService } from '../modules/modules.service';
import { NotesService } from '../notes/notes.service';
import { NOW, TIME_ZONE } from '../platform/platform';
import { ReadingService } from '../reading/reading.service';
import {
  FakeDownloadsApi,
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
import { DELETED, FakeDb, provideFakeDb } from '../testing/fake-db';
import type { DocData } from '../data/db';
import { SETTINGS_API } from '../theme/theme-sync.service';
import { DOWNLOADS_API } from './downloads.service';
import { ITEMS_API, ItemsService, shelfQuery } from './items.service';
import { DENSITY_KEY } from './density';
import { PASSED_MS, ReaderList, SETTLE_MS, UNDO_MS, tabOf } from './reader-list';
import { READER_API } from './reader.service';

const NOW_MS = Date.parse('2026-11-07T12:00:00Z');

const item = (id: string, hoursAgo: number) => ({
  id,
  data: {
    feedId: 'f1',
    title: `Article ${id}`,
    link: `https://x.test/${id}`,
    published: { toMillis: () => NOW_MS - hoursAgo * 3_600_000 },
    summary: '',
    content: '',
    read: false,
    saved: false,
  },
});

/** The observer the list makes, so a spec can say a row left above the top. */
let seen: (entries: Partial<IntersectionObserverEntry>[]) => void;
/** Rows observed and not yet reported: the observer's first look is still to come. */
let fresh: Element[];
/** What the observer watches rows against: the viewport (null), or the list pane's box (#289). */
let observerRoot: Element | Document | null | undefined;

function setup(readOnScroll: boolean, folder?: string, inputs: Record<string, unknown> = {}) {
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(cb: typeof seen, options?: IntersectionObserverInit) {
        seen = cb;
        fresh = [];
        observerRoot = options?.root;
      }
      observe(el: Element) {
        fresh.push(el);
      }
      unobserve(el: Element) {
        fresh = fresh.filter((f) => f !== el);
      }
      disconnect() {}
    },
  );
  const api = new FakeItemsApi();
  // Held: the feeds are heard when a spec serves them.
  const db = new FakeDb({ held: true });
  const feeds = (docs: DocData[]) => serveFeeds(db, docs);
  const settings = new FakeSettingsApi();
  const modules = new FakeModules();
  modules.set('reader', true);
  TestBed.configureTestingModule({
    imports: [ReaderList],
    providers: [
      provideRouter([]),
      { provide: FIREBASE, useValue: fakeFirebase(true) },
      { provide: ITEMS_API, useValue: api },
      { provide: NotesService, useValue: new FakeNotes() },
      { provide: ReadingService, useValue: { save: vi.fn() } },
      ...provideFakeDb(db),
      { provide: READER_API, useValue: new FakeReaderApi() },
      { provide: SETTINGS_API, useValue: settings },
      { provide: ModulesService, useValue: modules },
      { provide: DOWNLOADS_API, useValue: new FakeDownloadsApi() },
      { provide: AuthService, useValue: { user: signal<User | null>({ uid: 'u1' } as User) } },
      { provide: NOW, useValue: () => NOW_MS },
      { provide: TIME_ZONE, useValue: 'UTC' },
      ...(folder
        ? [{ provide: ActivatedRoute, useValue: { paramMap: of(convertToParamMap({ folder })) } }]
        : []),
    ],
  });
  const items = TestBed.inject(ItemsService);
  TestBed.tick();
  feeds([{ id: 'f1', data: { url: 'https://a.test/f', title: 'Blog', folders: ['Design'] } }]);
  settings.push({ folderOrder: [], images: true, readOnScroll, updatedAt: 1 });
  /** The articles the server holds, heard (#349, sixth change). */
  const push = (docs: DocData[]) => serveItems(db, docs);
  push([item('a', 1), item('b', 2), item('c', 3)]);
  const fixture = TestBed.createComponent(ReaderList);
  for (const [name, value] of Object.entries(inputs)) fixture.componentRef.setInput(name, value);
  fixture.detectChanges();
  const el = fixture.nativeElement as HTMLElement;
  const row = (id: string) => el.querySelector<HTMLElement>(`li[data-id="${id}"]`)!;
  const entry = (target: Element, above: boolean): Partial<IntersectionObserverEntry> => ({
    target,
    isIntersecting: !above,
    boundingClientRect: { bottom: above ? -4 : 40 } as DOMRectReadOnly,
    rootBounds: { top: 0 } as DOMRectReadOnly,
  });
  const leave = (id: string) => seen([entry(row(id), true)]);
  const back = (id: string) => seen([entry(row(id), false)]);
  /**
   * The observer's first look at the rows it was just given: those with
   * their ids in `above` are above the top, the rest on screen.
   */
  const look = (...above: string[]) => {
    const els = fresh;
    fresh = [];
    seen(els.map((el) => entry(el, above.includes((el as HTMLElement).dataset['id']!))));
  };
  const status = () =>
    el.querySelector('[role="status"]')?.textContent?.replace(/\s+/g, ' ').trim();
  /** The gardener moves the page, as a finger does: a touch, then a scroll. */
  const move = () => {
    window.dispatchEvent(new Event('touchmove'));
    window.dispatchEvent(new Event('scroll'));
  };
  return { fixture, el, items, db, push, feeds, settings, leave, back, look, move, status };
}

describe('ReaderList, mark read on scroll (#172)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('marks rows that stayed above the top in one batch once still, holds them, and undoes', () => {
    const { fixture, el, items, db, leave, back, look, move, status } = setup(true);
    look();
    move();
    expect(el.querySelectorAll('li[data-id]')).toHaveLength(3);
    leave('a');
    leave('b');
    // b comes back before its moment is up: only a counts.
    vi.advanceTimersByTime(PASSED_MS / 2);
    back('b');
    vi.advanceTimersByTime(PASSED_MS + SETTLE_MS);
    fixture.detectChanges();
    expect(db.commit).toHaveBeenCalledTimes(1);
    expect(db.commit.mock.lastCall![0].map((w) => w.path)).toEqual(['users/u1/feedItems/a']);
    expect(items.unreadCounts()['all']).toBe(2);
    // Held in the list, greyed, so nothing moves.
    expect(el.querySelectorAll('li[data-id]')).toHaveLength(3);
    expect(el.querySelector('li[data-id="a"]')!.classList).toContain('read');
    expect(status()).toBe('Marked 1 read. Undo');
    el.querySelector<HTMLButtonElement>('[role="status"] button')!.click();
    fixture.detectChanges();
    expect(db.commit.mock.lastCall![0][0]).toEqual({
      path: 'users/u1/feedItems/a',
      data: { read: false, readAt: DELETED, updatedAt: aServerTime },
      merge: true,
    });
    expect(items.unreadCounts()['all']).toBe(3);
    expect(status()).toBe('1 unread again.');
  });

  it('waits for the page to be still, and takes the Undo offer back after a while', () => {
    const { fixture, db, leave, look, move, status } = setup(true);
    look();
    move();
    leave('a');
    vi.advanceTimersByTime(PASSED_MS);
    // Still scrolling: the batch waits.
    window.dispatchEvent(new Event('scroll'));
    vi.advanceTimersByTime(SETTLE_MS - 50);
    window.dispatchEvent(new Event('scroll'));
    vi.advanceTimersByTime(SETTLE_MS - 50);
    expect(db.commit).not.toHaveBeenCalled();
    vi.advanceTimersByTime(100);
    expect(db.commit).toHaveBeenCalledTimes(1);
    fixture.detectChanges();
    expect(status()).toBe('Marked 1 read. Undo');
    vi.advanceTimersByTime(UNDO_MS);
    fixture.detectChanges();
    expect(status()).toBe('Marked 1 read.');
  });

  it('marks nothing a reload or Back put above the top until the page is moved (review on #182)', () => {
    const { db, leave, look, move } = setup(true);
    // The observer's first look finds a above the top, where a reload left it.
    look('a');
    // The browser restores the scroll: b goes above too.
    leave('b');
    window.dispatchEvent(new Event('scroll'));
    vi.advanceTimersByTime(PASSED_MS + SETTLE_MS);
    expect(db.commit).not.toHaveBeenCalled();
    // The gardener moves the page: b, which went above after the first
    // look, now counts; a was never seen go (#172).
    move();
    vi.advanceTimersByTime(PASSED_MS + SETTLE_MS);
    expect(db.commit).toHaveBeenCalledTimes(1);
    expect(db.commit.mock.lastCall![0].map((w) => w.path)).toEqual(['users/u1/feedItems/b']);
  });

  it('after Undo, marks no row the list put back above the top until it is scrolled past again (#172)', () => {
    const { fixture, el, db, leave, back, look, move } = setup(true);
    /** The unread shelf's answer, as given. */
    const unread = (docs: DocData[]) =>
      db.emit('users/u1/feedItems', docs, { query: shelfQuery('unread') });
    look();
    move();
    leave('a');
    leave('b');
    vi.advanceTimersByTime(PASSED_MS + SETTLE_MS);
    fixture.detectChanges();
    expect(db.commit).toHaveBeenCalledTimes(1);
    el.querySelector<HTMLButtonElement>('[role="status"] button')!.click();
    fixture.detectChanges();
    expect(db.commit).toHaveBeenCalledTimes(2);
    // The listeners echo the Undo one shelf at a time: a and b leave the
    // list and come back as new rows, and the observer's first look
    // finds them above the top. The fake echoes a write at once, so the
    // shelves' answers are staged here, one at a time (#349, sixth change).
    unread([item('c', 3)]);
    db.emit('users/u1/feedItems', [], { query: shelfQuery('read') });
    fixture.detectChanges();
    unread([item('a', 1), item('b', 2), item('c', 3)]);
    fixture.detectChanges();
    look('a', 'b');
    window.dispatchEvent(new Event('scroll'));
    vi.advanceTimersByTime(PASSED_MS + SETTLE_MS);
    expect(db.commit).toHaveBeenCalledTimes(2);
    // The gardener scrolls back up past them, then down again: now they count.
    window.dispatchEvent(new Event('wheel'));
    window.dispatchEvent(new Event('scroll'));
    back('a');
    back('b');
    leave('a');
    leave('b');
    vi.advanceTimersByTime(PASSED_MS + SETTLE_MS);
    expect(db.commit).toHaveBeenCalledTimes(3);
    expect(db.commit.mock.lastCall![0].map((w) => w.path)).toEqual([
      'users/u1/feedItems/a',
      'users/u1/feedItems/b',
    ]);
  });

  it('marks no row a re-render puts above the top while the page is moving (#172)', () => {
    const { fixture, el, db, push, look, move } = setup(true);
    look();
    move();
    // A new list from the listener: a and b leave and come back as new
    // rows above the top, with d new at the head.
    push([item('c', 3)]);
    fixture.detectChanges();
    push([item('d', 0.5), item('a', 1), item('b', 2), item('c', 3)]);
    fixture.detectChanges();
    expect(el.querySelectorAll('li[data-id]')).toHaveLength(4);
    look('d', 'a', 'b');
    window.dispatchEvent(new Event('scroll'));
    vi.advanceTimersByTime(PASSED_MS + SETTLE_MS);
    expect(db.commit).not.toHaveBeenCalled();
  });

  it('marks nothing with the switch off', () => {
    const { db, leave, look, move } = setup(false);
    look();
    move();
    leave('a');
    vi.advanceTimersByTime(PASSED_MS + SETTLE_MS);
    expect(db.commit).not.toHaveBeenCalled();
  });
});

describe('ReaderList, a folder seen (#173)', () => {
  it('notes a folder as seen when its list opens, once, so nothing in it is new', () => {
    const { fixture, items, settings } = setup(false, 'Design');
    expect(settings.set).toHaveBeenCalledTimes(1);
    expect(settings.set.mock.lastCall![1]['seenAt']).toEqual({ Design: NOW_MS });
    expect(items.newSince()).toEqual([]);
    fixture.detectChanges();
    expect(settings.set).toHaveBeenCalledTimes(1);
  });

  it('notes nothing for All', () => {
    const { settings } = setup(false);
    expect(settings.set).not.toHaveBeenCalled();
  });

  it('notes nothing for a shelf that is no folder of the feeds', () => {
    const { settings } = setup(false, 'Listening');
    expect(settings.set).not.toHaveBeenCalled();
  });
});

describe('ReaderList, under the Reader tabs (#220)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('names the tab each shelf is, or is under', () => {
    expect(tabOf({ kind: 'folder', name: 'all' })).toBe('all');
    expect(tabOf({ kind: 'folder', name: 'saved' })).toBe('saved');
    // The Podcasts shelf left for a module of its own (#245).
    expect(tabOf({ kind: 'folder', name: 'podcasts' })).toBe('folders');
    expect(tabOf({ kind: 'folder', name: 'Design' })).toBe('folders');
    expect(tabOf({ kind: 'feed', id: 'f1' })).toBe('folders');
  });

  it('lists no episode of a show in Podcasts, and has no Podcasts tab (#245)', () => {
    const { el, db, push, feeds, fixture } = setup(false);
    feeds([
      { id: 'f1', data: { url: 'https://a.test/f', title: 'Blog', folders: ['Design'] } },
      {
        id: 'p1',
        data: { url: 'https://p.test/f', title: 'Kiln talk', folders: ['Design'], kind: 'podcast' },
      },
    ]);
    push([
      item('a', 1),
      { id: 'e1', data: { ...item('e1', 2).data, feedId: 'p1', title: 'An episode' } },
    ]);
    fixture.detectChanges();
    const tabs = el.querySelector('nav[aria-label="Reader screens"]')!;
    expect(
      [...tabs.querySelectorAll('a')].map((a) => a.textContent!.trim().split(/\s/)[0]),
    ).toEqual(['All', 'Saved', 'Folders']);
    expect(tabs.querySelector('a')!.textContent!.replace(/\s+/g, ' ').trim()).toBe('All 1 unread');
    expect(el.querySelector('li[data-id="a"]')).not.toBeNull();
    expect(el.querySelector('li[data-id="e1"]')).toBeNull();
    expect(el.textContent).not.toContain('An episode');
  });

  it('opens on All, its tab the page, with the unread count in it', () => {
    const { el } = setup(false);
    const tabs = el.querySelector('nav[aria-label="Reader screens"]')!;
    const current = tabs.querySelector('a[aria-current]')!;
    expect(current.getAttribute('aria-current')).toBe('page');
    expect(current.textContent!.replace(/\s+/g, ' ').trim()).toBe('All 3 unread');
    expect(el.querySelector('a[href="/reader/folders"]:not(nav a)')).toBeNull();
  });

  it("draws a folder's shelf under Folders, with the way back and its name", () => {
    const { el } = setup(false, 'Design');
    const tabs = el.querySelector('nav[aria-label="Reader screens"]')!;
    const current = tabs.querySelector('a[aria-current]')!;
    expect(current.textContent!.trim()).toBe('Folders');
    expect(current.getAttribute('aria-current')).toBe('true');
    expect(el.querySelector('a.up')!.getAttribute('href')).toBe('/reader/folders');
    expect(el.querySelector('h2')!.textContent).toBe('Design');
    // Icon-only controls carry names (#221).
    for (const name of ['Search articles', 'Manage feeds']) {
      expect(el.querySelector(`[aria-label="${name}"]`)).not.toBeNull();
    }
  });
  it('ends the run through a shelf: a list on screen drops the articles read on the way (Eric, 2026-11-11)', () => {
    const { items } = setup(false);
    const all = { kind: 'folder', name: 'all' } as const;
    items.visit(all, 'a');
    items.visit(all, 'b');
    expect([...items.visitedIn(all)]).toEqual(['a', 'b']);
    // Back to the list from the article: the next one opened starts afresh.
    TestBed.createComponent(ReaderList).detectChanges();
    expect([...items.visitedIn(all)]).toEqual([]);
  });
});

describe('ReaderList, by day, compact and the source marks (#288)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  const heads = (el: HTMLElement) =>
    [...el.querySelectorAll('.day-head h3 > [aria-hidden="true"]')].map((h) =>
      h.textContent!.replace(/\s+/g, ' ').trim(),
    );

  it('heads each day with its unread, and Mark these read marks that day alone, with Undo', () => {
    const { fixture, el, db, push, items, status } = setup(false);
    // Today (the 7th, by the injected clock, in UTC) and the day before.
    push([item('a', 1), item('b', 2), item('y1', 13), item('y2', 30)]);
    fixture.detectChanges();
    expect(heads(el)).toEqual(['Today · 2', 'Yesterday · 2']);
    // Named for the screen reader in words.
    expect(
      [...el.querySelectorAll('.day-head h3 > .visually-hidden')].map((h) => h.textContent!.trim()),
    ).toEqual(['Today, 2 unread', 'Yesterday, 2 unread']);
    // A group named Articles, a section a day: its heading row, then its
    // own list, named by the heading, whose items are the day's rows alone.
    const group = el.querySelector('[role="group"][aria-label="Articles"]')!;
    expect(group.tagName).not.toBe('UL');
    const sections = [...group.children].filter((c) => c.tagName === 'SECTION');
    expect(sections).toHaveLength(2);
    const lists = sections.map((sec) => sec.querySelector('ul')!);
    expect(lists.map((ul) => ul.getAttribute('aria-labelledby'))).toEqual(
      sections.map((sec) => sec.querySelector('h3')!.id),
    );
    expect(lists.map((ul) => [...ul.children].map((c) => c.getAttribute('data-id')))).toEqual([
      ['a', 'b'],
      ['y1', 'y2'],
    ]);
    expect(group.querySelectorAll('ul')).toHaveLength(2);
    expect(group.querySelectorAll('li')).toHaveLength(4);
    expect([...el.querySelectorAll('li[data-id]')].map((r) => r.getAttribute('data-id'))).toEqual([
      'a',
      'b',
      'y1',
      'y2',
    ]);
    const days = el.querySelectorAll<HTMLElement>('.day-head');
    const yesterday = days[1].querySelector('button')!;
    expect(yesterday.textContent!.trim()).toBe('Mark these read');
    expect(yesterday.getAttribute('aria-describedby')).toBe(days[1].querySelector('h3')!.id);
    yesterday.click();
    fixture.detectChanges();
    expect(db.commit.mock.lastCall![0].map((w) => w.path)).toEqual([
      'users/u1/feedItems/y1',
      'users/u1/feedItems/y2',
    ]);
    expect(items.unreadCounts()['all']).toBe(2);
    expect(status()).toBe('2 marked read. Undo');
    expect(heads(el)).toEqual(['Today · 2']);
    el.querySelector<HTMLButtonElement>('[role="status"] button')!.click();
    fixture.detectChanges();
    expect(db.commit.mock.lastCall![0].map((w) => [w.path, 'data' in w && w.data['read']])).toEqual(
      [
        ['users/u1/feedItems/y1', false],
        ['users/u1/feedItems/y2', false],
      ],
    );
    expect(items.unreadCounts()['all']).toBe(4);
    expect(status()).toBe('2 unread again.');
  });

  it('offers Undo for Mark all read too', () => {
    const { fixture, el, items, status } = setup(false);
    el.querySelector<HTMLButtonElement>('button.all')!.click();
    fixture.detectChanges();
    expect(items.unreadCounts()['all']).toBe(0);
    expect(status()).toBe('3 marked read. Undo');
    el.querySelector<HTMLButtonElement>('[role="status"] button')!.click();
    fixture.detectChanges();
    expect(items.unreadCounts()['all']).toBe(3);
  });

  it('leaves a showing Undo alone when a batch marks nothing', () => {
    const { fixture, el, items, status } = setup(false);
    el.querySelector<HTMLButtonElement>('button.all')!.click();
    fixture.detectChanges();
    expect(status()).toBe('3 marked read. Undo');
    // Unreachable from the buttons today: an empty batch, straight in.
    (fixture.componentInstance as unknown as { markMany(ids: string[]): void }).markMany([]);
    fixture.detectChanges();
    expect(status()).toBe('3 marked read. Undo');
    el.querySelector<HTMLButtonElement>('[role="status"] button')!.click();
    fixture.detectChanges();
    expect(items.unreadCounts()['all']).toBe(3);
  });

  it('heads a day with nothing unread without a count or a button, with Show read on', () => {
    const { fixture, el, db, push } = setup(false);
    const r = item('r', 30).data;
    push([item('a', 1), { id: 'r', data: { ...r, read: true, readAt: r.published } }]);
    fixture.detectChanges();
    el.querySelector<HTMLInputElement>('.tools input[type="checkbox"]')!.click();
    fixture.detectChanges();
    expect(heads(el)).toEqual(['Today · 1', 'Yesterday']);
    expect(el.querySelectorAll('.day-head')[1].querySelector('button')).toBeNull();
  });

  it('draws Compact without summaries, and keeps the choice on the device', () => {
    const { fixture, el, db, push } = setup(false);
    push([{ id: 's', data: { ...item('s', 1).data, summary: 'The first lines.' } }]);
    fixture.detectChanges();
    expect(el.querySelector('.summary')!.textContent).toBe('The first lines.');
    const compact = [...el.querySelectorAll<HTMLLabelElement>('.tools label')].find((l) =>
      l.textContent!.includes('Compact list'),
    )!;
    compact.querySelector('input')!.click();
    fixture.detectChanges();
    expect(el.querySelector('.summary')).toBeNull();
    expect(el.querySelector('.days.compact')).not.toBeNull();
    expect(localStorage.getItem(DENSITY_KEY)).toBe('"compact"');
  });

  it('marks each row with its feed’s letter, hidden from screen readers', () => {
    const { el } = setup(false);
    const mark = el.querySelector('li[data-id="a"] app-source-mark')!;
    expect(mark.textContent!.trim()).toBe('B');
    expect(mark.getAttribute('aria-hidden')).toBe('true');
    // The row's name is still the article's.
    expect(el.querySelector('li[data-id="a"] a.open')!.textContent).toContain('Article a');
  });

  it('shows the folder chips on All with the current one marked', () => {
    const { el } = setup(false);
    const chips = el.querySelector('nav[aria-label="By folder"]')!;
    expect(
      [...chips.querySelectorAll('a')].map((a) => a.textContent!.replace(/\s+/g, ' ').trim()),
    ).toEqual(['All 3 unread', 'Design 3 unread']);
    expect(chips.querySelector('a[aria-current="page"]')!.textContent).toContain('All');
  });

  it('shows the chips on a folder’s list with that folder current, and none on Saved', () => {
    const design = setup(false, 'Design');
    const current = design.el.querySelector('nav[aria-label="By folder"] a[aria-current]')!;
    expect(current.getAttribute('href')).toBe('/reader/f/Design');
    TestBed.resetTestingModule();
    const saved = setup(false, 'saved');
    expect(saved.el.querySelector('nav[aria-label="By folder"]')).toBeNull();
  });

  it('keeps a day and its rows as they were when a row above them changes', () => {
    const { fixture, el, db, push, items } = setup(false);
    push([item('a', 1), item('b', 2), item('y1', 13)]);
    fixture.detectChanges();
    const section = el.querySelectorAll('section')[1];
    const y1 = el.querySelector('li[data-id="y1"]');
    const b = el.querySelector('li[data-id="b"]');
    // A row in the first day marked read by hand, Show read off: it goes.
    items.setRead('a', true);
    fixture.detectChanges();
    expect(el.querySelector('li[data-id="a"]')).toBeNull();
    expect(el.querySelector('li[data-id="y1"]')).toBe(y1);
    expect(el.querySelector('li[data-id="b"]')).toBe(b);
    expect(el.querySelectorAll('section')[1]).toBe(section);
    // And a snapshot bringing a new article in at the top.
    db.put('users/u1/feedItems/n', item('n', 0.5).data);
    fixture.detectChanges();
    expect(el.querySelector('li[data-id="y1"]')).toBe(y1);
    expect(el.querySelector('li[data-id="b"]')).toBe(b);
  });

  it('gathers what is marked while Undo shows into one offer, and Undo restores it all', () => {
    vi.useFakeTimers();
    try {
      const { fixture, el, db, push, items, status } = setup(false);
      push([item('a', 1), item('b', 2), item('y1', 13), item('y2', 30)]);
      fixture.detectChanges();
      el.querySelectorAll<HTMLElement>('.day-head')[1].querySelector('button')!.click();
      fixture.detectChanges();
      expect(status()).toBe('2 marked read. Undo');
      vi.advanceTimersByTime(UNDO_MS / 2);
      el.querySelector<HTMLElement>('.day-head button')!.click();
      fixture.detectChanges();
      expect(status()).toBe('4 marked read. Undo');
      // The few seconds start again with the second batch.
      vi.advanceTimersByTime(UNDO_MS - 100);
      fixture.detectChanges();
      expect(status()).toBe('4 marked read. Undo');
      el.querySelector<HTMLButtonElement>('[role="status"] button')!.click();
      fixture.detectChanges();
      expect(db.commit.mock.lastCall![0].map((w) => w.path).sort()).toEqual([
        'users/u1/feedItems/a',
        'users/u1/feedItems/b',
        'users/u1/feedItems/y1',
        'users/u1/feedItems/y2',
      ]);
      expect(items.unreadCounts()['all']).toBe(4);
      expect(status()).toBe('4 unread again.');
    } finally {
      vi.useRealTimers();
    }
  });

  it('puts the focus on the list when the Undo it was on lapses', () => {
    vi.useFakeTimers();
    try {
      const { fixture, el } = setup(false);
      el.querySelector<HTMLButtonElement>('button.all')!.click();
      fixture.detectChanges();
      const undo = el.querySelector<HTMLButtonElement>('[role="status"] button')!;
      undo.focus();
      vi.advanceTimersByTime(UNDO_MS);
      fixture.detectChanges();
      expect(el.querySelector('[role="status"] button')).toBeNull();
      expect(document.activeElement).toBe(
        el.querySelector('[role="group"][aria-label="Articles"]'),
      );
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('ReaderList, the list pane of the Reader’s panes (#289)', () => {
  const all = { kind: 'folder', name: 'all' } as const;
  afterEach(() => vi.unstubAllGlobals());

  it('draws no header or main of its own, and scrolls in its own box', () => {
    const { el } = setup(false, undefined, { pane: true, shelf: all });
    expect(el.querySelector('main')).toBeNull();
    expect(el.querySelector('app-reader-bar')).toBeNull();
    const box = el.querySelector('.pane-body')!;
    expect(box.querySelectorAll('li[data-id]')).toHaveLength(3);
    // The observer of #172 watches the rows against that box.
    expect(observerRoot).toBe(box);
  });

  it('gives each row the toolbar’s icons, and a day the tick (2026-11-22)', () => {
    const { fixture, el, items } = setup(false, undefined, { pane: true, shelf: all });
    const row = el.querySelector<HTMLElement>('li[data-id="a"]')!;
    const acts = [...row.querySelectorAll<HTMLButtonElement>('.acts button')];
    expect(acts.map((b) => b.getAttribute('aria-label'))).toEqual([
      'Mark read: Article a',
      'Save for later: Article a',
    ]);
    // Icons alone, each with its tooltip; Save shows its state pressed.
    for (const b of acts) {
      expect(b.textContent!.trim()).toBe('');
      expect(b.querySelector('svg')).not.toBeNull();
      expect(b.title).not.toBe('');
    }
    expect(acts[1].getAttribute('aria-pressed')).toBe('false');
    acts[1].click();
    fixture.detectChanges();
    expect(items.find('a')?.saved).toBe(true);
    expect(acts[1].getAttribute('aria-pressed')).toBe('true');
    // A day's Mark these read is a tick, named in words, with a tooltip.
    const day = el.querySelector<HTMLButtonElement>('.day-head button')!;
    expect(day.getAttribute('aria-label')).toBe('Mark these read');
    expect(day.title).toContain('Mark these read');
    expect(day.querySelector('svg')).not.toBeNull();
    // Mark read: read, and gone from the list, which shows the unread.
    acts[0].click();
    fixture.detectChanges();
    expect(items.find('a')?.read).toBe(true);
    expect(el.querySelector('li[data-id="a"]')).toBeNull();
  });

  it('takes the shelf the panes give it, not its route', () => {
    const { el } = setup(false, 'Design', {
      pane: true,
      shelf: { kind: 'folder', name: 'Games' },
    });
    expect(el.querySelector('h2')!.textContent).toBe('Games');
    expect(el.querySelectorAll('li[data-id]')).toHaveLength(0);
  });

  it('keeps the article open beside it as its current row once read, the keys the article’s', () => {
    const { fixture, el, items } = setup(false, undefined, {
      pane: true,
      shelf: all,
      current: 'b',
      ownKeys: false,
    });
    // The article page reads it as it opens, and keeps it in the run.
    items.visit(all, 'b');
    items.setRead('b', true);
    fixture.detectChanges();
    const rowB = el.querySelector('li[data-id="b"]')!;
    expect(el.querySelectorAll('li[data-id]')).toHaveLength(3);
    expect(rowB.classList).toContain('read');
    expect(rowB.classList).toContain('cursor');
    expect(rowB.querySelector('a')!.getAttribute('aria-current')).toBe('true');
    // j and m are the article's while it is open.
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'j' }));
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'm' }));
    fixture.detectChanges();
    expect(el.querySelector('li.cursor')!.getAttribute('data-id')).toBe('b');
    expect(items.find('b')?.read).toBe(true);
    // The next article opened beside it is current in its turn, and the
    // one before stays, read, as the article's previous.
    items.visit(all, 'c');
    items.setRead('c', true);
    fixture.componentRef.setInput('current', 'c');
    fixture.detectChanges();
    expect(el.querySelector('li.cursor')!.getAttribute('data-id')).toBe('c');
    expect(el.querySelectorAll('li.read')).toHaveLength(2);
  });

  it('counts a scroll of its own box as the page moving (#172)', () => {
    vi.useFakeTimers();
    try {
      const { el, db, leave, look } = setup(true, undefined, { pane: true, shelf: all });
      look();
      window.dispatchEvent(new Event('wheel'));
      el.querySelector('.pane-body')!.dispatchEvent(new Event('scroll'));
      leave('a');
      vi.advanceTimersByTime(PASSED_MS + SETTLE_MS);
      expect(db.commit).toHaveBeenCalledTimes(1);
      expect(db.commit.mock.lastCall![0].map((w) => w.path)).toEqual(['users/u1/feedItems/a']);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('ReaderList, the list pane scrolling itself to the article (#289)', () => {
  const all = { kind: 'folder', name: 'all' } as const;
  afterEach(() => vi.unstubAllGlobals());

  it('marks no row its own scroll to the current row put above the top (#172)', () => {
    vi.useFakeTimers();
    try {
      const { fixture, el, db, leave, look } = setup(true, undefined, { pane: true, shelf: all });
      look();
      // An article opens beside the list: its row is scrolled into view,
      // and the rows are looked at afresh from there.
      fixture.componentRef.setInput('current', 'c');
      fixture.detectChanges();
      look('a');
      const scroll = () => {
        window.dispatchEvent(new Event('wheel'));
        el.querySelector('.pane-body')!.dispatchEvent(new Event('scroll'));
      };
      scroll();
      vi.advanceTimersByTime(PASSED_MS + SETTLE_MS);
      expect(db.commit).not.toHaveBeenCalled();
      // The gardener scrolls b past: that counts.
      leave('b');
      scroll();
      vi.advanceTimersByTime(PASSED_MS + SETTLE_MS);
      expect(db.commit).toHaveBeenCalledTimes(1);
      expect(db.commit.mock.lastCall![0].map((w) => w.path)).toEqual(['users/u1/feedItems/b']);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('ReaderList, the run through a shelf in the panes (#289)', () => {
  const all = { kind: 'folder', name: 'all' } as const;
  afterEach(() => vi.unstubAllGlobals());

  it('keeps the run when the panes open with an article, and ends it when they open on a list', () => {
    const { items } = setup(false);
    items.visit(all, 'a');
    items.visit(all, 'b');
    // A reload of an article in the panes: the list beside it keeps the run.
    const withArticle = TestBed.createComponent(ReaderList);
    withArticle.componentRef.setInput('pane', true);
    withArticle.componentRef.setInput('shelf', all);
    withArticle.componentRef.setInput('current', 'b');
    withArticle.detectChanges();
    expect([...items.visitedIn(all)]).toEqual(['a', 'b']);
    // The panes on a list, with no article: as the list's own screen.
    const onList = TestBed.createComponent(ReaderList);
    onList.componentRef.setInput('pane', true);
    onList.componentRef.setInput('shelf', all);
    onList.detectChanges();
    expect([...items.visitedIn(all)]).toEqual([]);
  });
});
