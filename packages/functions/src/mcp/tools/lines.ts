// Lines, capture and the checklist (add_lines, capture, check_item,
// uncheck_item, and the assistant's answer under an item assigned to
// it), moved from tools.ts as they were (#349 pass 4, fifth slice,
// 2026-12-01). Each changes only the lines it names, through `editBody`
// on the class; `capture` ("garden this") files Eric's words word for
// word under a project. The pure line edits are mcp/lines.ts's
// (`lineEdits.`) and the schema's (`schema.answerItem`), named so as
// these functions share their names.
import {
  Note,
  SEALED_FORMS,
  firstWordsTitle,
  headingTitle,
  normalizeName,
  planSlots,
  resolveLinks,
} from '@mossgoblin/schema';
import * as schema from '@mossgoblin/schema';
import { Timestamp } from 'firebase-admin/firestore';
import * as lineEdits from '../lines';
import { ToolError } from '../tool-error';
import type { ToolsContext } from './context';
import { useUp } from './kitchen';
import { createReminder } from './reminders';
import {
  type Data,
  inTrash,
  linkable,
  newId,
  plural,
  targetsOf,
  titleIn,
  touchedNew,
} from './shared';

/**
 * add_lines as Claude calls it: on a Log note (#231, its own mode or
 * its living template's) the lines go under a heading for today's
 * date in `timeZone`, made if missing, newest last, whatever heading
 * was asked for.
 */
export async function addLines(
  ctx: ToolsContext,
  args: { id: string; lines: string[]; heading?: string; timeZone?: string },
) {
  const log = (await ctx.takesOf(args.id))?.mode === 'log';
  const heading = log ? today(ctx, args.timeZone) : args.heading;
  const result = await linesUnder(ctx, args.id, args.lines, heading);
  return log ? { ...result, heading } : result;
}

/** Adds lines under `heading`, or at the end, whatever the note's mode. */
async function linesUnder(ctx: ToolsContext, id: string, add: string[], heading?: string) {
  const lines = add.flatMap((l) => l.split('\n'));
  if (!lines.some((l) => l.trim())) throw new ToolError('lines must have some text');
  return ctx.editBody(id, 'add_lines', (body, title) => ({
    body: lineEdits.addLines(body, lines, heading),
    summary: `Added ${plural(lines.length, 'line')} to ${title || 'a note'}${
      heading ? `, under ${heading.replace(/^#+\s*/, '')}` : ''
    }`,
  }));
}

/**
 * The assistant's answer under an item assigned to it (#144 step 4):
 * the server's, not a tool Claude has. Writes `lines` indented under
 * the item named by `key` and ticks it when `tick`; the item gone or
 * ticked meanwhile, nothing changes. Eric's lines stay as written.
 */
export async function answerItem(
  ctx: ToolsContext,
  args: { id: string; key: string; lines: string[]; tick: boolean },
) {
  return ctx.editBody(args.id, 'answer_item', (body, title) => {
    const next = schema.answerItem(body, args.key, args.lines, args.tick);
    if (!next.changed) return undefined;
    return {
      body: next.body,
      summary: `${args.tick ? 'Answered' : 'Could not answer'} an item in ${title || 'a note'}`,
    };
  });
}

/**
 * Files something said in a chat under a project (#42), keeping the
 * words verbatim. An idea or a question becomes its own note, a
 * summary line marked as Claude's above the words and the source
 * below, listed under the project's Ideas or Open questions (#119),
 * so Eric can reply to it; a decision is a dated line under
 * Decisions. `remind` adds a reminder linked to the project.
 */
export async function capture(
  ctx: ToolsContext,
  args: {
    project: string;
    kind: 'idea' | 'decision' | 'question';
    text: string;
    summary?: string;
    source?: string;
    timeZone?: string;
    remind?: { text: string; dueAt?: string };
  },
) {
  const text = args.text.trim();
  if (!text) throw new ToolError('text must not be empty');
  const index = await ctx.names();
  await ctx.requireModule('projects', 'filing under a project');
  const projectId = index.get(normalizeName(args.project)) ?? args.project;
  const snap = await ctx.readNote(projectId);
  const known = snap.known();
  if (
    !snap.exists ||
    known?.['conceptType'] !== 'project' ||
    known['archived'] === true ||
    inTrash(known)
  )
    throw new ToolError(`no project ${args.project}; list_concepts with type project names them`);
  const project = snap.data()!;
  const projectTitle = String(project['title'] ?? '');
  const done: Data = { project: { id: projectId, title: projectTitle } };
  if (args.kind === 'idea' || args.kind === 'question') {
    const heading = args.kind === 'idea' ? 'Ideas' : 'Open questions';
    // Brackets, bars and line breaks would break the [[link]] to it.
    const summary = args.summary
      ?.replace(/\[\[|\]\]|[[\]|]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    const base =
      summary ||
      // The title the text would give a note of its own (2026-12-05).
      (headingTitle(text) ?? firstWordsTitle(text)).replace(/[[\]|]/g, '').trim() ||
      (args.kind === 'idea' ? 'Idea' : 'Question');
    let title = base;
    for (let n = 1; index.has(normalizeName(title)); n++) {
      title = `${base} (${today(ctx, args.timeZone)}${n > 1 ? ` ${n}` : ''})`;
    }
    const body = [
      ...(summary ? [`✳ ${ctx.agent}: ${summary}`, ''] : []),
      text,
      '',
      ...(args.source ? [`From: ${args.source.trim()}`, ''] : []),
      ...(linkable(projectTitle) ? [`Part of [[${projectTitle}]].`] : []),
    ].join('\n');
    const now = Timestamp.fromMillis(ctx.now());
    const id = newId();
    // Stored as a name Eric gave (`user`, 2026-12-05): the project page
    // links the note by this name, and Eric said yes to filing it, so
    // neither a heading (which dropped a dated suffix) nor the titler
    // at its first settle (which, since 2026-10-06, could replace a
    // model title) may change it and leave that line pointing nowhere.
    // He can still rename it on its back.
    const data = Note.parse({
      kind: 'text',
      body,
      title,
      titleSource: 'user',
      links: resolveLinks(targetsOf(body), index),
      tags: [],
      archived: false,
      createdAt: now,
      updatedAt: now,
      ...ctx.by(),
    });
    // The note and its line under the heading land together, or neither
    // does, so a retry never makes a second copy (review on #97). It
    // names the project, so it takes a sealed project's form.
    const names = new Map(index).set(normalizeName(title), id);
    const forms = SEALED_FORMS;
    await ctx.editBody(
      projectId,
      'capture',
      (current, shown) => ({
        body: lineEdits.addLines(current, [`- [[${title}]]`], heading),
        summary: `Gardened ${args.kind === 'idea' ? 'an idea' : 'a question'} under ${shown}: ${titleIn(title, forms)}`,
      }),
      {
        names,
        also: async (tx) => {
          await ctx.writeNote(tx, 'set', ctx.notes().doc(id), data);
          tx.set(...ctx.activity('capture', 'Wrote a new note', [touchedNew(id, data, forms)]));
        },
      },
    );
    done['note'] = { id, title };
  } else {
    const [first, ...rest] = text.split('\n');
    const dated = [`- ${today(ctx, args.timeZone)}: ${first}`, ...rest.map((l) => `  ${l}`)];
    // Decisions go under Decisions, whatever the page's mode (#231).
    await linesUnder(ctx, projectId, dated, 'Decisions');
  }
  if (args.remind) {
    // Filed already: a reminder that fails is said, not thrown, so a
    // retry does not file the words twice.
    try {
      done['reminder'] = await createReminder(ctx, {
        text: args.remind.text,
        dueAt: args.remind.dueAt,
        timeZone: args.timeZone,
        noteId: projectId,
      });
    } catch (err) {
      if (!(err instanceof ToolError)) throw err;
      done['reminderFailed'] = `filed, but the reminder was not made: ${err.message}`;
    }
  }
  return done;
}

/** Today's date, YYYY-MM-DD, in `timeZone` (UTC if none). */
function today(ctx: ToolsContext, timeZone?: string): string {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: timeZone ?? 'UTC' }).format(ctx.now());
  } catch {
    throw new ToolError(`unknown time zone ${timeZone}`);
  }
}

export async function checkItem(ctx: ToolsContext, args: { id: string; item: string }) {
  let before = '';
  const result = await setItem(ctx, args, true, (body) => (before = body));
  // A dinner ticked made on a meal plan uses up what is on hand (#131).
  if (result.changed && result.body !== undefined) {
    const plan = await ctx.readNote(args.id);
    const start = plan.get('periodStart');
    if (plan.get('kind') === 'mealplan' && typeof start === 'string') {
      const was = new Set(
        planSlots(before, start)
          .filter((s) => s.made)
          .map((s) => s.line),
      );
      const made = planSlots(result.body, start).filter((s) => s.made && !was.has(s.line));
      const used = await useUp(ctx, made);
      return { ...result, ...(used.length ? { usedUp: used } : {}) };
    }
  }
  return result;
}

export async function uncheckItem(ctx: ToolsContext, args: { id: string; item: string }) {
  return setItem(ctx, args, false);
}

function setItem(
  ctx: ToolsContext,
  args: { id: string; item: string },
  done: boolean,
  saw: (body: string) => void = () => undefined,
) {
  return ctx.editBody(args.id, done ? 'check_item' : 'uncheck_item', (body) => {
    saw(body);
    const result = lineEdits.setItem(body, args.item, done);
    if (typeof result === 'string') throw new ToolError(result);
    if (!result.changed) return undefined;
    return { body: result.body, summary: `${done ? 'Ticked' : 'Unticked'} ${result.text}` };
  });
}
