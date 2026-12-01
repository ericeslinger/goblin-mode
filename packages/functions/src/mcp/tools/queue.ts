// The send queue's tools (list_queue, finish_queued, #143): the notes
// Eric sent to an assistant, and their outcome. Moved from tools.ts as
// they were (#349 pass 4, fourth slice, 2026-12-01).
import { Note, SEND_OUTCOME_MAX, recordForm } from '@mossgoblin/schema';
import { Timestamp } from 'firebase-admin/firestore';
import { SEALED_LEFT_OUT } from '../note-text';
import { ToolError } from '../tool-error';
import type { ToolsContext } from './context';
import { type Data, inTrash, iso, trashError, webLabel } from './shared';

/** The most sent notes list_queue gives at once (#143). */
const QUEUE_LIMIT = 20;

/**
 * The notes Eric sent to an assistant (#143), oldest first: what each
 * is and what he asked. His own assistant checks on a schedule, reads
 * each with get_note, does it, and calls finishQueued.
 */
export async function listQueue(ctx: ToolsContext, args: { limit?: number }) {
  const queued = await ctx.queryNotes(ctx.notes().where('sendState', '==', 'queued'));
  const at = (d: Data) => (d['sentAt'] instanceof Timestamp ? d['sentAt'].toMillis() : 0);
  return queued
    .filter((doc) => doc.get('archived') !== true && !inTrash(doc.known()))
    .sort((a, b) => at(a.known()!) - at(b.known()!))
    .slice(0, args.limit ?? QUEUE_LIMIT)
    .map((doc) => {
      const d = doc.known()!;
      return {
        id: doc.id,
        // A sealed title or ask that does not open is left out, and said.
        ...((d['title'] === undefined || doc.unopened('sendAsk')) && doc.locked
          ? { sealed: SEALED_LEFT_OUT }
          : {}),
        ...(d['title'] === undefined && doc.locked ? {} : { title: String(d['title'] ?? '') }),
        kind: String(d['kind'] ?? 'text'),
        ...(typeof d['sendAsk'] === 'string' && d['sendAsk'] ? { ask: d['sendAsk'] } : {}),
        sentAt: iso(d['sentAt']),
        // An imported recipe's title is the page's words (review on #147).
        ...webLabel(d),
      };
    });
}

/**
 * A sent note is done (#143): marked so, with one line saying what was
 * done, shown on the note. Only a note still waiting, sent when
 * list_queue said (`sentAt`), can be finished: one Eric sent again
 * meanwhile, with a new ask, waits for the next run (review on #147).
 * The note's text and who last wrote it stay as they were.
 */
export async function finishQueued(
  ctx: ToolsContext,
  args: { id: string; sentAt: string; outcome: string },
) {
  const outcome = args.outcome.replace(/\s+/g, ' ').trim().slice(0, SEND_OUTCOME_MAX);
  if (!outcome) throw new ToolError('outcome must say what was done');
  const ref = ctx.notes().doc(args.id);
  return ctx.db.runTransaction(async (tx) => {
    const doc = await ctx.readNote(args.id, tx);
    if (!doc.exists) throw new ToolError(`no note ${args.id}`);
    if (inTrash(doc.known())) throw trashError(args.id);
    const current = doc.data()!;
    if (current['sendState'] !== 'queued') {
      throw new ToolError(`note ${args.id} is not waiting in the queue`);
    }
    if (iso(current['sentAt']) !== args.sentAt) {
      throw new ToolError(
        `note ${args.id} was sent again since; call list_queue and do its new ask`,
      );
    }
    const update = { sendState: 'done', sendOutcome: outcome };
    Note.parse({ ...current, ...update });
    await ctx.writeNote(tx, 'update', ref, update);
    // A sealed note's outcome is not said in the clear (2026-11-13).
    const what =
      recordForm(doc.forms) === 'sealed'
        ? 'Did a sealed note sent to it'
        : `Did a note sent to it: ${outcome}`;
    tx.set(...ctx.activity('finish_queued', what, [await ctx.touchedFieldsOf(doc, update)]));
    return { id: args.id, done: true };
  });
}
