// The Kitchen census's own logic (#392 stage 2c, 2026-12-05), over the
// functions' in-memory Firestore, so it runs in the gate with no
// emulator and no credentials: its counts, its exit status, what --ids
// prints, that it prints no text, and that nothing it holds can write.
import { readFileSync } from 'node:fs';
import { FieldPath } from 'firebase-admin/firestore';
import { describe, expect, it, vi } from 'vitest';
import { type Store, fakeDb } from '../packages/functions/src/testing/fake-firestore';
import { census, exitStatus, format, loadVersions, main, parseArgs } from './count-kitchen.mjs';
import { readOnly } from './count-plain.mjs';

const byId = FieldPath.documentId();
const versions = { recipe: 1, ingredient: 1 };

// Words no count, path or field name holds, so a leak is plain to see.
const WORDS = ['Quokka body', 'Wombat title', 'Numbat section'];
const [BODY, TITLE, SECTION] = WORDS;

/** The fake with `listDocuments` on a collection, as the admin SDK has it. */
function withListing(store: Store) {
  const db = fakeDb(store) as unknown as Record<string, (...a: unknown[]) => unknown>;
  const listing = (path: string) => async () => {
    const ids = new Set<string>();
    for (const p of store.keys()) {
      if (p.startsWith(`${path}/`)) ids.add(p.slice(path.length + 1).split('/')[0]);
    }
    return [...ids].sort().map((id) => db['doc'](`${path}/${id}`));
  };
  return {
    ...db,
    collection: (path: string) =>
      Object.assign(db['collection'](path) as object, { listDocuments: listing(path) }),
  };
}

const recipe = (meta?: unknown, over: Record<string, unknown> = {}) => ({
  kind: 'recipe',
  body: BODY,
  title: TITLE,
  ...(meta === undefined ? {} : { meta: { recipe: meta } }),
  ...over,
});

/** A garden before the run: three recipes, one pinned by Eric, and the old notes. */
function before(): Store {
  const s: Store = new Map();
  const a = 'users/alice';
  s.set(`${a}/notes/r1`, recipe());
  s.set(`${a}/notes/r2`, recipe({ v: 1, items: { k: 'i-x' }, pins: { k: true } }));
  s.set(`${a}/notes/r3`, recipe(undefined, { deletedAt: 1 }));
  s.set(`${a}/notes/pantry`, { kind: 'pantry', body: BODY });
  s.set(`${a}/notes/meals-2026-11-30`, { kind: 'mealplan', body: BODY });
  s.set(`${a}/notes/shopping-2026-11-30`, { kind: 'text', body: BODY });
  s.set(`${a}/notes/list-old`, { kind: 'text', body: BODY });
  s.set(`${a}/notes/n1`, { kind: 'text', body: BODY });
  s.set(`${a}/settings/modules`, {
    kitchen: {
      enabled: true,
      config: {
        groceryList: 'list-old',
        sections: { onions: SECTION, salt: SECTION },
        wrote: { '2026-11-30/Mon/dinner': [BODY] },
      },
    },
  });
  s.set(`${a}/ingredients/i-a`, { v: 1, names: ['sealed'] });
  return s;
}

/** The same garden after a run. */
function after(): Store {
  const s = before();
  s.set('users/alice/notes/r1', recipe({ v: 1, migrated: 'run1' }));
  s.set('users/alice/notes/r2', recipe({ v: 1, items: { k: 'i-x' }, migrated: 'run1' }));
  // The pantry moved (#392 stage 3): its mark, and the note archived.
  s.set('users/alice/kitchenMoves/pantry', { v: 1, run: 'run1' });
  // The list moved too (#392 stage 4a, 2026-12-06): its mark.
  s.set('users/alice/kitchenMoves/list', { v: 1, run: 'run1' });
  // And the plan (#392 stage 4b, 2026-12-06): its mark.
  s.set('users/alice/kitchenMoves/plan', { v: 1, run: 'run1' });
  s.set('users/alice/notes/pantry', { kind: 'pantry', body: BODY, archived: true });
  return s;
}

const run = (store: Store, uid?: string) =>
  census(readOnly(withListing(store)), versions, { byId, uid });
const text = (report: unknown, ids = false) =>
  format(report, { where: 'project p, every user', at: 'now', ids }).join('\n');

describe('the Kitchen census', () => {
  it('counts recipes by meta version and done, ingredients, the old notes and the settings', async () => {
    const report = await run(before());
    expect(report).toMatchObject({
      users: 1,
      recipes: 2,
      trashed: 1,
      meta: { none: 1, 1: 1 },
      migrated: 0,
      done: 0,
      ingredients: { 1: 1 },
      pantry: 1,
      pantriesMoved: 0,
      pantriesNotMoved: 1,
      listsMoved: 0,
      listsNotMoved: 1,
      plansMoved: 0,
      plansNotMoved: 1,
      pantryLiveAfter: 0,
      plans: 1,
      lists: 2,
      wrote: 1,
      sections: 2,
    });
    expect(exitStatus(report)).toBe(1);
    const out = text(report, true);
    expect(out).toContain('recipes: 2 (and 1 in Trash, not counted)');
    expect(out).toContain('  recipe meta: none 1, v1 1 (current)');
    expect(out).toContain('ingredients: 1, v1 1 (current)');
    expect(out).toContain('settings: 1 wrote key, 2 sections keys');
    expect(out).toContain('Not done: 2 recipes without meta at v1 marked by the migration.');
    expect(out).toContain('  users/alice/notes/r1\n  users/alice/notes/r2');
    expect(out).toContain('  pantries moved: 0, not moved: 1');
    expect(out).toContain('Not moved: 1 pantry.');
    expect(out).toContain('  lists moved: 0, not moved: 1');
    expect(out).toContain('Not moved: 1 grocery list');
    expect(out).toContain('  plans moved: 0, not moved: 1');
    expect(out).toContain('Not moved: 1 meal plan.');
    for (const w of WORDS) expect(out).not.toContain(w);
  });

  it('exits 0 once every recipe is done, and names no id without --ids', async () => {
    const report = await run(after());
    expect(report).toMatchObject({
      done: 2,
      migrated: 2,
      pantriesMoved: 1,
      pantriesNotMoved: 0,
      listsMoved: 1,
      listsNotMoved: 0,
      plansMoved: 1,
      plansNotMoved: 0,
    });
    expect(exitStatus(report)).toBe(0);
    const out = text(report);
    expect(out).toContain('Every recipe is done.');
    expect(out).toContain('Every pantry is moved.');
    expect(out).toContain('Every grocery list is moved.');
    expect(out).toContain('Every meal plan is moved.');
    expect(out).not.toContain('users/alice/notes/');
  });

  // #392 stage 3 (2026-12-06): a pantry note live after its move.
  it('exits 1 on a pantry note neither archived nor in Trash after the move', async () => {
    const s = after();
    s.set('users/alice/notes/p2', { kind: 'pantry', body: BODY });
    s.set('users/alice/notes/p3', { kind: 'pantry', body: BODY, deletedAt: 1 });
    const report = await run(s);
    expect(report).toMatchObject({ pantry: 3, pantryLiveAfter: 1 });
    expect(exitStatus(report)).toBe(1);
    const out = text(report);
    expect(out).toContain('Live after the move: 1 pantry note neither archived nor in Trash');
    for (const w of WORDS) expect(out).not.toContain(w);
  });

  // #392 stage 4a (2026-12-06): a pantry moved but its list not yet.
  it('exits 1 on a list not yet moved', async () => {
    const s = after();
    s.delete('users/alice/kitchenMoves/list');
    s.delete('users/alice/kitchenMoves/plan');
    const report = await run(s);
    expect(report).toMatchObject({ pantriesMoved: 1, listsMoved: 0, listsNotMoved: 1 });
    expect(exitStatus(report)).toBe(1);
    expect(text(report)).toContain('Not moved: 1 grocery list');
  });

  // #392 stage 4b (2026-12-06): a list moved but its plan not yet.
  it('exits 1 on a plan not yet moved', async () => {
    const s = after();
    s.delete('users/alice/kitchenMoves/plan');
    const report = await run(s);
    expect(report).toMatchObject({ listsMoved: 1, plansMoved: 0, plansNotMoved: 1 });
    expect(exitStatus(report)).toBe(1);
    expect(text(report)).toContain('Not moved: 1 meal plan.');
  });

  it('exits 1 on a version it does not know, or an old ingredient', async () => {
    const odd = after();
    odd.set('users/alice/notes/r1', recipe({ v: 2, migrated: 'run1' }));
    expect(exitStatus(await run(odd))).toBe(1);
    expect(text(await run(odd))).toContain('Not understood: 1 document');
    const old = after();
    old.set('users/alice/ingredients/i-b', { names: ['sealed'] });
    const report = await run(old);
    expect(report.ingredients).toEqual({ 0: 1, 1: 1 });
    expect(exitStatus(report)).toBe(1);
  });

  it('reads one user with --uid, and exits 2 on reading nothing', async () => {
    const store = after();
    store.set('users/bob/notes/r1', recipe());
    expect(await run(store, 'alice')).toMatchObject({ users: 1, recipes: 2 });
    const none = await run(store, 'mistyped');
    expect(exitStatus(none)).toBe(2);
    expect(text(none)).toContain('Read nothing: no document found');
    expect(exitStatus(await run(new Map()))).toBe(2);
  });
});

describe('the command line', () => {
  it('takes --project, --uid, --ids and --emulator, and needs a project', () => {
    expect(parseArgs(['--project=p', '--uid', 'u', '--ids', '--emulator'])).toEqual({
      help: false,
      project: 'p',
      uid: 'u',
      ids: true,
      emulator: true,
    });
    expect(() => parseArgs([])).toThrow(/--project <id> is required/);
  });

  async function runMain(store: Store, argv: string[], env: Record<string, string> = {}) {
    const out: string[] = [];
    const err: string[] = [];
    const connect = vi.fn(async () => ({ db: withListing(store), byId }));
    const status = await main(argv, {
      out: (l: string) => out.push(l),
      err: (l: string) => err.push(l),
      env,
      connect,
      versions,
    });
    return { status, out: out.join('\n'), err: err.join('\n'), connect };
  }

  it('runs over a project: 1 before the run, 0 after', async () => {
    expect((await runMain(before(), ['--project', 'p'])).status).toBe(1);
    const r = await runMain(after(), ['--project', 'p']);
    expect(r.status).toBe(0);
    expect(r.out).toContain('count-kitchen: project p, no emulator, every user, read only');
  });

  it('refuses FIRESTORE_EMULATOR_HOST without --emulator, before connecting', async () => {
    const r = await runMain(after(), ['--project', 'p'], { FIRESTORE_EMULATOR_HOST: 'h:1' });
    expect(r.status).toBe(2);
    expect(r.connect).not.toHaveBeenCalled();
  });

  it('prints its usage for --help and exits 0; an unknown argument exits 2', async () => {
    expect((await runMain(new Map(), ['--help'])).out).toContain('--project <id>');
    expect((await runMain(new Map(), ['--project', 'p', '--write'])).status).toBe(2);
  });

  it('reads through the tripwire and names no write', () => {
    const source = readFileSync(new URL('./count-kitchen.mjs', import.meta.url), 'utf8');
    expect(source).toMatch(/await census\(readOnly\(db\), /);
    expect(source.match(/getFirestore\(/g)).toHaveLength(1);
    const writes =
      /\.(set|update|delete|create|add|batch|bulkWriter|runTransaction|recursiveDelete|settings|terminate|pipeline|execute|commit|flush|close)\(/g;
    expect(source.match(writes)).toBeNull();
    expect(source).not.toMatch(/collectionGroup\(/);
  });

  it('loads the current versions from the records registry, bundled', async () => {
    expect(await loadVersions()).toEqual({ recipe: 1, ingredient: 1 });
  });
});
