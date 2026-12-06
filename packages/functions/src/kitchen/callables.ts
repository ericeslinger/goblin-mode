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
 * 2026-12-05; DESIGN.md, Kitchen, Moving Kitchen to its new data). Eric
 * starts it from Settings, Kitchen: a dry run by default, which counts
 * and writes nothing, then `run: true` once he has read the counts. The
 * signed-in uid's own data only. A run stops before the next recipe once
 * MIGRATE_BUDGET_MS has gone, under the function's 540 s, and says how
 * many are left; pressing again resumes, as each recipe is done in a
 * transaction of its own. No trigger and no retry: nothing runs it but
 * Eric's press.
 */
export const migrateKitchen = onCall({ memory: '512MiB', timeoutSeconds: 540 }, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Sign in first.');
  const data = request.data as { run?: unknown; dryRun?: unknown; force?: unknown } | null;
  const run = data?.run === true && data?.dryRun !== true;
  const started = Date.now();
  try {
    const result = await new NotesTools(getFirestore(), request.auth.uid).migrateKitchen({
      run,
      force: data?.force === true,
      stop: () => Date.now() - started > MIGRATE_BUDGET_MS,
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
    });
    return result;
  } catch (err) {
    if (err instanceof ToolError) throw new HttpsError('failed-precondition', err.message);
    throw err;
  }
});
