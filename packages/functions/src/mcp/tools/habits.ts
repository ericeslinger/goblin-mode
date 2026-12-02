// The Habits tools (create_habit, list_habits, update_habit, log_habit)
// and today's habits for get_context, moved from tools.ts as they were
// (#349 pass 4, 2026-12-01); the pure parts are in mcp/habits.ts.
// NotesTools delegates to them; ToolsContext is what they use of it.
import {
  Habit,
  HabitLog,
  HABIT_ID,
  HABIT_NAME_MAX,
  HABIT_TIMES_MAX,
  HABIT_TEXT_MAX,
  type HabitAnswer,
  type HabitEntry,
  type HabitsConfig,
  addDays,
  canLogHabitDay,
  habitAnswerLine,
  habitChoicesProblem,
  habitDayKey,
  habitDayLoggable,
  habitNudgePlan,
  habitDue,
  habitNextDueDay,
  habitWeekday,
  habitEntries,
  habitLogId,
  habitLogMonths,
  habitMonth,
  habitNoticeOn,
  habitPeriodCount,
  habitPeriodState,
  habitsConfig,
  habitZone,
  isIsoDate,
  millisOf as millis,
  normalizeName,
  paths,
  type Weekday,
  weekdayOf,
  zonedDay,
} from '@mossgoblin/schema';
import { FieldValue, Timestamp, type Transaction } from 'firebase-admin/firestore';
import {
  HABIT_STREAK_MONTHS,
  type HabitMonthRead,
  dayState,
  findHabit,
  habitNameKey,
  habitToday,
  noticeReadBack,
  readHabitDays,
  streakReadBack,
  streakUnit,
} from '../habits';
import { SealedAnswerError } from '../note-text';
import { ToolError } from '../tool-error';
import type { ToolsContext } from './context';
import { type Data, inTrash, newId } from './shared';
import { findTemplate } from './templates';

/** A stored habit that parses (#324), with its id and when it was made. */
interface StoredHabit {
  id: string;
  habit: Habit;
  createdAt?: number;
}

/**
 * A habit's own fields, as every Habits tool gives them back; its
 * `timeZone` the zone its days and time are read in (`habitZone`: the
 * device's Eric last used, Eric 2026-11-22), not necessarily the one
 * stored on it.
 */
function habitFields(id: string, h: Habit, zone: string) {
  return {
    id,
    name: h.name,
    schedule: h.schedule,
    // A weekly habit's target, days a week (2026-11-23); none: once.
    ...(h.times !== undefined ? { timesAWeek: h.times } : {}),
    // A weekly habit's own day of the week (2026-11-25); none: any day.
    ...(h.weekday !== undefined ? { weekday: h.weekday } : {}),
    ...(h.time !== undefined ? { time: h.time } : {}),
    timeZone: zone,
    answer: h.answer,
    ...(h.choices !== undefined ? { choices: h.choices } : {}),
    ...(h.template !== undefined ? { template: h.template } : {}),
    nudge: h.nudge,
    archived: h.archived,
    createdBy: h.createdBy,
    ...(h.agent !== undefined ? { agent: h.agent } : {}),
  };
}

/** A habit's streak as the tools give it; capped when read back no further. */
interface HabitStreakView {
  count: number;
  unit: 'days' | 'weeks' | 'months';
  capped?: true;
  readBack?: string;
}

/** A time of day, as a habit keeps it: "HH:MM", 24-hour. */
const HABIT_TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

/** A weekday's whole name, as the assistant says it. */
const WEEKDAY_NAMES: Record<Weekday, string> = {
  Mon: 'Monday',
  Tue: 'Tuesday',
  Wed: 'Wednesday',
  Thu: 'Thursday',
  Fri: 'Friday',
  Sat: 'Saturday',
  Sun: 'Sunday',
};

/**
 * Said with a habit whose nudge is on (step 4 of #324, 2026-11-21): what
 * is sent and when, by the shared rule (`habitNudgePlan`, as the app's
 * line and Edit hint read it, review of #330, 2026-11-22), with Eric's
 * decisions of 2026-11-22: a time in the quiet hours before midnight goes
 * as they begin, a weekly or monthly habit is nudged on the last day of
 * its period, and the zone is the one the app last ran in (`zone`).
 */
function nudgeNoteFor(h: Habit, config: HabitsConfig, zone: string): string {
  const plan = habitNudgePlan({ ...h, nudge: true }, config);
  const quiet = `the quiet hours (${config.quietFrom} to ${config.quietTo})`;
  if (plan.kind === 'off')
    return 'This habit is archived, so no nudge is sent for it while it stays so.';
  if (plan.kind === 'no-time')
    return 'A nudge needs a time of day: this one has none, so no push is sent for it.';
  const at =
    plan.kind === 'at'
      ? `at ${plan.time}`
      : plan.kind === 'held'
        ? `at ${plan.time}, held to the end of ${quiet}`
        : `at ${plan.time}, as ${quiet} begin, its own time (${h.time}) being in them`;
  const when =
    plan.schedule === 'daily'
      ? `${at}, on a day it is not yet done or skipped`
      : plan.weekday !== undefined
        ? `on ${WEEKDAY_NAMES[plan.weekday]} each week ${at}, only if that day is not yet ` +
          'done or skipped'
        : plan.schedule === 'weekly' && plan.times !== undefined
          ? `${at} on each day not yet logged, late in the week (weeks start on ` +
            `${WEEKDAY_NAMES[config.weekStart]}), where the days left, that day counted, are no ` +
            `more than the ${plan.times} done days still needed: with none done, on the last ` +
            `${plan.times} days of the week; once done ${plan.times} times that week, or skipped, none`
          : plan.schedule === 'weekly'
            ? `on the last day of each week (${WEEKDAY_NAMES[plan.lastDay ?? 'Sun']}, as weeks ` +
              `start on ${WEEKDAY_NAMES[config.weekStart]}) ${at}, only if that week is not yet ` +
              'done or skipped'
            : `on the last day of each month ${at}, only if that month is not yet done or skipped`;
  return (
    `One push ${when}, in ${zone} (the zone of the device Eric last used the app on), to ` +
    `each device with notifications on; never a second that ${
      plan.schedule === 'daily' || plan.times !== undefined
        ? 'day'
        : plan.schedule === 'weekly'
          ? 'week'
          : 'month'
    }.`
  );
}

/** A habit's name as given, trimmed; refused when empty or too long. */
function habitName(name: string): string {
  const out = name.trim();
  if (!out) throw new ToolError("a habit's name must not be empty");
  if (out.length > HABIT_NAME_MAX)
    throw new ToolError(`a habit's name is at most ${HABIT_NAME_MAX} characters`);
  return out;
}

/**
 * A habit's list of choices as given (#324 step 6, 2026-11-22): each
 * one line, trimmed, as the app cleans them; refused unless 2 to 12,
 * each 1 to 40, none twice (case and spacing aside).
 */
function habitChoices(choices: readonly string[]): string[] {
  const out = choices.map((c) => habitAnswerLine(c, Number.MAX_SAFE_INTEGER));
  const problem = habitChoicesProblem(out);
  if (problem) throw new ToolError(`choices: ${problem}`);
  return out;
}

/** One day's answer as the tools give it: opened, sealed, or its note. */
type AnswerView = { answer?: string; answerSealed?: true; noteId?: string };

/**
 * A check-in's answer as given to log_habit (step 6), checked against
 * the habit's kind: for a choice habit one of its choices (case and
 * spacing aside), as the list spells it; for a text habit one line, at
 * most HABIT_TEXT_MAX, empty meaning none, a line break refused and the
 * rest tidied to one line as the app tidies it (`habitAnswerLine`: tabs
 * and other control characters a space, runs of spaces one, trimmed);
 * none for any other kind.
 */
function habitAnswerText(h: Habit, answer: string | undefined): string | undefined {
  if (answer === undefined) return undefined;
  if (h.answer === 'choice') {
    const key = normalizeName(answer);
    const choice = (h.choices ?? []).find((c) => normalizeName(c) === key);
    if (!choice)
      throw new ToolError(
        `${answer} is not one of ${h.name}'s choices: ${(h.choices ?? []).join(', ')}`,
      );
    return choice;
  }
  if (h.answer === 'text') {
    if (/[\r\n\u2028\u2029]/.test(answer))
      throw new ToolError('a text answer is one line: no line breaks');
    const line = habitAnswerLine(answer, Number.MAX_SAFE_INTEGER);
    if (line.length > HABIT_TEXT_MAX)
      throw new ToolError(`a text answer is at most ${HABIT_TEXT_MAX} characters`);
    return line || undefined;
  }
  throw new ToolError(
    `${h.name} is ${h.answer === 'note' ? 'answered with a note: give noteId' : 'done or not'}; ` +
      'it takes no answer',
  );
}

/**
 * A weekly habit's target as given (2026-11-23): a whole 1 to 7 days a
 * week, on a weekly habit only; 1 (or null) is once a week, stored as
 * none. Undefined when not given.
 */
function habitTimesArg(
  times: number | null | undefined,
  schedule: Habit['schedule'],
): number | null | undefined {
  if (times === undefined) return undefined;
  if (times === null || times === 1) return null;
  if (!Number.isInteger(times) || times < 1 || times > HABIT_TIMES_MAX)
    throw new ToolError(`timesAWeek is a whole number of days, 1 to ${HABIT_TIMES_MAX}`);
  if (schedule !== 'weekly')
    throw new ToolError(
      `timesAWeek goes only with a weekly habit; this one is ${schedule}: give schedule weekly ` +
        'with it',
    );
  return times;
}

/**
 * A weekly habit's own day as given (2026-11-25): one of the seven names
 * (the schema holds them), on a weekly habit of once a week only; null
 * clears it. Undefined when not given.
 */
function habitWeekdayArg(
  weekday: Weekday | null | undefined,
  schedule: Habit['schedule'],
  times: number | undefined,
): Weekday | null | undefined {
  if (weekday === undefined || weekday === null) return weekday;
  if (schedule !== 'weekly')
    throw new ToolError(
      `weekday goes only with a weekly habit; this one would be ${schedule}: give schedule ` +
        'weekly with it',
    );
  if (times !== undefined && times > 1)
    throw new ToolError(
      `weekday is for a habit once a week; one of ${times} days a week has no set day: give ` +
        'timesAWeek 1 with it, or leave weekday out',
    );
  return weekday;
}

/** A time of day for a habit; refused unless HH:MM. */
function habitTime(time: string): string {
  if (!HABIT_TIME.test(time)) throw new ToolError('time is HH:MM on a 24-hour clock, e.g. 11:00');
  return time;
}

// Habits (#324 step 3, 2026-11-21; DESIGN.md, Habits). A habit's name
// is plain, never sealed. Today is the day in the module's zone, the
// zone of the device the app last ran on (`habitZone`, Eric 2026-11-22:
// "follow the device"), a habit's own `tz` only while the module has
// none, so what the assistant logs is the day the app shows. Every
// write records an activity entry naming the habit in its summary: an
// entry lists notes and reminders only, so it names no habit to put
// back.

function habits(ctx: ToolsContext) {
  return ctx.db.collection(paths.habits(ctx.uid));
}

function habitLogs(ctx: ToolsContext) {
  return ctx.db.collection(paths.habitLogs(ctx.uid));
}

/** The Habits module's configuration (`settings/modules` habits.config). */
async function habitsSettings(ctx: ToolsContext): Promise<HabitsConfig> {
  const doc = await ctx.db.doc(paths.modules(ctx.uid)).get();
  return habitsConfig(doc.get('habits.config'));
}

/**
 * Every habit that parses, archived ones too, in `tx` when given; one
 * that does not parse, or whose id is not a habit's, is passed over,
 * as the app passes it over.
 */
async function allHabits(ctx: ToolsContext, tx?: Transaction): Promise<StoredHabit[]> {
  const snap = tx ? await tx.get(habits(ctx)) : await habits(ctx).get();
  return snap.docs.flatMap((d) => {
    if (!HABIT_ID.test(d.id)) return [];
    const parsed = Habit.safeParse(d.data());
    return parsed.success
      ? [{ id: d.id, habit: parsed.data, createdAt: millis(d.get('createdAt')) }]
      : [];
  });
}

/** Month logs by id, each read leniently; a missing one has no days. */
async function habitLogDays(
  ctx: ToolsContext,
  ids: readonly string[],
): Promise<Map<string, HabitMonthRead>> {
  const out = new Map<string, HabitMonthRead>();
  if (!ids.length) return out;
  const docs = await ctx.db.getAll(...ids.map((id) => habitLogs(ctx).doc(id)));
  for (const doc of docs) {
    const month = doc.id.slice(-7);
    out.set(doc.id, { month, days: readHabitDays(doc.data(), month) });
  }
  return out;
}

/** Months of one habit's log, in the order asked; a missing one has no days. */
async function readMonths(
  ctx: ToolsContext,
  habitId: string,
  months: readonly string[],
): Promise<HabitMonthRead[]> {
  const got = await habitLogDays(
    ctx,
    months.map((m) => habitLogId(habitId, m)),
  );
  return months.map((m) => got.get(habitLogId(habitId, m)) ?? { month: m, days: {} });
}

/**
 * Each habit as it stands today, in `habitZone`: due, today's and
 * yesterday's own state, its period's for a weekly or monthly one,
 * and with `streaks` its streak, read back as far as it runs (at most
 * HABIT_STREAK_MONTHS). The months the day needs are read in one go.
 * With `reads`, each habit's months read, oldest first, are kept there
 * by its id, so log_habit's notice starts from them (step 8).
 */
async function placeHabits(
  ctx: ToolsContext,
  habits: readonly StoredHabit[],
  config: HabitsConfig,
  streaks: boolean,
  answers = false,
  reads?: Map<string, HabitMonthRead[]>,
) {
  const now = ctx.now();
  const { weekStart } = config;
  const days = habits.map((h) => {
    const zone = habitZone(h.habit, config);
    const own = habitToday(now, zone);
    const today = own ?? zonedDay(now, 'UTC');
    return { ...h, zone, today, zoneKnown: own !== undefined };
  });
  const months = days.map((h) => habitLogMonths(h.habit.schedule, h.today, weekStart));
  const logs = await habitLogDays(
    ctx,
    days.flatMap((h, i) => months[i].map((m) => habitLogId(h.id, m))),
  );
  return Promise.all(
    days.map(async (h, i) => {
      const read = months[i].map((m) => logs.get(habitLogId(h.id, m)) ?? { month: m, days: {} });
      const entries = habitEntries(read);
      const yesterday = addDays(h.today, -1);
      const answer = (date: string) =>
        answers ? answerView(ctx, h.id, date, entries.get(date)) : Promise.resolve({});
      // A choice habit's last seven days' answers, newest first (step 6).
      const recent =
        answers && h.habit.answer === 'choice'
          ? {
              recentAnswers: (
                await Promise.all(
                  Array.from({ length: 7 }, (_, i) => addDays(h.today, -i)).map(async (date) => ({
                    date,
                    ...(await answer(date)),
                  })),
                )
              ).filter((d) => Object.keys(d).length > 1),
            }
          : {};
      const view = {
        ...habitFields(h.id, h.habit, h.zone),
        ...(h.zoneKnown ? {} : { timeZoneUnknown: true, todayIn: 'UTC' }),
        due: habitDue(h.habit, entries, h.today, weekStart),
        // Its own weekday (2026-11-25): the next day it is due, today included.
        ...(habitNextDueDay(h.habit, h.today) !== undefined
          ? { nextDue: habitNextDueDay(h.habit, h.today) }
          : {}),
        today: { date: h.today, state: dayState(entries, h.today), ...(await answer(h.today)) },
        yesterday: {
          date: yesterday,
          state: dayState(entries, yesterday),
          ...(await answer(yesterday)),
        },
        ...recent,
        ...(h.habit.schedule === 'daily'
          ? {}
          : { thisPeriod: habitPeriodState(h.habit, entries, h.today, weekStart) }),
        // How far this week has come (2026-11-23): its done days and target.
        ...(h.habit.schedule === 'weekly'
          ? { thisWeek: habitPeriodCount(h.habit, entries, h.today, weekStart) }
          : {}),
      };
      reads?.set(h.id, read);
      if (!streaks) return { ...view, streak: undefined as HabitStreakView | undefined };
      const createdOn = h.createdAt === undefined ? undefined : habitToday(h.createdAt, h.zone);
      const streak = await streakReadBack(h.habit, h.today, {
        weekStart,
        createdOn,
        read,
        readMore: async (more) => {
          const got = await readMonths(ctx, h.id, more);
          if (reads) reads.set(h.id, [...got, ...(reads.get(h.id) ?? [])]);
          return got;
        },
      });
      const shown: HabitStreakView = {
        count: streak.count,
        unit: streakUnit(h.habit.schedule),
        ...(streak.capped ? { capped: true, readBack: `${HABIT_STREAK_MONTHS} months` } : {}),
      };
      return { ...view, streak: shown };
    }),
  );
}

/**
 * One day's stored answer as the tools give it (#324 step 6): a choice
 * or a line of text opened, his own words as a note's text is (no
 * label: they are not from the web); `answerSealed` for one that
 * cannot be opened here, left as stored; or the note an entry made.
 */
async function answerView(
  ctx: ToolsContext,
  habitId: string,
  date: string,
  entry: HabitEntry | undefined,
): Promise<AnswerView> {
  if (entry?.answer !== undefined) {
    try {
      return { answer: await ctx.codec.openHabitAnswer(habitId, date, entry.answer) };
    } catch (err) {
      if (err instanceof SealedAnswerError) return { answerSealed: true };
      throw err;
    }
  }
  if (entry?.noteId !== undefined) return { noteId: entry.noteId };
  return {};
}

/**
 * What a habit is answered with, from a tool's arguments (#324 step 6):
 * its kind and its choices or template, checked, with `was` the habit
 * as it is (update_habit), whose list or template is kept when the
 * kind stays and none is given. Undefined: nothing asked of it.
 */
async function habitAnswerArgs(
  ctx: ToolsContext,
  args: { answer?: HabitAnswer; choices?: string[]; template?: string },
  was?: Pick<Habit, 'answer' | 'choices' | 'template'>,
): Promise<{ answer: HabitAnswer; choices?: string[]; template?: string } | undefined> {
  if (args.answer === undefined && args.choices === undefined && args.template === undefined)
    return undefined;
  const answer = args.answer ?? was?.answer ?? 'done';
  if (args.choices !== undefined && answer !== 'choice')
    throw new ToolError('choices go only with answer choice');
  if (args.template !== undefined && answer !== 'note')
    throw new ToolError('template goes only with answer note');
  if (answer === 'choice') {
    const given = args.choices ?? (was?.answer === 'choice' ? was.choices : undefined);
    if (!given)
      throw new ToolError('answer choice needs choices: 2 to 12, each 1 to 40 characters');
    return { answer, choices: habitChoices(given) };
  }
  if (answer === 'note') {
    if (args.template !== undefined)
      return { answer, template: (await findTemplate(ctx, args.template)).id };
    if (was?.answer === 'note' && was.template) return { answer, template: was.template };
    throw new ToolError('answer note needs template: a template by id or name (list_templates)');
  }
  return { answer };
}

/**
 * Makes a habit (#324): daily unless said, done unless an answer is
 * asked (step 6: one of choices, a line of text, or a note from a
 * template), at a time of day if any. Its days follow the module's
 * zone (Eric, 2026-11-22); `timeZone`, stored as the habit's own, is
 * needed only while the app has not yet stored one. A name an
 * unarchived habit already has is refused, pointing at update_habit.
 */
export async function createHabit(
  ctx: ToolsContext,
  args: {
    name: string;
    schedule?: Habit['schedule'];
    timesAWeek?: number;
    weekday?: Weekday;
    time?: string;
    timeZone?: string;
    nudge?: boolean;
    answer?: HabitAnswer;
    choices?: string[];
    template?: string;
  },
) {
  await ctx.requireModule('habits', 'making a habit');
  const name = habitName(args.name);
  const times = habitTimesArg(args.timesAWeek, args.schedule ?? 'daily');
  const weekday = habitWeekdayArg(args.weekday, args.schedule ?? 'daily', times ?? undefined);
  const answered = (await habitAnswerArgs(ctx, args)) ?? { answer: 'done' as const };
  const time = args.time === undefined ? undefined : habitTime(args.time);
  const config = await habitsSettings(ctx);
  const tz = habitTimeZone(ctx, args.timeZone, config);
  if (args.nudge && time === undefined)
    throw new ToolError('a nudge needs a time of day: give time, or leave nudge off');
  const now = Timestamp.fromMillis(ctx.now());
  const data = Habit.parse({
    name,
    schedule: args.schedule ?? 'daily',
    ...(typeof times === 'number' ? { times } : {}),
    ...(weekday ? { weekday } : {}),
    ...(time !== undefined ? { time } : {}),
    tz,
    ...answered,
    nudge: args.nudge ?? false,
    archived: false,
    createdAt: now,
    updatedAt: now,
    createdBy: 'claude',
    agent: ctx.agent,
  });
  const id = newId();
  if (!HABIT_ID.test(id)) throw new Error(`generated habit id ${id} is not a habit's`);
  await ctx.db.runTransaction(async (tx) => {
    const taken = (await allHabits(ctx, tx)).find(
      (h) => !h.habit.archived && habitNameKey(h.habit.name) === habitNameKey(name),
    );
    if (taken)
      throw new ToolError(
        `Eric already has a habit named ${taken.habit.name} (${taken.id}); ` +
          'change it with update_habit instead',
      );
    tx.set(habits(ctx).doc(id), data);
    tx.set(...ctx.activity('create_habit', `Made the habit ${name}`, []));
  });
  const zone = habitZone(data, config);
  const nudgeNote = data.nudge ? nudgeNoteFor(data, config, zone) : undefined;
  return { ...habitFields(id, data, zone), ...(nudgeNote ? { nudgeNote } : {}) };
}

/**
 * The zone a habit made or timed now is stored with (Eric, 2026-11-22):
 * the one given, checked; else the module's, the device's Eric last
 * used; refused when there is neither, as the app has not yet run with
 * Habits on since the module began keeping one.
 */
function habitTimeZone(ctx: ToolsContext, given: string | undefined, config: HabitsConfig): string {
  if (given !== undefined) {
    if (habitToday(ctx.now(), given) === undefined)
      throw new ToolError(`unknown time zone ${given}`);
    return given;
  }
  if (config.tz && habitToday(ctx.now(), config.tz) !== undefined) return config.tz;
  throw new ToolError(
    "timeZone (Eric's IANA zone) is needed: the app has not yet told the server which " +
      'zone his device is in',
  );
}

/**
 * The habits (#324), archived ones only when asked, by time of day
 * then name: each with its schedule, time, nudge, whether it is due
 * today, today's and yesterday's state and its streak, in `habitZone`.
 */
export async function listHabits(ctx: ToolsContext, args: { includeArchived?: boolean }) {
  await ctx.requireModule('habits', 'reading the habits');
  const config = await habitsSettings(ctx);
  const habits = (await allHabits(ctx)).filter((h) => args.includeArchived || !h.habit.archived);
  const placed = await placeHabits(ctx, habits, config, true, true);
  return placed.sort(
    (a, b) =>
      Number(a.archived) - Number(b.archived) ||
      (a.time ?? '99:99').localeCompare(b.time ?? '99:99') ||
      a.name.localeCompare(b.name) ||
      a.id.localeCompare(b.id),
  );
}

/**
 * Changes a habit (#324), by id or name: its name, schedule, time of
 * day (null: any time) and zone, nudge, or archived. Never deletes. A
 * name another unarchived habit has is refused, renamed or unarchived.
 */
export async function updateHabit(
  ctx: ToolsContext,
  args: {
    habit: string;
    name?: string;
    schedule?: Habit['schedule'];
    timesAWeek?: number | null;
    weekday?: Weekday | null;
    time?: string | null;
    timeZone?: string;
    nudge?: boolean;
    archived?: boolean;
    answer?: HabitAnswer;
    choices?: string[];
    template?: string;
  },
) {
  await ctx.requireModule('habits', 'changing a habit');
  const asked = [
    'name',
    'schedule',
    'timesAWeek',
    'weekday',
    'time',
    'timeZone',
    'nudge',
    'archived',
    'answer',
    'choices',
    'template',
  ] as const;
  if (!asked.some((k) => args[k] !== undefined))
    throw new ToolError(
      'say what to change: name, schedule, timesAWeek, weekday, time, timeZone, nudge, ' +
        'archived, answer, choices or template',
    );
  // The template is found before the transaction: it reads the notes.
  const template =
    args.template === undefined ? undefined : (await findTemplate(ctx, args.template)).id;
  const name = args.name === undefined ? undefined : habitName(args.name);
  const time = typeof args.time === 'string' ? habitTime(args.time) : args.time;
  const config = await habitsSettings(ctx);
  // A time set takes the zone given, else the module's, as a time set
  // in the app takes the device's; a zone alone is checked and stored.
  const tz =
    typeof time === 'string' || args.timeZone !== undefined
      ? habitTimeZone(ctx, args.timeZone, config)
      : undefined;
  const done = await ctx.db.runTransaction(async (tx) => {
    const all = await allHabits(ctx, tx);
    const found = findHabit(all, args.habit);
    const was = found.habit;
    const update: Data = {};
    if (name !== undefined && name !== was.name) update['name'] = name;
    if (args.schedule !== undefined && args.schedule !== was.schedule)
      update['schedule'] = args.schedule;
    // A weekly habit's target (2026-11-23): checked against the schedule
    // it will have; made daily or monthly, it goes in the same write.
    const schedule = args.schedule ?? was.schedule;
    const times = habitTimesArg(args.timesAWeek, schedule);
    const nextTimes =
      schedule !== 'weekly' ? undefined : times === undefined ? was.times : (times ?? undefined);
    if (nextTimes !== was.times) update['times'] = nextTimes ?? FieldValue.delete();
    // Its own weekday (2026-11-25): checked against the schedule and the
    // target it will have; it goes when the habit leaves weekly, or is
    // given a target of several days, in the same write.
    const weekday = habitWeekdayArg(args.weekday, schedule, nextTimes);
    const nextWeekday =
      schedule !== 'weekly' || (nextTimes ?? 1) > 1
        ? undefined
        : weekday === undefined
          ? was.weekday
          : (weekday ?? undefined);
    if (nextWeekday !== was.weekday) update['weekday'] = nextWeekday ?? FieldValue.delete();
    if (time === null && was.time !== undefined) update['time'] = FieldValue.delete();
    if (typeof time === 'string' && time !== was.time) update['time'] = time;
    if (tz !== undefined && tz !== was.tz) update['tz'] = tz;
    if (args.nudge !== undefined && args.nudge !== was.nudge) update['nudge'] = args.nudge;
    if (args.archived !== undefined && args.archived !== was.archived)
      update['archived'] = args.archived;
    // What it is answered with (step 6): the logs stay as they are.
    const answered = await habitAnswerArgs(
      ctx,
      { answer: args.answer, choices: args.choices, ...(template ? { template } : {}) },
      was,
    );
    if (answered) {
      if (answered.answer !== was.answer) update['answer'] = answered.answer;
      if (JSON.stringify(answered.choices) !== JSON.stringify(was.choices))
        update['choices'] = answered.choices ?? FieldValue.delete();
      if (answered.template !== was.template)
        update['template'] = answered.template ?? FieldValue.delete();
    }
    if (!Object.keys(update).length)
      return {
        result: { changed: false, ...habitFields(found.id, was, habitZone(was, config)) },
        next: undefined,
      };
    const merged: Data = { ...was, ...update };
    for (const k of ['time', 'times', 'weekday', 'choices', 'template'])
      if (update[k] instanceof FieldValue) delete merged[k];
    if (merged['nudge'] === true && merged['time'] === undefined)
      throw new ToolError(
        'a nudge needs a time of day: keep its time, give a new one, or set nudge false',
      );
    const next = Habit.parse(merged);
    if (!next.archived && ('name' in update || update['archived'] === false)) {
      const taken = all.find(
        (h) =>
          h.id !== found.id &&
          !h.habit.archived &&
          habitNameKey(h.habit.name) === habitNameKey(next.name),
      );
      if (taken)
        throw new ToolError(
          `Eric already has a habit named ${taken.habit.name} (${taken.id}); ` +
            'rename or archive one of them first',
        );
    }
    update['updatedAt'] = Timestamp.fromMillis(ctx.now());
    tx.update(habits(ctx).doc(found.id), update);
    const summary =
      update['archived'] === true
        ? `Archived the habit ${was.name}`
        : update['archived'] === false
          ? `Unarchived the habit ${next.name}`
          : 'name' in update
            ? `Renamed the habit ${was.name} to ${next.name}`
            : `Changed the habit ${next.name}`;
    tx.set(...ctx.activity('update_habit', summary, []));
    return {
      result: { changed: true, ...habitFields(found.id, next, habitZone(next, config)) },
      next,
    };
  });
  const { result, next } = done;
  if (!next?.nudge) return result;
  return { ...result, nudgeNote: nudgeNoteFor(next, config, habitZone(next, config)) };
}

/**
 * Logs a habit (#324), by id or name, for today or yesterday in
 * `habitZone`, the day the app shows (`canLogHabitDay`): done,
 * skipped, or none to clear the day. One day of its month log, merged
 * in the shape the app writes (`habit`, `month`, `updatedAt`,
 * `days.<DD>` with `state` and `at`, `answer` and `noteId` removed),
 * so the two never fight over a month. An archived
 * habit is refused. Gives back the day's new state and the streak, and
 * `noticed` when a done tick it made lands on a round moment (step 8):
 * the moment, the run's count and unit, and the line the app would say,
 * worked out afresh each time, as the server keeps no record of what
 * was said; none with Notice runs off.
 */
export async function logHabit(
  ctx: ToolsContext,
  args: {
    habit: string;
    state: 'done' | 'skipped' | 'none';
    date?: string;
    answer?: string;
    noteId?: string;
  },
) {
  await ctx.requireModule('habits', 'logging a habit');
  if ((args.answer !== undefined || args.noteId !== undefined) && args.state !== 'done')
    throw new ToolError('an answer or a noteId goes only with state done: a skip holds none');
  if (args.answer !== undefined && args.noteId !== undefined)
    throw new ToolError('give an answer or a noteId, not both');
  const config = await habitsSettings(ctx);
  const { weekStart } = config;
  const logged = await ctx.db.runTransaction(async (tx) => {
    const found = findHabit(await allHabits(ctx, tx), args.habit);
    const h = found.habit;
    if (h.archived)
      throw new ToolError(`${h.name} is archived; unarchive it with update_habit to log it`);
    const zone = habitZone(h, config);
    const today = habitToday(ctx.now(), zone);
    if (today === undefined)
      throw new ToolError(`${h.name}'s time zone ${zone} is not one the server knows`);
    const date = args.date ?? today;
    if (!isIsoDate(date)) throw new ToolError('date must be a calendar date, YYYY-MM-DD');
    const yesterday = addDays(today, -1);
    if (!canLogHabitDay(date, today))
      throw new ToolError(
        `${h.name} can be logged for today (${today}) or yesterday (${yesterday}) only, ` +
          `in Eric's time zone as the app last saw it (${zone})`,
      );
    // As the app offers it (review of #329, 2026-11-21): never a day
    // before the habit began, and yesterday for a week or month only
    // when it ended a period of its own.
    const createdOn = found.createdAt === undefined ? undefined : habitToday(found.createdAt, zone);
    if (createdOn !== undefined && date < createdOn)
      throw new ToolError(`${h.name} began on ${createdOn}; ${date} is before it`);
    // Its own weekday (2026-11-25): that day only, today or yesterday.
    const own = habitWeekday(h);
    if (own !== undefined && !habitDayLoggable(h, date, today, { weekStart, createdOn })) {
      const next = habitNextDueDay(h, today);
      throw new ToolError(
        `${h.name} is for ${WEEKDAY_NAMES[own]}s only, and ${date} is a ` +
          `${WEEKDAY_NAMES[weekdayOf(date)]}: log it for a ${WEEKDAY_NAMES[own]}, on the ` +
          `day or the day after; it is next due on ${next}`,
      );
    }
    if (!habitDayLoggable(h, date, today, { weekStart, createdOn }))
      throw new ToolError(
        `${h.name} is ${h.schedule}, and yesterday (${yesterday}) is in the same ` +
          `${h.schedule === 'weekly' ? 'week' : 'month'} as today: log it for today instead`,
      );
    // The answer (step 6): checked against the habit's kind, then
    // sealed here, as the app seals it, before anything is written.
    const text = habitAnswerText(h, args.answer);
    if (args.noteId !== undefined) await checkEntryNote(ctx, h, args.noteId);
    const month = habitMonth(date);
    const key = habitDayKey(date);
    const ref = habitLogs(ctx).doc(habitLogId(found.id, month));
    const had: 'done' | 'skipped' | 'none' =
      readHabitDays((await tx.get(ref)).data(), month)[key]?.state ?? 'none';
    if (had === args.state && args.answer === undefined && args.noteId === undefined)
      return { found, date, today, createdOn, had, changed: false };
    const sealed = text
      ? await ctx.codec.sealHabitAnswer(
          found.id,
          date,
          h.answer === 'choice' ? 'choice' : 'text',
          text,
        )
      : undefined;
    const at = Timestamp.fromMillis(ctx.now());
    const given = {
      ...(sealed !== undefined ? { answer: sealed } : {}),
      ...(args.noteId !== undefined ? { noteId: args.noteId } : {}),
    };
    HabitLog.parse({
      habit: found.id,
      month,
      days: args.state === 'none' ? {} : { [key]: { state: args.state, at, ...given } },
      updatedAt: at,
    });
    const entry =
      args.state === 'none'
        ? FieldValue.delete()
        : {
            state: args.state,
            at,
            answer: sealed ?? FieldValue.delete(),
            noteId: args.noteId ?? FieldValue.delete(),
          };
    const day = { habit: found.id, month, days: { [key]: entry }, updatedAt: at };
    tx.set(ref, day, { merge: true });
    const when = date === today ? 'today' : 'yesterday';
    const what = args.state === 'none' ? `cleared ${when}` : `${args.state} ${when}`;
    tx.set(...ctx.activity('log_habit', `Logged ${h.name}: ${what}`, []));
    return { found, date, today, createdOn, had, changed: true };
  });
  const reads = new Map<string, HabitMonthRead[]>();
  const [view] = await placeHabits(ctx, [logged.found], config, true, true, reads);
  const habit = logged.found.habit;
  const kind = habit.answer;
  // Said only of a day just logged: done again with none keeps its answer.
  const unanswered =
    logged.changed &&
    args.state === 'done' &&
    ((kind === 'choice' || kind === 'text') && args.answer === undefined
      ? `${view.name} is answered with ${kind === 'choice' ? 'one of its choices' : 'a line of text'}; ` +
        'it is logged done with none. Log it again with answer to record one.'
      : kind === 'note' && args.noteId === undefined
        ? `${view.name} opens a note from its template (${habit.template}); it is logged done ` +
          'with none. To make the entry, use use_template with that template, then log it ' +
          'again with noteId.'
        : undefined);
  // Noticed (step 8 of #324, 2026-12-02): a done tick made here that
  // lands on a round moment gives the app's own line for it, from the
  // same rule over the logs just read (DESIGN.md, Habits, Noticed).
  const had = logged.had;
  const noticed =
    logged.changed && args.state === 'done' && had !== 'done' && habitNoticeOn(config)
      ? await noticeReadBack({
          habitId: logged.found.id,
          habit,
          day: logged.date,
          ...(had === 'skipped' ? { before: had } : {}),
          today: logged.today,
          weekStart,
          ...(logged.createdOn !== undefined ? { createdOn: logged.createdOn } : {}),
          read: reads.get(logged.found.id) ?? [],
          readMore: (more) => readMonths(ctx, logged.found.id, more),
        })
      : undefined;
  return {
    id: view.id,
    name: view.name,
    date: logged.date,
    state: args.state,
    changed: logged.changed,
    // Its own weekday and the next day it is due (2026-11-25).
    ...(view.weekday !== undefined ? { weekday: view.weekday } : {}),
    ...('nextDue' in view ? { nextDue: view.nextDue } : {}),
    today: view.today,
    yesterday: view.yesterday,
    ...('thisPeriod' in view ? { thisPeriod: view.thisPeriod } : {}),
    ...('thisWeek' in view ? { thisWeek: view.thisWeek } : {}),
    streak: view.streak,
    ...(unanswered ? { note: unanswered } : {}),
    ...(noticed ? { noticed } : {}),
  };
}

/**
 * A note an entry of note habit `h` may record (step 6): one of his,
 * not in Trash, made from the habit's own template (use_template).
 */
async function checkEntryNote(ctx: ToolsContext, h: Habit, noteId: string): Promise<void> {
  if (h.answer !== 'note')
    throw new ToolError(`${h.name} does not open a note; noteId goes only with a note habit`);
  const doc = await ctx.readNote(noteId);
  if (!doc.exists || inTrash(doc.known())) throw new ToolError(`no note ${noteId}`);
  if (doc.get('fromTemplate') !== h.template)
    throw new ToolError(
      `note ${noteId} was not made from ${h.name}'s template (${h.template}); ` +
        'make the entry with use_template from it',
    );
}

/** Today's habits for get_context (#324): those due, each due, done or skipped. */
export async function todaysHabits(ctx: ToolsContext) {
  const config = await habitsSettings(ctx);
  const live = (await allHabits(ctx)).filter((h) => !h.habit.archived);
  const placed = await placeHabits(ctx, live, config, false);
  return placed
    .filter((h) => h.due)
    .sort(
      (a, b) =>
        (a.time ?? '99:99').localeCompare(b.time ?? '99:99') || a.name.localeCompare(b.name),
    )
    .map((h) => {
      // A weekly or monthly habit stands as its period does; one of
      // several days a week, done today with its week still open, as
      // today does (2026-11-23).
      const period = 'thisPeriod' in h ? h.thisPeriod : 'none';
      const settled = period !== 'none' ? period : h.today.state;
      return {
        id: h.id,
        name: h.name,
        ...(h.time !== undefined ? { time: h.time } : {}),
        // Its own weekday (2026-11-25): listed only on that day.
        ...(h.weekday !== undefined ? { weekday: h.weekday } : {}),
        state: settled === 'none' ? ('due' as const) : settled,
        ...(h.thisWeek && h.thisWeek.target > 1 ? { thisWeek: h.thisWeek } : {}),
      };
    });
}
