import { TestBed } from '@angular/core/testing';
import { ModulesService } from '../modules/modules.service';
import { type FakeModules, type HabitDay, habitDoc, habitsServer } from '../testing/fakes';
import { DELETED, FakeDb } from '../testing/fake-db';
import { HOUR, NOW, buttonNamed, renderWithReminders } from '../testing/reminders';
import { habitsConfig } from '@mossgoblin/schema';
import { PushService } from '../push/push.service';
import type { FakePush } from '../testing/fakes';
import { dayState, habitWhen, nudgeHint, ordinal, periodLine, streakLine } from './habit-lines';
import { Habits } from './habits';
import { HabitsService } from './habits.service';
import { newDataKey, sealHabitAnswer } from '@mossgoblin/schema';
import { NoteKeyService } from '../notes/note-key.service';
import { NotesService } from '../notes/notes.service';
import type { FakeNoteKeys, FakeNotes } from '../testing/fakes';
import { answerWords, latelyLine } from './habit-lines';

const DAY = 24 * HOUR;

async function render({ on = true, loaded = true } = {}) {
  const r = await renderWithReminders(
    Habits,
    () => {
      const modules = TestBed.inject(ModulesService) as unknown as FakeModules;
      modules.loaded.set(loaded);
    },
    // Held: the server answers a listener only when a spec says so.
    new FakeDb({ held: true }),
  );
  const modules = TestBed.inject(ModulesService) as unknown as FakeModules;
  if (on) modules.set('habits', true);
  await r.fixture.whenStable();
  const server = habitsServer(r.db);
  return {
    ...r,
    server,
    modules,
    /** The habits heard, then every log listened to as given, else empty. */
    async habits(
      docs: ReturnType<typeof habitDoc>[],
      logs: Record<string, Record<string, HabitDay>> = {},
    ) {
      server.habits(docs);
      await r.fixture.whenStable();
      server.allLogs(logs);
      await r.fixture.whenStable();
    },
  };
}

const card = (el: HTMLElement, name: string) =>
  [...el.querySelectorAll<HTMLElement>('app-habit-card')].find(
    (c) => c.querySelector('h2, h3')?.textContent?.trim() === name,
  )!;

function type(el: HTMLElement, selector: string, value: string) {
  const input = el.querySelector<HTMLInputElement>(selector)!;
  input.value = value;
  input.dispatchEvent(new Event('input'));
}

describe('The Habits screen (#324)', () => {
  it('says where to switch it on while the module is off', async () => {
    const r = await render({ on: false });
    expect(r.el.textContent).toContain('Habits is a module that is switched off.');
    expect(r.el.querySelector('a[href="/settings/modules"]')).not.toBeNull();
    expect(buttonNamed(r.el, 'Add a habit')).toBeUndefined();
  });

  it('says nothing of the switch until the modules are read (review of #328)', async () => {
    const r = await render({ on: false, loaded: false });
    expect(r.el.textContent).not.toContain('switched off');
    expect(r.el.querySelector('[role="status"]')?.textContent).toBe('Loading…');
    expect(buttonNamed(r.el, 'Add a habit')).toBeUndefined();
    r.modules.set('habits', true);
    r.modules.loaded.set(true);
    await r.fixture.whenStable();
    expect(r.el.textContent).not.toContain('Loading…');
    expect(buttonNamed(r.el, 'Add a habit')).toBeDefined();
  });

  it('keeps the focus on the screen after Undo, Archive and Unarchive (review of #328)', async () => {
    const r = await render();
    await r.habits([habitDoc('floss', { name: 'Floss', createdAt: NOW - 3 * DAY })]);
    buttonNamed(r.el, 'Skip yesterday: Floss')!.click();
    await r.fixture.whenStable();
    const undo = buttonNamed(r.el, 'Undo')!;
    undo.focus();
    undo.click();
    await r.fixture.whenStable();
    expect(buttonNamed(r.el, 'Undo')).toBeUndefined();
    expect(document.activeElement).toBe(buttonNamed(r.el, 'Done yesterday: Floss'));

    buttonNamed(r.el, 'Edit Floss')!.click();
    await r.fixture.whenStable();
    // Each change heard back from the cache.
    buttonNamed(r.el, 'Archive')!.click();
    await r.fixture.whenStable();
    expect(document.activeElement).toBe(buttonNamed(r.el, 'Unarchive Floss'));
    buttonNamed(r.el, 'Unarchive Floss')!.click();
    await r.fixture.whenStable();
    expect(document.activeElement).toBe(buttonNamed(r.el, 'Edit Floss'));
  });

  it('shows the streak known while a further month is read, as at least (review of #328)', async () => {
    const r = await render();
    const days = Object.fromEntries(
      ['01', '02', '03', '04', '05', '06'].map((d) => [d, { state: 'done' as const }]),
    );
    r.server.habits([habitDoc('floss', { name: 'Floss', createdAt: NOW - 90 * DAY })]);
    await r.fixture.whenStable();
    // NOW is Tuesday the 6th: the strip reaches September, which is
    // heard; the streak runs past its first day, so August is read.
    r.server.log('floss_2026-10', days);
    r.server.log(
      'floss_2026-09',
      Object.fromEntries(
        Array.from({ length: 30 }, (_, i) => [
          String(i + 1).padStart(2, '0'),
          { state: 'done' as const },
        ]),
      ),
    );
    await r.fixture.whenStable();
    expect(r.server.logs()).toContain('floss_2026-08');
    expect(card(r.el, 'Floss').querySelector('.meta')?.textContent).toBe(
      'Streak: at least 36 days',
    );
    r.server.log('floss_2026-08');
    await r.fixture.whenStable();
    expect(card(r.el, 'Floss').querySelector('.meta')?.textContent).toBe('Streak: 36 days');
  });

  it('says what a habit is with none yet, and adds the first', async () => {
    const r = await render();
    await r.habits([]);
    expect(r.el.textContent).toContain('A habit is something you mean to do every day');
    buttonNamed(r.el, 'Add your first habit')!.click();
    await r.fixture.whenStable();
    type(r.el, 'input[name="name"]', 'Stretch');
    type(r.el, 'input[name="time"]', '07:30');
    await r.fixture.whenStable();
    buttonNamed(r.el, 'Add')!.click();
    await r.fixture.whenStable();
    const [path, data] = r.db.set.mock.lastCall!;
    expect(path).toMatch(/^users\/u1\/habits\/[A-Za-z0-9]{20}$/);
    expect(data).toMatchObject({ name: 'Stretch', time: '07:30', schedule: 'daily' });
    expect(r.el.querySelector('form')).toBeNull();
  });

  it('shows each day of the strip with words, not colour alone, and the streak', async () => {
    const r = await render();
    await r.habits([habitDoc('floss', { name: 'Floss', createdAt: NOW - 10 * DAY })], {
      'floss_2026-10': {
        '03': { state: 'done' },
        '04': { state: 'skipped' },
        '06': { state: 'done' },
      },
    });
    const c = card(r.el, 'Floss');
    const days = [...c.querySelectorAll('.strip li')];
    const said = days.map((d) => d.querySelector('.visually-hidden')?.textContent);
    // September is "Sep" or "Sept" by the platform's locale data.
    expect(said[0]).toMatch(/^Wed 30 Sept?: missed$/);
    expect(said.slice(1)).toEqual([
      'Thu 1 Oct: missed',
      'Fri 2 Oct: missed',
      'Sat 3 Oct: done',
      'Sun 4 Oct: skipped',
      // Yesterday, empty but still loggable: not missed yet.
      'Mon 5 Oct: not logged yet',
      'Tue 6 Oct: done',
    ]);
    expect(days.map((d) => d.querySelector('.mark')?.textContent)).toEqual([
      '×',
      '×',
      '×',
      '✓',
      '–',
      '',
      '✓',
    ]);
    // Today done; yesterday empty, passed over; the skip neither counts nor breaks.
    expect(c.querySelector('.meta')?.textContent).toBe('Streak: 2 days');
    expect(buttonNamed(c, 'Done today: Floss')!.getAttribute('aria-pressed')).toBe('true');
  });

  it('ticks today, clears it with a second press, and logs yesterday', async () => {
    const r = await render();
    await r.habits([habitDoc('floss', { name: 'Floss', createdAt: NOW - 3 * DAY })]);
    const c = card(r.el, 'Floss');
    buttonNamed(c, 'Done today: Floss')!.click();
    expect(r.db.set.mock.lastCall![1]).toMatchObject({ days: { '06': { state: 'done' } } });
    // Heard back from the cache: pressed now.
    await r.fixture.whenStable();
    expect(buttonNamed(c, 'Done today: Floss')!.getAttribute('aria-pressed')).toBe('true');
    buttonNamed(c, 'Done today: Floss')!.click();
    expect(r.db.set.mock.lastCall![1]).toMatchObject({ days: { '06': DELETED } });
    buttonNamed(c, 'Skip yesterday: Floss')!.click();
    expect(r.db.set.mock.lastCall![1]).toMatchObject({ days: { '05': { state: 'skipped' } } });
  });

  it('renames, sets a time and archives; Archived keeps the strip and unarchives', async () => {
    const r = await render();
    await r.habits([habitDoc('floss', { name: 'Floss' })]);
    buttonNamed(r.el, 'Edit Floss')!.click();
    await r.fixture.whenStable();
    const form = r.el.querySelector<HTMLElement>('form[aria-label="Edit Floss"]')!;
    type(form, 'input[name="name"]', 'Floss well');
    type(form, 'input[name="time"]', '21:30');
    await r.fixture.whenStable();
    buttonNamed(form, 'Save')!.click();
    const writes = r.db.set.mock.calls.map((c) => [c[0], c[1]]);
    expect(writes.slice(-2)).toEqual([
      ['users/u1/habits/floss', expect.objectContaining({ name: 'Floss well' })],
      ['users/u1/habits/floss', expect.objectContaining({ time: '21:30' })],
    ]);
    buttonNamed(r.el, 'Edit Floss')!.click();
    await r.fixture.whenStable();
    buttonNamed(r.el, 'Archive')!.click();
    expect(r.db.set.mock.lastCall![1]).toMatchObject({ archived: true });

    // Heard back from the cache, renamed and archived.
    await r.fixture.whenStable();
    const archived = r.el.querySelector('section[aria-labelledby="habits-archived"]')!;
    expect(archived.querySelector('h3')?.textContent?.trim()).toBe('Floss well');
    expect(archived.querySelectorAll('.strip li')).toHaveLength(7);
    expect(r.el.querySelector('ul[aria-label="Habits"]')).toBeNull();
    buttonNamed(archived as HTMLElement, 'Unarchive Floss well')!.click();
    expect(r.db.set.mock.lastCall![1]).toMatchObject({ archived: false });
  });

  it('nudges only with a time, asks for notifications the first time, and says so on the line', async () => {
    const r = await render();
    const push = TestBed.inject(PushService) as unknown as FakePush;
    push.state.set('off');
    await r.habits([habitDoc('floss', { name: 'Floss' })]);
    buttonNamed(r.el, 'Edit Floss')!.click();
    await r.fixture.whenStable();
    const form = r.el.querySelector<HTMLElement>('form[aria-label="Edit Floss"]')!;
    const nudge = () => form.querySelector<HTMLInputElement>('input[name="nudge"]')!;
    expect(nudge().getAttribute('role')).toBe('switch');
    expect(nudge().disabled).toBe(true);
    expect(form.textContent).toContain('A nudge needs a time of day.');

    type(form, 'input[name="time"]', '21:00');
    await r.fixture.whenStable();
    expect(nudge().disabled).toBe(false);
    expect(form.textContent).toContain('One push at 21:00 if not logged by then.');
    nudge().click();
    await r.fixture.whenStable();
    // The first time, this device's notifications, through Settings' path.
    expect(push.enable).toHaveBeenCalledTimes(1);
    buttonNamed(form, 'Save')!.click();
    expect(r.db.set.mock.lastCall![1]).toMatchObject({ time: '21:00', nudge: true });

    // Heard back from the cache.
    await r.fixture.whenStable();
    expect(card(r.el, 'Floss').querySelector('.meta')?.textContent).toContain('21:00 · Nudge on');

    // On already: switched off alone, the time stays and nothing is asked.
    buttonNamed(r.el, 'Edit Floss')!.click();
    await r.fixture.whenStable();
    const again = r.el.querySelector<HTMLElement>('form[aria-label="Edit Floss"]')!;
    const off = again.querySelector<HTMLInputElement>('input[name="nudge"]')!;
    expect(off.checked).toBe(true);
    off.click();
    await r.fixture.whenStable();
    buttonNamed(again, 'Save')!.click();
    expect(r.db.set.mock.lastCall![1]).toEqual({ nudge: false, updatedAt: expect.anything() });
    expect(push.enable).toHaveBeenCalledTimes(1);
  });

  it('turns the nudge off with the time cleared, and points to Settings when blocked', async () => {
    const r = await render();
    const push = TestBed.inject(PushService) as unknown as FakePush;
    push.state.set('blocked');
    await r.habits([habitDoc('floss', { name: 'Floss', time: '21:00', nudge: true })]);
    buttonNamed(r.el, 'Edit Floss')!.click();
    await r.fixture.whenStable();
    const form = r.el.querySelector<HTMLElement>('form[aria-label="Edit Floss"]')!;
    expect(form.querySelector('a[href="/settings/notifications"]')?.textContent).toContain(
      'Settings, Notifications',
    );
    type(form, 'input[name="time"]', '');
    await r.fixture.whenStable();
    expect(form.querySelector<HTMLInputElement>('input[name="nudge"]')!.disabled).toBe(true);
    buttonNamed(form, 'Save')!.click();
    expect(r.db.set.mock.lastCall![1]).toMatchObject({ time: DELETED, nudge: false });
    expect(push.enable).not.toHaveBeenCalled();
  });

  it('shows a weekly habit settled on another day as done this week', async () => {
    const r = await render();
    // Done Monday the 5th; today is Tuesday.
    await r.habits(
      [habitDoc('pots', { name: 'Pots', schedule: 'weekly', createdAt: NOW - 30 * DAY })],
      {
        'pots_2026-10': { '05': { state: 'done' } },
      },
    );
    const c = card(r.el, 'Pots');
    expect(c.querySelector('.period')?.textContent).toBe('Done this week, yesterday');
    // Nothing to log today: no Today row at all, nor yesterday's, the
    // week being one period.
    expect(c.querySelector('[role="group"]')).toBeNull();
    expect(c.querySelector('.meta')?.textContent).toBe('Once a week · Streak: 1 week');
    // The strip: the week from Monday the 5th; the week before missed.
    const said = [...c.querySelectorAll('.strip li .visually-hidden')].map((d) => d.textContent);
    expect(said).toEqual([
      expect.stringMatching(/^Wed 30 Sept?: missed$/),
      'Thu 1 Oct: missed',
      'Fri 2 Oct: missed',
      'Sat 3 Oct: missed',
      'Sun 4 Oct: missed',
      'Mon 5 Oct: done',
      'Tue 6 Oct: settled that week',
    ]);
  });

  it('keeps today’s row for a weekly habit done earlier and again today (review of #341)', async () => {
    const r = await render();
    // Done Monday the 5th, and an entry on today, Tuesday, too (a tick
    // on a second device): not due, but its row stays so it can be cleared.
    await r.habits(
      [habitDoc('pots', { name: 'Pots', schedule: 'weekly', createdAt: NOW - 30 * DAY })],
      {
        'pots_2026-10': { '05': { state: 'done' }, '06': { state: 'done' } },
      },
    );
    expect(card(r.el, 'Pots').querySelector('[role="group"]')).not.toBeNull();
  });

  it('adds a habit once a week or once a month (step 5 of #324)', async () => {
    const r = await render();
    await r.habits([]);
    buttonNamed(r.el, 'Add your first habit')!.click();
    await r.fixture.whenStable();
    const form = r.el.querySelector<HTMLElement>('form[aria-label="New habit"]')!;
    const select = form.querySelector<HTMLSelectElement>('select[name="schedule"]')!;
    expect(select.closest('label')?.textContent).toContain('How often');
    expect([...select.options].map((o) => o.textContent?.trim())).toEqual([
      'Every day',
      'Once a week',
      'Once a month',
    ]);
    expect(select.value).toBe('daily');
    type(form, 'input[name="name"]', 'Gutters');
    select.value = 'monthly';
    select.dispatchEvent(new Event('change'));
    await r.fixture.whenStable();
    buttonNamed(form, 'Add')!.click();
    expect(r.db.set.mock.lastCall![1]).toMatchObject({ name: 'Gutters', schedule: 'monthly' });
    await r.fixture.whenStable();
    // The form opens again at Every day.
    buttonNamed(r.el, 'Add a habit')!.click();
    await r.fixture.whenStable();
    expect(r.el.querySelector<HTMLSelectElement>('select[name="schedule"]')!.value).toBe('daily');
  });

  it('changes how often in Edit, saying what is logged stays, and nothing else', async () => {
    const r = await render();
    await r.habits([habitDoc('floss', { name: 'Floss', time: '21:00', nudge: true })]);
    buttonNamed(r.el, 'Edit Floss')!.click();
    await r.fixture.whenStable();
    const form = r.el.querySelector<HTMLElement>('form[aria-label="Edit Floss"]')!;
    const select = form.querySelector<HTMLSelectElement>('select[name="schedule"]')!;
    expect(select.value).toBe('daily');
    expect(form.textContent).not.toContain('read again by the new schedule');
    select.value = 'weekly';
    select.dispatchEvent(new Event('change'));
    await r.fixture.whenStable();
    expect(form.textContent).toContain('What is logged stays, read again by the new schedule.');
    // The hint is for the schedule chosen, before it is saved: the last
    // day of the week (Eric, 2026-11-22).
    expect(form.textContent).toContain('One push on Sunday at 21:00 if not done this week.');
    r.db.set.mockClear();
    buttonNamed(form, 'Save')!.click();
    expect(r.db.set.mock.calls.map((c) => c[1])).toEqual([
      { schedule: 'weekly', times: DELETED, weekday: DELETED, updatedAt: expect.anything() },
    ]);
  });

  describe('on its own weekday (2026-11-25)', () => {
    const pick = async (
      r: { fixture: { whenStable(): Promise<unknown> } },
      sel: HTMLSelectElement,
      v: string,
    ) => {
      sel.value = v;
      sel.dispatchEvent(new Event('change'));
      await r.fixture.whenStable();
    };

    it('adds one, a set day and several times a week each undoing the other', async () => {
      const r = await render();
      await r.habits([]);
      buttonNamed(r.el, 'Add your first habit')!.click();
      await r.fixture.whenStable();
      const form = r.el.querySelector<HTMLElement>('form[aria-label="New habit"]')!;
      expect(form.querySelector('select[name="weekday"]')).toBeNull();
      type(form, 'input[name="name"]', 'Take out the garbage');
      await pick(r, form.querySelector<HTMLSelectElement>('select[name="schedule"]')!, 'weekly');
      const day = form.querySelector<HTMLSelectElement>('select[name="weekday"]')!;
      const times = form.querySelector<HTMLSelectElement>('select[name="times"]')!;
      expect(day.closest('label')?.textContent).toContain('Which day');
      expect([...day.options].map((o) => o.textContent?.trim())).toEqual([
        'Any day',
        'Monday',
        'Tuesday',
        'Wednesday',
        'Thursday',
        'Friday',
        'Saturday',
        'Sunday',
      ]);
      expect(day.value).toBe('');
      await pick(r, times, '3');
      await pick(r, day, 'Wed');
      expect(times.value).toBe('1');
      await pick(r, times, '2');
      expect(day.value).toBe('');
      await pick(r, day, 'Wed');
      type(form, 'input[name="time"]', '19:00');
      buttonNamed(form, 'Add')!.click();
      const written = r.db.set.mock.lastCall![1] as Record<string, unknown>;
      expect(written).toMatchObject({ schedule: 'weekly', weekday: 'Wed', time: '19:00' });
      expect(written).not.toHaveProperty('times');
    });

    it('changes the day in Edit in one write, and leaving weekly removes it', async () => {
      const r = await render();
      await r.habits([
        habitDoc('bins', {
          name: 'Bins',
          schedule: 'weekly',
          weekday: 'Wed',
          time: '19:00',
          nudge: true,
        }),
      ]);
      buttonNamed(r.el, 'Edit Bins')!.click();
      await r.fixture.whenStable();
      const form = r.el.querySelector<HTMLElement>('form[aria-label="Edit Bins"]')!;
      const day = form.querySelector<HTMLSelectElement>('select[name="weekday"]')!;
      expect(day.value).toBe('Wed');
      expect(form.textContent).toContain('One push on Wednesday at 19:00 if not done that day.');
      await pick(r, day, 'Thu');
      expect(form.textContent).toContain('read again by the new schedule');
      expect(form.textContent).toContain('One push on Thursday at 19:00 if not done that day.');
      r.db.set.mockClear();
      buttonNamed(form, 'Save')!.click();
      expect(r.db.set.mock.calls.map((c) => c[1])).toEqual([
        { schedule: 'weekly', times: DELETED, weekday: 'Thu', updatedAt: expect.anything() },
      ]);
      await r.fixture.whenStable();
      buttonNamed(r.el, 'Edit Bins')!.click();
      await r.fixture.whenStable();
      const edit = r.el.querySelector<HTMLElement>('form[aria-label="Edit Bins"]')!;
      await pick(r, edit.querySelector<HTMLSelectElement>('select[name="times"]')!, '2');
      expect(edit.querySelector<HTMLSelectElement>('select[name="weekday"]')!.value).toBe('');
      r.db.set.mockClear();
      buttonNamed(edit, 'Save')!.click();
      expect(r.db.set.mock.calls.map((c) => c[1])).toEqual([
        { schedule: 'weekly', times: 2, weekday: DELETED, updatedAt: expect.anything() },
      ]);
    });

    it('says its day, when it is next due, and marks the other days not its own', async () => {
      const r = await render();
      const made = { schedule: 'weekly', createdAt: NOW - 30 * DAY };
      // Today is Tuesday 6 October.
      await r.habits(
        [
          habitDoc('bins', { ...made, name: 'Bins', weekday: 'Tue', time: '19:00', nudge: true }),
          habitDoc('glass', { ...made, name: 'Glass', weekday: 'Wed' }),
          habitDoc('paper', { ...made, name: 'Paper', weekday: 'Fri' }),
          habitDoc('rec', { ...made, name: 'Recycling', weekday: 'Mon' }),
        ],
        { 'rec_2026-10': { '05': { state: 'done' } } },
      );
      const bins = card(r.el, 'Bins');
      expect(bins.querySelector('.meta')?.textContent).toBe(
        'Every Tuesday · 19:00 · Nudge on · No streak yet',
      );
      expect(bins.querySelector('.period')?.textContent).toBe('Due today');
      expect(buttonNamed(bins, 'Done today: Bins')).toBeDefined();
      const glass = card(r.el, 'Glass');
      expect(glass.querySelector('.meta')?.textContent).toBe('Every Wednesday · No streak yet');
      expect(glass.querySelector('.period')?.textContent).toBe('Next due tomorrow');
      expect(buttonNamed(glass, 'Done today: Glass')).toBeUndefined();
      expect(buttonNamed(glass, 'Done yesterday: Glass')).toBeUndefined();
      const said = [...glass.querySelectorAll('.strip li .visually-hidden')].map(
        (d) => d.textContent,
      );
      // Wed 30 Sep to Tue 6 Oct: Wednesday the 30th missed.
      expect(said).toEqual([
        'Wed 30 Sept: missed',
        'Thu 1 Oct: not its day',
        'Fri 2 Oct: not its day',
        'Sat 3 Oct: not its day',
        'Sun 4 Oct: not its day',
        'Mon 5 Oct: not its day',
        'Tue 6 Oct: not its day',
      ]);
      expect(glass.querySelectorAll('.strip li.off')).toHaveLength(6);
      expect(card(r.el, 'Paper').querySelector('.period')?.textContent).toBe(
        'Next due on Fri 9 Oct',
      );
      const rec = card(r.el, 'Recycling');
      expect(rec.querySelector('.period')?.textContent).toBe(
        'Done this week, yesterday · Next due on Mon 12 Oct',
      );
      expect(rec.querySelector('.meta')?.textContent).toBe('Every Monday · Streak: 1 week');
      // Its Monday as yesterday, still to be changed.
      expect(buttonNamed(rec, 'Done yesterday: Recycling')?.getAttribute('aria-pressed')).toBe(
        'true',
      );
    });
  });

  describe('N times a week (2026-11-23)', () => {
    it('adds a habit twice a week, offering how many only for weekly', async () => {
      const r = await render();
      await r.habits([]);
      buttonNamed(r.el, 'Add your first habit')!.click();
      await r.fixture.whenStable();
      const form = r.el.querySelector<HTMLElement>('form[aria-label="New habit"]')!;
      expect(form.querySelector('select[name="times"]')).toBeNull();
      type(form, 'input[name="name"]', 'Pottery');
      const schedule = form.querySelector<HTMLSelectElement>('select[name="schedule"]')!;
      schedule.value = 'weekly';
      schedule.dispatchEvent(new Event('change'));
      await r.fixture.whenStable();
      const times = form.querySelector<HTMLSelectElement>('select[name="times"]')!;
      expect(times.closest('label')?.textContent).toContain('How many times a week');
      expect([...times.options].map((o) => o.textContent?.trim())).toEqual([
        'Once',
        'Twice',
        '3 times',
        '4 times',
        '5 times',
        '6 times',
        '7 times',
      ]);
      expect(times.value).toBe('1');
      times.value = '2';
      times.dispatchEvent(new Event('change'));
      await r.fixture.whenStable();
      buttonNamed(form, 'Add')!.click();
      expect(r.db.set.mock.lastCall![1]).toMatchObject({
        name: 'Pottery',
        schedule: 'weekly',
        times: 2,
      });
      await r.fixture.whenStable();
      // Once a week stores no target.
      buttonNamed(r.el, 'Add a habit')!.click();
      await r.fixture.whenStable();
      const again = r.el.querySelector<HTMLElement>('form[aria-label="New habit"]')!;
      type(again, 'input[name="name"]', 'Shop');
      const s2 = again.querySelector<HTMLSelectElement>('select[name="schedule"]')!;
      s2.value = 'weekly';
      s2.dispatchEvent(new Event('change'));
      await r.fixture.whenStable();
      expect(again.querySelector<HTMLSelectElement>('select[name="times"]')!.value).toBe('1');
      buttonNamed(again, 'Add')!.click();
      expect(r.db.set.mock.lastCall![1]).not.toHaveProperty('times');
    });

    it('changes how many in Edit, and clears it when made daily', async () => {
      const r = await render();
      await r.habits([
        habitDoc('pots', { name: 'Pottery', schedule: 'weekly', times: 2, time: '19:00' }),
      ]);
      buttonNamed(r.el, 'Edit Pottery')!.click();
      await r.fixture.whenStable();
      const form = r.el.querySelector<HTMLElement>('form[aria-label="Edit Pottery"]')!;
      const times = form.querySelector<HTMLSelectElement>('select[name="times"]')!;
      expect(times.value).toBe('2');
      times.value = '3';
      times.dispatchEvent(new Event('change'));
      await r.fixture.whenStable();
      expect(form.textContent).toContain('read again by the new schedule');
      expect(form.textContent).toContain('the last 3 days if none is done');
      r.db.set.mockClear();
      buttonNamed(form, 'Save')!.click();
      expect(r.db.set.mock.calls.map((c) => c[1])).toEqual([
        { schedule: 'weekly', times: 3, weekday: DELETED, updatedAt: expect.anything() },
      ]);
      await r.fixture.whenStable();
      buttonNamed(r.el, 'Edit Pottery')!.click();
      await r.fixture.whenStable();
      const edit = r.el.querySelector<HTMLElement>('form[aria-label="Edit Pottery"]')!;
      const schedule = edit.querySelector<HTMLSelectElement>('select[name="schedule"]')!;
      schedule.value = 'daily';
      schedule.dispatchEvent(new Event('change'));
      await r.fixture.whenStable();
      expect(edit.querySelector('select[name="times"]')).toBeNull();
      r.db.set.mockClear();
      buttonNamed(edit, 'Save')!.click();
      expect(r.db.set.mock.calls.map((c) => c[1])).toEqual([
        { schedule: 'daily', times: DELETED, weekday: DELETED, updatedAt: expect.anything() },
      ]);
    });

    it('shows the week’s count, the Today row while unmet, and yesterday as a day', async () => {
      const r = await render();
      // Today is Tuesday 6 October; done Monday the 5th.
      await r.habits(
        [
          habitDoc('pots', {
            name: 'Pottery',
            schedule: 'weekly',
            times: 2,
            createdAt: NOW - 30 * DAY,
          }),
        ],
        { 'pots_2026-10': { '05': { state: 'done' } } },
      );
      const c = card(r.el, 'Pottery');
      expect(c.querySelector('.meta')?.textContent).toBe('Twice a week · No streak yet');
      expect(c.querySelector('.period')?.textContent).toBe('1 of 2 this week');
      // Today can be logged; yesterday is done, a day of its own.
      expect(buttonNamed(c, 'Done today: Pottery')).toBeDefined();
      expect(buttonNamed(c, 'Done yesterday: Pottery')?.getAttribute('aria-pressed')).toBe('true');
      const said = [...c.querySelectorAll('.strip li .visually-hidden')].map((d) => d.textContent);
      expect(said.slice(5)).toEqual(['Mon 5 Oct: done', 'Tue 6 Oct: not logged yet']);
      buttonNamed(c, 'Done today: Pottery')!.click();
      await r.fixture.whenStable();
      expect(c.querySelector('.period')?.textContent).toBe('2 of 2 this week');
      expect(c.querySelector('.meta')?.textContent).toBe('Twice a week · Streak: 1 week');
    });
  });

  it('says how a month stands, done on a day, skipped, or not yet (step 5 of #324)', async () => {
    const r = await render();
    const made = { schedule: 'monthly', createdAt: NOW - 60 * DAY };
    await r.habits(
      [
        habitDoc('rent', { name: 'Rent', ...made }),
        habitDoc('gutters', { name: 'Gutters', ...made }),
        habitDoc('bins', { name: 'Bins', ...made }),
      ],
      {
        'rent_2026-10': { '03': { state: 'done' } },
        'gutters_2026-10': { '06': { state: 'skipped' } },
      },
    );
    expect(card(r.el, 'Rent').querySelector('.period')?.textContent).toBe(
      'Done this month, on the 3rd',
    );
    expect(card(r.el, 'Gutters').querySelector('.period')?.textContent).toBe(
      'Skipped this month, today',
    );
    // Skipped today: its Today row stays, Skip pressed, to clear it.
    expect(
      buttonNamed(card(r.el, 'Gutters'), 'Skip today: Gutters')!.getAttribute('aria-pressed'),
    ).toBe('true');
    const bins = card(r.el, 'Bins');
    expect(bins.querySelector('.period')?.textContent).toBe('Not done yet this month');
    expect(bins.querySelector('.meta')?.textContent).toBe('Once a month · No streak yet');
    expect(card(r.el, 'Rent').querySelector('.meta')?.textContent).toBe(
      'Once a month · Streak: 1 month',
    );
  });

  it('reads a week start other than Monday from the module’s setting', async () => {
    const r = await render();
    // From Sunday: the week of Sun 4 Oct, done on Monday the 5th.
    r.modules.configureHabits({ weekStart: 'Sun' });
    await r.habits(
      [habitDoc('pots', { name: 'Pots', schedule: 'weekly', createdAt: NOW - 30 * DAY })],
      { 'pots_2026-10': { '05': { state: 'done' } } },
    );
    const said = [...card(r.el, 'Pots').querySelectorAll('.strip li .visually-hidden')].map(
      (d) => d.textContent,
    );
    expect(said.slice(-3)).toEqual([
      'Sun 4 Oct: settled that week',
      'Mon 5 Oct: done',
      'Tue 6 Oct: settled that week',
    ]);
    expect(said[3]).toBe('Sat 3 Oct: missed');
  });
});

describe('habit lines', () => {
  it('words a streak by its schedule', () => {
    expect(streakLine('daily', 0)).toBe('No streak yet');
    expect(streakLine('daily', 1)).toBe('Streak: 1 day');
    expect(streakLine('daily', 5)).toBe('Streak: 5 days');
    expect(streakLine('weekly', 2)).toBe('Streak: 2 weeks');
    expect(streakLine('weekly', 3)).toBe('Streak: 3 weeks');
    expect(streakLine('monthly', 1)).toBe('Streak: 1 month');
    expect(streakLine('monthly', 2)).toBe('Streak: 2 months');
    expect(streakLine('daily', 30, false)).toBe('Streak: at least 30 days');
  });

  it('says when a nudge goes, around the quiet hours (Eric, 2026-11-22)', () => {
    const config = habitsConfig({});
    expect(nudgeHint('daily', '', config)).toBe('A nudge needs a time of day.');
    expect(nudgeHint('daily', '07:30', config)).toBe('One push at 07:30 if not logged by then.');
    expect(nudgeHint('daily', '05:00', config)).toBe(
      'One push at 06:00, when the quiet hours (22:00 to 06:00) end, if not logged by then.',
    );
    expect(nudgeHint('daily', '23:00', config)).toBe(
      'One push at 22:00, as the quiet hours (22:00 to 06:00) begin, if not logged by then.',
    );
    expect(nudgeHint('daily', '22:00', config)).toBe('One push at 22:00 if not logged by then.');
    // Weekly and monthly: the last day of the period.
    expect(nudgeHint('weekly', '21:00', config)).toBe(
      'One push on Sunday at 21:00 if not done this week.',
    );
    expect(nudgeHint('weekly', '21:00', habitsConfig({ weekStart: 'Sun' }))).toBe(
      'One push on Saturday at 21:00 if not done this week.',
    );
    expect(nudgeHint('weekly', '23:30', config)).toBe(
      'One push on Sunday at 22:00, as the quiet hours (22:00 to 06:00) begin, if not done this week.',
    );
    expect(nudgeHint('monthly', '09:00', config)).toBe(
      'One push on the last day of the month at 09:00 if not done this month.',
    );
    expect(nudgeHint('monthly', '04:00', config)).toBe(
      'One push on the last day of the month at 06:00, when the quiet hours (22:00 to 06:00) end, if not done this month.',
    );
    expect(habitWhen({ schedule: 'daily', time: '07:30', nudge: true }, config)).toBe(
      '07:30 · Nudge on',
    );
    expect(habitWhen({ schedule: 'daily', nudge: true }, config)).toBe('');
  });

  it('puts on a habit’s line only the nudge its Edit hint says will go (review of #330)', () => {
    const config = habitsConfig({});
    const daily = { schedule: 'daily', nudge: true } as const;
    expect(habitWhen({ ...daily, time: '05:00' }, config)).toBe('05:00 · Nudge at 06:00');
    // Eric, 2026-11-22: sent as the quiet hours begin.
    expect(habitWhen({ ...daily, time: '22:30' }, config)).toBe('22:30 · Nudge at 22:00');
    expect(habitWhen({ ...daily, time: '22:00' }, config)).toBe('22:00 · Nudge on');
    expect(habitWhen({ ...daily, time: '21:00', nudge: false }, config)).toBe('21:00');
    // Eric, 2026-11-22: weekly and monthly on the period's last day.
    expect(habitWhen({ schedule: 'weekly', time: '21:00', nudge: true }, config)).toBe(
      'This week · 21:00 · Nudge on Sunday',
    );
    expect(habitWhen({ schedule: 'weekly', time: '23:00', nudge: true }, config, 'screen')).toBe(
      'Once a week · 23:00 · Nudge Sunday at 22:00',
    );
    expect(habitWhen({ schedule: 'monthly', time: '21:00', nudge: true }, config)).toBe(
      'This month · 21:00 · Nudge on the last day',
    );
    expect(habitWhen({ schedule: 'monthly', time: '05:00', nudge: true }, config, 'screen')).toBe(
      'Once a month · 05:00 · Nudge on the last day at 06:00',
    );
    // Quiet hours set otherwise move the line with the hint.
    const noon = habitsConfig({ quietFrom: '12:00', quietTo: '14:00' });
    expect(habitWhen({ ...daily, time: '22:30' }, noon)).toBe('22:30 · Nudge on');
    expect(habitWhen({ ...daily, time: '13:00' }, noon)).toBe('13:00 · Nudge at 14:00');
  });

  it('words a habit on its own weekday: its day, when next due, its nudge (2026-11-25)', () => {
    const config = habitsConfig({});
    const bins = {
      schedule: 'weekly' as const,
      weekday: 'Wed' as const,
      time: '19:00',
      nudge: true,
    };
    expect(habitWhen(bins, config)).toBe('Every Wednesday · 19:00 · Nudge on');
    expect(habitWhen(bins, config, 'screen')).toBe('Every Wednesday · 19:00 · Nudge on');
    expect(habitWhen({ ...bins, time: '23:00' }, config, 'screen')).toBe(
      'Every Wednesday · 23:00 · Nudge at 22:00',
    );
    expect(habitWhen({ ...bins, nudge: false, time: undefined }, config)).toBe('Every Wednesday');
    expect(nudgeHint('weekly', '19:00', config, 1, 'Wed')).toBe(
      'One push on Wednesday at 19:00 if not done that day.',
    );
    expect(nudgeHint('weekly', '05:00', config, 1, 'Sun')).toBe(
      'One push on Sunday at 06:00, when the quiet hours (22:00 to 06:00) end, if not done ' +
        'that day.',
    );
    // A weekday on a daily habit, or with a target, is not one.
    expect(nudgeHint('daily', '19:00', config, 1, 'Wed')).toBe(
      'One push at 19:00 if not logged by then.',
    );
    const today = '2026-10-06';
    expect(periodLine({ schedule: 'weekly', state: 'none', nextDue: today }, today)).toBe(
      'Due today',
    );
    expect(periodLine({ schedule: 'weekly', state: 'none', nextDue: '2026-10-07' }, today)).toBe(
      'Next due tomorrow',
    );
    expect(periodLine({ schedule: 'weekly', state: 'none', nextDue: '2026-10-11' }, today)).toBe(
      'Next due on Sun 11 Oct',
    );
    expect(
      periodLine({ schedule: 'weekly', state: 'done', settledOn: today, nextDue: today }, today),
    ).toBe('Done this week, today');
    expect(
      periodLine(
        { schedule: 'weekly', state: 'skipped', settledOn: '2026-10-05', nextDue: '2026-10-12' },
        today,
      ),
    ).toBe('Skipped this week, yesterday · Next due on Mon 12 Oct');
    expect(dayState('off', 'weekly')).toEqual({ mark: '', words: 'not its day' });
  });

  it('words a habit of several days a week: how often, its count, its nudge (2026-11-23)', () => {
    const config = habitsConfig({});
    const pots = { schedule: 'weekly' as const, times: 3, time: '19:00', nudge: true };
    const count = { done: 1, target: 3 };
    expect(habitWhen({ ...pots, count }, config)).toBe(
      '1 of 3 this week · 19:00 · Nudge late in the week',
    );
    expect(habitWhen({ ...pots, count }, config, 'screen')).toBe(
      '3 times a week · 19:00 · Nudge late in the week',
    );
    expect(habitWhen({ ...pots, times: 2, nudge: false }, config, 'screen')).toBe(
      'Twice a week · 19:00',
    );
    expect(habitWhen({ ...pots, time: '23:00', count }, config)).toBe(
      '1 of 3 this week · 23:00 · Nudge late in the week at 22:00',
    );
    expect(periodLine({ schedule: 'weekly', state: 'none', count }, '2026-10-06')).toBe(
      '1 of 3 this week',
    );
    expect(
      periodLine({ schedule: 'weekly', state: 'done', count: { done: 3, target: 3 } }, 'x'),
    ).toBe('3 of 3 this week');
    expect(
      periodLine(
        { schedule: 'weekly', state: 'skipped', settledOn: '2026-10-06', count },
        '2026-10-06',
      ),
    ).toBe('Skipped this week, today');
    // Once a week, as before.
    expect(
      periodLine({ schedule: 'weekly', state: 'none', count: { done: 0, target: 1 } }, 'x'),
    ).toBe('Not done yet this week');
    expect(nudgeHint('weekly', '19:00', config, 2)).toBe(
      'One push at 19:00 on a day not logged yet, once the days left in the week are no ' +
        'more than those still needed: the last 2 days if none is done.',
    );
    expect(nudgeHint('weekly', '19:00', config, 1)).toBe(
      'One push on Sunday at 19:00 if not done this week.',
    );
  });

  it('names a weekly or monthly habit’s kind: the period on Right Now, how often here', () => {
    const config = habitsConfig({});
    expect(habitWhen({ schedule: 'weekly' }, config)).toBe('This week');
    expect(habitWhen({ schedule: 'weekly' }, config, 'screen')).toBe('Once a week');
    expect(habitWhen({ schedule: 'monthly', time: '09:00' }, config, 'screen')).toBe(
      'Once a month · 09:00',
    );
    expect(habitWhen({ schedule: 'daily', time: '09:00' }, config, 'screen')).toBe('09:00');
  });

  it('says how a week or month stands, by the day that settled it', () => {
    const today = '2026-11-18'; // a Wednesday
    const line = (
      schedule: 'daily' | 'weekly' | 'monthly',
      state: 'done' | 'skipped' | 'none',
      settledOn?: string,
    ) => periodLine({ schedule, state, ...(settledOn ? { settledOn } : {}) }, today);
    expect(line('daily', 'done', today)).toBe('');
    expect(line('weekly', 'none')).toBe('Not done yet this week');
    expect(line('monthly', 'none')).toBe('Not done yet this month');
    expect(line('weekly', 'done', today)).toBe('Done this week, today');
    expect(line('weekly', 'done', '2026-11-17')).toBe('Done this week, yesterday');
    expect(line('weekly', 'skipped', '2026-11-16')).toBe('Skipped this week, on Monday');
    expect(line('monthly', 'done', '2026-11-01')).toBe('Done this month, on the 1st');
    expect(line('monthly', 'done', '2026-11-03')).toBe('Done this month, on the 3rd');
    expect([1, 2, 3, 4, 11, 12, 13, 21, 22, 23, 30, 31].map(ordinal)).toEqual([
      '1st',
      '2nd',
      '3rd',
      '4th',
      '11th',
      '12th',
      '13th',
      '21st',
      '22nd',
      '23rd',
      '30th',
      '31st',
    ]);
  });

  it('gives every strip state a mark or words of its own', () => {
    const states = ['done', 'skipped', 'covered', 'missed', 'open', 'before'] as const;
    const words = states.map((s) => dayState(s, 'daily').words);
    expect(new Set(words).size).toBe(states.length);
  });

  it('says a write the server refused, naming the habit (review of #327)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const r = await render();
    await r.habits([habitDoc('floss', { name: 'Floss', createdAt: NOW - 3 * DAY })]);
    r.db.refuse('users/u1/habitLogs/floss_2026-10');
    buttonNamed(r.el, 'Done yesterday: Floss')!.click();
    await r.fixture.whenStable();
    const alert = r.el.querySelector<HTMLElement>('[role="alert"]')!;
    expect(alert.textContent).toContain('Floss could not be saved for yesterday.');
    expect(buttonNamed(r.el, 'Try again: Floss')).toBeDefined();
    buttonNamed(r.el, 'Dismiss: Floss')!.click();
    await r.fixture.whenStable();
    expect(alert.textContent?.trim()).toBe('');
  });
  describe('answers (step 6, 2026-11-22)', () => {
    afterEach(() => localStorage.clear());
    const keys = () => TestBed.inject(NoteKeyService) as unknown as FakeNoteKeys;
    const choose = async (
      r: { fixture: { whenStable(): Promise<unknown> } },
      select: HTMLSelectElement,
      value: string,
    ) => {
      select.value = value;
      select.dispatchEvent(new Event('change'));
      await r.fixture.whenStable();
    };

    it('adds a habit answered with one of a list, its choices edited in place', async () => {
      const r = await render();
      await r.habits([]);
      buttonNamed(r.el, 'Add your first habit')!.click();
      await r.fixture.whenStable();
      const form = r.el.querySelector<HTMLElement>('form[aria-label="New habit"]')!;
      const answer = form.querySelector<HTMLSelectElement>('select[name="answer"]')!;
      expect(answer.closest('label')?.textContent).toContain('Answered with');
      expect([...answer.options].map((o) => o.textContent?.trim())).toEqual([
        'Just done',
        'One of a list',
        'A line of text',
        'A note',
      ]);
      expect(answer.value).toBe('done');
      type(form, 'input[name="name"]', 'Mood');
      await choose(r, answer, 'choice');
      type(form, 'input[aria-label="Choice 1"]', 'calm');
      await r.fixture.whenStable();
      // Two at least, and none twice.
      type(form, 'input[aria-label="Choice 2"]', 'Calm');
      await r.fixture.whenStable();
      expect(form.textContent).toContain('Calm is in the list twice');
      expect(buttonNamed(form, 'Add')!.disabled).toBe(true);
      type(form, 'input[aria-label="Choice 2"]', 'tired');
      buttonNamed(form, 'Add a choice')!.click();
      await r.fixture.whenStable();
      type(form, 'input[aria-label="Choice 3"]', 'cross');
      buttonNamed(form, 'Move choice 3 up')!.click();
      await r.fixture.whenStable();
      buttonNamed(form, 'Remove choice 1')!.click();
      await r.fixture.whenStable();
      expect(buttonNamed(form, 'Add')!.disabled).toBe(false);
      buttonNamed(form, 'Add')!.click();
      expect(r.db.set.mock.lastCall![1]).toMatchObject({
        name: 'Mood',
        answer: 'choice',
        choices: ['cross', 'tired'],
      });
    });

    it('adds a note habit from one of the templates, and says where to make one', async () => {
      const r = await render();
      await r.habits([]);
      buttonNamed(r.el, 'Add your first habit')!.click();
      await r.fixture.whenStable();
      const form = r.el.querySelector<HTMLElement>('form[aria-label="New habit"]')!;
      type(form, 'input[name="name"]', 'Journal');
      await choose(r, form.querySelector<HTMLSelectElement>('select[name="answer"]')!, 'note');
      expect(form.textContent).toContain('No templates yet');
      const notes = TestBed.inject(NotesService) as unknown as FakeNotes;
      notes.notes.set([
        {
          id: 'tj',
          title: 'Feelings journal',
          kind: 'template',
          body: '',
          archived: false,
        } as never,
      ]);
      await r.fixture.whenStable();
      const template = form.querySelector<HTMLSelectElement>('select[name="template"]')!;
      expect([...template.options].map((o) => o.textContent?.trim())).toEqual([
        'Choose a template',
        'Feelings journal',
      ]);
      expect(buttonNamed(form, 'Add')!.disabled).toBe(true);
      await choose(r, template, 'tj');
      buttonNamed(form, 'Add')!.click();
      expect(r.db.set.mock.lastCall![1]).toMatchObject({ answer: 'note', template: 'tj' });
    });

    it('changes what a habit is answered with in Edit, saying what is logged stays', async () => {
      const r = await render();
      await r.habits([habitDoc('walk', { name: 'Walk' })]);
      buttonNamed(r.el, 'Edit Walk')!.click();
      await r.fixture.whenStable();
      const form = r.el.querySelector<HTMLElement>('form[aria-label="Edit Walk"]')!;
      await choose(r, form.querySelector<HTMLSelectElement>('select[name="answer"]')!, 'text');
      expect(form.textContent).toContain('What is logged stays: earlier days keep what they hold.');
      r.db.set.mockClear();
      buttonNamed(form, 'Save')!.click();
      expect(r.db.set.mock.calls.map((c) => c[1])).toEqual([
        { answer: 'text', choices: DELETED, template: DELETED, updatedAt: expect.anything() },
      ]);
    });

    it('asks a choice habit’s answer on Done, and shows it on the row and lately', async () => {
      const r = await render();
      const key = newDataKey();
      keys().key.set(key);
      const tired = sealHabitAnswer(key, 'u1', 'mood', '2026-10-05', 'choice', 'tired');
      await r.habits(
        [
          habitDoc('mood', {
            name: 'Mood',
            answer: 'choice',
            choices: ['calm', 'tired'],
            createdAt: NOW - 3 * DAY,
          }),
        ],
        { 'mood_2026-10': { '05': { state: 'done', at: NOW - DAY, answer: tired } } },
      );
      const c = card(r.el, 'Mood');
      expect(c.querySelector('.lately')?.textContent).toBe('Lately: yesterday tired');
      expect(c.querySelector('[aria-label="Yesterday, Mood"] .answer')?.textContent).toBe('tired');
      expect(c.querySelector('.strip li:nth-child(6)')?.getAttribute('title')).toBe(
        'Mon 5 Oct: done, tired',
      );
      buttonNamed(c, 'Done today: Mood')!.click();
      await r.fixture.whenStable();
      expect(buttonNamed(c, 'Done today: Mood')!.getAttribute('aria-expanded')).toBe('true');
      const group = c.querySelector<HTMLElement>('[aria-label="Mood today: choose one"]')!;
      expect([...group.querySelectorAll('button')].map((b) => b.textContent?.trim())).toEqual([
        'calm',
        'tired',
        'Cancel',
      ]);
      expect(document.activeElement?.textContent?.trim()).toBe('calm');
      buttonNamed(group, 'calm')!.click();
      await r.fixture.whenStable();
      const written = r.db.set.mock.lastCall![1] as { days: Record<string, { answer: string }> };
      expect(written.days['06'].answer.startsWith('mg1.')).toBe(true);
      // Heard back from the cache, merged into the month's log.
      await r.fixture.whenStable();
      expect(c.querySelector('[aria-label="Today, Mood"] .answer')?.textContent).toBe('calm');
      expect(c.querySelector('.lately')?.textContent).toBe('Lately: today calm · yesterday tired');
      expect(c.querySelector('app-habit-ask')).toBeNull();
    });

    it('takes a text habit’s line on Enter, empty meaning done, and keeps a draft', async () => {
      const r = await render();
      keys().key.set(newDataKey());
      await r.habits([habitDoc('walk', { name: 'Walk', answer: 'text' })]);
      const c = card(r.el, 'Walk');
      buttonNamed(c, 'Done today: Walk')!.click();
      await r.fixture.whenStable();
      const input = c.querySelector<HTMLInputElement>(
        'input[aria-label="Walk today: a line of text"]',
      )!;
      expect(document.activeElement).toBe(input);
      type(c, 'input[aria-label="Walk today: a line of text"]', 'to the');
      expect(TestBed.inject(HabitsService).draft('walk', '2026-10-06')).toBe('to the');
      type(c, 'input[aria-label="Walk today: a line of text"]', '');
      input.form!.requestSubmit();
      await r.fixture.whenStable();
      expect(r.db.set.mock.lastCall![1]).toMatchObject({
        days: { '06': { state: 'done', answer: DELETED } },
      });
    });

    it('opens a note habit’s entry on Done, and links to it once logged', async () => {
      const r = await render();
      await r.habits([habitDoc('journal', { name: 'Journal', answer: 'note', template: 'tj' })], {
        'journal_2026-10': { '06': { state: 'done', at: NOW, noteId: 'entry1' } },
      });
      const c = card(r.el, 'Journal');
      const link = c.querySelector<HTMLAnchorElement>('[aria-label="Today, Journal"] a.answer')!;
      expect(link.textContent?.trim()).toBe('Open the entry');
      expect(link.getAttribute('href')).toBe('/n/entry1');
      const service = TestBed.inject(HabitsService);
      const logNote = vi.spyOn(service, 'logNote').mockReturnValue(undefined);
      // The day cleared on another device.
      r.server.log('journal_2026-10', {});
      await r.fixture.whenStable();
      buttonNamed(c, 'Done today: Journal')!.click();
      expect(logNote).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'journal' }),
        '2026-10-06',
      );
    });

    it('words an answer for a strip day, and the last week’s choices newest first', () => {
      expect(answerWords({ text: 'calm' })).toBe('calm');
      expect(answerWords({ sealed: true })).toBe('answer sealed');
      expect(answerWords({ noteId: 'n' })).toBe('with a note');
      expect(answerWords(undefined)).toBe('');
      expect(
        latelyLine(
          [
            { day: '2026-10-01', answer: { text: 'ok' } },
            { day: '2026-10-02' },
            { day: '2026-10-05', answer: { sealed: true } },
            { day: '2026-10-06', answer: { text: 'calm' } },
          ],
          '2026-10-06',
        ),
      ).toBe('Lately: today calm · yesterday answer sealed · Thu ok');
      expect(latelyLine([{ day: '2026-10-06' }], '2026-10-06')).toBe('');
    });
  });
});

describe('Noticed on the Habits screen (step 8 of #324, 2026-12-02)', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  const done = { state: 'done' as const };

  it('says the line with Done’s Undo, and leaves a leaf read with its day', async () => {
    const r = await render();
    await r.habits([habitDoc('floss', { name: 'Floss' })], {
      'floss_2026-09': { '30': done },
      'floss_2026-10': { '01': done, '02': done, '03': done, '04': done, '05': done },
    });
    buttonNamed(r.el, 'Done today: Floss')!.click();
    await r.fixture.whenStable();
    const status = r.el.querySelector('[role="status"]')!;
    expect(status.textContent).toContain('Floss: done');
    expect(status.textContent).toContain('Floss: seven in a row. The moss has noticed.');
    const days = [...card(r.el, 'Floss').querySelectorAll('.strip li')];
    expect(days[6].querySelector('.visually-hidden')?.textContent).toBe(
      'Tue 6 Oct: done, 7 days running',
    );
    expect(days[6].querySelector('app-icon.milestone')).not.toBeNull();
    expect(days[5].querySelector('app-icon.milestone')).toBeNull();
    expect(card(r.el, 'Floss').querySelector('.meta')?.textContent).toBe('Streak: 7 days');
  });

  it('names the last run in place of no streak, and only once one ended', async () => {
    const r = await render();
    await r.habits([habitDoc('meds', { name: 'Evening meds' }), habitDoc('new', { name: 'New' })], {
      'meds_2026-09': Object.fromEntries(
        ['23', '24', '25', '26', '27', '28', '29', '30'].map((d) => [d, done]),
      ),
      'meds_2026-10': { '01': done, '02': done, '03': done },
    });
    expect(card(r.el, 'Evening meds').querySelector('.meta')?.textContent).toBe(
      'Last run: 11 days, to Sat 3 Oct',
    );
    expect(card(r.el, 'New').querySelector('.meta')?.textContent).toBe('No streak yet');
    r.modules.configureHabits({ notice: false });
    await r.fixture.whenStable();
    expect(card(r.el, 'Evening meds').querySelector('.meta')?.textContent).toBe('No streak yet');
  });

  it('words the last run in a weekday habit’s own unit', () => {
    expect(streakLine('weekly', 0, true, { count: 4, end: '2026-11-11', unit: 'Wednesdays' })).toBe(
      'Last run: 4 Wednesdays, to Wed 11 Nov',
    );
    expect(streakLine('daily', 0, true, { count: 1, end: '2026-11-27', unit: 'day' })).toBe(
      'Last run: 1 day, to Fri 27 Nov',
    );
  });
});
