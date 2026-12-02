/**
 * The habits service's types and pure helpers (#349 pass 4,
 * 2026-12-02): a habit and its day as the app shows them, the held
 * answers' and refusals' shapes, and how a stored habit or month log is
 * read. Moved verbatim out of `habits.service.ts`, which re-exports what
 * it exported. Pure: no injection, no state, no storage.
 */
import {
  HABIT_CHOICE_MAX,
  HABIT_DAY_KEYS,
  HABIT_ID,
  HABIT_TIMES_MAX,
  HABIT_TIMES_MIN,
  Habit,
  HabitEntry,
  type HabitAnswer,
  type HabitAnswerKind,
  type HabitDayState,
  type HabitSchedule,
  type HabitStreak,
  WEEKDAYS,
  type Weekday,
  habitAnswerLine,
  habitChoicesProblem,
  habitWeekday,
  millisOf,
  weekdayOf,
} from '@mossgoblin/schema';
import type { Data } from '../data/db';
import type { ShownAnswer } from './habit-lines';

/** A habit as the app shows it; times in milliseconds. */
export interface HabitRecord {
  id: string;
  name: string;
  schedule: HabitSchedule;
  /** A weekly habit's days a week, 2 to 7 (2026-11-23); none: once. */
  times?: number;
  /** A weekly habit's own day of the week (2026-11-25); none: any day. */
  weekday?: Weekday;
  /** "HH:MM", local; none: any time. */
  time?: string;
  /** One push at its time on a day not yet logged (step 4 of #324). */
  nudge: boolean;
  answer: HabitAnswer;
  /** A choice habit's list, in order (step 6 of #324). */
  choices?: string[];
  /** A note habit's template, by its note id (step 6 of #324). */
  template?: string;
  archived: boolean;
  createdAt?: number;
}

/**
 * A day's answer as shown (step 6 of #324, 2026-11-22): its text,
 * opened (`held` while it waits on this device for the note key, not
 * yet written); `sealed`, stored sealed and not opened here (no key, or
 * it does not open), left untouched; or the note an entry opened.
 */
export type HabitShownAnswer = ShownAnswer;

/**
 * An answer held on this device for the note key: the tick was written
 * at once without it, at `at`; the answer is written sealed into that
 * same entry once the key is here, and let go if the entry changed.
 */
export interface HeldAnswer {
  /**
   * Whose it is: required since the review of #332 (2026-11-22). One
   * given before the gardener was known waits in memory with its tick
   * (`unowned`) and takes his uid when he is; one stored without a uid
   * (from before) is dropped on load, as whose it was cannot be known.
   */
  uid: string;
  habit: string;
  day: string;
  kind: HabitAnswerKind;
  text: string;
  at: number;
}

/** A line of text being typed, kept on this device; whose, as a held answer's. */
export interface Draft {
  uid: string;
  text: string;
}

/**
 * A held answer let go because its day changed elsewhere (review of
 * #332, 2026-11-22), said where the answer had been shown until the
 * gardener dismisses it.
 */
export interface HabitLostAnswer {
  /** `{habit}_{day}`. */
  key: string;
  habit: string;
  day: string;
  name: string;
  /** "Your answer for Floss today was not kept: the day was changed elsewhere." */
  message: string;
}

/** What a tick answers with: a choice or a line of text, or the note it opened. */
export type HabitAnswerGiven = { text: string } | { noteId: string };

/** One stored check-in, as read: its state, and the rest kept as it came. */
export type RawEntry = Record<string, unknown> & { state: 'done' | 'skipped' };

/** A habit placed on a day: how it stands, its strip, and what can be logged. */
export interface PlacedHabit extends HabitRecord {
  /** Due on the day (`habitDue`). */
  due: boolean;
  /**
   * How the period holding the day stands: done (for a habit of several
   * days a week, its target met), skipped, or not yet.
   */
  state: 'done' | 'skipped' | 'none';
  /** The period's done days and its target (2026-11-23): "1 of 3 this week". */
  count: { done: number; target: number };
  /**
   * Due today and logged today or settled: Right Now's line, not its
   * list. A habit of several days a week done today is so, its week
   * still open (2026-11-23).
   */
  settledToday: boolean;
  /** The day that settled that period (`habitSettledOn`), if it is. */
  settledOn?: string;
  /**
   * A weekly habit with its own weekday (2026-11-25): the next day it is
   * due, today included (`habitNextDueDay`); none for any other habit.
   */
  nextDue?: string;
  /** The day's own entry, if any. */
  today?: 'done' | 'skipped';
  /** Yesterday's own entry, if any. */
  yesterday?: 'done' | 'skipped';
  /**
   * Yesterday can still be logged and is a period of its own (a daily
   * habit, or the first day of a week or month): the habit was there
   * then. Logged or not; `yesterdayOpen` says whether it is empty.
   */
  yesterdayLoggable: boolean;
  /**
   * Loggable, and nothing in yesterday's period yet; for a habit of
   * several days a week (2026-11-23), nothing on yesterday itself and its
   * week neither met nor skipped.
   */
  yesterdayOpen: boolean;
  /**
   * The seven days ending today, each with its answer, if any; and, on a
   * done day whose run was exactly a milestone (Noticed, step 8 of #324,
   * 2026-12-02), that run, for the strip's leaf.
   */
  strip: { day: string; state: HabitDayState; answer?: HabitShownAnswer; milestone?: number }[];
  /** Today's answer, if any (step 6 of #324). */
  todayAnswer?: HabitShownAnswer;
  /** Yesterday's answer, if any. */
  yesterdayAnswer?: HabitShownAnswer;
  /** The streak, once the months it needs are read; undefined until then. */
  streak?: HabitStreak;
  /**
   * While the streak is 0, the run that ended last, when it is wholly in
   * the logs read (step 8 of #324): its length and the day it ended.
   */
  lastRun?: { count: number; end: string };
}

/** Noticed's line as a screen shows it (step 8 of #324, 2026-12-02). */
export interface HabitNoticeShown {
  habit: string;
  /** The day the tick was for. */
  day: string;
  name: string;
  /** "Metamucil: seven days running." */
  line: string;
}

/**
 * What Noticed said on this device for one gardener (HABIT_NOTICES_KEY):
 * the day the record is for; the moments said that day, by key; the last
 * line shown per habit, by line id, kept across days so a habit never
 * gets the same line twice in a row here; and the line shown that day,
 * if one was, standing until put away (`away`). Undo takes it back and
 * restores `prevLast`.
 */
export interface NoticeRecord {
  day: string;
  said: string[];
  last: Record<string, string>;
  shown?: {
    habit: string;
    day: string;
    on: string;
    key: string;
    line: string;
    prevLast?: string;
    away?: boolean;
  };
}

/** What was just logged, offered back as Undo. */
export interface HabitUndoable {
  habit: string;
  day: string;
  message: string;
  /** The entry before, as it was stored; none: there was none. */
  before?: RawEntry;
  /** Its answer, if it was held on this device for the key then. */
  heldBefore?: HeldAnswer;
  /**
   * A tick that made the day done (Noticed, step 8 of #324): its Undo
   * takes back the line it made. Not on a clear's or a skip's Undo.
   */
  ticked?: true;
}

/**
 * A write the server refused (review of #327, 2026-11-21), shown until
 * the same thing is next saved or the gardener dismisses it: one day of
 * a habit's log, or the habit itself.
 */
export interface HabitRefusal {
  /** What was written: `log:<habit>:<day>` or `habit:<habit>`. */
  key: string;
  habit: string;
  /** The day, for a log write. */
  day?: string;
  /** The habit's name when it was written. */
  name: string;
  /** "Floss could not be saved for today." */
  message: string;
}

/** What a write is about, for saying so if it is refused. */
export interface About {
  key: string;
  habit: string;
  day?: string;
  name: string;
  kind: 'log' | 'add' | 'change';
}

/**
 * Whether a month log holds nothing for its day `key`, as read on the
 * server: `markDoneIfEmpty`'s test, so a day logged elsewhere is left as
 * it is.
 */
export function dayEmpty(key: string): (log: Data | undefined) => boolean {
  return (log) => {
    const days = log?.['days'];
    return !(days && typeof days === 'object' && key in days);
  };
}

/** A new habit from the add form: a name, how often, and a time of day if any. */
export interface NewHabit {
  name: string;
  /** Daily unless given (step 5 of #324). */
  schedule?: HabitSchedule;
  /** A weekly habit's days a week (2026-11-23): 2 to 7 stored, else none. */
  times?: number;
  /** A weekly habit's own day of the week (2026-11-25), never with `times`. */
  weekday?: Weekday;
  /** "HH:MM", local. */
  time?: string;
  /** Done unless given (step 6 of #324), with its choices or its template. */
  answer?: HabitAnswer;
  choices?: string[];
  template?: string;
  /**
   * For a habit the app makes itself (step 7 of #324, 2026-11-22: a
   * feelings journal's): its id, when derived, else generated; its
   * nudge, on only with a time; and its zone, else the device's.
   */
  id?: string;
  nudge?: boolean;
  tz?: string;
}

/**
 * What a habit is answered with, as the forms give it (step 6 of #324):
 * the fields to write, the others removed; undefined when it is not
 * one a habit can hold (a list with a problem, a note with no
 * template). Choices are cleaned to one line each.
 */
export function answerFields(
  answer: HabitAnswer,
  choices: readonly string[] | undefined,
  template: string | undefined,
): { answer: HabitAnswer; choices?: string[]; template?: string } | undefined {
  if (answer === 'choice') {
    const list = (choices ?? []).map((c) => habitAnswerLine(c, HABIT_CHOICE_MAX));
    return habitChoicesProblem(list) ? undefined : { answer, choices: list };
  }
  if (answer === 'note') return template ? { answer, template } : undefined;
  if (answer === 'done' || answer === 'text') return { answer };
  return undefined;
}

/**
 * A weekly habit's target as stored (2026-11-23): a whole 2 to 7, only
 * on a weekly habit; 1, or anything else, is once a week and stores
 * none.
 */
export function storedTimes(
  schedule: HabitSchedule,
  times: number | undefined,
): number | undefined {
  return schedule === 'weekly' &&
    times !== undefined &&
    Number.isInteger(times) &&
    times >= HABIT_TIMES_MIN &&
    times <= HABIT_TIMES_MAX
    ? times
    : undefined;
}

/**
 * A weekly habit's own day as stored (2026-11-25): one of the seven, only
 * on a weekly habit of once a week (a target of several days has no set
 * day); else none.
 */
export function storedWeekday(
  schedule: HabitSchedule,
  times: number | undefined,
  weekday: string | undefined,
): Weekday | undefined {
  return schedule === 'weekly' &&
    storedTimes(schedule, times) === undefined &&
    (WEEKDAYS as readonly string[]).includes(weekday ?? '')
    ? (weekday as Weekday)
    : undefined;
}

/**
 * Whether `day` is one the habit can be logged on by its day of the week
 * (2026-11-25): any day, but for a weekly habit with its own weekday
 * only that one, as `habitDayLoggable` holds it.
 */
export function onItsDay(habit: HabitRecord, day: string): boolean {
  const weekday = habitWeekday(habit);
  return weekday === undefined || weekdayOf(day) === weekday;
}

/**
 * A stored habit as the app shows it, or undefined when it does not
 * parse against the schema (or its id is not a habit's): such a
 * document is passed over, never fatal to the list.
 */
export function toRecord(id: string, data: Record<string, unknown>): HabitRecord | undefined {
  if (!HABIT_ID.test(id)) return undefined;
  const parsed = Habit.safeParse(data);
  if (!parsed.success) return undefined;
  const h = parsed.data;
  return {
    id,
    name: h.name,
    schedule: h.schedule,
    ...(h.times !== undefined ? { times: h.times } : {}),
    ...(h.weekday !== undefined ? { weekday: h.weekday } : {}),
    ...(h.time !== undefined ? { time: h.time } : {}),
    nudge: h.nudge,
    answer: h.answer,
    ...(h.choices !== undefined ? { choices: h.choices } : {}),
    ...(h.template !== undefined ? { template: h.template } : {}),
    archived: h.archived,
    createdAt: millisOf(data['createdAt']),
  };
}

/**
 * The entries of a stored log, by day key, read entry by entry: each
 * day of the month that parses as a `HabitEntry` is kept, as stored
 * (so Undo can put it back); a day the month lacks, or an entry that
 * does not parse, is dropped, never the month with it.
 */
export function readDays(
  data: Record<string, unknown> | undefined,
  month: string,
): Record<string, RawEntry> {
  const days = data?.['days'];
  const out: Record<string, RawEntry> = {};
  if (!days || typeof days !== 'object') return out;
  const [y, m] = month.split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  for (const [key, entry] of Object.entries(days as Record<string, unknown>)) {
    if (!HABIT_DAY_KEYS.includes(key) || Number(key) > last) continue;
    if (HabitEntry.safeParse(entry).success) out[key] = entry as RawEntry;
  }
  return out;
}

/** A write, and what it is about; held while the gardener is not yet known. */
export interface Waiting {
  path: (uid: string) => string;
  data: Record<string, unknown>;
  merge: boolean;
  about: About;
}
