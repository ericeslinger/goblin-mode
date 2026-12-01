import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import type { User } from 'firebase/auth';
import { FEELINGS_TEMPLATE, FEELINGS_TIMES, HABIT_NAME_MAX } from '@mossgoblin/schema';
import { AuthService } from '../auth.service';
import { ModulesService } from '../modules/modules.service';
import { NotesService } from '../notes/notes.service';
import type { NoteRecord } from '../notes/notes.service';
import { RemindersService } from '../reminders/reminders.service';
import {
  type FakeModules,
  FakeNotes,
  habitDoc,
  habitLogData,
  habitsServer,
  noteRecord,
  reminderDoc,
  remindersTestProviders,
} from '../testing/fakes';
import { FakeDb } from '../testing/fake-db';
import { HabitsService } from './habits.service';
import {
  JOURNAL_OFFER_DISMISSED_KEY,
  JournalHabitsService,
  journalHabitId,
  journalNudgeNote,
  reminderDoneToday,
} from './journal-habits.service';
import { JournalOfferLine } from './journal-offer';
import { habitsConfig } from '@mossgoblin/schema';

const DAY = 24 * 60 * 60 * 1000;
// 2026-10-06 10:00 in New York, a Tuesday.
const NOW = Date.parse('2026-10-06T14:00:00Z');
const TZ = 'America/New_York';

const journal = (over: Partial<NoteRecord> = {}): NoteRecord => ({
  ...noteRecord('feel', FEELINGS_TEMPLATE.split('## Instructions')[0].trim()),
  kind: 'template',
  templateMode: 'entry',
  ...over,
});

const daily = (time: string) => ({ freq: 'daily', time, tz: TZ });

/** The journal's three reminders: breakfast done today, lunch and dinner still due. */
const journalReminders = (noteId = 'feel') => [
  reminderDoc('rb', {
    text: 'Feelings journal: breakfast',
    dueAt: Date.parse('2026-10-07T12:00:00Z'),
    recurrence: daily('08:00'),
    noteId,
  }),
  reminderDoc('rl', {
    text: 'Feelings journal: lunch',
    dueAt: Date.parse('2026-10-06T16:30:00Z'),
    recurrence: daily('12:30'),
    noteId,
  }),
  reminderDoc('rd', {
    text: 'Feelings journal: dinner',
    dueAt: Date.parse('2026-10-06T22:30:00Z'),
    recurrence: daily('18:30'),
    noteId,
  }),
];

function setup({ on = true, notes = [journal()] as NoteRecord[] } = {}) {
  // Held: the server answers a listener only when a spec says so.
  const db = new FakeDb({ held: true, now: () => NOW });
  const server = habitsServer(db);
  const fakeNotes = new FakeNotes();
  fakeNotes.signIn(notes);
  const auth = signal<User | null | undefined>({ uid: 'u1' } as User);
  TestBed.configureTestingModule({
    providers: [
      ...remindersTestProviders(db, () => NOW),
      { provide: AuthService, useValue: { user: auth } },
      { provide: NotesService, useValue: fakeNotes },
    ],
  });
  const modules = TestBed.inject(ModulesService) as unknown as FakeModules;
  if (on) modules.set('habits', true);
  TestBed.inject(RemindersService);
  const habits = TestBed.inject(HabitsService);
  const journals = TestBed.inject(JournalHabitsService);
  TestBed.tick();
  return {
    db,
    server,
    remindersService: TestBed.inject(RemindersService),
    habits,
    journals,
    modules,
    auth,
    /**
     * A snapshot of the reminders, as given; the store is bypassed, so
     * deletes do not echo.
     */
    reminders(docs: ReturnType<typeof reminderDoc>[]) {
      db.emit('users/u1/reminders', docs);
      TestBed.tick();
    },
    /** The habits' snapshot, then every log listened to as given, else empty. */
    habitDocs(
      docs: ReturnType<typeof habitDoc>[],
      logs: Record<string, Record<string, { state: 'done' | 'skipped' }>> = {},
      { heard = true } = {},
    ) {
      server.habits(docs);
      TestBed.tick();
      if (!heard) return;
      server.allLogs(logs);
      TestBed.tick();
    },
  };
}

/** Lets the writes' promises settle, then the effects run again. */
async function settle() {
  for (let i = 0; i < 5; i++) await Promise.resolve();
  TestBed.tick();
}

type Calls = { mock: { calls: unknown[][]; invocationCallOrder: number[] } };

/**
 * What the move asked to write, in order: plain sets, habits made only
 * if absent (`create`) and days marked only if empty (`mark`), both
 * transactions (`setIf`), and deletes.
 */
function writes(r: ReturnType<typeof setup>) {
  const of = (kind: (path: string) => string, fn: Calls, data: number) =>
    fn.mock.calls.map((c, i) => ({
      order: fn.mock.invocationCallOrder[i],
      what: `${kind(String(c[0]))} ${String(c[0]).replace('users/u1/', '')}`,
      data: c[data] as Record<string, unknown> | undefined,
    }));
  return [
    ...of(() => 'set', r.db.set, 1),
    ...of((path) => (path.includes('/habitLogs/') ? 'mark' : 'create'), r.db.setIf, 2),
    ...of(() => 'drop', r.db.delete, -1),
  ].sort((a, b) => a.order - b.order);
}

/**
 * Holds the transactions asked for until the returned call, as each
 * waits on the server's round trip; then they run as FakeDb runs them,
 * and so do those after.
 */
function roundTrips(db: FakeDb): () => void {
  const waiting: (() => void)[] = [];
  const run = db.setIf.getMockImplementation()!;
  db.setIf.mockImplementation(
    (...args) =>
      new Promise((resolve, reject) => waiting.push(() => run(...args).then(resolve, reject))),
  );
  return () => {
    db.setIf.mockImplementation(run);
    for (const go of waiting.splice(0)) go();
  };
}

/** The transactions of one kind the move asked for. */
const asked = (r: ReturnType<typeof setup>, kind: 'create' | 'mark') =>
  writes(r).filter((w) => w.what.startsWith(`${kind} `));

/** The derived habit of a journal reminder, as the move makes it. */
const movedHabit = (id: string, name: string, time: string) =>
  habitDoc(journalHabitId(id)!, {
    name,
    time,
    answer: 'note',
    template: 'feel',
    nudge: true,
    createdAt: NOW,
  });

/** The three habits, as heard back after the move. */
const movedHabits = () => [
  movedHabit('rb', 'Feelings journal: breakfast', '08:00'),
  movedHabit('rl', 'Feelings journal: lunch', '12:30'),
  movedHabit('rd', 'Feelings journal: dinner', '18:30'),
];

describe('A feelings journal’s reminders made habits (#324 step 7)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    localStorage.clear();
  });

  it('derives a habit id from a reminder’s, and none that a habit could not have', () => {
    expect(journalHabitId('AbC123')).toBe('journal-AbC123');
    expect(journalHabitId('with_underscore')).toBeUndefined();
    expect(journalHabitId('x'.repeat(60))).toBeUndefined();
  });

  it('reads a daily reminder done today from its next due time', () => {
    const r = { id: 'r', text: 't', status: 'open' as const, createdBy: 'user' as const };
    expect(
      reminderDoneToday({ ...r, dueAt: Date.parse('2026-10-07T12:00:00Z') }, '2026-10-06', TZ),
    ).toBe(true);
    expect(
      reminderDoneToday({ ...r, dueAt: Date.parse('2026-10-06T12:00:00Z') }, '2026-10-06', TZ),
    ).toBe(false);
    expect(
      reminderDoneToday(
        { ...r, status: 'snoozed', dueAt: Date.parse('2026-10-07T12:00:00Z') },
        '2026-10-06',
        TZ,
      ),
    ).toBe(false);
  });

  it('offers a feelings journal’s three daily reminders while Habits is on', () => {
    const r = setup();
    r.reminders(journalReminders());
    r.habitDocs([]);
    const [offer, ...more] = r.journals.offers();
    expect(more).toEqual([]);
    expect(offer.template.id).toBe('feel');
    expect(offer.message).toBe('Your feelings journal has three reminders. Make them habits?');
    expect(offer.reminders.map((x) => x.id)).toEqual(['rb', 'rl', 'rd']);
  });

  it('offers nothing while Habits is off, or before the habits are heard', () => {
    const off = setup({ on: false });
    off.reminders(journalReminders());
    expect(off.journals.offers()).toEqual([]);
    TestBed.resetTestingModule();
    const unheard = setup();
    unheard.reminders(journalReminders());
    expect(unheard.journals.offers()).toEqual([]);
  });

  it('is conservative: only daily, timed reminders to an entry template with a Moods line', () => {
    const r = setup({
      notes: [
        journal(),
        journal({ id: 'living', templateMode: 'living' }),
        journal({ id: 'gone', archived: true }),
        journal({ id: 'shut', locked: true }),
        { ...noteRecord('plain', 'Packing\n- socks'), kind: 'template' },
        { ...noteRecord('entry', 'Feelings\n\nMoods: [[calm]]'), fromTemplate: 'feel' },
      ],
    });
    r.reminders([
      reminderDoc('weekly', {
        text: 'Weekly',
        recurrence: { ...daily('08:00'), freq: 'weekly' },
        noteId: 'feel',
      }),
      reminderDoc('weekdays', {
        text: 'Weekdays',
        recurrence: { ...daily('08:00'), freq: 'weekdays' },
        noteId: 'feel',
      }),
      reminderDoc('once', { text: 'Once', dueAt: NOW, noteId: 'feel' }),
      reminderDoc('task', {
        text: 'Task',
        recurrence: daily('08:00'),
        noteId: 'feel',
        stage: 'doing',
      }),
      reminderDoc('bad_id', { text: 'Bad id', recurrence: daily('08:00'), noteId: 'feel' }),
      reminderDoc('loose', { text: 'Loose', recurrence: daily('08:00') }),
      ...['living', 'gone', 'shut', 'plain', 'entry', 'missing'].map((n) =>
        reminderDoc(`to-${n}`, { text: n, recurrence: daily('08:00'), noteId: n }),
      ),
    ]);
    r.habitDocs([]);
    expect(r.journals.offers()).toEqual([]);
  });

  it('accepting makes each habit only if absent; heard back, marks one done today and deletes', async () => {
    const r = setup();
    r.reminders(journalReminders());
    r.habitDocs([]);
    const offer = r.journals.offers()[0];
    const answer = roundTrips(r.db);
    void r.journals.accept(offer);
    // Being made: the offer says so and takes no second press.
    expect(r.journals.offers()[0].moving).toBe(true);
    // No delete before the habits are heard.
    TestBed.tick();
    expect(r.db.delete).not.toHaveBeenCalled();
    answer();
    await settle();
    // Made, and heard back at once as the server has them: the two
    // reminders not done today go; breakfast waits for its day's log.
    expect(writes(r).map((w) => w.what)).toEqual([
      'create habits/journal-rb',
      'create habits/journal-rl',
      'create habits/journal-rd',
      'drop reminders/rl',
      'drop reminders/rd',
    ]);
    expect(writes(r)[0].data).toMatchObject({
      name: 'Feelings journal: breakfast',
      schedule: 'daily',
      time: '08:00',
      tz: TZ,
      answer: 'note',
      template: 'feel',
      nudge: true,
      archived: false,
      createdBy: 'user',
    });
    // Gone from the offer at once, made only once if pressed again.
    expect(r.journals.offers()).toEqual([]);
    await r.journals.accept(offer);
    expect(asked(r, 'create')).toHaveLength(3);
    // No plain write; breakfast still a reminder until its day is heard.
    expect(r.db.set).not.toHaveBeenCalled();
    expect(r.db.delete).toHaveBeenCalledTimes(2);
    r.server.allLogs();
    await settle();
    const done = writes(r).slice(5);
    expect(done.map((w) => w.what)).toEqual([
      'mark habitLogs/journal-rb_2026-10',
      'drop reminders/rb',
    ]);
    expect(done[0].data).toMatchObject({
      habit: 'journal-rb',
      month: '2026-10',
      days: { '06': { state: 'done' } },
    });
    // The mark is made only while the server holds nothing for the 6th.
    const empty = r.db.setIf.mock.calls.at(-1)![1];
    expect(empty(undefined)).toBe(true);
    expect(empty(habitLogData({ '05': { state: 'done' } }))).toBe(true);
    expect(empty(habitLogData({ '06': { state: 'skipped' } }))).toBe(false);
    // No Undo is offered for the move's own mark.
    expect(r.habits.undoable()).toBeNull();
  });

  it('heard back, the habits finish the move once, with no second delete', async () => {
    const r = setup();
    r.reminders(journalReminders());
    r.habitDocs([]);
    await r.journals.accept(r.journals.offers()[0]);
    r.habitDocs(movedHabits(), { 'journal-rb_2026-10': { '06': { state: 'done' } } });
    await settle();
    expect(r.db.delete).toHaveBeenCalledTimes(3);
    // Heard again, a fresh snapshot of the same habits: no second delete.
    r.db.emit('users/u1/habits', movedHabits());
    await settle();
    expect(r.db.delete).toHaveBeenCalledTimes(3);
    expect(r.habits.toDo().map((h) => h.name)).toEqual([
      'Feelings journal: lunch',
      'Feelings journal: dinner',
    ]);
    expect(r.habits.settled().map((h) => h.name)).toEqual(['Feelings journal: breakfast']);
  });

  it('cut short after the habits: the next load deletes the reminders whose habits exist', () => {
    const r = setup();
    // The reminders and the habits both there, as a move cut short leaves them.
    r.reminders(journalReminders());
    r.habitDocs(
      [
        movedHabit('rl', 'Feelings journal: lunch', '12:30'),
        movedHabit('rd', 'Feelings journal: dinner', '18:30'),
      ],
      {},
    );
    expect(r.db.delete.mock.calls.map((c) => c[0])).toEqual([
      'users/u1/reminders/rl',
      'users/u1/reminders/rd',
    ]);
    // Breakfast had no habit yet: it is still offered, alone.
    expect(r.journals.offers()[0].reminders.map((x) => x.id)).toEqual(['rb']);
    expect(r.journals.offers()[0].message).toBe(
      'Your feelings journal has one reminder. Make it a habit?',
    );
    // Nothing logged for days not done.
    expect(r.db.set).not.toHaveBeenCalled();
  });

  it('cut short before the done mark: once the day is heard, it is marked only if the server holds nothing, then the delete', async () => {
    const r = setup();
    r.reminders(journalReminders());
    r.habitDocs([movedHabit('rb', 'Feelings journal: breakfast', '08:00')], {}, { heard: false });
    await settle();
    // The day's log not heard yet: nothing is marked or deleted.
    expect(writes(r)).toEqual([]);
    r.server.allLogs();
    await settle();
    expect(writes(r).map((w) => w.what)).toEqual([
      'mark habitLogs/journal-rb_2026-10',
      'drop reminders/rb',
    ]);
  });

  it('cut short after the done mark: the day is left as it is and the reminder deleted', async () => {
    const r = setup();
    r.reminders(journalReminders());
    r.habitDocs([movedHabit('rb', 'Feelings journal: breakfast', '08:00')], {
      'journal-rb_2026-10': { '06': { state: 'skipped' } },
    });
    await settle();
    expect(writes(r).map((w) => w.what)).toEqual(['drop reminders/rb']);
  });

  it('does nothing with a moved reminder while Habits is off', () => {
    const r = setup({ on: false });
    r.reminders(journalReminders());
    expect(r.db.delete).not.toHaveBeenCalled();
  });

  it('puts the offer away for good on this device, for this gardener', () => {
    const r = setup();
    r.reminders(journalReminders());
    r.habitDocs([]);
    r.journals.dismiss(r.journals.offers()[0]);
    expect(r.journals.offers()).toEqual([]);
    expect(JSON.parse(localStorage.getItem(JOURNAL_OFFER_DISMISSED_KEY)!)).toEqual({
      u1: ['feel'],
    });
    expect(r.db.delete).not.toHaveBeenCalled();
    expect(r.db.set).not.toHaveBeenCalled();
    // A reload remembers it.
    TestBed.resetTestingModule();
    const again = setup();
    again.reminders(journalReminders());
    again.habitDocs([]);
    expect(again.journals.offers()).toEqual([]);
  });

  it('a done mark is never written for a reminder done on another day', async () => {
    const r = setup();
    r.reminders(
      journalReminders().map((d) =>
        d.id === 'rb'
          ? reminderDoc('rb', { ...(d.data as { text: string }), dueAt: NOW - DAY })
          : d,
      ),
    );
    r.habitDocs([]);
    await r.journals.accept(r.journals.offers()[0]);
    r.habitDocs(movedHabits(), {});
    await settle();
    expect(writes(r).some((w) => w.what.startsWith('mark') || w.what.startsWith('set'))).toBe(
      false,
    );
    expect(r.db.delete).toHaveBeenCalledTimes(3);
  });

  describe('the review of #333 (2026-11-22)', () => {
    it('never cuts his words: a journal with a reminder past a habit’s name is not offered', () => {
      const r = setup();
      const [rb, rl, rd] = journalReminders();
      const long = 'x'.repeat(HABIT_NAME_MAX + 1);
      r.reminders([rb, rl, reminderDoc('rd', { ...(rd.data as { text: string }), text: long })]);
      r.habitDocs([]);
      expect(r.journals.offers()).toEqual([]);
      // One that fits exactly is offered, and made with every word.
      r.reminders([
        rb,
        rl,
        reminderDoc('rd', { ...(rd.data as { text: string }), text: 'y'.repeat(HABIT_NAME_MAX) }),
      ]);
      expect(r.journals.offers()[0].reminders.map((x) => x.id)).toEqual(['rb', 'rl', 'rd']);
    });

    it('never cuts his words in the habit made either', async () => {
      const r = setup();
      r.reminders([]);
      r.habitDocs([]);
      await expect(
        r.habits.addIfAbsent({ id: 'journal-x', name: 'z'.repeat(HABIT_NAME_MAX + 1) }),
      ).rejects.toThrow();
      expect(r.db.setIf).not.toHaveBeenCalled();
    });

    it('drops nothing he set: a tagged or snoozed reminder keeps its journal from the offer', () => {
      const r = setup();
      const [rb, rl, rd] = journalReminders();
      const data = (d: typeof rb) => d.data as { text: string };
      r.habitDocs([]);
      r.reminders([rb, rl, reminderDoc('rd', { ...data(rd), tags: ['food'] })]);
      expect(r.journals.offers()).toEqual([]);
      r.reminders([
        rb,
        rl,
        reminderDoc('rd', { ...data(rd), status: 'snoozed', snoozedUntil: NOW + DAY }),
      ]);
      expect(r.journals.offers()).toEqual([]);
      // Made by the assistant: offered, the habit made by him in accepting.
      r.reminders([rb, rl, reminderDoc('rd', { ...data(rd), createdBy: 'claude', agent: 'x' })]);
      expect(r.journals.offers()[0].reminders.map((x) => x.id)).toEqual(['rb', 'rl', 'rd']);
    });

    it('the journal Add a feelings journal makes still qualifies, its reminders as written', async () => {
      const r = setup();
      for (const { time, text } of FEELINGS_TIMES) {
        r.remindersService.add({ text, repeat: 'daily', at: time, noteId: 'feel' });
      }
      const stamp = (v: unknown) => (v as { toMillis(): number }).toMillis();
      r.reminders(
        r.db.set.mock.calls.map((c) => {
          const { dueAt, nextFireAt, ...rest } = c[1];
          return {
            id: String(c[0]).split('/').pop()!,
            data: {
              ...rest,
              dueAt: { toMillis: () => stamp(dueAt) },
              nextFireAt: { toMillis: () => stamp(nextFireAt) },
            },
          };
        }),
      );
      r.habitDocs([]);
      const [offer] = r.journals.offers();
      expect(offer.reminders.map((x) => x.text)).toEqual(FEELINGS_TIMES.map((t) => t.text));
      expect(offer.nudges).toEqual({});
    });

    it('never writes over a habit the server has: an accept made stale makes nothing', async () => {
      const r = setup();
      r.reminders(journalReminders());
      r.habitDocs([]);
      // Accepted on another device and renamed there; this one has not heard.
      const there = movedHabits().map((h) => ({
        ...h,
        data: { ...h.data, name: `${h.data['name']}, renamed` },
      }));
      for (const h of there) r.db.server.set(`users/u1/habits/${h.id}`, h.data);
      await r.journals.accept(r.journals.offers()[0]);
      expect(asked(r, 'create')).toHaveLength(3);
      expect(r.db.set).not.toHaveBeenCalled();
      expect(r.journals.offers()).toEqual([]);
      expect(r.db.delete).not.toHaveBeenCalled();
      for (const h of there) expect(r.db.server.get(`users/u1/habits/${h.id}`)).toEqual(h.data);
    });

    it('never rewrites a day the server holds: the mark is not made, the reminder goes', async () => {
      const r = setup();
      r.reminders(journalReminders());
      // Logged on another device with its entry; this device has not
      // heard it, its cache answering that the day holds nothing.
      const log = 'users/u1/habitLogs/journal-rb_2026-10';
      const there = habitLogData({ '06': { state: 'done', noteId: 'entry1' } })!;
      r.db.server.set(log, there);
      r.habitDocs([movedHabit('rb', 'Feelings journal: breakfast', '08:00')], {}, { heard: false });
      r.db.emit(log, undefined, { fromCache: true });
      await settle();
      expect(r.db.set).not.toHaveBeenCalled();
      expect(writes(r).map((w) => w.what)).toEqual([
        'mark habitLogs/journal-rb_2026-10',
        'drop reminders/rb',
      ]);
      expect(r.db.server.get(log)).toEqual(there);
    });

    it('offline, an accept writes nothing, deletes nothing and says so', async () => {
      const r = setup();
      r.reminders(journalReminders());
      r.habitDocs([]);
      r.db.offline();
      await r.journals.accept(r.journals.offers()[0]);
      const [offer] = r.journals.offers();
      expect(offer.reminders).toHaveLength(3);
      expect(offer.failed).toBe(true);
      expect(offer.moving).toBe(false);
      expect(r.db.set).not.toHaveBeenCalled();
      expect(r.db.delete).not.toHaveBeenCalled();
      // A mark that cannot reach the server keeps the reminder too.
      r.habitDocs([movedHabit('rb', 'Feelings journal: breakfast', '08:00')], {});
      await settle();
      expect(asked(r, 'mark')).toHaveLength(1);
      expect(r.db.delete).not.toHaveBeenCalled();
    });

    it('tries a failed mark again when the connection returns (review of #333)', async () => {
      const r = setup();
      r.reminders(journalReminders());
      r.db.offline();
      r.habitDocs([movedHabit('rb', 'Feelings journal: breakfast', '08:00')], {});
      await settle();
      expect(asked(r, 'mark')).toHaveLength(1);
      expect(r.db.delete).not.toHaveBeenCalled();
      // Back online: the same mark again, then the reminder goes.
      r.db.online();
      globalThis.dispatchEvent(new Event('online'));
      TestBed.tick();
      await settle();
      expect(asked(r, 'mark')).toHaveLength(2);
      expect(writes(r).map((w) => w.what)).toEqual([
        'mark habitLogs/journal-rb_2026-10',
        'mark habitLogs/journal-rb_2026-10',
        'drop reminders/rb',
      ]);
    });

    it('does nothing for a gardener no longer signed in (review of #333)', async () => {
      const r = setup();
      r.reminders(journalReminders());
      const answer = roundTrips(r.db);
      r.habitDocs([movedHabit('rb', 'Feelings journal: breakfast', '08:00')], {});
      expect(asked(r, 'mark')).toHaveLength(1);
      // Signed out and in as another before the mark came back: his
      // reminder is not deleted under the new gardener.
      r.auth.set(null);
      TestBed.tick();
      r.auth.set({ uid: 'u2' } as User);
      TestBed.tick();
      answer();
      await settle();
      expect(r.db.delete).not.toHaveBeenCalled();
      // Nor is a mark asked for one gardener written once another is in.
      await expect(r.habits.markDoneIfEmpty('journal-rb', '2026-10-06', 'u1')).rejects.toThrow(
        /someone else/,
      );
      expect(asked(r, 'mark')).toHaveLength(1);
    });

    it('a delete that could not be sent is sent again on the next pass', () => {
      const r = setup();
      const remove = vi.spyOn(r.remindersService, 'remove').mockReturnValueOnce(false);
      const [, rl] = journalReminders();
      r.reminders([rl]);
      // The habit heard (the delete not sent), then its log (sent then).
      r.habitDocs([movedHabit('rl', 'Feelings journal: lunch', '12:30')]);
      expect(remove).toHaveBeenCalledTimes(2);
      expect(r.db.delete).toHaveBeenCalledTimes(1);
      // Sent once: never again.
      r.reminders([rl]);
      expect(remove).toHaveBeenCalledTimes(2);
    });

    it('says on a reminder’s line where the quiet hours move its nudge', () => {
      const config = habitsConfig({});
      expect(journalNudgeNote('08:00', config)).toBeUndefined();
      expect(journalNudgeNote('05:00', config)).toBe('nudge at 06:00');
      // Eric, 2026-11-22: sent as the quiet hours begin, no longer none.
      expect(journalNudgeNote('23:00', config)).toBe('nudge at 22:00');
      const r = setup();
      const [rb, rl, rd] = journalReminders();
      const data = (d: typeof rb) => d.data as { text: string };
      r.reminders([
        reminderDoc('rb', { ...data(rb), recurrence: daily('05:00') }),
        rl,
        reminderDoc('rd', { ...data(rd), recurrence: daily('23:00') }),
      ]);
      r.habitDocs([]);
      expect(r.journals.offers()[0].nudges).toEqual({
        rb: 'nudge at 06:00',
        rd: 'nudge at 22:00',
      });
    });

    it('the offer says what changes, each line its time and nudge', async () => {
      const r = setup();
      const [rb, rl, rd] = journalReminders();
      r.reminders([
        reminderDoc('rb', { ...(rb.data as { text: string }), recurrence: daily('05:00') }),
        rl,
        rd,
      ]);
      r.habitDocs([]);
      const fixture = TestBed.createComponent(JournalOfferLine);
      fixture.detectChanges();
      const text = (fixture.nativeElement as HTMLElement).textContent!.replace(/\s+/g, ' ');
      expect(text).toContain('Your feelings journal has three reminders. Make them habits?');
      expect(text).toContain(
        '05:00 Feelings journal: breakfast (nudge at 06:00) · 12:30 Feelings journal: lunch · ' +
          '18:30 Feelings journal: dinner',
      );
      expect(text).toContain(
        'Each becomes a daily habit at the same time, nudging you once then if it is not ' +
          'logged yet. The nudge opens Right Now, where ticking the habit opens a new entry; ' +
          "a reminder's push opened the entry itself.",
      );
      expect(text).not.toContain('Not moved yet');
      r.db.offline();
      await r.journals.accept(r.journals.offers()[0]);
      fixture.detectChanges();
      expect((fixture.nativeElement as HTMLElement).textContent).toContain(
        'Not moved yet: making habits needs a connection.',
      );
    });
  });
});
