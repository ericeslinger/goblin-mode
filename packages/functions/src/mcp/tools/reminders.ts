// The reminders tools (list_reminders, create_reminder,
// update_reminder), moved from tools.ts as they were (#349 pass 4,
// 2026-12-01). NotesTools delegates to them; ToolsContext is what they
// use of it.
import {
  type Recurrence,
  Reminder,
  effectiveDue,
  firstOccurrence,
  markDone,
  millisOf as millis,
  snoozeUntil,
} from '@mossgoblin/schema';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { ToolError } from '../tool-error';
import type { ToolsContext } from './context';
import { type Data, iso, nameList, newId, parseTime, withoutDeletes } from './shared';

export function reminderView(id: string, d: Data) {
  const times = {
    status: d['status'] as 'open' | 'done' | 'snoozed',
    dueAt: millis(d['dueAt']),
    snoozedUntil: millis(d['snoozedUntil']),
  };
  const due = effectiveDue(times);
  return {
    id,
    text: d['text'],
    status: times.status,
    dueAt: iso(d['dueAt']),
    snoozedUntil: iso(d['snoozedUntil']),
    nextDue: due === undefined ? undefined : new Date(due).toISOString(),
    recurrence: d['recurrence'],
    noteId: d['noteId'],
    stage: d['stage'],
    tags: d['tags'],
    createdBy: d['createdBy'],
  };
}

/** Fields done, snooze and a new time change, as Firestore values. */
function timesData(t: {
  status: string;
  dueAt?: number;
  snoozedUntil?: number;
  nextFireAt?: number;
}) {
  const field = (ms?: number) =>
    ms === undefined ? FieldValue.delete() : Timestamp.fromMillis(ms);
  return {
    status: t.status,
    dueAt: field(t.dueAt),
    snoozedUntil: field(t.snoozedUntil),
    nextFireAt: field(t.nextFireAt),
  };
}

function localTime(ms: number, tz: string): string {
  try {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: tz,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).format(ms);
  } catch {
    throw new ToolError(`unknown time zone ${tz}`);
  }
}

export async function listReminders(ctx: ToolsContext, args: { includeDone?: boolean }) {
  const q = args.includeDone
    ? ctx.reminders()
    : ctx.reminders().where('status', 'in', ['open', 'snoozed']);
  const snap = await q.get();
  return snap.docs
    .map((doc) => reminderView(doc.id, doc.data()))
    .sort((a, b) => (a.nextDue ?? '~').localeCompare(b.nextDue ?? '~'));
}

export async function createReminder(
  ctx: ToolsContext,
  args: {
    text: string;
    dueAt?: string;
    repeat?: Recurrence['freq'];
    timeZone?: string;
    noteId?: string;
    /** A project task's stage and tags (2026-10-17). */
    stage?: string;
    tags?: string[];
  },
) {
  let dueAt = args.dueAt === undefined ? undefined : parseTime(args.dueAt, 'dueAt');
  let recurrence: Recurrence | undefined;
  if (args.repeat) {
    if (!args.timeZone) throw new ToolError("timeZone (Eric's IANA zone) is required with repeat");
    const time = dueAt === undefined ? '09:00' : localTime(dueAt, args.timeZone);
    recurrence = { freq: args.repeat, time, tz: args.timeZone };
    dueAt ??= firstOccurrence(recurrence, ctx.now());
  }
  const data: Data = {
    text: args.text.trim(),
    status: 'open',
    createdBy: 'claude',
    agent: ctx.agent,
  };
  if (dueAt !== undefined) {
    data['dueAt'] = Timestamp.fromMillis(dueAt);
    data['nextFireAt'] = Timestamp.fromMillis(dueAt);
  }
  if (recurrence) data['recurrence'] = recurrence;
  if (args.noteId) data['noteId'] = args.noteId;
  const tags = args.tags && nameList(args.tags);
  if (args.stage?.trim() || tags?.length) {
    await ctx.requireModule('projects', "a project task's stage or tags");
    await ctx.checkStage(args.noteId, args.stage?.trim() || undefined, undefined, tags);
  }
  if (args.stage?.trim()) data['stage'] = args.stage.trim();
  if (tags) data['tags'] = tags;
  Reminder.parse(data);
  const id = newId();
  const batch = ctx.db.batch();
  batch.set(ctx.reminders().doc(id), data);
  batch.set(
    ...ctx.activity(
      'create_reminder',
      'Made a reminder',
      [],
      [{ id, title: String(data['text']) }],
    ),
  );
  await batch.commit();
  return reminderView(id, data);
}

export async function updateReminder(
  ctx: ToolsContext,
  args: {
    id: string;
    text?: string;
    dueAt?: string | null;
    done?: boolean;
    snoozeUntil?: string;
    noteId?: string;
    /** A project task's stage (null clears it) and tags, whole (2026-10-17). */
    stage?: string | null;
    tags?: string[];
  },
) {
  if (args.stage !== undefined || args.tags !== undefined) {
    await ctx.requireModule('projects', "a project task's stage or tags");
  }
  const ref = ctx.reminders().doc(args.id);
  return ctx.db.runTransaction(async (tx) => {
    const doc = await tx.get(ref);
    if (!doc.exists) throw new ToolError(`no reminder ${args.id}`);
    const current = doc.data()!;
    const times = {
      status: current['status'] as 'open' | 'done' | 'snoozed',
      dueAt: millis(current['dueAt']),
      snoozedUntil: millis(current['snoozedUntil']),
      nextFireAt: millis(current['nextFireAt']),
      recurrence: current['recurrence'] as Recurrence | undefined,
    };
    let update: Data = {};
    if (args.text !== undefined) update['text'] = args.text.trim();
    if (args.noteId !== undefined) update['noteId'] = args.noteId;
    if (args.stage === null || args.stage?.trim() === '') update['stage'] = FieldValue.delete();
    const tags = args.tags && nameList(args.tags);
    const stage = args.stage?.trim() || undefined;
    if (stage || tags?.length) {
      const project = (args.noteId ?? current['noteId']) as string | undefined;
      await ctx.checkStage(project, stage, tx, tags);
    }
    if (stage) update['stage'] = stage;
    if (tags) update['tags'] = tags;
    if (args.dueAt !== undefined) {
      const due = args.dueAt === null ? undefined : parseTime(args.dueAt, 'dueAt');
      update = { ...update, ...timesData({ status: 'open', dueAt: due, nextFireAt: due }) };
    }
    if (args.snoozeUntil !== undefined) {
      update = {
        ...update,
        ...timesData(snoozeUntil(times, parseTime(args.snoozeUntil, 'snoozeUntil'))),
      };
    }
    if (args.done) update = { ...update, ...timesData(markDone(times, ctx.now())) };
    const merged = withoutDeletes({ ...current, ...update });
    for (const [k, v] of Object.entries(update)) if (v instanceof FieldValue) delete merged[k];
    Reminder.parse(merged);
    tx.update(ref, update);
    const summary = args.done
      ? 'Marked a reminder done'
      : args.snoozeUntil !== undefined
        ? 'Snoozed a reminder'
        : args.dueAt !== undefined
          ? 'Moved a reminder'
          : 'Changed a reminder';
    tx.set(
      ...ctx.activity(
        'update_reminder',
        summary,
        [],
        [{ id: args.id, title: String(merged['text'] ?? '') }],
      ),
    );
    return reminderView(args.id, merged);
  });
}
