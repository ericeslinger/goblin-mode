import {
  HABIT_NAME_MAX,
  addDays,
  habitNotice,
  isSealed,
  openHabitAnswer,
  sealHabitAnswer,
} from '@mossgoblin/schema';
import { Timestamp } from 'firebase-admin/firestore';
import { beforeEach, describe, expect, it } from 'vitest';
import { type Store, fakeDb } from '../testing/fake-firestore';
import { TEST_KEY, testKeyFor } from '../testing/test-key';
import { NotesTools } from './tools';

// The Habits tools as Claude calls them (#324), ahead of tools.ts being
// split by module (#349): create_habit, update_habit and log_habit, and
// what list_habits places for each (placeHabits), against the small
// in-memory Firestore with the spec key. habits.emulator.spec.ts runs
// the same against the emulator, inside npm run e2e only; this runs in
// the gate.

const UID = 'u1';
/** 11:00 on Saturday Nov 21 in Los Angeles. */
const T = Date.parse('2026-11-21T19:00:00Z');
const LA = 'America/Los_Angeles';

type Data = Record<string, unknown>;

let store: Store;

const at = (ms: number) => Timestamp.fromMillis(ms);
const tools = (now = T) =>
  new NotesTools(fakeDb(store), UID, () => now, undefined, undefined, testKeyFor);
const noKey = () =>
  new NotesTools(
    fakeDb(store),
    UID,
    () => T,
    undefined,
    undefined,
    async () => {
      throw new Error('the note key service did not answer');
    },
  );

const habitsOn = (config: Data = {}) =>
  store.set(`users/${UID}/settings/modules`, {
    habits: { enabled: true, config },
    updatedAt: at(T),
  });

const habits = () =>
  [...store.entries()]
    .filter(([p]) => p.startsWith(`users/${UID}/habits/`))
    .map(([p, d]) => ({ id: p.split('/').pop()!, ...d }));
const habit = (id: string) => store.get(`users/${UID}/habits/${id}`);
const log = (id: string) => store.get(`users/${UID}/habitLogs/${id}`);
/** The activity entries, by summary. */
const runs = () =>
  [...store.entries()]
    .filter(([p]) => p.startsWith(`users/${UID}/activity/`))
    .map(([, d]) => d)
    .sort((a, b) => String(a['summary']).localeCompare(String(b['summary'])));

/** A habit as the app makes it (HabitsService.add). */
function appHabit(id: string, name: string, over: Data = {}) {
  store.set(`users/${UID}/habits/${id}`, {
    name,
    schedule: 'daily',
    tz: LA,
    answer: 'done',
    nudge: false,
    archived: false,
    createdAt: at(Date.parse('2026-09-01T12:00:00Z')),
    updatedAt: at(Date.parse('2026-09-01T12:00:00Z')),
    createdBy: 'user',
    ...over,
  });
}

/** A day ticked as the app writes it: one day of the month's log. */
function appTick(id: string, day: string, state: 'done' | 'skipped', extra: Data = {}) {
  const month = day.slice(0, 7);
  const path = `users/${UID}/habitLogs/${id}_${month}`;
  const had = store.get(path) ?? { habit: id, month, days: {} };
  store.set(path, {
    ...had,
    days: { ...(had['days'] as Data), [day.slice(8)]: { state, at: at(T - 3600_000), ...extra } },
    updatedAt: at(T - 3600_000),
  });
}
function appTicks(id: string, from: string, to: string) {
  for (let d = from; d <= to; d = addDays(d, 1)) appTick(id, d, 'done');
}

/** A template note as the app makes one. */
function template(id: string, title: string, over: Data = {}) {
  store.set(`users/${UID}/notes/${id}`, {
    kind: 'template',
    templateMode: 'entry',
    title,
    titleSource: 'words',
    body: `${title}\n\nMoods: \n`,
    tags: [],
    links: [],
    archived: false,
    createdAt: at(T - 86400_000),
    updatedAt: at(T - 86400_000),
    updatedBy: 'user',
    ...over,
  });
}

beforeEach(() => {
  store = new Map();
});

describe('every Habits tool while the module is off', () => {
  it('refuses, writing nothing', async () => {
    appHabit('h1', 'Floss');
    const before = new Map(store);
    const t = tools();
    const off = /Habits is switched off in Eric's settings \(Settings, Modules\)/;
    await expect(t.createHabit({ name: 'Run', timeZone: LA })).rejects.toThrow(off);
    await expect(t.updateHabit({ habit: 'h1', archived: true })).rejects.toThrow(off);
    await expect(t.logHabit({ habit: 'h1', state: 'done' })).rejects.toThrow(off);
    await expect(t.listHabits({})).rejects.toThrow(off);
    expect(store).toEqual(before);
  });
});

describe('create_habit', () => {
  it('makes a habit in the stored shape, its name trimmed, and records it', async () => {
    habitsOn();
    const made = await tools().createHabit({
      name: '  Drink metamucil for fiber ',
      time: '11:00',
      timeZone: LA,
    });
    expect(made).toEqual({
      id: expect.stringMatching(/^[A-Za-z0-9]{20}$/),
      name: 'Drink metamucil for fiber',
      schedule: 'daily',
      time: '11:00',
      timeZone: LA,
      answer: 'done',
      nudge: false,
      archived: false,
      createdBy: 'claude',
      agent: 'Claude',
    });
    expect(habit(made.id)).toEqual({
      name: 'Drink metamucil for fiber',
      schedule: 'daily',
      time: '11:00',
      tz: LA,
      answer: 'done',
      nudge: false,
      archived: false,
      createdAt: at(T),
      updatedAt: at(T),
      createdBy: 'claude',
      agent: 'Claude',
    });
    expect(runs()).toEqual([
      expect.objectContaining({
        tool: 'create_habit',
        summary: 'Made the habit Drink metamucil for fiber',
        notes: [],
        reminders: [],
        agent: 'Claude',
      }),
    ]);
  });

  it('refuses a bad name, time, zone, nudge or week, writing nothing', async () => {
    habitsOn();
    appHabit('floss', 'Drink metamucil for fiber');
    const t = tools();
    const refused: [Parameters<NotesTools['createHabit']>[0], RegExp][] = [
      [{ name: '   ', timeZone: LA }, /must not be empty/],
      [{ name: 'x'.repeat(HABIT_NAME_MAX + 1), timeZone: LA }, /at most/],
      [
        { name: ' drink METAMUCIL  for fiber', timeZone: LA },
        /already has a habit named Drink metamucil for fiber \(floss\); change it with update_habit/,
      ],
      [{ name: 'Run', nudge: true, timeZone: LA }, /a nudge needs a time of day/],
      [{ name: 'Run', timeZone: 'Not/AZone' }, /unknown time zone Not\/AZone/],
      [{ name: 'Run', time: '7am', timeZone: LA }, /HH:MM/],
      [{ name: 'Run', time: '24:00', timeZone: LA }, /HH:MM/],
      [{ name: 'Run' }, /timeZone .* is needed: the app has not yet told the server/],
      [{ name: 'Run', timesAWeek: 3, timeZone: LA }, /timesAWeek goes only with a weekly habit/],
      [{ name: 'Run', schedule: 'weekly', timesAWeek: 8, timeZone: LA }, /1 to 7/],
      [{ name: 'Run', schedule: 'weekly', timesAWeek: 2.5, timeZone: LA }, /whole number/],
      [{ name: 'Run', weekday: 'Tue', timeZone: LA }, /weekday goes only with a weekly habit/],
      [
        { name: 'Run', schedule: 'weekly', timesAWeek: 3, weekday: 'Tue', timeZone: LA },
        /weekday is for a habit once a week/,
      ],
    ];
    for (const [args, why] of refused) await expect(t.createHabit(args)).rejects.toThrow(why);
    expect(habits().map((h) => h.id)).toEqual(['floss']);
    expect(runs()).toEqual([]);
  });

  it('takes the module’s zone when none is given, and frees an archived habit’s name', async () => {
    habitsOn({ tz: 'Europe/London' });
    appHabit('old', 'Run', { archived: true });
    const made = await tools().createHabit({ name: 'Run' });
    expect(made.timeZone).toBe('Europe/London');
    expect(habit(made.id)).toMatchObject({ tz: 'Europe/London', name: 'Run' });
  });

  it('keeps a weekly target and day as the schema holds them: once a week is none', async () => {
    habitsOn();
    const t = tools();
    const once = await t.createHabit({
      name: 'Moss',
      schedule: 'weekly',
      timesAWeek: 1,
      timeZone: LA,
    });
    expect(habit(once.id)).not.toHaveProperty('times');
    const thrice = await t.createHabit({
      name: 'Gym',
      schedule: 'weekly',
      timesAWeek: 3,
      timeZone: LA,
    });
    expect(thrice).toMatchObject({ timesAWeek: 3 });
    expect(habit(thrice.id)).toMatchObject({ times: 3 });
    const tuesdays = await t.createHabit({
      name: 'Bins',
      schedule: 'weekly',
      weekday: 'Tue',
      timeZone: LA,
    });
    expect(tuesdays).toMatchObject({ weekday: 'Tue' });
    expect(habit(tuesdays.id)).toMatchObject({ weekday: 'Tue', schedule: 'weekly' });
  });

  describe('what it is answered with (habitAnswerArgs)', () => {
    it('makes a habit of each kind, its template found by name, its choices tidied', async () => {
      habitsOn();
      template('tpl-feel', 'Feelings journal');
      const t = tools();
      const mood = await t.createHabit({
        name: 'Mood',
        timeZone: LA,
        answer: 'choice',
        choices: [' calm ', 'tired\tout', 'cross'],
      });
      expect(habit(mood.id)).toMatchObject({
        answer: 'choice',
        choices: ['calm', 'tired out', 'cross'],
      });
      const line = await t.createHabit({ name: 'One line', timeZone: LA, answer: 'text' });
      expect(habit(line.id)).toMatchObject({ answer: 'text' });
      expect(habit(line.id)).not.toHaveProperty('choices');
      const journal = await t.createHabit({
        name: 'Journal',
        timeZone: LA,
        answer: 'note',
        template: 'feelings JOURNAL',
      });
      expect(journal).toMatchObject({ answer: 'note', template: 'tpl-feel' });
      expect(habit(journal.id)).toMatchObject({ answer: 'note', template: 'tpl-feel' });
      // By id too.
      const byId = await t.createHabit({
        name: 'Journal 2',
        timeZone: LA,
        answer: 'note',
        template: 'tpl-feel',
      });
      expect(habit(byId.id)).toMatchObject({ template: 'tpl-feel' });
    });

    it('refuses a bad list, a stray list or template, and a template it cannot name', async () => {
      habitsOn();
      template('tpl-a', 'Journal');
      template('tpl-b', 'journal');
      template('tpl-gone', 'Gone', { archived: true });
      template('tpl-trash', 'Binned', { deletedAt: at(T - 1000) });
      const t = tools();
      const refused: [Parameters<NotesTools['createHabit']>[0], RegExp][] = [
        [{ name: 'A', answer: 'choice', choices: ['calm'] }, /2 to 12/],
        [{ name: 'A', answer: 'choice', choices: ['calm', ' Calm'] }, /twice/],
        [{ name: 'A', answer: 'choice', choices: ['calm', 'x'.repeat(41)] }, /1 to 40/],
        [{ name: 'A', answer: 'choice' }, /needs choices/],
        [{ name: 'A', choices: ['a', 'b'] }, /choices go only with answer choice/],
        [{ name: 'A', answer: 'text', choices: ['a', 'b'] }, /choices go only with answer choice/],
        [{ name: 'A', template: 'tpl-a' }, /template goes only with answer note/],
        [{ name: 'A', answer: 'note' }, /needs template/],
        [{ name: 'A', answer: 'note', template: 'Nothing' }, /no template Nothing/],
        [{ name: 'A', answer: 'note', template: 'JOURNAL' }, /2 templates are named JOURNAL/],
        [{ name: 'A', answer: 'note', template: 'Gone' }, /no template Gone/],
        [{ name: 'A', answer: 'note', template: 'tpl-trash' }, /no template tpl-trash/],
      ];
      for (const [args, why] of refused)
        await expect(t.createHabit({ ...args, timeZone: LA })).rejects.toThrow(why);
      expect(habits()).toEqual([]);
    });
  });

  describe('the nudge note (nudgeNoteFor)', () => {
    let n = 0;
    const note = async (args: Partial<Parameters<NotesTools['createHabit']>[0]>) =>
      (await tools().createHabit({ name: `N${++n}`, timeZone: LA, nudge: true, ...args }))
        .nudgeNote;

    beforeEach(() => habitsOn());

    it('says nothing of a nudge that is off', async () => {
      expect(
        await tools().createHabit({ name: 'Quiet', time: '07:00', timeZone: LA }),
      ).not.toHaveProperty('nudgeNote');
    });

    it('says when a daily, weekly, monthly or own-day habit is nudged, in its zone', async () => {
      expect(await note({ time: '07:00' })).toBe(
        'One push at 07:00, on a day it is not yet done or skipped, in America/Los_Angeles ' +
          '(the zone of the device Eric last used the app on), to each device with ' +
          'notifications on; never a second that day.',
      );
      expect(await note({ time: '07:00', schedule: 'weekly' })).toMatch(
        /^One push on the last day of each week \(Sunday, as weeks start on Monday\) at 07:00, only if that week is not yet done or skipped, in America\/Los_Angeles .*never a second that week\.$/,
      );
      expect(await note({ time: '07:00', schedule: 'monthly' })).toMatch(
        /^One push on the last day of each month at 07:00, only if that month is not yet done or skipped, .*never a second that month\.$/,
      );
      expect(await note({ time: '07:00', schedule: 'weekly', weekday: 'Tue' })).toMatch(
        /^One push on Tuesday each week at 07:00, only if that day is not yet done or skipped, /,
      );
      expect(await note({ time: '07:00', schedule: 'weekly', timesAWeek: 3 })).toMatch(
        /^One push at 07:00 on each day not yet logged, late in the week \(weeks start on Monday\), .*on the last 3 days of the week; .*never a second that day\.$/,
      );
    });

    it('says a time in the quiet hours is held to their end, or sent as they begin', async () => {
      expect(await note({ time: '05:00' })).toMatch(
        /^One push at 06:00, held to the end of the quiet hours \(22:00 to 06:00\), /,
      );
      expect(await note({ time: '23:00' })).toMatch(
        /^One push at 22:00, as the quiet hours \(22:00 to 06:00\) begin, its own time \(23:00\) being in them, /,
      );
    });

    it('follows the module’s week start', async () => {
      habitsOn({ weekStart: 'Sun' });
      expect(await note({ time: '07:00', schedule: 'weekly' })).toMatch(
        /on the last day of each week \(Saturday, as weeks start on Sunday\)/,
      );
    });
  });
});

describe('update_habit', () => {
  it('refuses nothing to change, no such habit, a time with no zone, writing nothing', async () => {
    habitsOn();
    appHabit('floss', 'Floss');
    const before = new Map(store);
    const t = tools();
    await expect(t.updateHabit({ habit: 'floss' })).rejects.toThrow(/say what to change/);
    await expect(t.updateHabit({ habit: 'Swim', name: 'Swim more' })).rejects.toThrow(
      /no habit Swim/,
    );
    await expect(t.updateHabit({ habit: 'FLOSS', time: '21:00' })).rejects.toThrow(
      /timeZone .* is needed/,
    );
    await expect(t.updateHabit({ habit: 'floss', time: '9pm', timeZone: LA })).rejects.toThrow(
      /HH:MM/,
    );
    await expect(t.updateHabit({ habit: 'floss', name: '  ' })).rejects.toThrow(
      /must not be empty/,
    );
    await expect(t.updateHabit({ habit: 'floss', nudge: true })).rejects.toThrow(
      /a nudge needs a time of day/,
    );
    await expect(t.updateHabit({ habit: 'floss', timesAWeek: 2 })).rejects.toThrow(
      /timesAWeek goes only with a weekly habit; this one is daily/,
    );
    expect(store).toEqual(before);
  });

  it('renames, retimes and rezones by name, and says the nudge', async () => {
    habitsOn();
    appHabit('floss', 'Floss');
    const renamed = await tools().updateHabit({
      habit: ' FLOSS ',
      name: 'Floss nightly',
      time: '21:00',
      timeZone: 'Europe/London',
      nudge: true,
    });
    expect(renamed).toMatchObject({
      changed: true,
      id: 'floss',
      name: 'Floss nightly',
      time: '21:00',
      timeZone: 'Europe/London',
      nudge: true,
      createdBy: 'user',
      nudgeNote: expect.stringMatching(/^One push at 21:00, .* in Europe\/London /),
    });
    expect(habit('floss')).toMatchObject({
      name: 'Floss nightly',
      time: '21:00',
      tz: 'Europe/London',
      nudge: true,
      createdBy: 'user',
      updatedAt: at(T),
    });
    expect(runs().map((r) => [r['tool'], r['summary']])).toEqual([
      ['update_habit', 'Renamed the habit Floss to Floss nightly'],
    ]);
  });

  it('clears a time, keeping the nudge rule, and writes nothing when nothing changes', async () => {
    habitsOn();
    appHabit('floss', 'Floss', { time: '21:00', nudge: true });
    const t = tools();
    await expect(t.updateHabit({ habit: 'floss', time: null })).rejects.toThrow(
      /a nudge needs a time of day: keep its time/,
    );
    const cleared = await t.updateHabit({ habit: 'floss', time: null, nudge: false });
    expect(cleared).not.toHaveProperty('time');
    expect(cleared).not.toHaveProperty('nudgeNote');
    expect(habit('floss')).not.toHaveProperty('time');
    const before = new Map(store);
    expect(await t.updateHabit({ habit: 'floss', schedule: 'daily', nudge: false })).toMatchObject({
      changed: false,
      id: 'floss',
    });
    expect(store).toEqual(before);
  });

  it('archives and unarchives, refusing a name a live habit has; never deletes', async () => {
    habitsOn();
    appHabit('floss', 'Floss');
    appHabit('run', 'Run', { archived: true });
    const t = tools();
    await expect(t.updateHabit({ habit: 'floss', name: 'run ' })).resolves.toMatchObject({
      name: 'run',
    });
    await expect(t.updateHabit({ habit: 'run', archived: false })).rejects.toThrow(
      /already has a habit named run \(floss\); rename or archive one of them first/,
    );
    await t.updateHabit({ habit: 'floss', archived: true });
    expect(await t.updateHabit({ habit: 'run', archived: false })).toMatchObject({
      id: 'run',
      archived: false,
    });
    expect(
      habits()
        .map((h) => h.id)
        .sort(),
    ).toEqual(['floss', 'run']);
    expect(runs().map((r) => r['summary'])).toEqual([
      'Archived the habit run',
      'Renamed the habit Floss to run',
      'Unarchived the habit Run',
    ]);
  });

  it('drops a weekly target and day, in the same write, when the habit leaves weekly', async () => {
    habitsOn();
    appHabit('gym', 'Gym', { schedule: 'weekly', times: 3 });
    appHabit('bins', 'Bins', { schedule: 'weekly', weekday: 'Tue' });
    const t = tools();
    expect(await t.updateHabit({ habit: 'gym', schedule: 'daily' })).not.toHaveProperty(
      'timesAWeek',
    );
    expect(habit('gym')).toMatchObject({ schedule: 'daily' });
    expect(habit('gym')).not.toHaveProperty('times');
    // Several days a week has no day of its own.
    await t.updateHabit({ habit: 'bins', timesAWeek: 2 });
    expect(habit('bins')).toMatchObject({ times: 2 });
    expect(habit('bins')).not.toHaveProperty('weekday');
    await expect(t.updateHabit({ habit: 'bins', weekday: 'Wed' })).rejects.toThrow(
      /weekday is for a habit once a week/,
    );
    await t.updateHabit({ habit: 'bins', timesAWeek: null, weekday: 'Wed' });
    expect(habit('bins')).toMatchObject({ weekday: 'Wed' });
    expect(habit('bins')).not.toHaveProperty('times');
  });

  it('changes what a habit is answered with, its list or template kept or dropped, its logs kept', async () => {
    habitsOn();
    template('tpl-feel', 'Feelings journal');
    appHabit('mood', 'Mood', { answer: 'choice', choices: ['calm', 'tired'] });
    const calm = sealHabitAnswer(TEST_KEY, UID, 'mood', '2026-11-20', 'choice', 'calm');
    appTick('mood', '2026-11-20', 'done', { answer: calm });
    const logged = structuredClone(log('mood_2026-11'));
    const t = tools();
    expect(
      await t.updateHabit({ habit: 'Mood', choices: ['calm', 'tired', 'cross'] }),
    ).toMatchObject({ changed: true, answer: 'choice', choices: ['calm', 'tired', 'cross'] });
    await expect(t.updateHabit({ habit: 'Mood', template: 'tpl-feel' })).rejects.toThrow(
      /template goes only with answer note/,
    );
    expect(await t.updateHabit({ habit: 'Mood', answer: 'text' })).toMatchObject({
      answer: 'text',
    });
    expect(habit('mood')).not.toHaveProperty('choices');
    await expect(t.updateHabit({ habit: 'Mood', answer: 'note' })).rejects.toThrow(
      /needs template/,
    );
    await t.updateHabit({ habit: 'Mood', answer: 'note', template: 'Feelings journal' });
    expect(habit('mood')).toMatchObject({ answer: 'note', template: 'tpl-feel' });
    // Note kept as note: its template stays without being given again.
    await t.updateHabit({ habit: 'Mood', answer: 'note' });
    expect(habit('mood')).toMatchObject({ template: 'tpl-feel' });
    await t.updateHabit({ habit: 'Mood', answer: 'done' });
    expect(habit('mood')).not.toHaveProperty('template');
    expect(log('mood_2026-11')).toEqual(logged);
  });
});

describe('log_habit', () => {
  it('logs today and yesterday done, skipped or cleared, merged into the month log', async () => {
    habitsOn();
    appHabit('floss', 'Floss');
    appTick('floss', '2026-11-03', 'done');
    const t = tools();
    const done = await t.logHabit({ habit: 'Floss', state: 'done' });
    expect(done).toMatchObject({
      id: 'floss',
      name: 'Floss',
      date: '2026-11-21',
      state: 'done',
      changed: true,
      today: { date: '2026-11-21', state: 'done' },
      yesterday: { date: '2026-11-20', state: 'none' },
      streak: { count: 1, unit: 'days' },
    });
    expect(done).not.toHaveProperty('note');
    expect(log('floss_2026-11')).toEqual({
      habit: 'floss',
      month: '2026-11',
      days: {
        '03': { state: 'done', at: at(T - 3600_000) },
        '21': { state: 'done', at: at(T) },
      },
      updatedAt: at(T),
    });
    await t.logHabit({ habit: 'floss', state: 'skipped', date: '2026-11-20' });
    expect(await t.logHabit({ habit: 'floss', state: 'done', date: '2026-11-20' })).toMatchObject({
      yesterday: { date: '2026-11-20', state: 'done' },
      streak: { count: 2 },
    });
    // The same again changes nothing and records nothing.
    const runsBefore = runs().length;
    expect(await t.logHabit({ habit: 'floss', state: 'done' })).toMatchObject({ changed: false });
    expect(runs()).toHaveLength(runsBefore);
    expect(await t.logHabit({ habit: 'floss', state: 'none' })).toMatchObject({
      changed: true,
      today: { state: 'none' },
    });
    expect(log('floss_2026-11')?.['days']).toEqual({
      '03': { state: 'done', at: at(T - 3600_000) },
      '20': { state: 'done', at: at(T) },
    });
    expect(runs().map((r) => r['summary'])).toEqual([
      'Logged Floss: cleared today',
      'Logged Floss: done today',
      'Logged Floss: done yesterday',
      'Logged Floss: skipped yesterday',
    ]);
  });

  it('refuses a day it cannot log, an archived habit and a stray answer, writing nothing', async () => {
    habitsOn();
    appHabit('floss', 'Floss');
    appHabit('run', 'Run', { archived: true });
    appHabit('new', 'New', { createdAt: at(T - 3600_000) });
    appHabit('moss', 'Water the moss', { schedule: 'weekly' });
    appHabit('bins', 'Bins', { schedule: 'weekly', weekday: 'Tue' });
    const before = new Map(store);
    const t = tools();
    for (const date of ['2026-11-19', '2026-11-22'])
      await expect(t.logHabit({ habit: 'floss', state: 'done', date })).rejects.toThrow(
        /today \(2026-11-21\) or yesterday \(2026-11-20\) only, in Eric's time zone as the app last saw it \(America\/Los_Angeles\)/,
      );
    await expect(t.logHabit({ habit: 'floss', state: 'done', date: 'Nov 21' })).rejects.toThrow(
      /YYYY-MM-DD/,
    );
    await expect(t.logHabit({ habit: 'run', state: 'done' })).rejects.toThrow(
      /Run is archived; unarchive it with update_habit/,
    );
    await expect(t.logHabit({ habit: 'new', state: 'done', date: '2026-11-20' })).rejects.toThrow(
      /New began on 2026-11-21; 2026-11-20 is before it/,
    );
    await expect(t.logHabit({ habit: 'moss', state: 'done', date: '2026-11-20' })).rejects.toThrow(
      /yesterday \(2026-11-20\) is in the same week as today: log it for today instead/,
    );
    await expect(t.logHabit({ habit: 'bins', state: 'done' })).rejects.toThrow(
      /Bins is for Tuesdays only, and 2026-11-21 is a Saturday: .*next due on 2026-11-24/,
    );
    await expect(t.logHabit({ habit: 'floss', state: 'skipped', answer: 'x' })).rejects.toThrow(
      /only with state done/,
    );
    await expect(
      t.logHabit({ habit: 'floss', state: 'done', answer: 'x', noteId: 'n' }),
    ).rejects.toThrow(/not both/);
    await expect(t.logHabit({ habit: 'floss', state: 'done', answer: 'yes' })).rejects.toThrow(
      /Floss is done or not; it takes no answer/,
    );
    await expect(t.logHabit({ habit: 'floss', state: 'done', noteId: 'n1' })).rejects.toThrow(
      /does not open a note; noteId goes only with a note habit/,
    );
    await expect(t.logHabit({ habit: 'nope', state: 'done' })).rejects.toThrow(/no habit nope/);
    expect(store).toEqual(before);
  });

  it('reads today in the habit’s own zone while the module has none, else the module’s', async () => {
    habitsOn();
    appHabit('tea', 'Tea', { tz: 'Asia/Tokyo' });
    // 04:00 on Sunday the 22nd in Tokyo.
    expect(await tools().logHabit({ habit: 'tea', state: 'done' })).toMatchObject({
      date: '2026-11-22',
    });
    habitsOn({ tz: LA });
    expect(await tools().logHabit({ habit: 'tea', state: 'done' })).toMatchObject({
      date: '2026-11-21',
    });
  });

  it('logs a choice sealed, as the app seals it, the record naming no answer', async () => {
    habitsOn();
    appHabit('mood', 'Mood', { answer: 'choice', choices: ['calm', 'tired', 'a bit cross'] });
    const t = tools();
    const done = await t.logHabit({ habit: 'Mood', state: 'done', answer: '  A BIT   cross ' });
    expect(done).toMatchObject({ changed: true, today: { state: 'done', answer: 'a bit cross' } });
    const day = (log('mood_2026-11')!['days'] as Record<string, Data>)['21'];
    expect(isSealed(day['answer'])).toBe(true);
    expect(String(day['answer'])).not.toContain('cross');
    expect(openHabitAnswer(TEST_KEY, UID, 'mood', '2026-11-21', String(day['answer']))).toBe(
      'a bit cross',
    );
    expect(JSON.stringify(runs())).not.toContain('cross');
    await expect(t.logHabit({ habit: 'Mood', state: 'done', answer: 'happy' })).rejects.toThrow(
      /happy is not one of Mood's choices: calm, tired, a bit cross/,
    );
    // Done again with none keeps the answer, and writes nothing.
    const again = await t.logHabit({ habit: 'Mood', state: 'done' });
    expect(again).toMatchObject({ changed: false, today: { answer: 'a bit cross' } });
    expect(again).not.toHaveProperty('note');
    // Skipped, the answer goes; done with none on a fresh day says how
    // to give one.
    await t.logHabit({ habit: 'Mood', state: 'skipped' });
    expect((log('mood_2026-11')!['days'] as Record<string, Data>)['21']).toEqual({
      state: 'skipped',
      at: at(T),
    });
    const none = await t.logHabit({ habit: 'Mood', state: 'done' });
    expect(none.note).toMatch(/answered with one of its choices; .*Log it again with answer/);
  });

  it('logs one line of text, tidied, refusing a second line or more than 500', async () => {
    habitsOn();
    appHabit('walk', 'Walk', { answer: 'text' });
    const t = tools();
    const said = 'to the  river\tand *back*';
    await t.logHabit({ habit: 'Walk', state: 'done', answer: said });
    const day = (log('walk_2026-11')!['days'] as Record<string, Data>)['21'];
    expect(openHabitAnswer(TEST_KEY, UID, 'walk', '2026-11-21', String(day['answer']))).toBe(
      'to the river and *back*',
    );
    await expect(
      t.logHabit({ habit: 'Walk', state: 'done', answer: 'x'.repeat(501) }),
    ).rejects.toThrow(/at most 500/);
    await expect(
      t.logHabit({ habit: 'Walk', state: 'done', answer: 'to the\nriver' }),
    ).rejects.toThrow(/one line/);
    // An empty line is no answer.
    await t.logHabit({ habit: 'Walk', state: 'done', date: '2026-11-20', answer: '   ' });
    expect((log('walk_2026-11')!['days'] as Record<string, Data>)['20']).toEqual({
      state: 'done',
      at: at(T),
    });
  });

  it('records a note habit’s entry made from its template, and no other note', async () => {
    habitsOn();
    template('tpl-feel', 'Feelings journal');
    appHabit('journal', 'Journal', { answer: 'note', template: 'tpl-feel' });
    const note = (id: string, over: Data) =>
      store.set(`users/${UID}/notes/${id}`, {
        kind: 'text',
        body: 'Today',
        title: 'Today',
        titleSource: 'words',
        links: [],
        tags: [],
        archived: false,
        createdAt: at(T),
        updatedAt: at(T),
        updatedBy: 'user',
        ...over,
      });
    note('entry', { fromTemplate: 'tpl-feel' });
    note('other', { fromTemplate: 'tpl-other' });
    note('binned', { fromTemplate: 'tpl-feel', deletedAt: at(T) });
    const t = tools();
    await expect(t.logHabit({ habit: 'Journal', state: 'done', noteId: 'other' })).rejects.toThrow(
      /note other was not made from Journal's template \(tpl-feel\)/,
    );
    for (const id of ['nope', 'binned'])
      await expect(t.logHabit({ habit: 'Journal', state: 'done', noteId: id })).rejects.toThrow(
        `no note ${id}`,
      );
    await expect(t.logHabit({ habit: 'Journal', state: 'done', answer: 'x' })).rejects.toThrow(
      /answered with a note: give noteId/,
    );
    const done = await t.logHabit({ habit: 'Journal', state: 'done', noteId: 'entry' });
    expect(done).toMatchObject({ today: { state: 'done', noteId: 'entry' } });
    expect(done).not.toHaveProperty('note');
    expect((log('journal_2026-11')!['days'] as Record<string, Data>)['21']).toEqual({
      state: 'done',
      at: at(T),
      noteId: 'entry',
    });
    const bare = await t.logHabit({ habit: 'Journal', state: 'done', date: '2026-11-20' });
    expect(bare.note).toMatch(/opens a note from its template \(tpl-feel\); .*use_template/);
  });

  it('writes nothing without the key, and lists an answer it cannot open as sealed', async () => {
    habitsOn();
    appHabit('mood', 'Mood', { answer: 'choice', choices: ['calm', 'tired'] });
    appTick('mood', '2026-11-20', 'done', {
      answer: sealHabitAnswer(TEST_KEY, UID, 'mood', '2026-11-20', 'choice', 'calm'),
    });
    const t = noKey();
    await expect(t.logHabit({ habit: 'Mood', state: 'done', answer: 'calm' })).rejects.toThrow(
      /its key is not available, so nothing was written/,
    );
    expect(log('mood_2026-11')?.['days']).not.toHaveProperty('21');
    const [listed] = await t.listHabits({});
    expect(listed.yesterday).toEqual({ date: '2026-11-20', state: 'done', answerSealed: true });
    // A tick with no answer needs no key.
    expect(await t.logHabit({ habit: 'Mood', state: 'done' })).toMatchObject({ changed: true });
  });
});

describe('log_habit: noticed (step 8, 2026-12-02)', () => {
  /** Every document but the activity entries, to see what a call wrote. */
  const stored = () => [...store.keys()].filter((p) => !p.includes('/activity/')).sort();

  it('gives the app’s line for a seventh day, and none for a sixth', async () => {
    habitsOn();
    appHabit('floss', 'Floss');
    appTicks('floss', '2026-11-15', '2026-11-20');
    appHabit('walk', 'Walk');
    appTicks('walk', '2026-11-16', '2026-11-20');
    const keys = stored();
    const done = await tools().logHabit({ habit: 'Floss', state: 'done' });
    const days = new Map<string, { state: 'done' }>();
    for (let d = '2026-11-15'; d <= '2026-11-21'; d = addDays(d, 1)) days.set(d, { state: 'done' });
    // The same words the app picks, by the schema's own rule.
    const want = habitNotice({
      habitId: 'floss',
      name: 'Floss',
      habit: { schedule: 'daily' },
      after: days,
      day: '2026-11-21',
      today: '2026-11-21',
    });
    expect(done).toMatchObject({
      streak: { count: 7 },
      noticed: {
        moment: 'milestone',
        count: 7,
        unit: 'days',
        line: (want as { line: string }).line,
      },
    });
    expect(Object.keys((done as { noticed: object }).noticed).sort()).toEqual([
      'count',
      'line',
      'moment',
      'unit',
    ]);
    // Nothing kept of what was said: only the day's log was written.
    expect(stored()).toEqual(keys);
    expect(await tools().logHabit({ habit: 'Walk', state: 'done' })).not.toHaveProperty('noticed');
  });

  it('says it again on a tick made again, and never for a skip, a clear or a day done', async () => {
    habitsOn();
    appHabit('floss', 'Floss');
    appTicks('floss', '2026-11-15', '2026-11-20');
    const t = tools();
    expect(await t.logHabit({ habit: 'floss', state: 'skipped' })).not.toHaveProperty('noticed');
    // Done over the skip: a tick.
    expect(await t.logHabit({ habit: 'floss', state: 'done' })).toMatchObject({
      noticed: { count: 7 },
    });
    // Done again, unchanged, or with nothing new: nothing.
    expect(await t.logHabit({ habit: 'floss', state: 'done' })).not.toHaveProperty('noticed');
    expect(await t.logHabit({ habit: 'floss', state: 'none' })).not.toHaveProperty('noticed');
    // Cleared and done again: the server keeps no record, so it says it.
    expect(await t.logHabit({ habit: 'floss', state: 'done' })).toMatchObject({
      noticed: { count: 7 },
    });
  });

  it('says nothing with Notice runs off', async () => {
    habitsOn({ notice: false });
    appHabit('floss', 'Floss');
    appTicks('floss', '2026-11-15', '2026-11-20');
    const done = await tools().logHabit({ habit: 'floss', state: 'done' });
    expect(done).toMatchObject({ streak: { count: 7 } });
    expect(done).not.toHaveProperty('noticed');
  });

  it('reads back for a long run, and says the past count for a yesterday that joins two', async () => {
    habitsOn();
    // A hundredth day: Aug 14 to Nov 20 done, the habit begun in June.
    appHabit('floss', 'Floss', { createdAt: at(Date.parse('2026-06-01T12:00:00Z')) });
    appTicks('floss', '2026-08-14', '2026-11-20');
    expect(await tools().logHabit({ habit: 'floss', state: 'done' })).toMatchObject({
      streak: { count: 100 },
      noticed: { moment: 'milestone', count: 100, unit: 'days' },
    });
    // Three days, a gap yesterday, then today: filling yesterday makes
    // eight, past the seven, said plainly.
    appHabit('walk', 'Walk');
    appTicks('walk', '2026-11-14', '2026-11-19');
    appTick('walk', '2026-11-21', 'done');
    expect(
      await tools().logHabit({ habit: 'walk', state: 'done', date: '2026-11-20' }),
    ).toMatchObject({ noticed: { moment: 'past', count: 8 } });
  });

  it('gives a first-ever line for a new habit, and a fresh start after a long run', async () => {
    habitsOn();
    appHabit('tea', 'Tea', { createdAt: at(Date.parse('2026-11-10T20:00:00Z')) });
    expect(await tools().logHabit({ habit: 'tea', state: 'done' })).toMatchObject({
      noticed: { moment: 'first', count: 1, line: expect.stringMatching(/^Tea: /) },
    });
    appHabit('floss', 'Floss');
    appTicks('floss', '2026-11-01', '2026-11-11');
    expect(await tools().logHabit({ habit: 'floss', state: 'done' })).toMatchObject({
      noticed: { moment: 'fresh', count: 1, line: expect.stringMatching(/11 days/) },
    });
  });
});

describe('list_habits: each habit placed (placeHabits)', () => {
  it('orders by time then name, passes over what does not parse, and keeps archived ones out', async () => {
    habitsOn();
    appHabit('b', 'Bravo', { time: '21:00' });
    appHabit('a', 'alpha');
    appHabit('c', 'Charlie', { time: '07:00' });
    appHabit('old', 'Old habit', { archived: true });
    store.set(`users/${UID}/habits/bad`, { name: 'No schedule' });
    const t = tools();
    expect((await t.listHabits({})).map((h) => h.id)).toEqual(['c', 'b', 'a']);
    const all = await t.listHabits({ includeArchived: true });
    expect(all.map((h) => h.id)).toEqual(['c', 'b', 'a', 'old']);
    expect(all[3]).toMatchObject({ archived: true, due: false });
  });

  it('reads a daily streak back across months, and a weekly one by weeks', async () => {
    habitsOn();
    // Mon Nov 2 in Los Angeles.
    const now = Date.parse('2026-11-02T20:00:00Z');
    appHabit('floss', 'Floss', { time: '21:00' });
    appTicks('floss', '2026-09-25', '2026-10-31');
    appTick('floss', '2026-11-01', 'skipped');
    appTick('floss', '2026-11-02', 'done');
    appHabit('moss', 'Water the moss', { schedule: 'weekly' });
    appTick('moss', '2026-10-28', 'done');
    const [floss, moss] = await tools(now).listHabits({});
    expect(floss).toMatchObject({
      id: 'floss',
      timeZone: LA,
      due: true,
      today: { date: '2026-11-02', state: 'done' },
      yesterday: { date: '2026-11-01', state: 'skipped' },
      // Sep 25 to Oct 31 is 37 days, and today: September is read too.
      streak: { count: 38, unit: 'days' },
    });
    expect(floss).not.toHaveProperty('thisPeriod');
    expect(floss).not.toHaveProperty('thisWeek');
    expect(moss).toMatchObject({
      schedule: 'weekly',
      due: true,
      thisPeriod: 'none',
      thisWeek: expect.anything(),
      streak: { count: 1, unit: 'weeks' },
    });
  });

  it('gives a choice habit’s last seven days’ answers, newest first, opened', async () => {
    habitsOn();
    appHabit('mood', 'Mood', { answer: 'choice', choices: ['calm', 'tired'] });
    const seal = (day: string, c: string) =>
      sealHabitAnswer(TEST_KEY, UID, 'mood', day, 'choice', c);
    appTick('mood', '2026-11-21', 'done', { answer: seal('2026-11-21', 'tired') });
    appTick('mood', '2026-11-18', 'done', { answer: seal('2026-11-18', 'calm') });
    // Eight days back: out of the seven.
    appTick('mood', '2026-11-13', 'done', { answer: seal('2026-11-13', 'calm') });
    const [mood] = await tools().listHabits({});
    expect(mood).toMatchObject({
      today: { date: '2026-11-21', state: 'done', answer: 'tired' },
      recentAnswers: [
        { date: '2026-11-21', answer: 'tired' },
        { date: '2026-11-18', answer: 'calm' },
      ],
    });
  });

  it('says when a habit’s zone is unknown, and reads its day in UTC', async () => {
    habitsOn();
    appHabit('far', 'Far', { tz: 'Not/AZone' });
    const [far] = await tools().listHabits({});
    expect(far).toMatchObject({
      timeZoneUnknown: true,
      todayIn: 'UTC',
      today: { date: '2026-11-21' },
    });
    // It is not logged on a day guessed in UTC.
    await expect(tools().logHabit({ habit: 'far', state: 'done' })).rejects.toThrow(
      "Far's time zone Not/AZone is not one the server knows",
    );
    expect(log('far_2026-11')).toBeUndefined();
  });
});
