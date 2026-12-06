import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { NotesService } from '../notes/notes.service';
import { ONLINE } from '../platform/platform';
import { FakeNotes, noteRecord } from '../testing/fakes';
import {
  KITCHEN_MIGRATION_API,
  KitchenMigration,
  type KitchenMigrationResult,
  dryRunWords,
  runWords,
} from './kitchen-migration';

const result = (over: Partial<KitchenMigrationResult> = {}): KitchenMigrationResult => ({
  dryRun: true,
  recipes: 3,
  done: 1,
  todo: 2,
  items: { exact: 2, otherName: 1, probably: 1, none: 3, pinned: 0 },
  created: 2,
  refused: { count: 0, ids: [] },
  left: 0,
  ...over,
});

async function render(opts: { online?: boolean; refused?: string[] } = {}) {
  let online = opts.online ?? true;
  const refused = { count: opts.refused?.length ?? 0, ids: opts.refused ?? [] };
  const api = {
    count: vi.fn(async () => result({ refused })),
    run: vi.fn(async () => result({ dryRun: false, runId: 'run1', refused })),
  };
  const notes = new FakeNotes();
  notes.signIn([{ ...noteRecord('r9', 'Stew'), kind: 'recipe' }]);
  await TestBed.configureTestingModule({
    imports: [KitchenMigration],
    providers: [
      provideRouter([]),
      { provide: KITCHEN_MIGRATION_API, useValue: api },
      { provide: ONLINE, useValue: () => online },
      { provide: NotesService, useValue: notes },
    ],
  }).compileComponents();
  const fixture = TestBed.createComponent(KitchenMigration);
  await fixture.whenStable();
  const el = fixture.nativeElement as HTMLElement;
  const button = (name: string) =>
    [...el.querySelectorAll('button')].find((b) => b.textContent!.trim() === name);
  const status = () => el.querySelector('[role="status"]')?.textContent?.replace(/\s+/g, ' ');
  return {
    el,
    api,
    button,
    status,
    goOffline: () => (online = false),
    async click(name: string) {
      button(name)!.click();
      await fixture.whenStable();
    },
  };
}

describe('KitchenMigration', () => {
  it('counts first, in plain words, and moves only once confirmed', async () => {
    const r = await render();
    await r.click('Move Kitchen to its new data');
    expect(r.api.count).toHaveBeenCalledTimes(1);
    expect(r.api.run).not.toHaveBeenCalled();
    expect(r.status()).toContain('2 recipes to move, and 1 recipe moved already.');
    expect(r.status()).toContain(
      "Moving would tie 6 ingredient lines to Kitchen's ingredients, adding 2 new ingredients.",
    );
    expect(r.status()).toContain('1 line Kitchen is only probably sure of');
    expect(r.button('Move it')!.getAttribute('aria-describedby')).toBe('kitchen-migration-said');
    expect(r.el.querySelector('a[href="/kitchen/ingredients"]')).toBeNull();

    await r.click('Move it');
    expect(r.api.run).toHaveBeenCalledTimes(1);
    expect(r.status()).toContain('Moved 2 recipes: 6 lines tied, 2 ingredients added.');
    expect(r.status()).toContain('1 line left to check');
    expect(r.el.querySelector('a[href="/kitchen/ingredients"]')!.textContent).toBe('Ingredients');
    // Safe to press again: it counts afresh.
    expect(r.button('Move Kitchen to its new data')).toBeDefined();
  });

  it('lets the count go without moving', async () => {
    const r = await render();
    await r.click('Move Kitchen to its new data');
    await r.click('Not now');
    expect(r.api.run).not.toHaveBeenCalled();
    expect(r.status()!.trim()).toBe('');
    expect(document.activeElement).toBe(r.button('Move Kitchen to its new data'));
  });

  // Review of #397 (2026-12-06): announced, and focus never lost.
  it('has its status region from the start, and moves focus to the button in place', async () => {
    const r = await render();
    expect(r.el.querySelector('[role="status"]')).not.toBeNull();
    expect(r.status()!.trim()).toBe('');
    r.button('Move Kitchen to its new data')!.focus();
    await r.click('Move Kitchen to its new data');
    expect(document.activeElement).toBe(r.button('Move it'));
    await r.click('Move it');
    expect(document.activeElement).toBe(r.button('Move Kitchen to its new data'));
  });

  it('keeps a pressed button focusable while it waits, and ignores another press', async () => {
    let answer!: (v: KitchenMigrationResult) => void;
    const r = await render();
    r.api.count.mockReturnValueOnce(new Promise((res) => (answer = res)));
    await r.click('Move Kitchen to its new data');
    const start = r.button('Move Kitchen to its new data')!;
    expect(start.disabled).toBe(false);
    expect(start.getAttribute('aria-disabled')).toBe('true');
    await r.click('Move Kitchen to its new data');
    expect(r.api.count).toHaveBeenCalledTimes(1);
    answer(result());
  });

  it('says it needs the network offline, and calls nothing', async () => {
    const r = await render({ online: false });
    await r.click('Move Kitchen to its new data');
    expect(r.api.count).not.toHaveBeenCalled();
    expect(r.status()).toContain('Moving Kitchen needs the network');
  });

  it('links each recipe it could not read, by its title', async () => {
    const r = await render({ refused: ['r9', 'gone'] });
    await r.click('Move Kitchen to its new data');
    const links = [...r.el.querySelectorAll('ul a')].map((a) => [
      a.textContent,
      a.getAttribute('href'),
    ]);
    expect(links).toEqual([
      ['Stew', '/n/r9'],
      ['Untitled recipe', '/n/gone'],
    ]);
    expect(r.status()).toContain('2 recipes could not be read here');
  });

  it('says why when the server refuses', async () => {
    const r = await render();
    r.api.count.mockRejectedValueOnce(new Error('your data key is not available here yet'));
    await r.click('Move Kitchen to its new data');
    expect(r.status()).toContain('Could not move Kitchen: your data key is not available here yet');
    expect(r.button('Move Kitchen to its new data')!.disabled).toBe(false);
  });
});

describe('the words', () => {
  it('says when every recipe is moved, and when a run stopped for time', () => {
    expect(dryRunWords(result({ recipes: 4, done: 4, todo: 0 }))[0]).toBe(
      'All 4 recipes are moved already.',
    );
    expect(dryRunWords(result({ recipes: 0, done: 0, todo: 0 }))).toEqual([
      'There are no recipes to move.',
    ]);
    const stopped = runWords(result({ left: 5, items: { ...result().items, probably: 0 } }));
    expect(stopped).toContain('No lines left to check.');
    expect(stopped).toContain(
      'Stopped for time with 5 recipes to go: press Move Kitchen to its new data again to go on.',
    );
    expect(runWords(result({ todo: 0 }))[0]).toBe('Nothing needed moving.');
  });
});
