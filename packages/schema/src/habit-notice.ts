// Noticed (step 8 of #324, with #157; Eric, 2026-12-02: "not sure, use
// your imagination and surprise me"; DESIGN.md, Habits, Noticed): when a
// tick lands on something true and round in the habit's own terms (its
// first done day ever, a seventh day running, a third Wednesday, a sixth
// month, a week done every day where three would have done, a new run
// after a long one ended), one dry line in the app's own voice, chosen
// from a fixed table so every device picks the same words. Pure: given
// a habit, its check-ins' states and a day. Never an answer or a note
// id: the entries are typed as their state alone, so none can be handed
// over.
import { type Weekday, addDays } from './mealplan';
import type { HabitEntry } from './model';
import {
  type HabitStates,
  type HabitStreak,
  type HabitTarget,
  habitMonth,
  habitPeriod,
  habitPeriodCount,
  habitPeriodState,
  habitSettledOn,
  habitStreak,
  habitTimes,
  habitWeekday,
} from './habits';

/** What made the line: the kind of moment a tick landed on. */
export type NoticeMoment = 'first' | 'milestone' | 'past' | 'overflow' | 'fresh';

export interface HabitNotice {
  moment: NoticeMoment;
  /** The run after the tick, in the habit's periods (overflow: 7; first: 1). */
  count: number;
  /** "days", "weeks", "months", or for a habit with its own weekday "Wednesdays". */
  unit: string;
  /** The ended run, for 'fresh': its length and the day that settled its last period. */
  last?: { count: number; end: string };
  /** `{habitId}|{moment}|{count}|{periodStart}`: said once per device. */
  key: string;
  /** The line's id in NOTICE_LINES, "daily-7-c". */
  lineId: string;
  /** The line, filled in. */
  line: string;
}

/** What a caller is told when the logs read do not reach far enough to say. */
export interface NoticeNeedsMore {
  needMore: true;
}

type States = HabitStates;
type Options = { weekStart?: Weekday; loadedFrom?: string };

/** The plural of each day of the week, for a habit with its own weekday. */
const WEEKDAY_PLURAL: Record<Weekday, [string, string]> = {
  Mon: ['Monday', 'Mondays'],
  Tue: ['Tuesday', 'Tuesdays'],
  Wed: ['Wednesday', 'Wednesdays'],
  Thu: ['Thursday', 'Thursdays'],
  Fri: ['Friday', 'Fridays'],
  Sat: ['Saturday', 'Saturdays'],
  Sun: ['Sunday', 'Sundays'],
};

/**
 * What a habit's run is counted in, one or many: days, weeks, months,
 * or for a weekly habit with its own weekday that day ("Wednesdays").
 */
export function habitRunUnit(habit: HabitTarget, count: number): string {
  const weekday = habitWeekday(habit);
  const [one, many] =
    weekday !== undefined
      ? WEEKDAY_PLURAL[weekday]
      : habit.schedule === 'daily'
        ? ['day', 'days']
        : habit.schedule === 'weekly'
          ? ['week', 'weeks']
          : ['month', 'months'];
  return count === 1 ? one : many;
}

/**
 * Whether a run of `n` is a milestone for `habit` (Eric's to overrule):
 * daily 7, 30, 100, 365, then each 100 and each 365; weekly (once, N a
 * week, or on its own weekday) 3, 10, 26, 52, then each 52; monthly 3, 6,
 * 12, then each 12.
 */
export function isHabitMilestone(habit: HabitTarget, n: number): boolean {
  if (!Number.isInteger(n) || n <= 0) return false;
  if (habit.schedule === 'daily') {
    return n === 7 || n === 30 || n === 100 || n % 100 === 0 || n % 365 === 0;
  }
  if (habit.schedule === 'weekly') return n === 3 || n === 10 || n === 26 || n % 52 === 0;
  return n === 3 || n === 6 || n % 12 === 0;
}

/** The milestones of a habit's schedule, ascending, up to `upTo` included. */
export function habitMilestones(habit: HabitTarget, upTo: number): number[] {
  const out: number[] = [];
  for (let n = 1; n <= upTo; n++) if (isHabitMilestone(habit, n)) out.push(n);
  return out;
}

/** The first milestone: 7 days, 3 weeks or 3 months. */
function firstMilestone(habit: HabitTarget): number {
  return habit.schedule === 'daily' ? 7 : 3;
}

/** The strict run as of `today`: `habitStreak` with `spareYesterday: false`. */
export function habitRun(
  habit: HabitTarget,
  entries: States,
  today: string,
  options: Options = {},
): HabitStreak {
  return habitStreak(habit, entries, today, { ...options, spareYesterday: false });
}

/**
 * The run that ended most recently before the period holding `today`:
 * its length (strict, as `habitRun` counts) and the day that settled its
 * last period. `needMore` when that run reaches back past the logs read
 * (`loadedFrom`), so the month before should be read and the question
 * asked again; undefined when no done period is found before today's in
 * the logs read. That is never a guess: past what is read, nothing is
 * claimed. The caller asks while the current run is 0.
 */
export function habitLastRun(
  habit: HabitTarget,
  entries: States,
  today: string,
  options: Options = {},
): { count: number; end: string } | NoticeNeedsMore | undefined {
  const weekStart = options.weekStart ?? 'Mon';
  const earliest = [...entries.keys()].sort()[0];
  let period = habitPeriod(habit.schedule, today, weekStart);
  for (;;) {
    period = habitPeriod(habit.schedule, addDays(period.start, -1), weekStart);
    if (options.loadedFrom !== undefined && period.start < options.loadedFrom) return undefined;
    if (earliest === undefined || period.end < earliest) return undefined;
    if (habitPeriodState(habit, entries, period.start, weekStart) !== 'done') continue;
    const end = habitSettledOn(habit, entries, period.start, weekStart) ?? period.end;
    const run = habitRun(habit, entries, end, options);
    return run.complete ? { count: run.count, end } : { needMore: true };
  }
}

/**
 * The run on `day`, when `day` is the one that settled its period done
 * and that run is a milestone: the strip's leaf. Undefined otherwise, and
 * when the run reaches back past the logs read.
 */
export function habitMilestoneOn(
  habit: HabitTarget,
  entries: States,
  day: string,
  options: Options = {},
): number | undefined {
  const weekStart = options.weekStart ?? 'Mon';
  if (habitPeriodState(habit, entries, day, weekStart) !== 'done') return undefined;
  if (habitSettledOn(habit, entries, day, weekStart) !== day) return undefined;
  const run = habitRun(habit, entries, day, options);
  return run.complete && isHabitMilestone(habit, run.count) ? run.count : undefined;
}

/**
 * The lines, by set, in a fixed order, each with its id: the design's
 * words, word for word (DESIGN.md, Habits, Noticed). Slots: `{name}`,
 * `{count}` (digits), `{unit}`, `{weekday}` (plural), `{target}` (in
 * words), `{last}` and `{lastUnit}`.
 */
export const NOTICE_LINES: Record<string, readonly { id: string; text: string }[]> = lines({
  first: [
    '{name}: the first one is in.',
    '{name}: logged for the first time. Something has been planted.',
    '{name}: first of many, or at least first.',
  ],
  'daily-7': [
    '{name}: seven days running.',
    '{name}: a whole week, every day of it.',
    '{name}: seven in a row. The moss has noticed.',
  ],
  'daily-30': [
    '{name}: thirty days running. That is a month of it.',
    '{name}: thirty days. Something has taken root.',
  ],
  'daily-100': [
    '{name}: a hundred days running.',
    '{name}: one hundred days. Moss grows slower than this.',
  ],
  'daily-365': [
    '{name}: a year of days, every one of them.',
    '{name}: {count} days running. A ring for the tree.',
  ],
  'daily-years': ['{name}: {count} days running. A ring for the tree.'],
  'daily-hundreds': [
    '{name}: {count} days running. Still counting.',
    "{name}: {count} days. The goblin's notebook is getting thick.",
  ],
  'weekly-3': ['{name}: three weeks running.', '{name}: a third week in a row.'],
  'weekly-10': ['{name}: ten weeks running. Most of a season.'],
  'weekly-26': ['{name}: twenty-six weeks. Half a year of them.'],
  'weekly-52': ['{name}: fifty-two weeks running. The year has gone all the way round.'],
  'weekly-years': ['{name}: {count} weeks running, years of it.'],
  'weekday-3': [
    '{name}: three {weekday} running.',
    // "{weekdayOne}" (review of #379, 2026-12-02): the design's line
    // read "a third {weekday}", which fills as "a third Wednesdays".
    '{name}: a third {weekdayOne} in a row. The goblin has started expecting it.',
  ],
  'weekday-10': ['{name}: ten {weekday} running.'],
  'weekday-26': ['{name}: twenty-six {weekday}, half a year of them.'],
  'weekday-52': ["{name}: every one of the year's {weekday}."],
  'weekday-years': ['{name}: {count} {weekday} running.'],
  overflow: [
    '{name}: seven of seven this week, where {target} would have done.',
    '{name}: every day this week, which is more than was asked.',
  ],
  // A week made seven by yesterday, logged after it ended (review of
  // #379, 2026-12-02): the same lines, said of last week.
  'overflow-last': [
    '{name}: seven of seven last week, where {target} would have done.',
    '{name}: every day last week, which is more than was asked.',
  ],
  'monthly-3': ['{name}: three months running.'],
  'monthly-6': ['{name}: six months, one at a time.'],
  'monthly-12': ['{name}: twelve months running. A year, done the slow way.'],
  'monthly-years': ['{name}: {count} months running.'],
  past: ['{name}: {count} {unit} running.', '{name}: that makes {count} {unit} in a row.'],
  fresh: [
    '{name}: a new run starts here. The {last} {lastUnit} before it still count.',
    '{name}: back in the garden. The last run was {last} {lastUnit}, and it stays in the book.',
  ],
});

function lines(
  sets: Record<string, string[]>,
): Record<string, readonly { id: string; text: string }[]> {
  return Object.fromEntries(
    Object.entries(sets).map(([set, texts]) => [
      set,
      texts.map((text, i) => ({ id: `${set}-${'abc'[i]}`, text })),
    ]),
  );
}

/** The set of lines for a milestone `n` exactly. */
function milestoneSet(habit: HabitTarget, n: number): string {
  if (habit.schedule === 'daily') {
    if (n === 7 || n === 30 || n === 100 || n === 365) return `daily-${n}`;
    return n % 365 === 0 ? 'daily-years' : 'daily-hundreds';
  }
  const kind =
    habit.schedule === 'monthly'
      ? 'monthly'
      : habitWeekday(habit) !== undefined
        ? 'weekday'
        : 'weekly';
  const year = habit.schedule === 'monthly' ? 12 : 52;
  if (n > year) return `${kind}-years`;
  return `${kind}-${n}`;
}

/** FNV-1a, 32 bits, of a string's UTF-16 units. */
export function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

const NUMBER_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven'];

/**
 * The slots a line of `habit` is filled with: `{name}`, `{count}`
 * (digits), `{unit}` (one or many, by the count), `{weekday}` (plural)
 * and `{weekdayOne}` (singular) for a habit with its own weekday,
 * `{target}` in words, and for a fresh start `{last}` and `{lastUnit}`.
 */
export function noticeSlots(
  habit: HabitTarget,
  name: string,
  count: number,
  last?: { count: number },
): Record<string, string> {
  const weekday = habitWeekday(habit);
  const times = habitTimes(habit);
  return {
    name,
    count: String(count),
    unit: habitRunUnit(habit, count),
    weekday: weekday !== undefined ? WEEKDAY_PLURAL[weekday][1] : '',
    weekdayOne: weekday !== undefined ? WEEKDAY_PLURAL[weekday][0] : '',
    target: NUMBER_WORDS[times] ?? String(times),
    ...(last ? { last: String(last.count), lastUnit: habitRunUnit(habit, last.count) } : {}),
  };
}

/** A line's text with its slots filled; a slot not given is left as it is. */
export function fillNoticeLine(text: string, slots: Record<string, string>): string {
  return text.replace(/\{(\w+)\}/g, (whole, slot: string) => slots[slot] ?? whole);
}

/**
 * A line of `set` for `key`: `set[fnv1a(key) % set.length]`, the same on
 * every device and on the server; the next in the set when that one is
 * `avoid` (the last this device showed for the habit), so a habit never
 * gets the same line twice in a row here.
 */
export function noticeLine(
  set: string,
  key: string,
  slots: Record<string, string>,
  avoid?: string,
): { id: string; line: string } {
  const list = NOTICE_LINES[set];
  let i = fnv1a(key) % list.length;
  if (list[i].id === avoid && list.length > 1) i = (i + 1) % list.length;
  const line = fillNoticeLine(list[i].text, slots);
  return { id: list[i].id, line };
}

/**
 * What, if anything, a tick of `day` (today, or yesterday after the
 * fact) says: given the entries after the tick and the day's entry
 * before it. Undefined when the tick made no new done day, when nothing
 * holds, or when the history needed for "first" is not read (then
 * nothing is said: never a guess). `needMore` when a run that a line
 * would count reaches back past the logs read, so the caller reads the
 * month before and asks again.
 *
 * The moments, in order of rank, the first that holds being the one:
 * first (no other done day ever, the logs read reaching the month the
 * habit began; any done tick, so a habit of several days a week has one
 * too); a milestone crossed by a tick that settles its period done (the
 * strict run as it stood and the run the tick joined both under it,
 * the run after at or over it: exactly it is its own lines, past it the
 * plain lines); fresh (that tick starts a run of
 * 1 after a run of at least the first milestone ended); overflow (a
 * habit of N a week, N under 7, reaching 7 done days in its week).
 */
export function habitNotice(input: {
  habitId: string;
  name: string;
  habit: HabitTarget;
  after: States;
  day: string;
  before?: Pick<HabitEntry, 'state'>;
  today: string;
  weekStart?: Weekday;
  loadedFrom?: string;
  createdOn?: string;
  avoidLineId?: string;
}): HabitNotice | NoticeNeedsMore | undefined {
  const { habit, after, day, today, loadedFrom } = input;
  const weekStart = input.weekStart ?? 'Mon';
  if (after.get(day)?.state !== 'done' || input.before?.state === 'done') return undefined;
  const beforeMap = new Map(after);
  if (input.before) beforeMap.set(day, input.before);
  else beforeMap.delete(day);
  const periodStart = habitPeriod(habit.schedule, day, weekStart).start;
  const say = (
    moment: NoticeMoment,
    count: number,
    set: string,
    last?: { count: number; end: string },
  ): HabitNotice => {
    const key = `${input.habitId}|${moment}|${count}|${periodStart}`;
    const slots = noticeSlots(habit, input.name, count, last);
    const { id, line } = noticeLine(set, key, slots, input.avoidLineId);
    return {
      moment,
      count,
      unit: habitRunUnit(habit, count),
      ...(last ? { last } : {}),
      key,
      lineId: id,
      line,
    };
  };

  const others = [...after].some(([d, e]) => d !== day && e.state === 'done');
  const historyRead =
    loadedFrom === undefined ||
    (input.createdOn !== undefined && loadedFrom <= `${habitMonth(input.createdOn)}-01`);
  if (!others) return historyRead ? say('first', 1, 'first') : undefined;

  const settled =
    habitPeriodState(habit, after, day, weekStart) === 'done' &&
    habitPeriodState(habit, beforeMap, day, weekStart) !== 'done';
  if (settled) {
    const options = { weekStart, loadedFrom };
    const runAfter = habitRun(habit, after, today, options);
    const runBefore = habitRun(habit, beforeMap, today, options);
    if (!runAfter.complete || !runBefore.complete) return { needMore: true };
    // What the tick joined (review of #379, 2026-12-02): the run that
    // ended just before its period, when that period was logged. A
    // yesterday filled in after a long run is no moment: that run's
    // milestones were said on their own days. Strictly as of today an
    // empty yesterday ends the run, so `runBefore` alone would be 0.
    const prev = habitPeriod(habit.schedule, addDays(periodStart, -1), weekStart);
    let joined = 0;
    if (habitPeriodState(habit, beforeMap, prev.start, weekStart) !== 'none') {
      const ended = habitRun(habit, beforeMap, prev.end, options);
      if (!ended.complete) return { needMore: true };
      joined = ended.count;
    }
    const baseline = Math.max(runBefore.count, joined);
    for (let n = runAfter.count; n > baseline; n--) {
      if (!isHabitMilestone(habit, n)) continue;
      return n === runAfter.count
        ? say('milestone', n, milestoneSet(habit, n))
        : say('past', runAfter.count, 'past');
    }
    if (runAfter.count === 1) {
      const last = habitLastRun(habit, after, periodStart, options);
      if (last && 'needMore' in last) return last;
      if (last && last.count >= firstMilestone(habit)) return say('fresh', 1, 'fresh', last);
    }
  }

  const target = habitTimes(habit);
  if (target > 1 && target < 7) {
    const now = habitPeriodCount(habit, after, day, weekStart).done;
    const was = habitPeriodCount(habit, beforeMap, day, weekStart).done;
    if (was < 7 && now >= 7) {
      const thisWeek = habitPeriod(habit.schedule, today, weekStart).start === periodStart;
      return say('overflow', 7, thisWeek ? 'overflow' : 'overflow-last');
    }
  }
  return undefined;
}
