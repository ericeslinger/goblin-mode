import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import type { User } from 'firebase/auth';
import { AuthService } from '../auth.service';
import { DELETED, FakeDb } from '../testing/fake-db';
import { reminderDoc, remindersTestProviders } from '../testing/fakes';
import { REMINDERS_OPEN, RemindersService, TICK_MS, UNDO_MS } from './reminders.service';

const HOUR = 60 * 60 * 1000;
// 2026-10-06 10:00 in New York, a Tuesday.
const NOW = Date.parse('2026-10-06T14:00:00Z');

const LIST = 'users/u1/reminders';

function setup() {
  const db = new FakeDb();
  const user = signal<User | null | undefined>({ uid: 'u1' } as User);
  let now = NOW;
  TestBed.configureTestingModule({
    providers: [
      ...remindersTestProviders(db, () => now),
      { provide: AuthService, useValue: { user } },
    ],
  });
  const reminders = TestBed.inject(RemindersService);
  TestBed.tick();
  return {
    reminders,
    db,
    user,
    setNow: (t: number) => (now = t),
    /** u1's reminders on the server, as given. */
    push: (docs: ReturnType<typeof reminderDoc>[]) => db.load(LIST, docs),
  };
}

/** The data of the last write, with timestamps read back as millis. */
function lastWrite(db: FakeDb) {
  const [path, data, opts] = db.set.mock.lastCall!;
  const merge = opts?.merge;
  const plain = Object.fromEntries(
    Object.entries(data).map(([k, v]) => [
      k,
      (v as { toMillis?: () => number })?.toMillis?.() ?? v,
    ]),
  );
  return { path, data: plain, merge };
}

describe('RemindersService', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('says whether a delete was sent: not while the gardener is not known (review of #333)', () => {
    const { reminders, db, user } = setup();
    expect(reminders.remove('r1')).toBe(true);
    expect(db.delete).toHaveBeenCalledWith('users/u1/reminders/r1');
    user.set(undefined);
    expect(reminders.remove('r2')).toBe(false);
    expect(db.delete).toHaveBeenCalledTimes(1);
  });

  it('listens to open reminders and places them by section, soonest first', () => {
    const { reminders, db, push } = setup();
    expect(db.listeners()).toEqual([
      { path: LIST, query: REMINDERS_OPEN, opts: {}, stopped: false, failed: false },
    ]);
    expect(REMINDERS_OPEN).toEqual({ where: [['status', 'in', ['open', 'snoozed']]] });
    push([
      reminderDoc('someday', { text: 'learn the banjo' }),
      reminderDoc('soon', { text: 'card for nephew', dueAt: NOW + 48 * HOUR }),
      reminderDoc('today', { text: 'journal', dueAt: NOW + 2 * HOUR }),
      reminderDoc('late', { text: 'call the bank', dueAt: NOW - HOUR }),
      reminderDoc('snoozed', {
        text: 'water plants',
        status: 'snoozed',
        dueAt: NOW - 2 * HOUR,
        snoozedUntil: NOW + HOUR,
      }),
    ]);
    expect(reminders.placed().map((r) => [r.id, r.section])).toEqual([
      ['late', 'overdue'],
      ['snoozed', 'today'],
      ['today', 'today'],
      ['soon', 'soon'],
      ['someday', 'someday'],
    ]);
    expect(reminders.due().map((r) => r.id)).toEqual(['late', 'snoozed', 'today']);
  });

  it('moves items into Overdue as time passes', () => {
    const { reminders, push, setNow } = setup();
    push([reminderDoc('r1', { text: 'stretch', dueAt: NOW + 10_000 })]);
    expect(reminders.placed()[0].section).toBe('today');
    setNow(NOW + TICK_MS);
    vi.advanceTimersByTime(TICK_MS);
    expect(reminders.placed()[0].section).toBe('overdue');
  });

  it('adds a reminder with its time and push time', () => {
    const { reminders, db, push } = setup();
    reminders.add({ text: '  buy a card ', dueAt: NOW + HOUR });
    const { path, data, merge } = lastWrite(db);
    expect(path).toMatch(/^users\/u1\/reminders\/[A-Za-z0-9]{20}$/);
    expect(merge).toBe(false);
    expect(data).toEqual({
      text: 'buy a card',
      status: 'open',
      createdBy: 'user',
      dueAt: NOW + HOUR,
      nextFireAt: NOW + HOUR,
    });
  });

  it('adds at once when first made to add, before its listener starts (#40)', () => {
    const db = new FakeDb();
    TestBed.configureTestingModule({
      providers: [
        ...remindersTestProviders(db, () => NOW),
        { provide: AuthService, useValue: { user: signal({ uid: 'u1' } as User) } },
      ],
    });
    TestBed.inject(RemindersService).add({ text: 'Feelings', repeat: 'daily', at: '08:00' });
    expect(db.set.mock.lastCall![0]).toMatch(/^users\/u1\/reminders\//);
  });

  it('adds a Someday reminder with no times, and ignores empty text', () => {
    const { reminders, db, push } = setup();
    reminders.add({ text: '   ' });
    expect(db.set).not.toHaveBeenCalled();
    reminders.add({ text: 'learn the banjo' });
    expect(lastWrite(db).data).toEqual({
      text: 'learn the banjo',
      status: 'open',
      createdBy: 'user',
    });
  });

  it('adds a repeat at the chosen time, or 9 am when none is given', () => {
    const { reminders, db, push } = setup();
    const tonight = Date.parse('2026-10-07T01:00:00Z'); // 21:00 New York
    reminders.add({ text: 'journal', dueAt: tonight, repeat: 'daily' });
    expect(lastWrite(db).data['recurrence']).toEqual({
      freq: 'daily',
      time: '21:00',
      tz: 'America/New_York',
    });
    reminders.add({ text: 'stand-up', repeat: 'weekdays' });
    const tomorrow9 = Date.parse('2026-10-07T13:00:00Z');
    expect(lastWrite(db).data).toMatchObject({
      dueAt: tomorrow9,
      nextFireAt: tomorrow9,
      recurrence: { freq: 'weekdays', time: '09:00' },
    });
    // A time of day without a date, linked to a note (#40).
    reminders.add({ text: 'Feelings', repeat: 'daily', at: '18:30', noteId: 't1' });
    expect(lastWrite(db).data).toMatchObject({
      recurrence: { freq: 'daily', time: '18:30' },
      noteId: 't1',
    });
  });

  it('gives a project task a stage and tags, writing only those (2026-10-17)', () => {
    const { reminders, db, push } = setup();
    reminders.add({ text: 'mix glaze', noteId: 'pots', stage: 'bisque' });
    expect(lastWrite(db).data).toMatchObject({ noteId: 'pots', stage: 'bisque' });
    push([reminderDoc('r1', { text: 'mix glaze', stage: 'bisque', tags: ['gift'] })]);
    const [task] = reminders.reminders();
    expect(task).toMatchObject({ stage: 'bisque', tags: ['gift'] });
    reminders.setItem(task, { stage: 'plan', tags: [] });
    expect(lastWrite(db)).toEqual({
      path: 'users/u1/reminders/r1',
      data: { stage: 'plan', tags: [] },
      merge: true,
    });
    reminders.setItem(task, { stage: null });
    expect(lastWrite(db).data).toEqual({ stage: DELETED });
  });

  it('marks a one-off done, clearing its times, and undoes it', () => {
    const { reminders, db, push } = setup();
    push([reminderDoc('r1', { text: 'call the bank', dueAt: NOW - HOUR, nextFireAt: undefined })]);
    reminders.done(reminders.placed()[0]);
    expect(lastWrite(db)).toEqual({
      path: 'users/u1/reminders/r1',
      merge: true,
      data: { status: 'done', dueAt: DELETED, snoozedUntil: DELETED, nextFireAt: DELETED },
    });
    expect(reminders.undoable()?.message).toBe('Done');
    // Done is no longer open, so the query leaves it out.
    expect(reminders.reminders()).toEqual([]);
    reminders.undo();
    expect(lastWrite(db).data).toEqual({
      status: 'open',
      dueAt: NOW - HOUR,
      snoozedUntil: DELETED,
      nextFireAt: DELETED,
    });
    expect(reminders.undoable()).toBeNull();
  });

  it('moves a recurring reminder to its next time when done', () => {
    const { reminders, db, push } = setup();
    const due = Date.parse('2026-10-06T13:00:00Z');
    push([
      reminderDoc('r1', {
        text: 'stand-up',
        dueAt: due,
        recurrence: { freq: 'daily', time: '09:00', tz: 'America/New_York' },
      }),
    ]);
    reminders.done(reminders.placed()[0]);
    const next = due + 24 * HOUR;
    expect(lastWrite(db).data).toEqual({
      status: 'open',
      dueAt: next,
      snoozedUntil: DELETED,
      nextFireAt: next,
    });
    expect(reminders.undoable()?.message).toBe('Done until next time');
  });

  it('snoozes, and the undo offer expires', () => {
    const { reminders, db, push } = setup();
    push([reminderDoc('r1', { text: 'stretch', dueAt: NOW })]);
    reminders.snooze(reminders.placed()[0], NOW + HOUR);
    expect(lastWrite(db).data).toEqual({
      status: 'snoozed',
      dueAt: NOW,
      snoozedUntil: NOW + HOUR,
      nextFireAt: NOW + HOUR,
    });
    vi.advanceTimersByTime(UNDO_MS);
    expect(reminders.undoable()).toBeNull();
  });

  it('stops listening and forgets reminders on sign-out', () => {
    const { reminders, db, user, push } = setup();
    push([reminderDoc('r1', { text: 'stretch' })]);
    expect(reminders.reminders()).toHaveLength(1);
    user.set(null);
    TestBed.tick();
    expect(db.listeners(LIST)[0].stopped).toBe(true);
    expect(reminders.reminders()).toEqual([]);
    reminders.add({ text: 'too late' });
    expect(db.set).not.toHaveBeenCalled();
  });
});
