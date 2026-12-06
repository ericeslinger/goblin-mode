// Paste the page instead (2026-11-14): a site that will not let
// Mossgoblin read its pages can be opened in Eric's browser, copied and
// pasted into the recipe whose import it refused. A browser cannot
// fetch another site's page itself (CORS), so the app sends the paste
// here. onCall, as everything the app asks the server to do is; it
// writes nothing but the recipe the importer fills in, so no stored
// field carries the paste. Runs as the trigger does, as the account
// the Claude federation rule trusts.
import { getFirestore } from 'firebase-admin/firestore';
import { logger } from 'firebase-functions/v2';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { NotesTools, ToolError } from '../mcp/tools';
import type { MigrateArgs, MigrateResult } from '../mcp/tools/migrate-kitchen';
import { recipeExtractor } from './reader';
import { MAX_PASTED_CHARS, readPastedRecipe } from './recipe-import';

export const importPastedRecipe = onCall(
  { serviceAccount: 'goblin-titles@', memory: '512MiB', timeoutSeconds: 300 },
  async (request) => {
    if (!request.auth) throw new HttpsError('unauthenticated', 'Sign in first.');
    const data = request.data as { noteId?: unknown; text?: unknown } | null;
    const noteId = data?.noteId;
    const text = data?.text;
    if (typeof noteId !== 'string' || !noteId)
      throw new HttpsError('invalid-argument', 'Which recipe?');
    if (typeof text !== 'string') throw new HttpsError('invalid-argument', 'What page?');
    // Cut off before anything is claimed; the reader says the same.
    if (text.length > MAX_PASTED_CHARS) {
      throw new HttpsError('invalid-argument', 'The pasted page is over a million characters.');
    }
    try {
      const result = await new NotesTools(getFirestore(), request.auth.uid).finishPastedImport(
        noteId,
        (url) => readPastedRecipe(url, text, recipeExtractor()),
      );
      logger.info('importPastedRecipe', { noteId, state: result.state, chars: text.length });
      return result;
    } catch (err) {
      if (err instanceof ToolError) throw new HttpsError('failed-precondition', err.message);
      throw err;
    }
  },
);

/** How long a run goes before it stops at the next recipe, leaving the rest for another press. */
export const MIGRATE_BUDGET_MS = 420_000;

/**
 * Move Kitchen to its new data, the recipes part (#392 stage 2c, Eric,
 * 2026-12-05) and, once every recipe is done, the pantry (stage 3,
 * 2026-12-06; DESIGN.md, Kitchen, Moving Kitchen to its new data). Eric
 * starts it from Settings, Kitchen: a dry run by default, which counts
 * and writes nothing, then `run: true` once he has read the counts. The
 * signed-in uid's own data only. A run stops before the next recipe once
 * MIGRATE_BUDGET_MS has gone, under the function's 540 s, and says how
 * many are left; pressing again resumes, as each recipe is done in a
 * transaction of its own. No trigger and no retry: nothing runs it but
 * Eric's press.
 */
export const migrateKitchen = onCall({ memory: '512MiB', timeoutSeconds: 540 }, (request) =>
  migrateKitchenFor(request, (uid) => new NotesTools(getFirestore(), uid)),
);

/** What migrateKitchenFor needs of NotesTools: the move itself. */
export interface Migrator {
  migrateKitchen(args: MigrateArgs): Promise<MigrateResult>;
}

/**
 * The callable's handler, apart so a spec can call it (review of #397,
 * 2026-12-06): no uid, nothing is made or read; a dry run unless `run`
 * is true; a ToolError said as `failed-precondition`.
 */
export async function migrateKitchenFor(
  request: { auth?: { uid: string } | undefined; data: unknown },
  tools: (uid: string) => Migrator,
  clock: () => number = Date.now,
): Promise<MigrateResult> {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Sign in first.');
  const data = request.data as { run?: unknown; dryRun?: unknown; force?: unknown } | null;
  const run = data?.run === true && data?.dryRun !== true;
  const started = clock();
  try {
    const result = await tools(request.auth.uid).migrateKitchen({
      run,
      force: data?.force === true,
      stop: () => clock() - started > MIGRATE_BUDGET_MS,
    });
    // Counts and ids only, as the answer holds.
    logger.info('migrateKitchen', {
      run,
      runId: result.runId,
      recipes: result.recipes,
      done: result.done,
      todo: result.todo,
      created: result.created,
      refused: result.refused.count,
      left: result.left,
      // The pantry part (#392 stage 3): its state and counts, never a name.
      pantry: result.pantry.state,
      pantryItems: result.pantry.counts.items,
      pantryLeft: result.pantry.counts.left,
      // The list part (#392 stage 4a): its state and counts, never a line.
      list: result.list.state,
      listBought: result.list.counts.bought,
      listOwn: result.list.counts.own,
      listLeft: result.list.counts.left,
      listStaples: result.list.counts.staples,
      listStaplesUnsure: result.list.counts.staplesUnsure,
      // The plan part (#392 stage 4b): its state and counts, never a word.
      plan: result.plan.state,
      planWeeks: result.plan.counts.weeks,
      planEarlier: result.plan.counts.earlier,
      planWordsCut: result.plan.counts.wordsCut,
      planRatios: result.plan.counts.ratios,
      planNotesLong: result.plan.counts.notesLong,
      planNotesPast: result.plan.counts.notesPast,
      planLines: result.plan.counts.lines,
    });
    return result;
  } catch (err) {
    if (err instanceof ToolError) throw new HttpsError('failed-precondition', err.message);
    throw err;
  }
}
