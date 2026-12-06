import { DOCUMENT } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { SwUpdate } from '@angular/service-worker';
import { Subject } from 'rxjs';
import { AppUpdate, mainScriptOf, servedPage } from './app-update';

// Check for updates told Eric he had the latest version while his phone
// sat two deploys behind (2026-12-06): the worker answers "no update"
// both when there is none and when it could not take one.

const page = (main: string) =>
  `<html><body><script src="${main}" type="module"></script></body></html>`;

function setup(updates: Partial<SwUpdate> | null, own = 'main-OLD111.js') {
  const doc = document.implementation.createHTMLDocument('');
  const script = doc.createElement('script');
  script.setAttribute('src', own);
  doc.body.append(script);
  TestBed.configureTestingModule({
    providers: [
      { provide: DOCUMENT, useValue: doc },
      ...(updates ? [{ provide: SwUpdate, useValue: updates }] : []),
    ],
  });
  return TestBed.inject(AppUpdate);
}

describe('AppUpdate', () => {
  afterEach(() => vi.restoreAllMocks());

  it('reads a page’s main script', () => {
    expect(mainScriptOf(page('main-52VE7RLD.js'))).toBe('main-52VE7RLD.js');
    expect(mainScriptOf('<html></html>')).toBeUndefined();
  });

  it('says so where no worker manages updates', async () => {
    expect(await setup(null).check()).toEqual({ state: 'unmanaged' });
  });

  it('says so where the worker is off', async () => {
    expect(await setup({ isEnabled: false }).check()).toEqual({ state: 'unmanaged' });
  });

  it('finds a newer version ready', async () => {
    const read = vi.spyOn(servedPage, 'read');
    const app = setup({ isEnabled: true, checkForUpdate: async () => true });
    expect(await app.check()).toEqual({ state: 'ready' });
    expect(read).not.toHaveBeenCalled();
  });

  it('is the latest when the server names this page’s own script', async () => {
    vi.spyOn(servedPage, 'read').mockResolvedValue(page('main-OLD111.js'));
    const app = setup({
      isEnabled: true,
      checkForUpdate: async () => false,
      activateUpdate: async () => false,
    });
    expect(await app.check()).toEqual({ state: 'latest' });
  });

  it('is stuck when the server has a newer build the worker did not take', async () => {
    vi.spyOn(servedPage, 'read').mockResolvedValue(page('main-NEW222.js'));
    const app = setup({
      isEnabled: true,
      checkForUpdate: async () => false,
      activateUpdate: async () => false,
    });
    expect(await app.check()).toEqual({ state: 'stuck' });
  });

  it('says why when the worker reported a failed installation', async () => {
    vi.spyOn(servedPage, 'read').mockResolvedValue(page('main-NEW222.js'));
    const events = new Subject<unknown>();
    const app = setup({
      isEnabled: true,
      versionUpdates: events as unknown as SwUpdate['versionUpdates'],
      checkForUpdate: async () => {
        events.next({ type: 'VERSION_INSTALLATION_FAILED', error: 'Quota exceeded' });
        return false;
      },
    });
    expect(await app.check()).toEqual({ state: 'stuck', why: 'Quota exceeded' });
  });

  it('takes a newer version the worker fetched already', async () => {
    const read = vi.spyOn(servedPage, 'read').mockResolvedValue(page('main-NEW222.js'));
    const activateUpdate = vi.fn(async () => true);
    const app = setup({ isEnabled: true, checkForUpdate: async () => false, activateUpdate });
    expect(await app.check()).toEqual({ state: 'ready' });
    expect(activateUpdate).toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });

  it('is offline when the check throws and the server cannot be read', async () => {
    vi.spyOn(servedPage, 'read').mockResolvedValue(undefined);
    const app = setup({
      isEnabled: true,
      checkForUpdate: async () => {
        throw new Error('no network');
      },
    });
    expect(await app.check()).toEqual({ state: 'offline' });
  });

  it('is offline, never the latest, when the server cannot be read', async () => {
    vi.spyOn(servedPage, 'read').mockResolvedValue(undefined);
    const app = setup({
      isEnabled: true,
      checkForUpdate: async () => false,
      activateUpdate: async () => false,
    });
    expect(await app.check()).toEqual({ state: 'offline' });
  });
});
