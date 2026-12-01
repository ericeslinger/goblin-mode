import { TestBed } from '@angular/core/testing';
import type { User } from 'firebase/auth';
import { AuthService } from '../auth.service';
import { HOME_TILES_KEY, HomeTilesService } from '../home/home-tiles';
import { START_ON_KEY, StartOnService } from '../home/start-on';
import { STORAGE } from '../platform/platform';
import { FakeDb, FakeStamp, isServerTime, provideFakeDb } from '../testing/fake-db';
import { FakeAuthService } from '../testing/fakes';
import { SETTINGS_API, type SettingsApi, ThemeSync } from './theme-sync.service';
import { PREFERS_DARK, THEME_KEY, ThemeService } from './theme.service';

type Next = (data: Record<string, unknown> | undefined, fromCache: boolean, local: boolean) => void;

/** A stand-in settings doc: `push` delivers a snapshot. */
class FakeSettingsApi implements SettingsApi {
  private next: Next = () => undefined;
  readonly stop = vi.fn();
  listen = vi.fn((_path: string, next: Next) => {
    this.next = next;
    return this.stop;
  });
  set = vi.fn((_path: string, _data: Record<string, unknown>) => Promise.resolve());
  now = () => 'SERVER_TIME';

  push(data: Record<string, unknown> | undefined, fromCache = false, local = false): void {
    this.next(data, fromCache, local);
  }
}

function setup(stored?: unknown) {
  localStorage.clear();
  if (stored !== undefined) localStorage.setItem(THEME_KEY, JSON.stringify(stored));
  const api = new FakeSettingsApi();
  const auth = new FakeAuthService();
  TestBed.configureTestingModule({
    providers: [
      { provide: AuthService, useValue: auth },
      { provide: SETTINGS_API, useValue: api },
      { provide: PREFERS_DARK, useValue: null },
    ],
  });
  TestBed.inject(ThemeSync);
  const theme = TestBed.inject(ThemeService);
  const startOn = TestBed.inject(StartOnService);
  const tiles = TestBed.inject(HomeTilesService);
  TestBed.tick();
  const signIn = (uid = 'u1') => {
    auth.user.set({ uid, email: 'eric@example.com' } as User);
    TestBed.tick();
  };
  return { api, auth, theme, startOn, tiles, signIn };
}

describe('ThemeSync', () => {
  afterEach(() => localStorage.clear());

  it('listens to the signed-in gardener’s settings doc', () => {
    const { api, signIn } = setup();
    expect(api.listen).not.toHaveBeenCalled();
    signIn('u1');
    expect(api.listen).toHaveBeenCalledWith(
      'users/u1/settings/app',
      expect.any(Function),
      expect.any(Function),
    );
  });

  it('adopts a choice made on another device, without writing it back', () => {
    const { api, theme, signIn } = setup();
    signIn();
    api.push({ theme: 'pixel', mode: 'dark', updatedAt: 'x' });
    TestBed.tick();
    expect(theme.theme()).toBe('pixel');
    expect(theme.mode()).toBe('dark');
    expect(JSON.parse(localStorage.getItem(THEME_KEY)!)).toEqual({ theme: 'pixel', mode: 'dark' });
    expect(api.set).not.toHaveBeenCalled();
  });

  it('writes a choice made here to the settings doc', () => {
    const { api, theme, signIn } = setup();
    signIn();
    api.push({ theme: 'herbarium', mode: 'system', updatedAt: 'x' });
    theme.set('moss', 'light');
    TestBed.tick();
    expect(api.set).toHaveBeenCalledExactlyOnceWith('users/u1/settings/app', {
      theme: 'moss',
      mode: 'light',
      updatedAt: 'SERVER_TIME',
    });
  });

  it('uploads this device’s choice when the gardener has no settings yet', () => {
    const { api, signIn } = setup({ theme: 'night', mode: 'dark' });
    signIn();
    api.push(undefined);
    expect(api.set).toHaveBeenCalledExactlyOnceWith('users/u1/settings/app', {
      theme: 'night',
      mode: 'dark',
      updatedAt: 'SERVER_TIME',
    });
  });

  it('waits for the server before taking a missing doc as missing', () => {
    const { api, signIn } = setup({ theme: 'night', mode: 'dark' });
    signIn();
    api.push(undefined, true);
    expect(api.set).not.toHaveBeenCalled();
    api.push({ theme: 'pixel', mode: 'light', updatedAt: 'x' });
    expect(api.set).not.toHaveBeenCalled();
  });

  it('drops a choice held from sign-in restore when restore ends signed out', () => {
    const { api, theme, auth, signIn } = setup();
    auth.user.set(undefined);
    TestBed.tick();
    theme.set('moss', 'light');
    TestBed.tick();
    auth.user.set(null);
    TestBed.tick();
    signIn('u2');
    api.push({ theme: 'pixel', mode: 'dark', updatedAt: 'x' });
    expect(api.set).not.toHaveBeenCalled();
    expect(theme.theme()).toBe('pixel');
  });

  it('writes nothing when neither the doc nor this device has a choice', () => {
    const { api, signIn } = setup();
    signIn();
    api.push(undefined);
    expect(api.set).not.toHaveBeenCalled();
  });

  it('writes a choice made while sign-in is restoring, over the older doc', () => {
    const { api, theme, auth, signIn } = setup();
    auth.user.set(undefined);
    TestBed.tick();
    theme.set('moss', 'light');
    TestBed.tick();
    signIn();
    api.push({ theme: 'pixel', mode: 'dark', updatedAt: 'x' });
    expect(theme.theme()).toBe('moss');
    expect(api.set).toHaveBeenCalledExactlyOnceWith('users/u1/settings/app', {
      theme: 'moss',
      mode: 'light',
      updatedAt: 'SERVER_TIME',
    });
  });

  it('never adopts the echo of its own write over a newer choice', () => {
    const { api, theme, signIn } = setup();
    signIn();
    api.push({ theme: 'herbarium', mode: 'system', updatedAt: 'x' });
    theme.set('night', 'system');
    TestBed.tick();
    theme.set('night', 'dark');
    TestBed.tick();
    api.push({ theme: 'night', mode: 'system', updatedAt: 'x' }, false, true);
    expect(theme.mode()).toBe('dark');
  });

  it('ignores a malformed doc', () => {
    const { api, theme, signIn } = setup();
    signIn();
    api.push({ theme: 'neon', mode: 'dark' });
    expect(theme.theme()).toBe('herbarium');
  });

  it('keeps a signed-out choice on this device, and stops listening on sign-out', () => {
    const { api, theme, auth, signIn } = setup();
    theme.set('bog', 'dark');
    TestBed.tick();
    expect(api.set).not.toHaveBeenCalled();
    signIn();
    auth.user.set(null);
    TestBed.tick();
    expect(api.stop).toHaveBeenCalled();
  });

  it('carries Start on in the same doc, both ways (#219)', () => {
    const { api, theme, startOn, signIn } = setup();
    signIn();
    api.push({ theme: 'moss', mode: 'light', startOn: 'home', updatedAt: 'x' });
    TestBed.tick();
    expect(startOn.choice()).toBe('home');
    expect(api.set).not.toHaveBeenCalled();

    startOn.set('right-now');
    TestBed.tick();
    expect(api.set).toHaveBeenLastCalledWith('users/u1/settings/app', {
      theme: 'moss',
      mode: 'light',
      startOn: 'right-now',
      updatedAt: 'SERVER_TIME',
    });
    // A theme chosen later keeps it in the doc, which is written whole.
    theme.set('night', 'dark');
    TestBed.tick();
    expect(api.set).toHaveBeenLastCalledWith('users/u1/settings/app', {
      theme: 'night',
      mode: 'dark',
      startOn: 'right-now',
      updatedAt: 'SERVER_TIME',
    });
  });

  it('keeps this device’s Start on when the doc has none', () => {
    const { api, startOn, signIn } = setup();
    startOn.set('home');
    signIn();
    api.push({ theme: 'moss', mode: 'light', updatedAt: 'x' });
    TestBed.tick();
    expect(startOn.choice()).toBe('home');
  });

  it('writes a Start on chosen while sign-in is restoring, over the older doc', () => {
    const { api, auth, startOn, signIn } = setup();
    auth.user.set(undefined);
    TestBed.tick();
    startOn.set('note');
    TestBed.tick();
    expect(api.set).not.toHaveBeenCalled();
    signIn();
    api.push({ theme: 'herbarium', mode: 'system', startOn: 'home', updatedAt: 'x' }, true);
    TestBed.tick();
    expect(startOn.choice()).toBe('note');
    expect(JSON.parse(localStorage.getItem(START_ON_KEY)!)).toMatchObject({ choice: 'note' });
    expect(api.set).toHaveBeenLastCalledWith('users/u1/settings/app', {
      theme: 'herbarium',
      mode: 'system',
      startOn: 'note',
      updatedAt: 'SERVER_TIME',
    });
  });

  it('carries Home’s tiles in the same doc, both ways (#222)', () => {
    const { api, tiles, signIn } = setup();
    signIn();
    api.push({ theme: 'moss', mode: 'light', homeTiles: ['map', 'notes'], updatedAt: 'x' });
    TestBed.tick();
    expect(tiles.arrangement()).toEqual({ order: ['map', 'notes'], hidden: [] });
    expect(api.set).not.toHaveBeenCalled();

    tiles.reorder(['notes', 'map']);
    tiles.remove('reader');
    TestBed.tick();
    expect(api.set).toHaveBeenLastCalledWith('users/u1/settings/app', {
      theme: 'moss',
      mode: 'light',
      homeTiles: ['notes', 'map'],
      homeHidden: ['reader'],
      updatedAt: 'SERVER_TIME',
    });
  });

  it('keeps this device’s tiles when the doc has none, and ignores a malformed list', () => {
    const { api, tiles, signIn } = setup();
    tiles.reorder(['map']);
    signIn();
    api.push({ theme: 'moss', mode: 'light', updatedAt: 'x' });
    api.push({ theme: 'moss', mode: 'light', homeTiles: 'notes', updatedAt: 'x' });
    TestBed.tick();
    expect(tiles.arrangement().order).toEqual(['map']);
  });

  it('writes tiles arranged while sign-in is restoring, over the older doc', () => {
    const { api, auth, tiles, signIn } = setup();
    auth.user.set(undefined);
    TestBed.tick();
    tiles.reorder(['assistants', 'notes']);
    TestBed.tick();
    expect(api.set).not.toHaveBeenCalled();
    signIn();
    api.push(
      { theme: 'herbarium', mode: 'system', homeTiles: ['notes', 'assistants'], updatedAt: 'x' },
      true,
    );
    TestBed.tick();
    expect(tiles.arrangement().order).toEqual(['assistants', 'notes']);
    expect(JSON.parse(localStorage.getItem(HOME_TILES_KEY)!)).toMatchObject({
      order: ['assistants', 'notes'],
    });
    expect(api.set).toHaveBeenLastCalledWith('users/u1/settings/app', {
      theme: 'herbarium',
      mode: 'system',
      homeTiles: ['assistants', 'notes'],
      homeHidden: [],
      updatedAt: 'SERVER_TIME',
    });
  });
});

describe('SETTINGS_API over the shared Db (#349, 2026-12-01)', () => {
  const PATH = 'users/u1/settings/app';

  it('listens with metadata, passing on fromCache and its own pending writes', async () => {
    const db = new FakeDb({ cacheFirst: true, online: false });
    TestBed.configureTestingModule({
      providers: [...provideFakeDb(db), { provide: STORAGE, useValue: null }],
    });
    const api = TestBed.inject(SETTINGS_API);
    const heard: [Record<string, unknown> | undefined, boolean, boolean][] = [];
    const error = vi.fn();
    api.listen(PATH, (data, fromCache, local) => heard.push([data, fromCache, local]), error);
    expect(db.listenDoc).toHaveBeenCalledWith(
      PATH,
      { metadata: true },
      expect.any(Function),
      error,
    );
    // The cache's "no doc", then the server's.
    expect(heard).toEqual([[undefined, true, false]]);
    db.serve();
    expect(heard.at(-1)).toEqual([undefined, false, false]);
    const now = api.now();
    expect(isServerTime(now)).toBe(true);
    const written = api.set(PATH, { theme: 'bog', updatedAt: now }, true);
    expect(db.set).toHaveBeenCalledWith(PATH, { theme: 'bog', updatedAt: now }, { merge: true });
    // Its own write, pending: the server time reads null, as without estimate.
    expect(heard.at(-1)).toEqual([{ theme: 'bog', updatedAt: null }, false, true]);
    db.online();
    await written;
    expect(heard.at(-1)).toMatchObject([{ theme: 'bog' }, false, false]);
    expect(heard.at(-1)![0]!['updatedAt']).toBeInstanceOf(FakeStamp);
    void api.set(PATH, { theme: 'moss' });
    expect(db.set).toHaveBeenLastCalledWith(PATH, { theme: 'moss' }, { merge: false });
  });
});
