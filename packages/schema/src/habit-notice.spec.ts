import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  NOTICE_LINES,
  fnv1a,
  habitLastRun,
  habitMilestoneOn,
  habitMilestones,
  habitNotice,
  habitRun,
  habitRunUnit,
  isHabitMilestone,
  noticeLine,
} from './habit-notice';
import { type HabitTarget, habitStreak, habitStrip } from './habits';
import { addDays } from './mealplan';
import type { HabitEntry } from './model';

// Noticed (step 8 of #324, 2026-12-02). 2026-12-02 is a Wednesday.
const TODAY = '2026-12-02';
const YESTERDAY = '2026-12-01';
const daily: HabitTarget = { schedule: 'daily' };
const weekly: HabitTarget = { schedule: 'weekly' };
const thrice: HabitTarget = { schedule: 'weekly', times: 3 };
const wednesdays: HabitTarget = { schedule: 'weekly', weekday: 'Wed' };
const monthly: HabitTarget = { schedule: 'monthly' };

type State = 'done' | 'skipped';

/** Check-ins by day, from `{ '2026-11-20': 'done', ... }`. */
function log(days: Record<string, State>): Map<string, { state: State }> {
  return new Map(Object.entries(days).map(([d, state]) => [d, { state }]));
}

/** `n` done days ending at `end`, `end` included. */
function run(end: string, n: number): Record<string, State> {
  const out: Record<string, State> = {};
  for (let i = 0; i < n; i++) out[addDays(end, -i)] = 'done';
  return out;
}

/** A tick of `day` done over `days`, nothing there before unless given. */
function tick(
  habit: HabitTarget,
  days: Record<string, State>,
  day = TODAY,
  extra: Partial<Parameters<typeof habitNotice>[0]> = {},
) {
  const before = days[day];
  return habitNotice({
    habitId: 'floss',
    name: 'Floss',
    habit,
    after: log({ ...days, [day]: 'done' }),
    day,
    ...(before ? { before: { state: before } } : {}),
    today: TODAY,
    ...extra,
  });
}

describe('milestones (step 8 of #324)', () => {
  it('names a schedule’s round numbers', () => {
    expect(habitMilestones(daily, 800)).toEqual([
      7, 30, 100, 200, 300, 365, 400, 500, 600, 700, 730, 800,
    ]);
    expect(habitMilestones(weekly, 110)).toEqual([3, 10, 26, 52, 104]);
    expect(habitMilestones(wednesdays, 60)).toEqual([3, 10, 26, 52]);
    expect(habitMilestones(monthly, 40)).toEqual([3, 6, 12, 24, 36]);
    expect(isHabitMilestone(daily, 8)).toBe(false);
    expect(isHabitMilestone(daily, 0)).toBe(false);
  });

  it('counts in the habit’s own unit', () => {
    expect(habitRunUnit(daily, 1)).toBe('day');
    expect(habitRunUnit(daily, 7)).toBe('days');
    expect(habitRunUnit(thrice, 3)).toBe('weeks');
    expect(habitRunUnit(wednesdays, 4)).toBe('Wednesdays');
    expect(habitRunUnit(wednesdays, 1)).toBe('Wednesday');
    expect(habitRunUnit(monthly, 6)).toBe('months');
  });
});

describe('habitNotice, daily (step 8 of #324)', () => {
  it('says seven days running when a tick makes the seventh, its line pinned', () => {
    const n = tick(daily, run(YESTERDAY, 6));
    expect(n).toEqual({
      moment: 'milestone',
      count: 7,
      unit: 'days',
      key: 'floss|milestone|7|2026-12-02',
      lineId: 'daily-7-c',
      line: 'Floss: seven in a row. The moss has noticed.',
    });
  });

  it('says nothing for a sixth or an eighth day', () => {
    expect(tick(daily, run(YESTERDAY, 5))).toBeUndefined();
    expect(tick(daily, run(YESTERDAY, 7))).toBeUndefined();
  });

  it('never counts an empty yesterday, though the streak line spares it', () => {
    // Six done days ending the day before yesterday; yesterday empty.
    const days = run(addDays(TODAY, -2), 6);
    expect(habitStreak(daily, log({ ...days, [TODAY]: 'done' }), TODAY).count).toBe(7);
    expect(habitRun(daily, log({ ...days, [TODAY]: 'done' }), TODAY).count).toBe(1);
    expect(tick(daily, days)).toBeUndefined();
  });

  it('says a filled-in yesterday that joins two runs: past a milestone, or exactly on it', () => {
    // 4 done to the day before yesterday, today done: yesterday joins them.
    const past = { ...run(addDays(TODAY, -2), 4), [TODAY]: 'done' as const };
    // 4 + 1 + 1 = 6: nothing.
    expect(tick(daily, past, YESTERDAY)).toBeUndefined();
    // 6 + 1 + 1 = 8, crossing 7: the plain lines.
    const over = { ...run(addDays(TODAY, -2), 6), [TODAY]: 'done' as const };
    expect(tick(daily, over, YESTERDAY)).toMatchObject({
      moment: 'past',
      count: 8,
      line: 'Floss: 8 days running.',
    });
    // 5 + 1 + 1 = 7: the milestone's own lines.
    const exactly = { ...run(addDays(TODAY, -2), 5), [TODAY]: 'done' as const };
    expect(tick(daily, exactly, YESTERDAY)).toMatchObject({ moment: 'milestone', count: 7 });
  });

  it('passes a skip over within the run, neither counted nor breaking it', () => {
    const days = { ...run(YESTERDAY, 7), [addDays(TODAY, -3)]: 'skipped' as const };
    // Six done and one skipped before today: the run is 7 with today.
    expect(tick(daily, days)).toMatchObject({ moment: 'milestone', count: 7 });
  });

  it('says nothing for a skip, or for a day that was done already', () => {
    const days = run(YESTERDAY, 6);
    const skip = habitNotice({
      habitId: 'floss',
      name: 'Floss',
      habit: daily,
      after: log({ ...days, [TODAY]: 'skipped' }),
      day: TODAY,
      today: TODAY,
    });
    expect(skip).toBeUndefined();
    expect(tick(daily, { ...days, [TODAY]: 'done' })).toBeUndefined();
  });

  it('asks for more when the run reaches past the logs read, never a guess', () => {
    expect(tick(daily, run(YESTERDAY, 40), TODAY, { loadedFrom: '2026-11-01' })).toEqual({
      needMore: true,
    });
    // Read back far enough, it is said.
    expect(tick(daily, run(YESTERDAY, 29), TODAY, { loadedFrom: '2026-10-01' })).toMatchObject({
      moment: 'milestone',
      count: 30,
    });
  });

  it('says a first done day once the history to the habit’s start is read', () => {
    expect(tick(daily, {})).toMatchObject({
      moment: 'first',
      count: 1,
      key: 'floss|first|1|2026-12-02',
      line: 'Floss: logged for the first time. Something has been planted.',
    });
    // A skip before is no done day.
    expect(tick(daily, { [YESTERDAY]: 'skipped' })).toMatchObject({ moment: 'first' });
    // The logs read begin after the habit did: not known, so not said.
    expect(
      tick(daily, {}, TODAY, { loadedFrom: '2026-11-01', createdOn: '2026-09-14' }),
    ).toBeUndefined();
    // They reach its month: said.
    expect(
      tick(daily, {}, TODAY, { loadedFrom: '2026-09-01', createdOn: '2026-09-14' }),
    ).toMatchObject({ moment: 'first' });
  });

  it('says a fresh start after a long run ended, naming it as kept', () => {
    const days = run(addDays(TODAY, -7), 11);
    const n = habitNotice({
      habitId: 'meds',
      name: 'Evening meds',
      habit: daily,
      after: log({ ...days, [TODAY]: 'done' }),
      day: TODAY,
      today: TODAY,
    });
    expect(n).toEqual({
      moment: 'fresh',
      count: 1,
      unit: 'day',
      last: { count: 11, end: addDays(TODAY, -7) },
      key: 'meds|fresh|1|2026-12-02',
      lineId: 'fresh-a',
      line: 'Evening meds: a new run starts here. The 11 days before it still count.',
    });
    // After a run of 5: nothing.
    expect(tick(daily, run(addDays(TODAY, -7), 5))).toBeUndefined();
    // The ended run reaching past the logs read: more, then said.
    expect(tick(daily, days, TODAY, { loadedFrom: '2026-11-20' })).toEqual({ needMore: true });
  });
});

describe('habitNotice, other schedules (step 8 of #324)', () => {
  it('weekly once: the third week’s settling tick, and no second in a settled week', () => {
    // Weeks start Monday: 16 and 23 Nov done, this week (30 Nov) ticked today.
    const days = { '2026-11-17': 'done', '2026-11-25': 'done' } as const;
    expect(tick(weekly, days)).toMatchObject({
      moment: 'milestone',
      count: 3,
      unit: 'weeks',
      line: 'Floss: three weeks running.',
    });
    expect(tick(weekly, { ...days, '2026-11-30': 'done' })).toBeUndefined();
  });

  it('N a week: the tick that meets a third week, and the seventh day as overflow', () => {
    const weeks = {
      '2026-11-16': 'done',
      '2026-11-17': 'done',
      '2026-11-18': 'done',
      '2026-11-23': 'done',
      '2026-11-24': 'done',
      '2026-11-25': 'done',
    } as const;
    const met = tick(thrice, { ...weeks, '2026-11-30': 'done', [YESTERDAY]: 'done' });
    expect(met).toMatchObject({ moment: 'milestone', count: 3, unit: 'weeks' });
    // A week of 30 Nov to 6 Dec, seen from its Sunday.
    const sunday = '2026-12-06';
    const six = run('2026-12-05', 6);
    const overflow = habitNotice({
      habitId: 'write',
      name: 'Write',
      habit: thrice,
      after: log({ ...six, [sunday]: 'done' }),
      day: sunday,
      today: sunday,
    });
    expect(overflow).toMatchObject({
      moment: 'overflow',
      count: 7,
      lineId: 'overflow-a',
      line: 'Write: seven of seven this week, where three would have done.',
    });
    // Seven a week: no overflow (the target is met, not passed).
    const all = habitNotice({
      habitId: 'write',
      name: 'Write',
      habit: { schedule: 'weekly', times: 7 },
      after: log({ ...six, [sunday]: 'done' }),
      day: sunday,
      today: sunday,
    });
    expect(all).toBeUndefined();
  });

  it('on its own weekday: Wednesdays, one logged on Thursday counting', () => {
    const wed = habitNotice({
      habitId: 'garbage',
      name: 'Take out the garbage',
      habit: wednesdays,
      after: log({ '2026-11-18': 'done', '2026-11-25': 'done', [TODAY]: 'done' }),
      day: TODAY,
      today: TODAY,
    });
    expect(wed).toMatchObject({
      moment: 'milestone',
      count: 3,
      unit: 'Wednesdays',
      lineId: 'weekday-3-a',
      line: 'Take out the garbage: three Wednesdays running.',
    });
    // Yesterday's Wednesday, logged on Thursday.
    const thursday = '2026-12-03';
    const late = habitNotice({
      habitId: 'garbage',
      name: 'Take out the garbage',
      habit: wednesdays,
      after: log({ '2026-11-18': 'done', '2026-11-25': 'done', [TODAY]: 'done' }),
      day: TODAY,
      today: thursday,
    });
    expect(late).toMatchObject({ moment: 'milestone', count: 3 });
  });

  it('monthly: 3, 6, 12 and 24', () => {
    const months = (n: number) =>
      Object.fromEntries(
        Array.from({ length: n }, (_, i) => {
          const d = new Date(Date.UTC(2026, 10 - i, 5));
          return [d.toISOString().slice(0, 10), 'done' as const];
        }),
      );
    for (const n of [3, 6, 12, 24]) {
      const n1 = n - 1;
      expect(tick(monthly, months(n1))).toMatchObject({ moment: 'milestone', count: n });
    }
    expect(tick(monthly, months(5))).toMatchObject({ line: 'Floss: six months, one at a time.' });
    expect(tick(monthly, months(23))).toMatchObject({ line: 'Floss: 24 months running.' });
    expect(tick(monthly, months(4))).toBeUndefined();
  });

  it('reads a habit made weekly mid-run in weeks, under a key of its own', () => {
    // The same logs: as days, today starts a run after one of two; as
    // weeks (from Monday), this week is the third running.
    const days = { '2026-11-17': 'done', '2026-11-24': 'done', '2026-11-25': 'done' } as const;
    expect(tick(daily, days)).toBeUndefined();
    expect(tick(weekly, days)).toMatchObject({
      moment: 'milestone',
      count: 3,
      key: 'floss|milestone|3|2026-11-30',
    });
    expect(tick(daily, run(YESTERDAY, 6))).toMatchObject({ key: 'floss|milestone|7|2026-12-02' });
  });
});

describe('the lines (step 8 of #324)', () => {
  it('hashes with FNV-1a, 32 bits', () => {
    expect(fnv1a('')).toBe(0x811c9dc5);
    expect(fnv1a('a')).toBe(0xe40c292c);
    expect(fnv1a('foobar')).toBe(0xbf9cf968);
  });

  it('picks the same line for the same input, and the next when told to avoid it', () => {
    const a = noticeLine('daily-7', 'floss|milestone|7|2026-12-02', { name: 'Floss' });
    expect(noticeLine('daily-7', 'floss|milestone|7|2026-12-02', { name: 'Floss' })).toEqual(a);
    expect(a.id).toBe('daily-7-c');
    const b = noticeLine('daily-7', 'floss|milestone|7|2026-12-02', { name: 'Floss' }, a.id);
    expect(b).toEqual({ id: 'daily-7-a', line: 'Floss: seven days running.' });
    // A set of one has nothing else to take.
    expect(noticeLine('weekly-10', 'k', { name: 'Pots' }, 'weekly-10-a').id).toBe('weekly-10-a');
    expect(tick(daily, run(YESTERDAY, 6), TODAY, { avoidLineId: 'daily-7-c' })).toMatchObject({
      lineId: 'daily-7-a',
    });
  });

  it('fills every slot of every line, for each of the design’s names', () => {
    const names = ['Metamucil', 'Write', 'Take out the garbage', 'Evening meds', 'Clean the pots'];
    const ids = new Set<string>();
    for (const [set, list] of Object.entries(NOTICE_LINES)) {
      list.forEach((l, i) => {
        ids.add(l.id);
        for (const name of names) {
          const filled = l.text.replace(
            /\{(\w+)\}/g,
            (_, s: string) =>
              ({
                name,
                count: '7',
                unit: 'days',
                weekday: 'Wednesdays',
                target: 'three',
                last: '11',
                lastUnit: 'days',
              })[s] ?? `{${s}}`,
          );
          expect(filled, `${set} ${i}`).not.toContain('{');
        }
      });
    }
    expect(ids.size).toBe(Object.values(NOTICE_LINES).flat().length);
  });

  it('has no exclamation mark or em-dash, and starts every line with the name', () => {
    for (const l of Object.values(NOTICE_LINES).flat()) {
      expect(l.text).not.toMatch(/[!—]/);
      expect(l.text.startsWith('{name}: ')).toBe(true);
    }
  });

  it('takes entries as their state alone, so no answer can be handed over', () => {
    type After = Parameters<typeof habitNotice>[0]['after'];
    expectTypeOf<After>().toEqualTypeOf<ReadonlyMap<string, Pick<HabitEntry, 'state'>>>();
  });
});

describe('habitLastRun and habitMilestoneOn (step 8 of #324)', () => {
  it('finds the run that ended last, and the day it ended', () => {
    const days = run('2026-11-27', 11);
    expect(habitLastRun(daily, log(days), TODAY)).toEqual({ count: 11, end: '2026-11-27' });
    expect(habitLastRun(daily, log({}), TODAY)).toBeUndefined();
    // Nothing done in the logs read: nothing claimed.
    expect(habitLastRun(daily, log(days), TODAY, { loadedFrom: '2026-11-28' })).toBeUndefined();
    // The run reaches past them: more.
    expect(habitLastRun(daily, log(days), TODAY, { loadedFrom: '2026-11-20' })).toEqual({
      needMore: true,
    });
    expect(
      habitLastRun(wednesdays, log({ '2026-11-04': 'done', '2026-11-11': 'done' }), TODAY),
    ).toEqual({ count: 2, end: '2026-11-11' });
  });

  it('leaves a leaf on exactly the strip’s milestone days', () => {
    const days = log({ ...run(TODAY, 7), [addDays(TODAY, -9)]: 'done' });
    const strip = habitStrip(daily, days, TODAY).map((d) => habitMilestoneOn(daily, days, d.day));
    expect(strip).toEqual([undefined, undefined, undefined, undefined, undefined, undefined, 7]);
    // A weekly habit's leaf is on the day that settled its third week.
    const weeks = log({
      '2026-11-17': 'done',
      '2026-11-25': 'done',
      [YESTERDAY]: 'done',
      [TODAY]: 'done',
    });
    expect(habitMilestoneOn(weekly, weeks, YESTERDAY)).toBe(3);
    expect(habitMilestoneOn(weekly, weeks, TODAY)).toBeUndefined();
  });
});

describe('habitStreak with spareYesterday false (step 8 of #324)', () => {
  it('matches the spared streak wherever yesterday is not empty', () => {
    // Generated logs: a fixed pseudo-random walk over the last 20 days.
    let seed = 7;
    const next = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31);
    for (let i = 0; i < 40; i++) {
      const days: Record<string, State> = {};
      for (let d = 0; d < 20; d++) {
        const r = next() % 4;
        if (r < 2) days[addDays(TODAY, -d)] = 'done';
        else if (r === 2) days[addDays(TODAY, -d)] = 'skipped';
      }
      days[YESTERDAY] ??= next() % 2 ? 'done' : 'skipped';
      for (const habit of [daily, weekly, thrice, monthly, wednesdays]) {
        const entries = log(days);
        expect(habitStreak(habit, entries, TODAY, { spareYesterday: false })).toEqual(
          habitStreak(habit, entries, TODAY),
        );
      }
    }
  });

  it('ends a run at an empty yesterday', () => {
    const days = log({ [TODAY]: 'done', '2026-11-30': 'done', '2026-11-29': 'done' });
    expect(habitStreak(daily, days, TODAY).count).toBe(3);
    expect(habitStreak(daily, days, TODAY, { spareYesterday: false }).count).toBe(1);
  });
});
