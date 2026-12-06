// npm run count:kitchen -- --project <id>: a census of Kitchen's data
// before and after its move to records (#392 stage 2c, 2026-12-05;
// DESIGN.md, Kitchen, Moving Kitchen to its new data). Read only, built
// as count-plain.mjs is and sharing its tripwire (`readOnly`) and its
// paging: it holds no key, opens nothing, and prints counts, never text.
//
// It counts, under each users/{uid}: the recipe notes (those in Trash
// apart), each by its `meta.recipe` version and whether the migration
// marked it done (`meta.recipe.migrated`, a run id); the ingredient
// records by version; the pantry, meal plan and shopping list notes;
// and how many keys Kitchen's settings hold in `kitchen.config.wrote`
// and `kitchen.config.sections`. Of a note it reads `kind`, `deletedAt`
// and `meta.recipe.v` and `.migrated` only; of an ingredient, `v`; of
// the settings, the key counts. With --ids it prints the ids of recipes
// not done, which a recipe's id may spell: for your eyes only.
//
// Since #392 stage 3 (2026-12-06) it counts the pantries too: a user's
// pantry is moved when the move's mark (users/{uid}/kitchenMoves/pantry)
// is there, of which it reads only that it exists; and of a pantry note
// it reads `archived` as well, to count one live after the move (made
// by a device offline since before it), which wants a look.
//
// Since #392 stage 4a (2026-12-06) it counts the lists too: a user's
// grocery list is computed when its move's mark
// (users/{uid}/kitchenMoves/list) is there, of which it reads only that
// it exists.
//
// Since #392 stage 4b (2026-12-06) it counts the plans' moves too: a
// user's meal plan is on the weeks when its move's mark
// (users/{uid}/kitchenMoves/plan) is there, of which it reads only that
// it exists. The move deletes `wrote` and `sections` from the settings,
// so their counts fall to 0 once it has run.
//
// Exit 0 when every recipe is done (its meta at the current version and
// marked by the migration), every ingredient is at its current version
// and every pantry, list and plan is moved with no pantry note live
// after it;
// 1 when a recipe, a pantry or a list is not, or a version is not
// understood; 2 when
// nothing was read, or on an error. The project comes from
// --project and nothing else (CLAUDE.md, No deployment in the code).
// README, Checks, says how to run it.
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PAGE, UsageError, pages, readOnly } from './count-plain.mjs';

export const USAGE = `Usage: node scripts/count-kitchen.mjs --project <id> [--uid <uid>] [--ids] [--emulator]

Counts Kitchen's recipes, ingredients, pantries, plans and lists, read only.

  --project <id>  the Firebase project to read (required)
  --uid <uid>     only this user (default: every user under users/)
  --ids           also print the id of each recipe not done (a recipe's
                  id may spell its name: for your eyes only)
  --emulator      read the Firestore emulator (FIRESTORE_EMULATOR_HOST,
                  or 127.0.0.1:8080, firebase.json's port); without it,
                  FIRESTORE_EMULATOR_HOST must not be set
  --help          this

Exit status: 0 every recipe done, every ingredient current and every
pantry and list moved; 1 a recipe, a pantry or a list not, or a version
not understood; 2 nothing was read, or an error.`;

/** The Firestore emulator's port in firebase.json, when FIRESTORE_EMULATOR_HOST is not set. */
const EMULATOR_HOST = '127.0.0.1:8080';

const REGISTRY = resolve(import.meta.dirname, '../packages/schema/src');

/** A week's shopping list's id (`shoppingListId`, grocery.ts). */
const SHOPPING = /^shopping-\d{4}-\d{2}-\d{2}$/;

/** The command line, or a UsageError saying what is wrong with it. */
export function parseArgs(argv) {
  const out = { help: false, project: undefined, uid: undefined, ids: false, emulator: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const [name, inline] = arg.startsWith('--') ? arg.split(/=(.*)/s, 2) : [arg, undefined];
    const value = () => {
      const v = inline ?? argv[++i];
      if (!v || v.startsWith('--')) throw new UsageError(`${name} needs a value`);
      return v;
    };
    if (name === '--help' || name === '-h') out.help = true;
    else if (name === '--project') out.project = value();
    else if (name === '--uid') out.uid = value();
    else if (name === '--ids') out.ids = true;
    else if (name === '--emulator') out.emulator = true;
    else throw new UsageError(`unknown argument: ${arg}`);
  }
  if (!out.help && !out.project) throw new UsageError('--project <id> is required');
  return out;
}

const isMap = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A stored `v` as a version: absent reads as 0, anything but a whole number as 'other'. */
export function versionOf(data) {
  if (!isMap(data) || !('v' in data)) return 0;
  const v = data.v;
  return Number.isInteger(v) && v >= 0 ? v : 'other';
}

/** How many keys `v` holds, when it is a map; 'other' when it is something else. */
const keysIn = (v) => (v === undefined ? 0 : isMap(v) ? Object.keys(v).length : 'other');

/** One count per value of `key`, in `tally`. */
function bump(tally, key) {
  tally[key] = (tally[key] ?? 0) + 1;
}

/**
 * The census of `db` (already `readOnly`): every user, or `uid` alone.
 * `versions` is the current recipe meta and ingredient versions (from
 * the records registry); `byId` is `FieldPath.documentId()`. Counts by
 * kind; recipe ids not done, for --ids. Holds no value read but these.
 *
 * @param {any} db
 * @param {{ recipe: number, ingredient: number }} versions
 * @param {{ uid?: string, byId: unknown, size?: number }} options
 */
export async function census(db, versions, { uid, byId, size = PAGE }) {
  const report = {
    users: 0,
    read: 0,
    recipes: 0,
    trashed: 0,
    meta: {},
    migrated: 0,
    done: 0,
    notDone: [],
    ingredients: {},
    pantry: 0,
    pantriesMoved: 0,
    pantriesNotMoved: 0,
    pantryLiveAfter: 0,
    listsMoved: 0,
    listsNotMoved: 0,
    plansMoved: 0,
    plansNotMoved: 0,
    plans: 0,
    lists: 0,
    wrote: 0,
    sections: 0,
    settingsOdd: 0,
    versions,
  };
  const users = uid
    ? [uid]
    : (await db.collection('users').listDocuments()).map((r) => r.id).sort();
  for (const u of users) {
    report.users++;
    const notesPath = `users/${u}/notes`;
    let groceryList;
    const settings = await db.doc(`users/${u}/settings/modules`).get();
    if (settings.exists) {
      report.read++;
      const config = settings.data()?.kitchen?.config;
      const wrote = keysIn(config?.wrote);
      const sections = keysIn(config?.sections);
      if (wrote === 'other' || sections === 'other') report.settingsOdd++;
      if (wrote !== 'other') report.wrote += wrote;
      if (sections !== 'other') report.sections += sections;
      if (typeof config?.groceryList === 'string') groceryList = config.groceryList;
    }
    // The pantry's move (#392 stage 3): only that its mark exists.
    const mark = await db.doc(`users/${u}/kitchenMoves/pantry`).get();
    if (mark.exists) {
      report.read++;
      report.pantriesMoved++;
    } else report.pantriesNotMoved++;
    // The list's move (#392 stage 4a): only that its mark exists.
    const listMark = await db.doc(`users/${u}/kitchenMoves/list`).get();
    if (listMark.exists) {
      report.read++;
      report.listsMoved++;
    } else report.listsNotMoved++;
    // The plan's move (#392 stage 4b): only that its mark exists.
    const planMark = await db.doc(`users/${u}/kitchenMoves/plan`).get();
    if (planMark.exists) {
      report.read++;
      report.plansMoved++;
    } else report.plansNotMoved++;
    for await (const d of pages(db, notesPath, byId, size)) {
      report.read++;
      const data = d.data() ?? {};
      const kind = data.kind;
      if (kind === 'pantry') {
        report.pantry++;
        if (mark.exists && data.deletedAt === undefined && data.archived !== true) {
          report.pantryLiveAfter++;
        }
      } else if (kind === 'mealplan') report.plans++;
      else if (SHOPPING.test(d.id) || d.id === groceryList) report.lists++;
      if (kind !== 'recipe') continue;
      if (data.deletedAt !== undefined) {
        report.trashed++;
        continue;
      }
      report.recipes++;
      const meta = isMap(data.meta) ? data.meta.recipe : undefined;
      const v = meta === undefined ? 'none' : isMap(meta) ? versionOf(meta) : 'other';
      bump(report.meta, v);
      const marked = isMap(meta) && typeof meta.migrated === 'string' && meta.migrated !== '';
      if (marked) report.migrated++;
      if (v === versions.recipe && marked) report.done++;
      else report.notDone.push(`${notesPath}/${d.id}`);
    }
    for await (const d of pages(db, `users/${u}/ingredients`, byId, size)) {
      report.read++;
      bump(report.ingredients, versionOf(d.data()));
    }
  }
  return report;
}

/** Ingredients at a version other than the current one, and those not understood. */
function ingredientTotals(report) {
  let old = 0;
  let odd = 0;
  for (const [v, n] of Object.entries(report.ingredients)) {
    if (v === 'other' || Number(v) > report.versions.ingredient) odd += n;
    else if (Number(v) < report.versions.ingredient) old += n;
  }
  return { old, odd };
}

/** Recipe metas at a version this census does not know, or not a map. */
function metaOdd(report) {
  return Object.entries(report.meta)
    .filter(([v]) => v !== 'none' && (v === 'other' || Number(v) > report.versions.recipe))
    .reduce((n, [, c]) => n + c, 0);
}

/**
 * The exit status a report gives: 2 when nothing was read, 1 when a
 * recipe is not done, an ingredient is not current, a pantry is not
 * moved or has a pantry note live after its move, or anything was not
 * understood; else 0.
 */
export function exitStatus(report) {
  if (report.users === 0 || report.read === 0) return 2;
  const ing = ingredientTotals(report);
  const notDone = report.recipes - report.done;
  return notDone > 0 ||
    ing.old > 0 ||
    ing.odd > 0 ||
    metaOdd(report) > 0 ||
    report.settingsOdd ||
    report.pantriesNotMoved > 0 ||
    report.pantryLiveAfter > 0 ||
    report.listsNotMoved > 0 ||
    report.plansNotMoved > 0
    ? 1
    : 0;
}

/** `tally` as "v1 9 (current), none 3", in version order. */
function byVersion(tally, current) {
  const order = (v) => (v === 'none' ? -1 : v === 'other' ? Infinity : Number(v));
  return Object.entries(tally)
    .sort(([a], [b]) => order(a) - order(b))
    .map(([v, n]) => {
      if (v === 'none') return `none ${n}`;
      if (v === 'other') return `other ${n} (not a version)`;
      const what =
        Number(v) === current ? 'current' : Number(v) < current ? 'old' : 'newer than this census';
      return `v${v} ${n} (${what})`;
    })
    .join(', ');
}

/** The report as lines. `where` names what was read. */
export function format(report, { where, at, ids = false }) {
  const lines = [`count-kitchen: ${where}, read only, ${at}`];
  if (exitStatus(report) === 2) {
    lines.push(
      '',
      `Read nothing: ${report.users === 0 ? 'no user found' : 'no document found'} (${where}).`,
      'Wrong project, wrong user, or an empty emulator?',
    );
    return lines;
  }
  const n = (k, one, many = `${one}s`) => `${k} ${k === 1 ? one : many}`;
  lines.push(
    `users: ${report.users}`,
    '',
    `recipes: ${report.recipes}${report.trashed ? ` (and ${report.trashed} in Trash, not counted)` : ''}`,
    `  recipe meta: ${byVersion(report.meta, report.versions.recipe) || 'none'}`,
    `  marked done by the migration: ${report.migrated}`,
    `ingredients: ${Object.values(report.ingredients).reduce((a, b) => a + b, 0)}` +
      (Object.keys(report.ingredients).length
        ? `, ${byVersion(report.ingredients, report.versions.ingredient)}`
        : ''),
    `pantry notes: ${report.pantry}`,
    `  pantries moved: ${report.pantriesMoved}, not moved: ${report.pantriesNotMoved}`,
    `meal plan notes: ${report.plans}`,
    `  plans moved: ${report.plansMoved}, not moved: ${report.plansNotMoved}`,
    `shopping list notes: ${report.lists}`,
    `  lists moved: ${report.listsMoved}, not moved: ${report.listsNotMoved}`,
    `settings: ${n(report.wrote, 'wrote key')}, ${n(report.sections, 'sections key')}`,
  );
  if (report.settingsOdd) {
    lines.push(
      `  not understood: ${n(report.settingsOdd, 'user')} whose wrote or sections is not a map`,
    );
  }
  const notDone = report.recipes - report.done;
  const ing = ingredientTotals(report);
  const odd = metaOdd(report);
  lines.push('');
  if (ids && report.notDone.length) {
    lines.push('Recipes not done (ids may spell names: for your eyes only):');
    for (const p of report.notDone) lines.push(`  ${p}`);
  }
  if (notDone) {
    lines.push(
      `Not done: ${n(notDone, 'recipe')} without meta at v${report.versions.recipe} marked by the migration. ` +
        'Settings, Modules, Kitchen, Move Kitchen to its new data.',
    );
  } else lines.push('Every recipe is done.');
  if (report.pantriesNotMoved) {
    lines.push(
      `Not moved: ${n(report.pantriesNotMoved, 'pantry', 'pantries')}. ` +
        'Settings, Modules, Kitchen, Move Kitchen to its new data.',
    );
  } else lines.push('Every pantry is moved.');
  if (report.listsNotMoved) {
    lines.push(
      `Not moved: ${n(report.listsNotMoved, 'grocery list')}. ` +
        'Settings, Modules, Kitchen, Move Kitchen to its new data.',
    );
  } else lines.push('Every grocery list is moved.');
  if (report.plansNotMoved) {
    lines.push(
      `Not moved: ${n(report.plansNotMoved, 'meal plan')}. ` +
        'Settings, Modules, Kitchen, Move Kitchen to its new data.',
    );
  } else lines.push('Every meal plan is moved.');
  if (report.pantryLiveAfter) {
    lines.push(
      `Live after the move: ${n(report.pantryLiveAfter, 'pantry note')} neither archived nor in Trash; ` +
        'on hand is the ingredients now, so look at it.',
    );
  }
  if (ing.old) lines.push(`Old: ${n(ing.old, 'ingredient')} at an older version.`);
  if (ing.odd || odd) {
    lines.push(
      `Not understood: ${n(ing.odd + odd, 'document')} at a version this census does not know; run it from the newest code.`,
    );
  }
  lines.push(`Read ${n(report.read, 'document')} for ${n(report.users, 'user')}.`);
  return lines;
}

/** The current versions, from the records registry, bundled as count-plain bundles its classifier. */
export async function loadVersions() {
  const { build } = await import('esbuild');
  const bundled = await build({
    stdin: {
      contents:
        "import { IngredientDef, RecipeMetaDef } from './records/registry';\n" +
        'export const versions = { recipe: RecipeMetaDef.version, ingredient: IngredientDef.version };\n',
      resolveDir: REGISTRY,
      loader: 'ts',
    },
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    logLevel: 'warning',
  });
  const source = bundled.outputFiles[0].text;
  const mod = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
  return mod.versions;
}

/**
 * Runs the command line `argv`; answers the exit status. `connect`
 * gives the database handle for a project (the admin SDK's, by
 * default), so a spec can run the whole of it over a fake.
 *
 * @param {string[]} argv
 * @param {{
 *   out?: (line: string) => void,
 *   err?: (line: string) => void,
 *   env?: Record<string, string | undefined>,
 *   connect?: (project: string) => Promise<{ db: any, byId: unknown }>,
 *   versions?: { recipe: number, ingredient: number },
 * }} [options]
 */
export async function main(
  argv,
  { out = console.log, err = console.error, env = process.env, connect = adminDb, versions } = {},
) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    err(`error: ${e.message}\n\n${USAGE}`);
    return 2;
  }
  if (args.help) {
    out(USAGE);
    return 0;
  }
  if (env.FIRESTORE_EMULATOR_HOST && !args.emulator) {
    err(
      `error: FIRESTORE_EMULATOR_HOST is set (${env.FIRESTORE_EMULATOR_HOST}), so the emulator ` +
        `would be read instead of project ${args.project}. Unset it, or pass --emulator to read the emulator.`,
    );
    return 2;
  }
  try {
    if (args.emulator && !env.FIRESTORE_EMULATOR_HOST) env.FIRESTORE_EMULATOR_HOST = EMULATOR_HOST;
    const emulator = env.FIRESTORE_EMULATOR_HOST;
    const { db, byId } = await connect(args.project);
    const report = await census(readOnly(db), versions ?? (await loadVersions()), {
      uid: args.uid,
      byId,
    });
    const where = [
      `project ${args.project}`,
      emulator ? `emulator ${emulator}` : 'no emulator',
      args.uid ? `user ${args.uid}` : 'every user',
    ].join(', ');
    const lines = format(report, { where, at: new Date().toISOString(), ids: args.ids });
    const status = exitStatus(report);
    for (const line of lines) (status === 2 ? err : out)(line);
    return status;
  } catch (e) {
    err(`error: ${e instanceof Error ? e.message : String(e)}`);
    return 2;
  }
}

/** The admin SDK's Firestore for `project`, under application default credentials. */
async function adminDb(project) {
  const { initializeApp } = await import('firebase-admin/app');
  const { FieldPath, getFirestore } = await import('firebase-admin/firestore');
  const app = initializeApp({ projectId: project }, 'count-kitchen');
  return { db: getFirestore(app), byId: FieldPath.documentId() };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
  // The admin SDK keeps its channels open; the report is out, so end.
  process.exit();
}
