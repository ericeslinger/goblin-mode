import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import type { User } from 'firebase/auth';
import { AuthService } from '../auth.service';
import { ModulesService } from '../modules/modules.service';
import { TICK_MS, UNDO_MS } from '../reminders/reminders.service';
import {
  type FakeModules,
  type HabitDay,
  habitDoc,
  habitsServer,
  remindersTestProviders,
  stamp,
} from '../testing/fakes';
import { Router } from '@angular/router';
import { DELETED, FakeDb, fakeStamp } from '../testing/fake-db';
import { newDataKey, openHabitAnswer, sealHabitAnswer } from '@mossgoblin/schema';
import { CaptureService } from '../capture/capture.service';
import { NoteKeyService } from '../notes/note-key.service';
import type { FakeNoteKeys } from '../testing/fakes';
import { TemplatesService } from '../templates/templates.service';
import {
  ANSWER_DRAFTS_KEY,
  FRESH_MS,
  HABIT_NOTICES_KEY,
  HELD_ANSWERS_KEY,
  HabitsService,
  answerFields,
} from './habits.service';

const DAY = 24 * 60 * 60 * 1000;
// 2026-10-06 10:00 in New York, a Tuesday.
const NOW = Date.parse('2026-10-06T14:00:00Z');

function setup(
  {
    on = true,
    user = { uid: 'u1' } as User | null | undefined,
    now = NOW,
    providers = [],
  } = {} as {
    on?: boolean;
    user?: User | null | undefined;
    now?: number;
    providers?: unknown[];
  },
) {
  let clock = now;
  // Held: the server answers a listener only when a spec says so.
  const db = new FakeDb({ held: true, now: () => clock });
  const server = habitsServer(db);
  const auth = signal<User | null | undefined>(user);
  TestBed.configureTestingModule({
    providers: [
      ...remindersTestProviders(db, () => clock),
      { provide: AuthService, useValue: { user: auth } },
      ...(providers as []),
    ],
  });
  const modules = TestBed.inject(ModulesService) as unknown as FakeModules;
  if (on) modules.set('habits', true);
  const habits = TestBed.inject(HabitsService);
  TestBed.tick();
  return {
    habits,
    db,
    server,
    auth,
    modules,
    setNow: (t: number) => (clock = t),
    /** The habits' snapshot, then every log listened to as given, else empty. */
    push(docs: ReturnType<typeof habitDoc>[], logs: Record<string, Record<string, HabitDay>> = {}) {
      server.habits(docs);
      TestBed.tick();
      server.allLogs(logs);
      TestBed.tick();
    },
  };
}

/**
 * The last write, its timestamps read back as millis and a removed
 * field as 'DELETE'.
 */
function lastWrite(db: FakeDb) {
  const [path, data, opts] = db.set.mock.lastCall!;
  return { path, data: plain(data), merge: !!opts?.merge };
}

function plain(v: unknown): unknown {
  if (v === DELETED) return 'DELETE';
  if (v && typeof v === 'object') {
    const ms = (v as { toMillis?: () => number }).toMillis?.();
    if (ms !== undefined) return ms;
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)]));
  }
  return v;
}

/** The rules refuse the next write to each of `paths`, and take the ones after. */
function refuseOnce(db: FakeDb, ...paths: string[]): void {
  const left = new Set(paths);
  db.refuse((w) => left.delete(w.path));
}

/** Lets settled write promises run their handlers. */
async function settle(): Promise<void> {
  for (let i = 0; i < 3; i++) await Promise.resolve();
}

describe('HabitsService (#324)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('reads nothing while the module is off, and the habits once it is on', () => {
    const { db, modules } = setup({ on: false });
    expect(db.listeners()).toEqual([]);
    modules.set('habits', true);
    TestBed.tick();
    // The whole collection, archived habits too, no server times estimated.
    expect(db.listenDocs).toHaveBeenCalledWith(
      'users/u1/habits',
      {},
      {},
      expect.any(Function),
      expect.any(Function),
    );
  });

  it('listens to the month logs the strip needs, by their derived ids, at most two', () => {
    const { server } = setup();
    server.habits([habitDoc('floss', { name: 'Floss' })]);
    TestBed.tick();
    // Tuesday the 6th: the strip reaches back to the 30th of September.
    expect(server.logs()).toEqual(['floss_2026-09', 'floss_2026-10']);
  });

  it('lists today’s due habits by time, then name, and leaves archived ones off', () => {
    const { habits, push } = setup();
    push([
      habitDoc('b', { name: 'Walk' }),
      habitDoc('a', { name: 'Stretch', time: '07:30' }),
      habitDoc('c', { name: 'Read' }),
      habitDoc('z', { name: 'Old habit', archived: true }),
    ]);
    expect(habits.toDo().map((h) => h.name)).toEqual(['Stretch', 'Read', 'Walk']);
    expect(habits.archived().map((h) => h.name)).toEqual(['Old habit']);
  });

  it('writes a tick to the month log’s derived id and the day’s key, merged', () => {
    const { habits, db, push } = setup();
    push([habitDoc('floss', { name: 'Floss' })]);
    habits.log(habits.toDo()[0], '2026-10-06', 'done');
    expect(lastWrite(db)).toEqual({
      path: 'users/u1/habitLogs/floss_2026-10',
      merge: true,
      data: {
        habit: 'floss',
        month: '2026-10',
        days: { '06': { state: 'done', at: NOW, answer: 'DELETE', noteId: 'DELETE' } },
        updatedAt: NOW,
      },
    });
  });

  it('takes a done or skipped habit off the list for the settled line, with Undo', () => {
    const { habits, db, push } = setup();
    push([habitDoc('floss', { name: 'Floss' }), habitDoc('run', { name: 'Run' })]);
    const floss = habits.toDo().find((h) => h.id === 'floss')!;
    habits.log(floss, '2026-10-06', 'done');
    expect(habits.undoable()?.message).toBe('Floss: done');
    // The cache gives the write back at once, as it does offline.
    TestBed.tick();
    expect(habits.toDo().map((h) => h.id)).toEqual(['run']);
    expect(habits.settled().map((h) => [h.id, h.state])).toEqual([['floss', 'done']]);

    habits.undo();
    expect(lastWrite(db)).toMatchObject({
      path: 'users/u1/habitLogs/floss_2026-10',
      data: { days: { '06': 'DELETE' } },
      merge: true,
    });
    expect(habits.undoable()).toBeNull();
    TestBed.tick();
    expect(habits.toDo().map((h) => h.id)).toEqual(['floss', 'run']);
  });

  it('puts back what was there before on Undo, and lets the offer lapse', () => {
    const { habits, db, push } = setup();
    push([habitDoc('floss', { name: 'Floss' })], {
      'floss_2026-10': { '06': { state: 'skipped' } },
    });
    habits.log(habits.placed()[0], '2026-10-06', 'done');
    habits.undo();
    expect(lastWrite(db).data).toMatchObject({
      days: { '06': { state: 'skipped', answer: 'DELETE', noteId: 'DELETE' } },
    });
    habits.log(habits.placed()[0], '2026-10-06', 'done');
    vi.advanceTimersByTime(UNDO_MS);
    expect(habits.undoable()).toBeNull();
  });

  it('keeps a tick made before the gardener is known, and writes it once he is', () => {
    const { habits, db, auth, push } = setup();
    push([habitDoc('floss', { name: 'Floss' })]);
    const floss = habits.placed()[0];
    // The session is being restored again (a reload offline).
    auth.set(undefined);
    TestBed.tick();
    habits.log(floss, '2026-10-06', 'done');
    expect(db.set).not.toHaveBeenCalled();
    auth.set({ uid: 'u1' } as User);
    TestBed.tick();
    expect(lastWrite(db)).toMatchObject({
      path: 'users/u1/habitLogs/floss_2026-10',
      data: { days: { '06': { state: 'done' } } },
    });
  });

  it('never waits on a write: a tick offline is kept while the next is made', () => {
    const { habits, db, push } = setup();
    push([habitDoc('floss', { name: 'Floss' }), habitDoc('run', { name: 'Run' })]);
    // Offline, the cache takes the write and its promise waits.
    db.offline();
    const [floss, run] = habits.placed();
    habits.log(floss, '2026-10-06', 'done');
    habits.log(run, '2026-10-06', 'skipped');
    expect(db.set).toHaveBeenCalledTimes(2);
    // Both shown at once, from the cache.
    TestBed.tick();
    expect(habits.settled().map((h) => [h.id, h.today])).toEqual([
      ['floss', 'done'],
      ['run', 'skipped'],
    ]);
  });

  it('lets a write go while signed out', () => {
    const { habits, db } = setup({ user: null });
    habits.add({ name: 'Floss' });
    expect(db.set).not.toHaveBeenCalled();
  });

  it('moves to the next day at midnight while open', () => {
    const late = Date.parse('2026-11-01T03:59:00Z'); // 23:59 on Oct 31 in New York
    const { habits, server, setNow, push } = setup({ now: late });
    push([habitDoc('floss', { name: 'Floss' })], {
      'floss_2026-10': { '31': { state: 'done' } },
    });
    expect(habits.today()).toBe('2026-10-31');
    expect(habits.toDo()).toEqual([]);
    setNow(late + 2 * 60_000);
    vi.advanceTimersByTime(TICK_MS);
    TestBed.tick();
    expect(habits.today()).toBe('2026-11-01');
    // The new month's log is read; done yesterday, due again today.
    expect(server.logs()).toEqual(['floss_2026-10', 'floss_2026-11']);
    server.log('floss_2026-11');
    TestBed.tick();
    expect(habits.toDo().map((h) => h.id)).toEqual(['floss']);
    expect(habits.placed()[0].yesterday).toBe('done');
  });

  it('shows a weekly habit on each day of its week until it is done', () => {
    const { habits, setNow, push, server } = setup();
    const weekly = habitDoc('pots', { name: 'Clean the pots', schedule: 'weekly' });
    // Tuesday the 6th, in the week from Monday the 5th: nothing yet.
    push([weekly]);
    expect(habits.toDo().map((h) => h.id)).toEqual(['pots']);
    // Done on Tuesday: shown as done that day, then off the list.
    server.log('pots_2026-10', { '06': { state: 'done' } });
    TestBed.tick();
    expect(habits.settled().map((h) => h.id)).toEqual(['pots']);
    setNow(NOW + DAY);
    vi.advanceTimersByTime(TICK_MS);
    TestBed.tick();
    expect(habits.placed()[0].due).toBe(false);
    expect(habits.toDo()).toEqual([]);
    // The week after, due again.
    setNow(NOW + 6 * DAY);
    vi.advanceTimersByTime(TICK_MS);
    TestBed.tick();
    expect(habits.toDo().map((h) => h.id)).toEqual(['pots']);
  });

  it('counts the streak past an unlogged yesterday, and offers yesterday', () => {
    const { habits, push } = setup();
    push([habitDoc('floss', { name: 'Floss', createdAt: NOW - 10 * DAY })], {
      'floss_2026-10': { '03': { state: 'done' }, '04': { state: 'done' } },
    });
    const floss = habits.placed()[0];
    // Today open and yesterday (the 5th) empty are both passed over.
    expect(floss.streak).toEqual({ count: 2, complete: true });
    expect(floss.yesterdayOpen).toBe(true);
    expect(floss.strip.map((d) => d.state)).toEqual([
      'missed',
      'missed',
      'missed',
      'done',
      'done',
      // Yesterday is empty but can still be logged: open, not missed.
      'open',
      'open',
    ]);
  });

  it('keeps the good days of a month log and drops a bad one, not the month', () => {
    const { habits, db, server } = setup();
    server.habits([habitDoc('floss', { name: 'Floss', createdAt: NOW - 10 * DAY })]);
    TestBed.tick();
    server.log('floss_2026-09');
    db.put('users/u1/habitLogs/floss_2026-10', {
      days: {
        '03': { state: 'done', at: stamp(NOW) },
        '04': { state: 'maybe', at: stamp(NOW) }, // no such state
        '05': { state: 'done' }, // no stamp
        '32': { state: 'done', at: stamp(NOW) }, // no such day
        '06': { state: 'skipped', at: stamp(NOW), answer: 'plain words' }, // a skip holds none
      },
    });
    db.serve('users/u1/habitLogs/floss_2026-10');
    TestBed.tick();
    const floss = habits.placed()[0];
    expect(floss.strip.slice(3).map((d) => d.state)).toEqual(['done', 'missed', 'open', 'open']);
    // The bad skip on the 6th is not read: nothing today.
    expect(floss.today).toBeUndefined();
    expect(floss.state).toBe('none');
  });

  it('passes over a habit document that does not parse, keeping the rest', () => {
    const { habits, push } = setup();
    push([
      habitDoc('floss', { name: 'Floss' }),
      habitDoc('bad', { name: '' }), // a name is 1 to 80
      habitDoc('worse', { name: 'Mood', answer: 'choice' }), // a choice needs its choices
      habitDoc('under_score', { name: 'Run' }), // not a habit's id
      { id: 'bare', data: { name: 'Nothing else' } },
    ]);
    expect(habits.placed().map((h) => h.id)).toEqual(['floss']);
    expect(habits.loaded()).toBe(true);
  });

  it('offers no yesterday for a habit made today', () => {
    const { habits, push } = setup();
    push([habitDoc('floss', { name: 'Floss', createdAt: NOW - 60_000 })]);
    expect(habits.placed()[0].yesterdayLoggable).toBe(false);
    expect(
      habits
        .placed()[0]
        .strip.slice(0, 6)
        .every((d) => d.state === 'before'),
    ).toBe(true);
  });

  it('reads one month more for a streak only while a screen shows it', () => {
    // Saturday the 10th: the strip and its week are October's alone.
    const { habits, server, push } = setup({ now: NOW + 4 * DAY });
    const days = Object.fromEntries(
      ['01', '02', '03', '04', '05', '06', '07', '08', '09'].map((d) => [
        d,
        { state: 'done' as const },
      ]),
    );
    push([habitDoc('floss', { name: 'Floss', createdAt: NOW - 90 * DAY })], {
      'floss_2026-10': days,
    });
    expect(server.logs()).toEqual(['floss_2026-10']);
    expect(habits.placed()[0].streak).toEqual({ count: 9, complete: false });
    TestBed.tick();
    expect(server.logs()).toEqual(['floss_2026-10']);
    const stop = habits.showStreaks();
    TestBed.tick();
    expect(server.logs()).toContain('floss_2026-09');
    // While September is read, the streak stays as known, at least 9
    // (review of #328), and no further month is asked for yet.
    expect(habits.placed()[0].streak).toEqual({ count: 9, complete: false });
    expect(server.logs()).not.toContain('floss_2026-08');
    server.log('floss_2026-09', { '30': { state: 'done' } });
    TestBed.tick();
    expect(habits.placed()[0].streak).toEqual({ count: 10, complete: true });
    stop();
  });

  it('lets the months read for a streak go once no screen shows it (review of #328)', () => {
    const { habits, server, push } = setup({ now: NOW + 4 * DAY });
    const days = Object.fromEntries(
      ['01', '02', '03', '04', '05', '06', '07', '08', '09'].map((d) => [
        d,
        { state: 'done' as const },
      ]),
    );
    push([habitDoc('floss', { name: 'Floss', createdAt: NOW - 90 * DAY })], {
      'floss_2026-10': days,
    });
    const stop = habits.showStreaks();
    TestBed.tick();
    server.log('floss_2026-09', { '30': { state: 'done' } });
    TestBed.tick();
    expect(server.logs()).toEqual(['floss_2026-10', 'floss_2026-09']);
    stop();
    TestBed.tick();
    expect(server.stopped()).toContain('floss_2026-09');
    expect(server.logs()).toEqual(['floss_2026-10']);
  });

  describe('a stale clock (review of #328)', () => {
    // 23:59:50 on Saturday 31 October in New York.
    const late = Date.parse('2026-11-01T03:59:50Z');
    const visible = (hidden: boolean) =>
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    afterEach(() => delete (document as { hidden?: boolean }).hidden);

    it('reads the day again when the app comes back after midnight', () => {
      const { habits, db, setNow, push } = setup({ now: late });
      push([habitDoc('floss', { name: 'Floss', createdAt: late - 9 * DAY })]);
      expect(habits.today()).toBe('2026-10-31');
      visible(true);
      document.dispatchEvent(new Event('visibilitychange'));
      // Away all night: the tick does not run in the background.
      setNow(late + 7 * 60 * 60_000);
      visible(false);
      document.dispatchEvent(new Event('visibilitychange'));
      TestBed.tick();
      expect(habits.today()).toBe('2026-11-01');
      habits.log(habits.toDo()[0], habits.today(), 'done');
      expect(lastWrite(db)).toMatchObject({
        path: 'users/u1/habitLogs/floss_2026-11',
        data: { month: '2026-11', days: { '01': { state: 'done' } } },
      });
    });

    it('puts a tick made on a screen drawn before the app went away on today', () => {
      const { habits, db, setNow, push } = setup({ now: late });
      push([habitDoc('floss', { name: 'Floss', createdAt: late - 9 * DAY })]);
      const floss = habits.toDo()[0];
      // Back after the night, tapped before anything has redrawn.
      setNow(late + 7 * 60 * 60_000);
      habits.log(floss, '2026-10-31', 'done');
      expect(lastWrite(db)).toMatchObject({
        path: 'users/u1/habitLogs/floss_2026-11',
        data: { days: { '01': { state: 'done' } } },
      });
      expect(habits.undoable()?.message).toBe('Floss: done');
      expect(habits.today()).toBe('2026-11-01');
    });

    it('puts a Yesterday? from a screen drawn before the app went away on yesterday', () => {
      const { habits, db, setNow, push } = setup({ now: late });
      push([habitDoc('floss', { name: 'Floss', createdAt: late - 9 * DAY })]);
      // The screen said yesterday of the 31st, the 30th; one tick more
      // than fresh, it is yesterday of the 1st.
      setNow(late + FRESH_MS + 1);
      habits.log(habits.toDo()[0], '2026-10-30', 'done');
      expect(lastWrite(db)).toMatchObject({
        path: 'users/u1/habitLogs/floss_2026-10',
        data: { days: { '31': { state: 'done' } } },
      });
      expect(habits.undoable()?.message).toBe('Floss: done yesterday');
    });

    it('means the day the screen showed when midnight comes between drawing and the tap', () => {
      const { habits, db, setNow, push } = setup({ now: late });
      push([habitDoc('floss', { name: 'Floss', createdAt: late - 9 * DAY })]);
      const floss = habits.toDo()[0];
      expect(habits.today()).toBe('2026-10-31');
      // Shown at 23:59:50 as today, tapped at 00:00:05.
      setNow(late + 15_000);
      habits.log(floss, '2026-10-31', 'done');
      expect(lastWrite(db)).toMatchObject({
        path: 'users/u1/habitLogs/floss_2026-10',
        data: { days: { '31': { state: 'done' } } },
      });
      // Yesterday now, and said so; the screen moves on to the 1st.
      expect(habits.undoable()?.message).toBe('Floss: done yesterday');
      expect(habits.today()).toBe('2026-11-01');
      // A Yesterday? shown for the 30th is two days back now: let go.
      db.set.mockClear();
      habits.log(floss, '2026-10-30', 'done');
      expect(db.set).not.toHaveBeenCalled();
    });
  });

  it('adds a daily, done-only habit with a generated id, offline as ever', () => {
    const { habits, db } = setup();
    const id = habits.add({ name: '  Stretch  ', time: '07:30' });
    const { path, data, merge } = lastWrite(db);
    expect(path).toBe(`users/u1/habits/${id}`);
    expect(id).toMatch(/^[A-Za-z0-9]{20}$/);
    expect(merge).toBe(false);
    expect(data).toEqual({
      name: 'Stretch',
      schedule: 'daily',
      time: '07:30',
      tz: 'America/New_York',
      answer: 'done',
      nudge: false,
      archived: false,
      createdAt: NOW,
      updatedAt: NOW,
      createdBy: 'user',
    });
    expect(habits.add({ name: '   ' })).toBeUndefined();
  });

  it('adds a weekly or monthly habit, and changes how often keeping its history (step 5)', () => {
    const { habits, db, push } = setup();
    const id = habits.add({ name: 'Gutters', schedule: 'monthly' });
    expect(lastWrite(db).data).toMatchObject({ name: 'Gutters', schedule: 'monthly' });
    expect(id).toBeDefined();
    // Not a schedule: daily, as the schema has no other.
    habits.add({ name: 'Odd', schedule: 'hourly' as never });
    expect(lastWrite(db).data).toMatchObject({ schedule: 'daily' });

    habits.setSchedule('floss', 'weekly');
    expect(lastWrite(db)).toEqual({
      path: 'users/u1/habits/floss',
      data: { schedule: 'weekly', times: 'DELETE', weekday: 'DELETE', updatedAt: NOW },
      merge: true,
    });
    // Twice a week (2026-11-23): written with it; a target on another
    // schedule, or of one, is none.
    habits.setSchedule('floss', 'weekly', 2);
    expect(lastWrite(db).data).toEqual({
      schedule: 'weekly',
      times: 2,
      weekday: 'DELETE',
      updatedAt: NOW,
    });
    habits.setSchedule('floss', 'monthly', 2);
    expect(lastWrite(db).data).toEqual({
      schedule: 'monthly',
      times: 'DELETE',
      weekday: 'DELETE',
      updatedAt: NOW,
    });
    habits.add({ name: 'Pots', schedule: 'weekly', times: 2 });
    expect(lastWrite(db).data).toMatchObject({ schedule: 'weekly', times: 2 });
    habits.add({ name: 'Bins', schedule: 'daily', times: 2 });
    expect(lastWrite(db).data).not.toHaveProperty('times');
    habits.setSchedule('floss', 'weekly');
    // Its ticks, read again as weeks: done Monday the 5th settles the week.
    push([habitDoc('floss', { name: 'Floss', schedule: 'weekly', createdAt: NOW - 30 * DAY })], {
      'floss_2026-10': { '01': { state: 'done' }, '05': { state: 'done' } },
    });
    const floss = habits.placed()[0];
    expect(floss).toMatchObject({ state: 'done', settledOn: '2026-10-05', due: false });
    expect(floss.streak).toEqual({ count: 2, complete: true });
    expect(habits.toDo()).toEqual([]);
    expect(habits.settled()).toEqual([]);
  });

  it('counts a weekly habit due until settled, then settled that day only (step 5)', () => {
    // Home's "N of M today" reads placed: due, and how its period stands.
    const { habits, push, setNow, server } = setup();
    push([habitDoc('pots', { name: 'Pots', schedule: 'weekly', createdAt: NOW - 30 * DAY })]);
    expect(habits.placed().map((h) => [h.due, h.state])).toEqual([[true, 'none']]);
    server.log('pots_2026-10', { '06': { state: 'skipped' } });
    TestBed.tick();
    expect(habits.placed().map((h) => [h.due, h.state, h.settledOn])).toEqual([
      [true, 'skipped', '2026-10-06'],
    ]);
    setNow(NOW + DAY);
    vi.advanceTimersByTime(TICK_MS);
    TestBed.tick();
    expect(habits.placed().map((h) => h.due)).toEqual([false]);
    expect(habits.placed()[0].yesterdayLoggable).toBe(false);
    // Monday the 12th, a new week: due again; last week's Sunday can
    // still be logged, though the skip settled that week already.
    setNow(NOW + 6 * DAY);
    vi.advanceTimersByTime(TICK_MS);
    TestBed.tick();
    expect(habits.placed().map((h) => [h.due, h.state])).toEqual([[true, 'none']]);
    expect(habits.placed()[0]).toMatchObject({ yesterdayLoggable: true, yesterdayOpen: false });
  });

  it('keeps a weekly habit to its own weekday: due, listed and logged on it only (2026-11-25)', () => {
    const { habits, db, push, setNow } = setup();
    const made = { schedule: 'weekly', createdAt: NOW - 30 * DAY };
    // Today is Tuesday the 6th.
    push([
      habitDoc('bins', { ...made, name: 'Bins', weekday: 'Tue' }),
      habitDoc('glass', { ...made, name: 'Glass', weekday: 'Wed' }),
      habitDoc('rec', { ...made, name: 'Recycling', weekday: 'Mon' }),
    ]);
    const by = (id: string) => habits.placed().find((h) => h.id === id)!;
    expect(by('bins')).toMatchObject({ weekday: 'Tue', due: true, nextDue: '2026-10-06' });
    expect(by('glass')).toMatchObject({ due: false, nextDue: '2026-10-07' });
    // Monday's yesterday can still be logged, for its own week.
    expect(by('rec')).toMatchObject({
      due: false,
      nextDue: '2026-10-12',
      yesterdayLoggable: true,
      yesterdayOpen: true,
    });
    expect(by('bins').yesterdayLoggable).toBe(false);
    expect(habits.toDo().map((h) => h.id)).toEqual(['bins']);
    // Not its day: refused here as by the assistant.
    habits.log(by('glass'), '2026-10-06', 'done');
    habits.log(by('bins'), '2026-10-05', 'done');
    expect(db.set).not.toHaveBeenCalled();
    habits.log(by('rec'), '2026-10-05', 'done');
    expect(lastWrite(db)).toMatchObject({
      path: 'users/u1/habitLogs/rec_2026-10',
      data: { days: { '05': { state: 'done' } } },
    });
    habits.log(by('bins'), '2026-10-06', 'done');
    expect(lastWrite(db).path).toBe('users/u1/habitLogs/bins_2026-10');
    // Wednesday: Glass due, Bins not, its Tuesday as yesterday.
    setNow(NOW + DAY);
    vi.advanceTimersByTime(TICK_MS);
    TestBed.tick();
    expect(habits.toDo().map((h) => h.id)).toEqual(['glass']);
    expect(by('bins')).toMatchObject({ due: false, yesterdayLoggable: true });
  });

  it('writes a weekly habit’s own day with its schedule, never with a target (2026-11-25)', () => {
    const { habits, db } = setup();
    habits.add({ name: 'Bins', schedule: 'weekly', weekday: 'Wed' });
    expect(lastWrite(db).data).toMatchObject({ schedule: 'weekly', weekday: 'Wed' });
    habits.add({ name: 'Run', schedule: 'daily', weekday: 'Wed' });
    expect(lastWrite(db).data).not.toHaveProperty('weekday');
    habits.add({ name: 'Pots', schedule: 'weekly', times: 2, weekday: 'Wed' });
    expect(lastWrite(db).data).toMatchObject({ times: 2 });
    expect(lastWrite(db).data).not.toHaveProperty('weekday');
    habits.setSchedule('bins', 'weekly', 1, 'Thu');
    expect(lastWrite(db).data).toEqual({
      schedule: 'weekly',
      times: 'DELETE',
      weekday: 'Thu',
      updatedAt: NOW,
    });
    habits.setSchedule('bins', 'weekly', 3, 'Thu');
    expect(lastWrite(db).data).toEqual({
      schedule: 'weekly',
      times: 3,
      weekday: 'DELETE',
      updatedAt: NOW,
    });
    habits.setSchedule('bins', 'daily', 1, 'Thu');
    expect(lastWrite(db).data).toEqual({
      schedule: 'daily',
      times: 'DELETE',
      weekday: 'DELETE',
      updatedAt: NOW,
    });
  });

  it('renames, sets or clears the time, and archives with merged writes', () => {
    const { habits, db } = setup();
    habits.rename('floss', ' Floss twice ');
    expect(lastWrite(db)).toEqual({
      path: 'users/u1/habits/floss',
      data: { name: 'Floss twice', updatedAt: NOW },
      merge: true,
    });
    habits.setTime('floss', '21:00');
    expect(lastWrite(db).data).toEqual({
      time: '21:00',
      tz: 'America/New_York',
      nudge: false,
      updatedAt: NOW,
    });
    habits.setTime('floss', '21:00', true);
    expect(lastWrite(db).data).toMatchObject({ time: '21:00', nudge: true });
    // A nudge needs a time: with none, it goes off with it.
    habits.setTime('floss', undefined, true);
    expect(lastWrite(db).data).toMatchObject({ time: 'DELETE', nudge: false });
    habits.archive('floss', true);
    expect(lastWrite(db).data).toEqual({ archived: true, updatedAt: NOW });
  });

  it('turns a nudge on only for a habit with a time, its time and zone left alone', () => {
    const { habits, db, push } = setup();
    push([
      habitDoc('floss', { name: 'Floss', time: '21:00', tz: 'Europe/London' }),
      habitDoc('run', { name: 'Run' }),
    ]);
    expect(habits.placed().find((h) => h.id === 'floss')?.nudge).toBe(false);
    db.set.mockClear();
    habits.setNudge('run', true);
    expect(db.set).not.toHaveBeenCalled();
    habits.setNudge('floss', true);
    expect(lastWrite(db)).toEqual({
      path: 'users/u1/habits/floss',
      data: { nudge: true, updatedAt: NOW },
      merge: true,
    });
    habits.setNudge('run', false);
    expect(lastWrite(db).data).toEqual({ nudge: false, updatedAt: NOW });
  });

  it('takes an archived habit off Right Now', () => {
    const { habits, server, push } = setup();
    push([habitDoc('floss', { name: 'Floss' })]);
    expect(habits.toDo()).toHaveLength(1);
    server.habits([habitDoc('floss', { name: 'Floss', archived: true })]);
    TestBed.tick();
    expect(habits.toDo()).toEqual([]);
    expect(habits.archived().map((h) => h.id)).toEqual(['floss']);
  });

  it('logs only today or yesterday', () => {
    const { habits, db, push } = setup();
    push([habitDoc('floss', { name: 'Floss' })]);
    habits.log(habits.placed()[0], '2026-10-04', 'done');
    expect(db.set).not.toHaveBeenCalled();
    habits.log(habits.placed()[0], '2026-10-05', 'skipped');
    expect(lastWrite(db).data).toMatchObject({ days: { '05': { state: 'skipped' } } });
    expect(habits.undoable()?.message).toBe('Floss: skipped yesterday');
  });

  it('shows a habit with another kind of answer, and ticks it done', () => {
    const { habits, db, push } = setup();
    push([habitDoc('mood', { name: 'Mood', answer: 'choice', choices: ['good', 'low'] })]);
    expect(habits.toDo().map((h) => h.id)).toEqual(['mood']);
    habits.log(habits.toDo()[0], '2026-10-06', 'done');
    expect(lastWrite(db).path).toBe('users/u1/habitLogs/mood_2026-10');
  });

  describe('a write the server refuses (review of #327)', () => {
    beforeEach(() => vi.spyOn(console, 'error').mockImplementation(() => undefined));

    it('says which habit and day, logs it, and leaves no Undo for a tick that is gone', async () => {
      const { habits, db, push } = setup();
      push([habitDoc('floss', { name: 'Floss' })]);
      db.refuse('users/u1/habitLogs/floss_2026-10');
      habits.log(habits.toDo()[0], '2026-10-06', 'done');
      expect(habits.undoable()?.message).toBe('Floss: done');
      await settle();
      TestBed.tick();
      expect(habits.refusals()).toEqual([
        {
          key: 'log:floss:2026-10-06',
          habit: 'floss',
          day: '2026-10-06',
          name: 'Floss',
          message: 'Floss could not be saved for today.',
        },
      ]);
      expect(console.error).toHaveBeenCalledWith('habit write failed', expect.any(Error));
      // Firestore puts the cache back: nothing claims the tick was made.
      expect(habits.undoable()).toBeNull();
      expect(habits.toDo().map((h) => h.id)).toEqual(['floss']);
      expect(db.set).toHaveBeenCalledTimes(1);
    });

    it('sends the same write again on Try again, and says so again if refused', async () => {
      const { habits, db, push } = setup();
      push([habitDoc('floss', { name: 'Floss' })]);
      // Refused every time.
      db.refuse('users/u1/habitLogs/floss_2026-10');
      habits.log(habits.toDo()[0], '2026-10-05', 'skipped');
      await settle();
      expect(habits.refusals()[0].message).toBe('Floss could not be saved for yesterday.');
      const first = db.set.mock.lastCall!;
      habits.retry('log:floss:2026-10-05');
      expect(db.set).toHaveBeenCalledTimes(2);
      expect(db.set.mock.lastCall).toEqual(first);
      // Sent, and not refused yet: the line is put away meanwhile.
      expect(habits.refusals()).toEqual([]);
      await settle();
      expect(habits.refusals().map((r) => r.key)).toEqual(['log:floss:2026-10-05']);
    });

    it('clears the line once the same thing is next saved', async () => {
      const { habits, db, push } = setup();
      push([habitDoc('floss', { name: 'Floss' }), habitDoc('run', { name: 'Run' })]);
      refuseOnce(db, 'users/u1/habitLogs/floss_2026-10', 'users/u1/habitLogs/run_2026-10');
      const [floss, run] = habits.placed();
      habits.log(floss, '2026-10-06', 'done');
      habits.log(run, '2026-10-06', 'done');
      await settle();
      expect(habits.refusals().map((r) => r.name)).toEqual(['Floss', 'Run']);
      // Ticked again by hand, and saved this time.
      habits.log(floss, '2026-10-06', 'done');
      await settle();
      expect(habits.refusals().map((r) => r.name)).toEqual(['Run']);
      habits.dismiss('log:run:2026-10-06');
      expect(habits.refusals()).toEqual([]);
      expect(db.set).toHaveBeenCalledTimes(3);
    });

    it('says nothing of a write waiting offline', async () => {
      const { habits, db, push } = setup();
      push([habitDoc('floss', { name: 'Floss' })]);
      db.offline();
      habits.log(habits.toDo()[0], '2026-10-06', 'done');
      await settle();
      vi.advanceTimersByTime(60_000);
      await settle();
      expect(habits.refusals()).toEqual([]);
      expect(console.error).not.toHaveBeenCalled();
    });

    it('names a refused habit, or a refused change to one', async () => {
      const { habits, db, push } = setup();
      push([habitDoc('floss', { name: 'Floss' })]);
      // The two writes to come, a habit made and a habit changed, refused.
      db.refuse(/^users\/u1\/habits\//);
      const id = habits.add({ name: 'Stretch' })!;
      habits.rename('floss', 'Floss twice');
      await settle();
      expect(habits.refusals().map((r) => [r.key, r.message])).toEqual([
        [`habit:${id}`, 'Stretch could not be saved.'],
        ['habit:floss', 'The change to Floss could not be saved.'],
      ]);
    });
  });
  describe('answers (step 6, 2026-11-22)', () => {
    afterEach(() => localStorage.clear());
    const mood = () =>
      habitDoc('mood', { name: 'Mood', answer: 'choice', choices: ['calm', 'tired', 'cross'] });
    const keys = () => TestBed.inject(NoteKeyService) as unknown as FakeNoteKeys;

    it('seals a choice with the note key before it is written, and opens it to show', () => {
      const { habits, db, push } = setup();
      const key = newDataKey();
      keys().key.set(key);
      push([mood()]);
      habits.log(habits.toDo()[0], '2026-10-06', 'done', { text: 'calm' });
      const { data } = lastWrite(db) as {
        data: { days: Record<string, { state: string; answer: string; noteId: string }> };
      };
      const entry = data.days['06'];
      expect(entry.state).toBe('done');
      expect(entry.noteId).toBe('DELETE');
      expect(entry.answer.startsWith('mg1.')).toBe(true);
      expect(entry.answer).not.toContain('calm');
      expect(openHabitAnswer(key, 'u1', 'mood', '2026-10-06', entry.answer)).toBe('calm');
      expect(habits.undoable()?.message).toBe('Mood: calm');
      // Heard back from the cache, sealed as written.
      TestBed.tick();
      expect(habits.placed()[0].todayAnswer).toEqual({ text: 'calm' });
      expect(habits.placed()[0].strip.at(-1)?.answer).toEqual({ text: 'calm' });
    });

    it('cleans a line of text to one line, and takes an empty one as done with none', () => {
      const { habits, db, push } = setup();
      const key = newDataKey();
      keys().key.set(key);
      push([habitDoc('walk', { name: 'Walk', answer: 'text' })]);
      habits.log(habits.toDo()[0], '2026-10-06', 'done', { text: '  to the\nriver ' });
      const sealed = (lastWrite(db).data as { days: Record<string, { answer: string }> }).days['06']
        .answer;
      expect(openHabitAnswer(key, 'u1', 'walk', '2026-10-06', sealed)).toBe('to the river');
      habits.log(habits.placed()[0], '2026-10-06', 'done', { text: '   ' });
      expect(lastWrite(db).data).toMatchObject({ days: { '06': { answer: 'DELETE' } } });
    });

    it('without the key, writes the tick at once and holds the answer, then seals it in', () => {
      const { habits, db, push } = setup();
      push([mood()]);
      habits.log(habits.toDo()[0], '2026-10-06', 'done', { text: 'tired' });
      // The tick goes now, with no answer and nothing plain.
      expect(lastWrite(db).data).toMatchObject({
        days: { '06': { state: 'done', at: NOW, answer: 'DELETE' } },
      });
      expect(JSON.stringify(db.set.mock.calls)).not.toContain('tired');
      // Held on the device, so a reload keeps it; the day shows it.
      expect(JSON.stringify(localStorage.getItem(HELD_ANSWERS_KEY))).toContain('tired');
      // The tick heard back from the cache.
      TestBed.tick();
      expect(habits.placed()[0].todayAnswer).toEqual({ text: 'tired', held: true });
      // The key comes: the answer is written, sealed, into that entry alone.
      const key = newDataKey();
      keys().key.set(key);
      TestBed.tick();
      const { data, merge } = lastWrite(db) as {
        data: { days: Record<string, Record<string, unknown>> };
        merge: boolean;
      };
      expect(merge).toBe(true);
      expect(Object.keys(data.days['06'])).toEqual(['answer']);
      expect(
        openHabitAnswer(key, 'u1', 'mood', '2026-10-06', String(data.days['06']['answer'])),
      ).toBe('tired');
      expect(localStorage.getItem(HELD_ANSWERS_KEY)).toBe('{}');
    });

    it('keeps a held answer across a reload, and lets it go once its tick has changed', () => {
      localStorage.setItem(
        HELD_ANSWERS_KEY,
        JSON.stringify({
          'mood_2026-10-06': {
            uid: 'u1',
            habit: 'mood',
            day: '2026-10-06',
            kind: 'choice',
            text: 'cross',
            at: NOW - 1000,
          },
        }),
      );
      const { habits, db, server, push } = setup();
      push([mood()], { 'mood_2026-10': { '06': { state: 'done', at: NOW - 1000 } } });
      expect(habits.placed()[0].todayAnswer).toEqual({ text: 'cross', held: true });
      // Ticked again on another device meanwhile: a different moment.
      server.log('mood_2026-10', { '06': { state: 'done', at: NOW } });
      TestBed.tick();
      const writes = db.set.mock.calls.length;
      keys().key.set(newDataKey());
      TestBed.tick();
      expect(db.set.mock.calls.length).toBe(writes);
      expect(localStorage.getItem(HELD_ANSWERS_KEY)).toBe('{}');
      // Said where it had been shown, until dismissed (review of #332).
      expect(habits.lostAnswers().map((l) => l.message)).toEqual([
        'Your answer for Mood today was not kept: the day was changed elsewhere.',
      ]);
      habits.dismissLost(habits.lostAnswers()[0].key);
      expect(habits.lostAnswers()).toEqual([]);
    });

    it('drops a held answer or a draft stored without a uid on load (review of #332)', () => {
      localStorage.setItem(
        HELD_ANSWERS_KEY,
        JSON.stringify({
          'mood_2026-10-06': {
            habit: 'mood',
            day: '2026-10-06',
            kind: 'choice',
            text: 'calm',
            at: NOW,
          },
          'mood_2026-10-05': {
            uid: 'u1',
            habit: 'mood',
            day: '2026-10-05',
            kind: 'choice',
            text: 'tired',
            at: NOW - DAY,
          },
        }),
      );
      localStorage.setItem(
        ANSWER_DRAFTS_KEY,
        JSON.stringify({
          'walk_2026-10-06': { text: 'whose?' },
          'walk_2026-10-05': { uid: 'u1', text: 'mine' },
        }),
      );
      const { habits } = setup();
      const held = JSON.parse(localStorage.getItem(HELD_ANSWERS_KEY)!);
      expect(Object.keys(held)).toEqual(['mood_2026-10-05']);
      expect(habits.draft('walk', '2026-10-06')).toBe('');
      expect(habits.draft('walk', '2026-10-05')).toBe('mine');
      expect(Object.keys(JSON.parse(localStorage.getItem(ANSWER_DRAFTS_KEY)!))).toEqual([
        'walk_2026-10-05',
      ]);
    });

    it('holds an answer given before the gardener is known under his uid once he is', () => {
      const { habits, auth, push } = setup();
      push([mood()]);
      const h = habits.toDo()[0];
      auth.set(undefined);
      TestBed.tick();
      habits.log(h, '2026-10-06', 'done', { text: 'calm' });
      // Nothing stored without its owner.
      expect(localStorage.getItem(HELD_ANSWERS_KEY) ?? '{}').not.toContain('calm');
      auth.set({ uid: 'u1' } as User);
      TestBed.tick();
      const held = JSON.parse(localStorage.getItem(HELD_ANSWERS_KEY)!);
      expect(held['mood_2026-10-06']).toMatchObject({ uid: 'u1', text: 'calm' });
    });

    it('keeps a held answer while its tick’s refusal stands, so Try again can carry it', async () => {
      const { habits, db, push } = setup();
      push([mood()]);
      db.refuse('users/u1/habitLogs/mood_2026-10');
      habits.log(habits.toDo()[0], '2026-10-06', 'done', { text: 'tired' });
      await settle();
      expect(habits.refusals()).toHaveLength(1);
      // The cache undid the tick; the day is empty when heard.
      TestBed.tick();
      expect(habits.placed()[0].today).toBeUndefined();
      keys().key.set(newDataKey());
      TestBed.tick();
      expect(habits.lostAnswers()).toEqual([]);
      expect(localStorage.getItem(HELD_ANSWERS_KEY)).toContain('tired');
    });

    it('puts a held answer back on hold with Undo, and drops it on a skip', () => {
      const { habits, push } = setup();
      push([mood()], { 'mood_2026-10': { '06': { state: 'done', at: NOW } } });
      habits.log(habits.placed()[0], '2026-10-06', 'done', { text: 'calm' });
      habits.log(habits.placed()[0], '2026-10-06', 'skipped');
      expect(localStorage.getItem(HELD_ANSWERS_KEY)).toBe('{}');
      habits.undo();
      expect(localStorage.getItem(HELD_ANSWERS_KEY)).toContain('calm');
    });

    it('shows a sealed answer this device cannot open as sealed', () => {
      const { habits, push } = setup();
      keys().key.set(newDataKey());
      const other = sealHabitAnswer(newDataKey(), 'u1', 'mood', '2026-10-06', 'choice', 'calm');
      push([mood()], { 'mood_2026-10': { '06': { state: 'done', at: NOW, answer: other } } });
      expect(habits.placed()[0].todayAnswer).toEqual({ sealed: true });
    });

    it('shows what each day holds whatever the kind now, and a note entry by its id', () => {
      const { habits, push } = setup();
      const key = newDataKey();
      keys().key.set(key);
      const calm = sealHabitAnswer(key, 'u1', 'mood', '2026-10-05', 'choice', 'calm');
      push([habitDoc('mood', { name: 'Mood' })], {
        'mood_2026-10': {
          '05': { state: 'done', at: NOW - DAY, answer: calm },
          '06': { state: 'done', at: NOW, noteId: 'entry1' },
        },
      });
      expect(habits.placed()[0].yesterdayAnswer).toEqual({ text: 'calm' });
      expect(habits.placed()[0].todayAnswer).toEqual({ noteId: 'entry1' });
    });

    it('makes and changes what a habit is answered with, its history left as it is', () => {
      const { habits, db, push } = setup();
      const id = habits.add({ name: 'Mood', answer: 'choice', choices: [' calm ', 'tired'] })!;
      expect(db.set.mock.lastCall![1]).toMatchObject({
        answer: 'choice',
        choices: ['calm', 'tired'],
      });
      expect(
        habits.add({ name: 'Bad', answer: 'choice', choices: ['calm', 'Calm'] }),
      ).toBeUndefined();
      expect(habits.add({ name: 'Bad', answer: 'note' })).toBeUndefined();
      push([habitDoc(id, { name: 'Mood', answer: 'choice', choices: ['calm', 'tired'] })]);
      const writes = db.set.mock.calls.length;
      habits.setAnswer(id, 'note', undefined, 'tmpl');
      expect(lastWrite(db)).toMatchObject({
        path: `users/u1/habits/${id}`,
        merge: true,
        data: { answer: 'note', choices: 'DELETE', template: 'tmpl' },
      });
      habits.setAnswer(id, 'choice', ['only one']);
      expect(db.set.mock.calls.length).toBe(writes + 1);
      // No log was written by the change.
      expect(db.set.mock.calls.some(([path]) => String(path).includes('habitLogs'))).toBe(false);
    });

    it('opens a note habit’s entry from its template, marking the day done at the tap', () => {
      const use = vi.fn(() => ({ id: 'entry1', text: 'Journal\n\n' }));
      const openNote = vi.fn();
      const navigate = vi.fn(async () => true);
      const { habits, db, push } = setup({
        providers: [
          { provide: TemplatesService, useValue: { use } },
          { provide: CaptureService, useValue: { openNote } },
          { provide: Router, useValue: { navigate } },
        ],
      });
      push([habitDoc('journal', { name: 'Journal', answer: 'note', template: 'tmpl' })]);
      expect(habits.logNote(habits.toDo()[0], '2026-10-06')).toEqual({
        id: 'entry1',
        text: 'Journal\n\n',
      });
      expect(use).toHaveBeenCalledWith('tmpl');
      expect(lastWrite(db).data).toMatchObject({
        days: { '06': { state: 'done', noteId: 'entry1', answer: 'DELETE' } },
      });
      expect(openNote).toHaveBeenCalledWith('entry1', 'Journal\n\n');
      expect(navigate).toHaveBeenCalledWith(['/n', 'entry1']);
    });

    it('makes no second entry for a second tap, or for a day that holds one (review of #332)', () => {
      let n = 0;
      const use = vi.fn(() => ({ id: `entry${++n}`, text: 'Journal\n\n' }));
      const navigate = vi.fn(async () => true);
      const { habits, db, server } = setup({
        providers: [
          { provide: TemplatesService, useValue: { use } },
          { provide: CaptureService, useValue: { openNote: vi.fn() } },
          { provide: Router, useValue: { navigate } },
        ],
      });
      // The habits heard, the day's log not yet: the tick is not heard back.
      server.habits([habitDoc('journal', { name: 'Journal', answer: 'note', template: 'tmpl' })]);
      TestBed.tick();
      const h = habits.toDo()[0];
      habits.logNote(h, '2026-10-06');
      expect(habits.undoable()?.message).toBe('Journal: done · Undo keeps the entry');
      const writes = db.set.mock.calls.length;
      // Tapped again before the tick is heard back.
      expect(habits.logNote(h, '2026-10-06')).toBeUndefined();
      expect(use).toHaveBeenCalledTimes(1);
      expect(db.set.mock.calls.length).toBe(writes);
      expect(navigate).toHaveBeenLastCalledWith(['/n', 'entry1']);
      // Heard back with its entry, as the server holds it: still none.
      db.serve('users/u1/habitLogs/journal_2026-10');
      TestBed.tick();
      expect(habits.placed()[0].todayAnswer).toEqual({ noteId: 'entry1' });
      expect(habits.logNote(habits.placed()[0], '2026-10-06')).toBeUndefined();
      expect(use).toHaveBeenCalledTimes(1);
      // Cleared, the entry stays in his notes, and says so.
      habits.clear(habits.placed()[0], '2026-10-06');
      expect(habits.undoable()?.message).toBe(
        'Journal: cleared today · the entry stays in your notes',
      );
      expect(db.set.mock.calls.some((c) => String(c[0]).includes('/notes/'))).toBe(false);
    });

    it('makes a habit the app makes itself at its id, nudged, in its zone (#324 step 7)', () => {
      const { habits, db } = setup();
      expect(
        habits.add({
          id: 'journal-r1',
          name: 'Feelings journal: breakfast',
          time: '08:00',
          tz: 'Europe/London',
          answer: 'note',
          template: 'feel',
          nudge: true,
        }),
      ).toBe('journal-r1');
      expect(lastWrite(db)).toMatchObject({
        path: 'users/u1/habits/journal-r1',
        merge: false,
        data: { time: '08:00', tz: 'Europe/London', nudge: true, answer: 'note', template: 'feel' },
      });
      // A nudge needs a time; an id a habit cannot have is generated instead.
      habits.add({ id: 'bad_id', name: 'Any time', nudge: true });
      const { path, data } = lastWrite(db) as { path: string; data: { nudge: boolean } };
      expect(path).not.toContain('bad_id');
      expect(data.nudge).toBe(false);
    });

    it('makes a habit, or marks a day, only where the server holds none (review of #333)', async () => {
      const { habits, db, server } = setup();
      server.habits([]);
      TestBed.tick();
      const habit = 'users/u1/habits/journal-r1';
      const made = {
        id: 'journal-r1',
        name: 'Feelings journal: breakfast',
        time: '08:00',
        answer: 'note' as const,
        template: 'feel',
        nudge: true,
      };
      await expect(habits.addIfAbsent(made)).resolves.toBe(true);
      expect(db.server.get(habit)).toMatchObject({ name: 'Feelings journal: breakfast' });
      // Renamed on another device, not heard here: left as it is.
      db.server.set(habit, { ...db.server.get(habit)!, name: 'Breakfast' });
      await expect(habits.addIfAbsent(made)).resolves.toBe(false);
      expect(db.server.get(habit)!['name']).toBe('Breakfast');
      // A day is marked, merged into its month, only while it holds nothing.
      const log = 'users/u1/habitLogs/journal-r1_2026-10';
      const skipped = { state: 'skipped', at: fakeStamp(0) };
      db.server.set(log, { habit: 'journal-r1', month: '2026-10', days: { '05': skipped } });
      await expect(habits.markDoneIfEmpty('journal-r1', '2026-10-06')).resolves.toBe(true);
      expect(db.server.get(log)!['days']).toEqual({
        '05': skipped,
        '06': { state: 'done', at: fakeStamp(NOW) },
      });
      const entry = { state: 'done', at: fakeStamp(0), noteId: 'entry1' };
      db.server.set(log, { days: { '06': entry } });
      await expect(habits.markDoneIfEmpty('journal-r1', '2026-10-06')).resolves.toBe(false);
      expect(db.server.get(log)).toEqual({ days: { '06': entry } });
      // Offline, neither can read the server: each rejects, writing nothing.
      db.server.delete(log);
      db.offline();
      await expect(habits.markDoneIfEmpty('journal-r1', '2026-10-06')).rejects.toMatchObject({
        code: 'unavailable',
      });
      await expect(habits.addIfAbsent({ ...made, id: 'journal-r2' })).rejects.toMatchObject({
        code: 'unavailable',
      });
      expect(db.server.has(log)).toBe(false);
      expect(db.server.has('users/u1/habits/journal-r2')).toBe(false);
    });

    it('keeps a line being typed on the device until it is saved', () => {
      const { habits, push } = setup();
      push([habitDoc('walk', { name: 'Walk', answer: 'text' })]);
      habits.setDraft('walk', '2026-10-06', 'half way');
      expect(habits.draft('walk', '2026-10-06')).toBe('half way');
      expect(localStorage.getItem(ANSWER_DRAFTS_KEY)).toContain('half way');
      habits.log(habits.toDo()[0], '2026-10-06', 'done', { text: 'half way' });
      expect(habits.draft('walk', '2026-10-06')).toBe('');
    });

    it('takes only an answer a habit can hold (answerFields)', () => {
      expect(answerFields('done', undefined, undefined)).toEqual({ answer: 'done' });
      expect(answerFields('text', ['x'], 't')).toEqual({ answer: 'text' });
      expect(answerFields('choice', ['a', 'b'], undefined)).toEqual({
        answer: 'choice',
        choices: ['a', 'b'],
      });
      expect(answerFields('choice', ['a'], undefined)).toBeUndefined();
      expect(answerFields('note', undefined, 't')).toEqual({ answer: 'note', template: 't' });
      expect(answerFields('note', undefined, undefined)).toBeUndefined();
    });
  });
});

describe('Noticed (step 8 of #324, 2026-12-02)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
  });
  afterEach(() => {
    vi.useRealTimers();
    localStorage.clear();
  });

  const done = { state: 'done' as const };
  /** Done on each of `days` of a month log, "01" to "31". */
  const doneOn = (...days: string[]) => Object.fromEntries(days.map((d) => [d, done]));
  /** Six done days to yesterday, the 5th of October: a tick today makes seven. */
  const sixDays = (id: string) => ({
    [`${id}_2026-09`]: doneOn('30'),
    [`${id}_2026-10`]: doneOn('01', '02', '03', '04', '05'),
  });

  it('says a seventh day running once, from the tick made here, with a leaf', () => {
    const { habits, db, push } = setup();
    push([habitDoc('floss', { name: 'Floss' })], sixDays('floss'));
    habits.log(habits.placed()[0], '2026-10-06', 'done');
    // The write is made and never waited on; offline or not, the line
    // is worked out from what is held, with the tick laid over it.
    expect(db.set).toHaveBeenCalledTimes(1);
    TestBed.tick();
    expect(habits.notice()).toEqual({
      habit: 'floss',
      day: '2026-10-06',
      name: 'Floss',
      line: 'Floss: seven in a row. The moss has noticed.',
    });
    expect(habits.placed()[0].strip.map((d) => d.milestone)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      7,
    ]);
    const kept = JSON.parse(localStorage.getItem(HABIT_NOTICES_KEY)!);
    expect(kept.u1).toMatchObject({
      day: '2026-10-06',
      said: ['floss|milestone|7|2026-10-06'],
      last: { floss: 'daily-7-c' },
    });
  });

  it('shows the line offline as online', () => {
    const { habits, db, push } = setup();
    push([habitDoc('floss', { name: 'Floss' })], sixDays('floss'));
    db.offline();
    habits.log(habits.placed()[0], '2026-10-06', 'done');
    TestBed.tick();
    expect(habits.notice()?.line).toBe('Floss: seven in a row. The moss has noticed.');
  });

  it('says one line a day: a second moment that day gets its leaf only', () => {
    const { habits, push, setNow } = setup();
    push(
      [
        habitDoc('floss', { name: 'Floss' }),
        habitDoc('walk', { name: 'Walk' }),
        // Made on the 1st, so its whole history is in October's log.
        habitDoc('read', { name: 'Read', createdAt: NOW - 5 * DAY }),
      ],
      {
        ...sixDays('floss'),
        ...sixDays('walk'),
        'read_2026-10': doneOn('01', '02', '03', '04', '05', '06'),
      },
    );
    const by = (id: string) => habits.placed().find((h) => h.id === id)!;
    habits.log(by('floss'), '2026-10-06', 'done');
    habits.log(by('walk'), '2026-10-06', 'done');
    TestBed.tick();
    expect(habits.notice()?.habit).toBe('floss');
    expect(by('walk').strip[6].milestone).toBe(7);
    // The next day, the first moment speaks.
    setNow(NOW + DAY);
    vi.advanceTimersByTime(TICK_MS);
    TestBed.tick();
    expect(habits.notice()).toBeNull();
    habits.log(by('read'), '2026-10-07', 'done');
    TestBed.tick();
    expect(habits.notice()).toMatchObject({
      habit: 'read',
      line: 'Read: a whole week, every day of it.',
    });
  });

  it('takes the line back with Undo, so ticking again says it again', () => {
    const { habits, push } = setup();
    push([habitDoc('floss', { name: 'Floss' })], sixDays('floss'));
    habits.log(habits.placed()[0], '2026-10-06', 'done');
    TestBed.tick();
    expect(habits.notice()).not.toBeNull();
    habits.undo();
    TestBed.tick();
    expect(habits.notice()).toBeNull();
    expect(JSON.parse(localStorage.getItem(HABIT_NOTICES_KEY)!).u1).toEqual({
      day: '2026-10-06',
      said: [],
      last: {},
    });
    habits.log(habits.placed()[0], '2026-10-06', 'done');
    TestBed.tick();
    expect(habits.notice()?.line).toBe('Floss: seven in a row. The moss has noticed.');
  });

  it('keeps the line for a reload, and puts it away for good', () => {
    const first = setup();
    first.push([habitDoc('floss', { name: 'Floss' })], sixDays('floss'));
    first.habits.log(first.habits.placed()[0], '2026-10-06', 'done');
    TestBed.tick();
    const logs = { ...sixDays('floss') };
    logs['floss_2026-10'] = { ...logs['floss_2026-10'], '06': done };
    // A reload: the same device, a new app.
    TestBed.resetTestingModule();
    const again = setup();
    again.push([habitDoc('floss', { name: 'Floss' })], logs);
    expect(again.habits.notice()?.line).toBe('Floss: seven in a row. The moss has noticed.');
    again.habits.putNoticeAway();
    expect(again.habits.notice()).toBeNull();
    TestBed.resetTestingModule();
    const later = setup();
    later.push([habitDoc('floss', { name: 'Floss' })], logs);
    expect(later.habits.notice()).toBeNull();
    // Put away is still a line said today: another moment is leaf only.
    expect(later.habits.placed()[0].strip[6].milestone).toBe(7);
  });

  it('says nothing for a day logged elsewhere, though its leaf shows', () => {
    const { habits, push } = setup();
    const logs = { ...sixDays('floss') };
    logs['floss_2026-10'] = { ...logs['floss_2026-10'], '06': done };
    push([habitDoc('floss', { name: 'Floss' })], logs);
    expect(habits.notice()).toBeNull();
    expect(habits.placed()[0].strip[6].milestone).toBe(7);
  });

  it('reads one habit back while its Undo stands, and lets the month go after', () => {
    // Saturday 10 October: a run from 11 September, the strip reading
    // only October.
    const { habits, server, push } = setup({ now: NOW + 4 * DAY });
    const oct = doneOn('01', '02', '03', '04', '05', '06', '07', '08', '09');
    const sep = doneOn(...Array.from({ length: 20 }, (_, i) => String(11 + i)));
    push(
      [
        habitDoc('floss', { name: 'Floss', createdAt: NOW - 90 * DAY }),
        habitDoc('walk', { name: 'Walk', createdAt: NOW - 90 * DAY }),
      ],
      { 'floss_2026-10': oct, 'walk_2026-10': oct },
    );
    expect(server.logs()).toEqual(['floss_2026-10', 'walk_2026-10']);
    habits.log(habits.placed()[0], '2026-10-10', 'done');
    TestBed.tick();
    // Not known yet: nothing said, September asked for, for Floss alone.
    expect(habits.notice()).toBeNull();
    expect(server.logs()).toEqual(['floss_2026-10', 'walk_2026-10', 'floss_2026-09']);
    server.log('floss_2026-09', sep);
    TestBed.tick();
    expect(habits.notice()?.line).toBe('Floss: thirty days. Something has taken root.');
    expect(server.stopped()).toContain('floss_2026-09');
  });

  it('says nothing once the Undo has gone before the month came', () => {
    const { habits, server, push } = setup({ now: NOW + 4 * DAY });
    const oct = doneOn('01', '02', '03', '04', '05', '06', '07', '08', '09');
    push([habitDoc('floss', { name: 'Floss', createdAt: NOW - 90 * DAY })], {
      'floss_2026-10': oct,
    });
    habits.log(habits.placed()[0], '2026-10-10', 'done');
    TestBed.tick();
    expect(server.logs()).toContain('floss_2026-09');
    vi.advanceTimersByTime(UNDO_MS);
    TestBed.tick();
    expect(server.logs()).toEqual(['floss_2026-10']);
    expect(habits.notice()).toBeNull();
  });

  it('says nothing, and leaves no leaf, with Notice runs off; nothing with the module off', () => {
    const { habits, modules, push } = setup();
    push([habitDoc('floss', { name: 'Floss' })], sixDays('floss'));
    modules.configureHabits({ notice: false });
    habits.log(habits.placed()[0], '2026-10-06', 'done');
    TestBed.tick();
    expect(habits.notice()).toBeNull();
    expect(habits.placed()[0].strip[6].milestone).toBeUndefined();
    expect(localStorage.getItem(HABIT_NOTICES_KEY)).toBeNull();
    modules.configureHabits({ notice: true });
    habits.undo();
    habits.log(habits.placed()[0], '2026-10-06', 'done');
    TestBed.tick();
    expect(habits.notice()).not.toBeNull();
    modules.set('habits', false);
    TestBed.tick();
    expect(habits.notice()).toBeNull();
  });

  it('names the run that ended last while none runs, and only one that did', () => {
    const { habits, modules, push } = setup();
    const sep = doneOn('23', '24', '25', '26', '27', '28', '29', '30');
    push([habitDoc('meds', { name: 'Evening meds' }), habitDoc('new', { name: 'New' })], {
      'meds_2026-09': sep,
      'meds_2026-10': doneOn('01', '02', '03'),
    });
    const by = (id: string) => habits.placed().find((h) => h.id === id)!;
    expect(by('meds').streak).toEqual({ count: 0, complete: true });
    expect(by('meds').lastRun).toEqual({ count: 11, end: '2026-10-03' });
    expect(by('new').lastRun).toBeUndefined();
    modules.configureHabits({ notice: false });
    expect(by('meds').lastRun).toBeUndefined();
  });

  it('takes the line back when the server refuses the tick', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { habits, db, push } = setup();
    push([habitDoc('floss', { name: 'Floss' })], sixDays('floss'));
    refuseOnce(db, 'users/u1/habitLogs/floss_2026-10');
    habits.log(habits.placed()[0], '2026-10-06', 'done');
    TestBed.tick();
    await settle();
    TestBed.tick();
    expect(habits.notice()).toBeNull();
    expect(JSON.parse(localStorage.getItem(HABIT_NOTICES_KEY)!).u1.said).toEqual([]);
  });
  it('keeps a line through a clear or a skip and their Undo; the day stays spent (review of #379)', () => {
    const { habits, push } = setup();
    push([habitDoc('floss', { name: 'Floss' }), habitDoc('walk', { name: 'Walk' })], {
      ...sixDays('floss'),
      ...sixDays('walk'),
    });
    const by = (id: string) => habits.placed().find((h) => h.id === id)!;
    habits.log(by('floss'), '2026-10-06', 'done');
    TestBed.tick();
    const line = habits.notice()?.line;
    expect(line).toBe('Floss: seven in a row. The moss has noticed.');
    // Cleared: hidden, as the day is no longer done.
    habits.clear(by('floss'), '2026-10-06');
    TestBed.tick();
    expect(habits.notice()).toBeNull();
    // The day's one line was said: another moment now is leaf only.
    habits.log(by('walk'), '2026-10-06', 'done');
    TestBed.tick();
    expect(habits.notice()).toBeNull();
    expect(by('walk').strip[6].milestone).toBe(7);
    // Floss ticked again: the same line, as it was said.
    habits.log(by('floss'), '2026-10-06', 'done');
    TestBed.tick();
    expect(habits.notice()?.line).toBe(line);
    // A skip over it, then that skip's Undo: back, the line with it.
    habits.log(by('floss'), '2026-10-06', 'skipped');
    TestBed.tick();
    expect(habits.notice()).toBeNull();
    habits.undo();
    TestBed.tick();
    expect(habits.notice()?.line).toBe(line);
    // A clear's Undo too.
    habits.clear(by('floss'), '2026-10-06');
    TestBed.tick();
    habits.undo();
    TestBed.tick();
    expect(habits.notice()?.line).toBe(line);
    expect(JSON.parse(localStorage.getItem(HABIT_NOTICES_KEY)!).u1.said).toEqual([
      'floss|milestone|7|2026-10-06',
    ]);
  });

  it('shares one record with another tab: its line, and its put away (review of #379)', () => {
    const { habits, push } = setup();
    push([habitDoc('floss', { name: 'Floss' }), habitDoc('walk', { name: 'Walk' })], {
      ...sixDays('floss'),
      ...sixDays('walk'),
    });
    const by = (id: string) => habits.placed().find((h) => h.id === id)!;
    // Another tab said Walk's line today, after this one was opened.
    const other = {
      u1: {
        day: '2026-10-06',
        said: ['walk|milestone|7|2026-10-06'],
        last: { walk: 'daily-7-b' },
        shown: {
          habit: 'walk',
          day: '2026-10-06',
          on: '2026-10-06',
          key: 'walk|milestone|7|2026-10-06',
          line: 'Walk: a whole week, every day of it.',
        },
      },
    };
    localStorage.setItem(HABIT_NOTICES_KEY, JSON.stringify(other));
    // Its storage event is not needed for the budget: read afresh.
    habits.log(by('floss'), '2026-10-06', 'done');
    TestBed.tick();
    const kept = JSON.parse(localStorage.getItem(HABIT_NOTICES_KEY)!).u1;
    expect(kept.said).toEqual(['walk|milestone|7|2026-10-06']);
    expect(kept.shown.habit).toBe('walk');
    // Walk's own day: heard, and shown here too, once the event comes.
    habits.log(by('walk'), '2026-10-06', 'done');
    window.dispatchEvent(new StorageEvent('storage', { key: HABIT_NOTICES_KEY }));
    TestBed.tick();
    expect(habits.notice()?.line).toBe('Walk: a whole week, every day of it.');
    // Put away in the other tab: gone here.
    other.u1.shown = { ...other.u1.shown, away: true } as typeof other.u1.shown;
    localStorage.setItem(HABIT_NOTICES_KEY, JSON.stringify(other));
    window.dispatchEvent(new StorageEvent('storage', { key: HABIT_NOTICES_KEY }));
    TestBed.tick();
    expect(habits.notice()).toBeNull();
  });

  it('keeps its line when another tab leaves the record unreadable (review of #379)', () => {
    const { habits, push } = setup();
    push([habitDoc('floss', { name: 'Floss' })], sixDays('floss'));
    habits.log(habits.placed()[0], '2026-10-06', 'done');
    TestBed.tick();
    const line = habits.notice()?.line;
    expect(line).toBeTruthy();
    // Corrupt JSON written over it: passed over.
    localStorage.setItem(HABIT_NOTICES_KEY, '{not json');
    window.dispatchEvent(new StorageEvent('storage', { key: HABIT_NOTICES_KEY }));
    TestBed.tick();
    expect(habits.notice()?.line).toBe(line);
    // The whole store cleared in another tab (its key is null): the same.
    localStorage.clear();
    window.dispatchEvent(new StorageEvent('storage', { key: null }));
    TestBed.tick();
    expect(habits.notice()?.line).toBe(line);
  });

  it('keeps the line when the server refuses a clear of its day (review of #379)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { habits, db, push } = setup();
    push([habitDoc('floss', { name: 'Floss' })], sixDays('floss'));
    habits.log(habits.placed()[0], '2026-10-06', 'done');
    TestBed.tick();
    await settle();
    refuseOnce(db, 'users/u1/habitLogs/floss_2026-10');
    habits.clear(habits.placed()[0], '2026-10-06');
    TestBed.tick();
    await settle();
    TestBed.tick();
    expect(JSON.parse(localStorage.getItem(HABIT_NOTICES_KEY)!).u1.said).toEqual([
      'floss|milestone|7|2026-10-06',
    ]);
  });
});
