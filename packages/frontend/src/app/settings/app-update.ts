import { DOCUMENT, Injectable, inject } from '@angular/core';
import { SwUpdate } from '@angular/service-worker';

/**
 * What a look for a newer version found (2026-12-06). `stuck` is the
 * case that used to read as `latest`: the server has a newer build, and
 * the service worker on this device did not take it (Eric's phone sat
 * on one build through two deploys, and Check for updates said it had
 * the latest).
 */
export type UpdateCheck =
  | { state: 'unmanaged' }
  | { state: 'ready' }
  | { state: 'latest' }
  | { state: 'stuck'; why?: string }
  | { state: 'offline' };

/** The main script a page names: its build's own mark. */
export function mainScriptOf(html: string): string | undefined {
  return /\bsrc="(main-[\w-]+\.js)"/.exec(html)?.[1];
}

/** The page the server has now, past the service worker and every cache. */
export const servedPage = {
  read: async (): Promise<string | undefined> => {
    try {
      // `ngsw-bypass` is Angular's own way past its worker.
      // Ten seconds at most: a hung connection must not hold the button.
      const res = await fetch(`/?ngsw-bypass=true&at=${Date.now()}`, {
        cache: 'no-store',
        signal: AbortSignal.timeout(10_000),
      });
      return res.ok ? await res.text() : undefined;
    } catch {
      return undefined;
    }
  },
};

/**
 * Looks for a newer version, and does not take the worker's word for
 * there being none: Angular's `checkForUpdate` answers false both when
 * this is the newest build and when a newer one could not be fetched
 * whole, and also when it fetched one already and only waits to be
 * told to use it. So a version waiting is taken first, and then the
 * page the server has now is read and its main script set beside this
 * page's own.
 */
@Injectable({ providedIn: 'root' })
export class AppUpdate {
  private readonly updates = inject(SwUpdate, { optional: true });
  private readonly doc = inject(DOCUMENT);

  async check(): Promise<UpdateCheck> {
    const updates = this.updates;
    if (!updates?.isEnabled) return { state: 'unmanaged' };
    let why: string | undefined;
    const heard = updates.versionUpdates?.subscribe((e) => {
      if (e.type === 'VERSION_INSTALLATION_FAILED') why = e.error;
    });
    try {
      if (await updates.checkForUpdate()) return { state: 'ready' };
    } catch (err) {
      why ??= err instanceof Error ? err.message : String(err);
    } finally {
      heard?.unsubscribe();
    }
    // A newer build the worker fetched in the background, on its own,
    // is one it "has": `checkForUpdate` answers false for it, and
    // nothing switched this page to it (review of #402). Taking it is
    // the update Eric's phone was waiting for.
    try {
      if (await updates.activateUpdate()) return { state: 'ready' };
    } catch (err) {
      why ??= err instanceof Error ? err.message : String(err);
    }
    const served = mainScriptOf((await servedPage.read()) ?? '');
    const own = this.ownMain();
    // Not "latest" on the worker's word alone: offline it says "no
    // update" too.
    if (!served) return { state: 'offline' };
    if (own && served !== own) return { state: 'stuck', ...(why ? { why } : {}) };
    return { state: 'latest' };
  }

  /** Takes the version a check found ready. */
  async activate(): Promise<void> {
    await this.updates?.activateUpdate();
  }

  /** This page's own main script, as its index named it. */
  private ownMain(): string | undefined {
    const src = this.doc.querySelector('script[src^="main-"]')?.getAttribute('src');
    return src ? mainScriptOf(`src="${src}"`) : undefined;
  }
}
