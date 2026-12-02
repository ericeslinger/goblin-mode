import {
  DestroyRef,
  Injectable,
  Injector,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import { DOCUMENT } from '@angular/common';
import {
  type DataKey,
  HABIT_CHOICE_MAX,
  HABIT_ID,
  HABIT_NAME_MAX,
  HABIT_TEXT_MAX,
  HabitEntry,
  type HabitAnswer,
  type HabitAnswerKind,
  type HabitSchedule,
  type Weekday,
  addDays,
  autoId,
  canLogHabitDay,
  habitAnswerLine,
  habitDayKey,
  habitDayLoggable,
  habitDue,
  habitEntries,
  habitLogId,
  habitLastRun,
  habitLogMonths,
  habitMilestoneOn,
  habitMonth,
  habitNextDueDay,
  habitNotice,
  habitNoticeOn,
  habitPeriodCount,
  habitPeriodState,
  habitSettledOn,
  habitStreak,
  habitStrip,
  openHabitAnswer,
  paths,
  sealHabitAnswer,
  zonedDay,
  millisOf,
} from '@mossgoblin/schema';
import { AuthService } from '../auth.service';
import { DB, absent } from '../data/db';
import { ModulesService } from '../modules/modules.service';
import { NoteKeyService } from '../notes/note-key.service';
import { LocalStore } from '../platform/local-store';
import { NOW, RANDOM_BYTES, TIME_ZONE } from '../platform/platform';
import { Router } from '@angular/router';
import { CaptureService } from '../capture/capture.service';
import { TICK_MS, UNDO_MS } from '../reminders/reminders.service';
import { TemplatesService } from '../templates/templates.service';
import {
  type About,
  type Draft,
  type HabitAnswerGiven,
  type HabitLostAnswer,
  type HabitRecord,
  type HabitRefusal,
  type HabitShownAnswer,
  type HabitNoticeShown,
  type HabitUndoable,
  type HeldAnswer,
  type NewHabit,
  type NoticeRecord,
  type PlacedHabit,
  type RawEntry,
  type Waiting,
  answerFields,
  dayEmpty,
  onItsDay,
  readDays,
  storedTimes,
  storedWeekday,
  toRecord,
} from './habit-records';

export {
  type HabitAnswerGiven,
  type HabitLostAnswer,
  type HabitNoticeShown,
  type HabitRecord,
  type HabitRefusal,
  type HabitShownAnswer,
  type HabitUndoable,
  type NewHabit,
  type PlacedHabit,
  answerFields,
  storedTimes,
  storedWeekday,
} from './habit-records';

/** Where the answers waiting for the note key are kept on this device. */
export const HELD_ANSWERS_KEY = 'goblin.heldHabitAnswers';
/** Where a line of text being typed for a habit is kept, until it is saved. */
export const ANSWER_DRAFTS_KEY = 'goblin.habitAnswerDrafts';
/**
 * What Noticed (step 8 of #324, 2026-12-02) said on this device, by uid:
 * the day, the moments said that day, the last line shown per habit, and
 * the line standing. A convenience: cleared, a moment can be said once
 * more here, and nothing of it is stored in Firestore.
 */
export const HABIT_NOTICES_KEY = 'goblin.habitNotices';
/**
 * How many months further back Noticed reads for one habit while its
 * Undo stands, for a run longer than the strip's months: two years, as
 * the assistant's tools read a streak back.
 */
const NOTICE_READ_BACK_MONTHS = 24;

/**
 * What is kept under `key` that has a uid, each entry without one
 * dropped (review of #332, 2026-11-22): such an entry was written
 * before the gardener was known, so whose it is cannot be told.
 */
function owned<T>(store: LocalStore, key: string): Record<string, T> {
  const all = store.get<Record<string, unknown>>(key);
  if (!all || typeof all !== 'object') return {};
  const kept = Object.fromEntries(
    Object.entries(all).filter(([, v]) => !!v && typeof (v as { uid?: unknown }).uid === 'string'),
  ) as Record<string, T>;
  if (Object.keys(kept).length !== Object.keys(all).length) store.set(key, kept);
  return kept;
}

const SCHEDULES: readonly HabitSchedule[] = ['daily', 'weekly', 'monthly'];

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

/**
 * How old the clock may be and still be what the screen shows now: two
 * of its ticks. An older one stopped while the app was away (in the
 * background, or the device asleep), so the day on the screen is not
 * today's (review of #328, 2026-11-21).
 */
export const FRESH_MS = 2 * TICK_MS;

/**
 * Habits (#324, step 2): the gardener's habits and the month logs they
 * need, live, through the Firestore persistent cache; and the writes,
 * never awaited, so a tick works offline. Only while the module is on:
 * off, nothing is read. Today is the device's own day (`zonedDay` in
 * its zone, as Right Now decides today), rechecked as Right Now's clock
 * ticks, so a day that ends while the app is open moves on with it,
 * and again whenever the app comes back to the screen. A tick reads the
 * clock afresh as it is made (`dayOf`, review of #328, 2026-11-21).
 *
 * A habit reads the month logs `habitLogMonths` names, at most two;
 * where a screen shows the streak (`showStreaks`) and it ran past the
 * first of them (`complete: false`), one month more, and so on, never
 * before the month the habit began.
 *
 * A write made before the gardener is known (a session still being
 * restored) is held and written once he is, as a choice made then is
 * for the theme; signed out, it is let go.
 *
 * A write the server refuses (review of #327, 2026-11-21) is undone in
 * the cache by Firestore, so the tick goes from the screen; it is said
 * in `refusals`, with Try again (the same write, sent again) and
 * Dismiss, never retried by itself. A write waiting offline never
 * settles, so it says nothing.
 */
@Injectable({ providedIn: 'root' })
export class HabitsService {
  private readonly db = inject(DB);
  private readonly auth = inject(AuthService);
  private readonly modules = inject(ModulesService);
  private readonly random = inject(RANDOM_BYTES);
  private readonly now = inject(NOW);
  private readonly tz = inject(TIME_ZONE);
  private readonly keys = inject(NoteKeyService);
  private readonly store = inject(LocalStore);
  /** Templates and the editor only when a note habit is ticked. */
  private readonly injector = inject(Injector);
  /**
   * Answers held on this device for the note key (step 6 of #324), by
   * `{habit}_{day}`, as kept in HELD_ANSWERS_KEY, so a reload keeps them.
   */
  private readonly held = signal<Record<string, HeldAnswer>>(
    owned<HeldAnswer>(this.store, HELD_ANSWERS_KEY),
  );
  /**
   * Answers given while the gardener was not yet known (a session still
   * being restored): in memory with the tick, which waits too, and held
   * under his uid once he is; let go with it if he is signed out.
   */
  private readonly unowned: Omit<HeldAnswer, 'uid'>[] = [];
  /** Held answers let go because their day changed elsewhere. */
  private readonly lost = signal<Omit<HabitLostAnswer, 'message'>[]>([]);
  /**
   * The entry a note habit's tick made, by `{habit}_{day}`, until that
   * day is next logged, cleared or undone: a second tap meanwhile makes
   * no second entry (review of #332, 2026-11-22).
   */
  private readonly noting = new Map<string, string>();
  /** Answers opened, by uid, habit, day and sealed value; null: did not open. */
  private readonly opened = new Map<string, string | null>();
  private openedWith?: DataKey;

  /** What Noticed said on this device, by uid, as kept in HABIT_NOTICES_KEY. */
  private readonly noticeRecords = signal<Record<string, NoticeRecord>>(readNotices(this.store));
  /**
   * A tick made here whose line waits for its habit's months to be
   * heard, or read further back (step 8 of #324): only while its Undo
   * stands.
   */
  private readonly pendingNotice = signal<{
    uid: string;
    habit: string;
    day: string;
    before?: 'done' | 'skipped';
  } | null>(null);

  /** Every habit, archived ones too, by name. */
  readonly habits = signal<HabitRecord[]>([]);
  /** Whether the habits have been heard from the cache or the server. */
  readonly loaded = signal(false);
  readonly undoable = signal<HabitUndoable | null>(null);
  /** The time the day is read from; ticks while the app is open. */
  readonly clock = signal(this.now());
  /** Today, on the device's own clock and in its zone. */
  readonly today = computed(() => zonedDay(this.clock(), this.tz));
  readonly yesterday = computed(() => addDays(this.today(), -1));

  /** The month logs heard, by id; a log that does not exist is `{}`. */
  private readonly logs = signal<Record<string, Record<string, RawEntry>>>({});
  /** The extra months read back for a habit's streak, by habit. */
  private readonly extra = signal<Record<string, number>>({});
  /** How many screens show the streak now. */
  private readonly streakViewers = signal(0);
  private readonly listening = new Map<string, () => void>();
  private readonly waiting: Waiting[] = [];
  /** Refused writes, by key, with the write to send again. */
  private readonly refused = signal<{ about: About; write: Waiting }[]>([]);
  private uid?: string;
  private stopHabits?: () => void;
  private undoTimer?: ReturnType<typeof setTimeout>;

  private readonly weekStart = computed(() => this.modules.habitsConfig().weekStart);
  /** Noticed is on (step 8 of #324, 2026-12-02): the module and its switch. */
  private readonly noticing = computed(
    () => this.modules.habits() && habitNoticeOn(this.modules.habitsConfig()),
  );

  /**
   * The line a tick on this device made today (step 8 of #324,
   * 2026-12-02), while it stands: not put away, its day's entry still
   * done, its habit not archived. Right Now shows it until the day ends.
   */
  readonly notice = computed<HabitNoticeShown | null>(() => {
    const uid = this.auth.user()?.uid;
    if (!uid || !this.noticing()) return null;
    const shown = this.noticeRecords()[uid]?.shown;
    if (!shown || shown.away || shown.on !== this.today()) return null;
    if (this.entry(shown.habit, shown.day)?.state !== 'done') return null;
    const h = this.habits().find((x) => x.id === shown.habit);
    if (!h || h.archived) return null;
    return { habit: h.id, day: shown.day, name: h.name, line: shown.line };
  });

  /**
   * Of the months each habit needs, the newest run of them heard, oldest
   * first; empty while the newest is not (review of #328, 2026-11-21).
   */
  private readonly heard = computed(() => {
    const logs = this.logs();
    const out = new Map<string, { months: string[]; all: boolean }>();
    for (const [habit, months] of this.months()) {
      let i = months.length;
      while (i > 0 && habitLogId(habit, months[i - 1]) in logs) i--;
      out.set(habit, { months: months.slice(i), all: i === 0 });
    }
    return out;
  });

  /** The months each habit needs, oldest first. */
  private readonly months = computed(() => {
    const today = this.today();
    const extra = this.extra();
    const out = new Map<string, string[]>();
    for (const h of this.habits()) {
      const months = habitLogMonths(h.schedule, today, this.weekStart());
      for (let i = 0; i < (extra[h.id] ?? 0); i++) {
        months.unshift(habitMonth(addDays(`${months[0]}-01`, -1)));
      }
      out.set(h.id, months);
    }
    return out;
  });

  /** Refused writes, worded against today, oldest first. */
  readonly refusals = computed<HabitRefusal[]>(() => {
    const today = this.today();
    const yesterday = this.yesterday();
    return this.refused().map(({ about }) => {
      const { kind, day, name } = about;
      const when = day === today ? 'today' : day === yesterday ? 'yesterday' : day;
      const message =
        kind === 'log'
          ? `${name} could not be saved for ${when}.`
          : kind === 'add'
            ? `${name} could not be saved.`
            : `The change to ${name} could not be saved.`;
      return {
        key: about.key,
        habit: about.habit,
        ...(day !== undefined ? { day } : {}),
        name,
        message,
      };
    });
  });

  /** Held answers let go, worded against today, oldest first. */
  readonly lostAnswers = computed<HabitLostAnswer[]>(() => {
    const today = this.today();
    const yesterday = this.yesterday();
    return this.lost().map((l) => {
      const when = l.day === today ? 'today' : l.day === yesterday ? 'yesterday' : `on ${l.day}`;
      return {
        ...l,
        message: `Your answer for ${l.name} ${when} was not kept: the day was changed elsewhere.`,
      };
    });
  });

  /** Every habit placed on today, archived ones too, by time then name. */
  readonly placed = computed<PlacedHabit[]>(() => {
    const today = this.today();
    const yesterday = this.yesterday();
    const weekStart = this.weekStart();
    const logs = this.logs();
    const months = this.months();
    const heard = this.heard();
    const noticing = this.noticing();
    return this.habits()
      .map((h) => {
        const { entries, read, createdOn, loadedFrom } = this.history(h, months, logs, heard);
        // The one test of a loggable day, the assistant's too (review of #329).
        const yesterdayLoggable = habitDayLoggable(h, yesterday, today, { weekStart, createdOn });
        const settledOn = habitSettledOn(h, entries, today, weekStart);
        const answerOn = (day: string) => this.shownAnswer(h.id, day, entries.get(day));
        const todayAnswer = answerOn(today);
        const yesterdayAnswer = answerOn(yesterday);
        const due = habitDue(h, entries, today, weekStart);
        const state = habitPeriodState(h, entries, today, weekStart);
        const todayState = entries.get(today)?.state;
        const nextDue = habitNextDueDay(h, today);
        const streak = read ? habitStreak(h, entries, today, { weekStart, loadedFrom }) : undefined;
        // "Last run" in place of "No streak yet" (step 8 of #324), only
        // when the run that ended is wholly in the logs read.
        const ended =
          noticing && streak?.count === 0
            ? habitLastRun(h, entries, today, { weekStart, loadedFrom })
            : undefined;
        const lastRun = ended && 'count' in ended ? ended : undefined;
        return {
          ...h,
          due,
          state,
          count: habitPeriodCount(h, entries, today, weekStart),
          settledToday: due && (state !== 'none' || todayState !== undefined),
          ...(settledOn !== undefined ? { settledOn } : {}),
          ...(nextDue !== undefined ? { nextDue } : {}),
          today: todayState,
          yesterday: entries.get(yesterday)?.state,
          yesterdayLoggable,
          // A day of its own, for a habit of several days a week: one
          // already logged is not offered again (2026-11-23).
          yesterdayOpen:
            yesterdayLoggable &&
            !entries.has(yesterday) &&
            habitPeriodState(h, entries, yesterday, weekStart) === 'none',
          strip: habitStrip(h, entries, today, { weekStart, createdOn }).map((d) => {
            const answer = answerOn(d.day);
            // Noticed's leaf (step 8 of #324): the day a run was exactly
            // a milestone, derived, so every device shows it.
            const milestone =
              noticing && d.state === 'done'
                ? habitMilestoneOn(h, entries, d.day, { weekStart, loadedFrom })
                : undefined;
            return answer || milestone !== undefined
              ? {
                  ...d,
                  ...(answer ? { answer } : {}),
                  ...(milestone !== undefined ? { milestone } : {}),
                }
              : d;
          }),
          ...(todayAnswer ? { todayAnswer } : {}),
          ...(yesterdayAnswer ? { yesterdayAnswer } : {}),
          ...(streak ? { streak } : {}),
          ...(lastRun ? { lastRun } : {}),
        };
      })
      .sort(
        (a, b) =>
          (a.time ?? '99:99').localeCompare(b.time ?? '99:99') ||
          a.name.localeCompare(b.name) ||
          a.id.localeCompare(b.id),
      );
  });

  /** The habits not archived, as the Habits screen lists them. */
  readonly active = computed(() => this.placed().filter((h) => !h.archived));
  /** Archived habits, their history still shown. */
  readonly archived = computed(() => this.placed().filter((h) => h.archived));
  /**
   * Due today, nothing logged in its period yet: Right Now's list. A
   * habit of several days a week (2026-11-23) is on it while its week is
   * not met, on each day not yet logged.
   */
  readonly toDo = computed(() => this.placed().filter((h) => h.due && !h.settledToday));
  /** Due today and done or skipped today: Right Now's line under it. */
  readonly settled = computed(() => this.placed().filter((h) => h.settledToday));

  constructor() {
    // The habits, while signed in with the module on.
    effect(() => {
      const uid = this.auth.user()?.uid;
      const on = this.modules.habits();
      const key = uid && on ? uid : undefined;
      untracked(() => this.follow(key));
    });
    // The month logs the habits need, as they change.
    effect(() => {
      const months = this.months();
      untracked(() => this.listenLogs(months));
    });
    // A streak that ran past what is read, on a screen that shows it.
    effect(() => {
      if (this.streakViewers() === 0) return;
      const heard = this.heard();
      const more = this.placed().filter(
        (h) => h.streak && !h.streak.complete && heard.get(h.id)?.all,
      );
      if (!more.length) return;
      untracked(() =>
        this.extra.update((e) => {
          const next = { ...e };
          for (const h of more) next[h.id] = (next[h.id] ?? 0) + 1;
          return next;
        }),
      );
    });
    // A tick's line waiting on its habit's months (step 8 of #324):
    // tried again as they are heard, and let go with its Undo.
    effect(() => {
      if (!this.pendingNotice()) return;
      this.logs();
      this.undoable();
      this.habits();
      untracked(() => this.tryNotice());
    });
    // Answers held for the note key, written sealed once it is here
    // and the entry they belong to has been heard (step 6 of #324).
    effect(() => {
      const key = this.keys.key();
      const user = this.auth.user();
      const held = this.held();
      this.logs();
      if (!key || !user || !Object.keys(held).length) return;
      untracked(() => this.writeHeld(key, user.uid));
    });
    // Writes made before the gardener was known, and the answers given
    // with them, now his.
    effect(() => {
      const user = this.auth.user();
      untracked(() => {
        if (user === null) {
          this.waiting.length = 0;
          this.unowned.length = 0;
        } else if (user) {
          for (const w of this.waiting.splice(0)) this.send(user.uid, w);
          for (const a of this.unowned.splice(0)) this.hold({ ...a, uid: user.uid });
        }
      });
    });
    const tick = setInterval(() => this.clock.set(this.now()), TICK_MS);
    // Back on the screen, the day is read again at once: the tick above
    // does not run while the app is away (review of #328, 2026-11-21).
    const doc = inject(DOCUMENT);
    const back = () => {
      if (!doc.hidden) this.clock.set(this.now());
    };
    doc.addEventListener('visibilitychange', back);
    doc.defaultView?.addEventListener('pageshow', back);
    // Another tab said a line or put one away (review of #379): this one
    // shows the same. A value that cannot be read (corrupt, removed, or
    // a `clear()`, whose key is null) is passed over, as `freshNotices`
    // passes it over, so this tab keeps its standing line and what it
    // has said (review of #379, 2026-12-02).
    const notices = (e: StorageEvent) => {
      if (e.key !== HABIT_NOTICES_KEY && e.key !== null) return;
      if (this.store.get(HABIT_NOTICES_KEY) === undefined) return;
      this.noticeRecords.set(readNotices(this.store));
    };
    doc.defaultView?.addEventListener('storage', notices);
    inject(DestroyRef).onDestroy(() => {
      doc.removeEventListener('visibilitychange', back);
      doc.defaultView?.removeEventListener('pageshow', back);
      doc.defaultView?.removeEventListener('storage', notices);
      this.follow(undefined);
      clearInterval(tick);
      clearTimeout(this.undoTimer);
    });
  }

  /**
   * A habit's check-ins as heard, from the months it needs: whether the
   * months the strip needs are all heard (`read`), whether every month
   * asked for is (`all`), the day it began in the device's zone, and the
   * first day the logs read cover, none when they reach its month.
   */
  private history(
    h: HabitRecord,
    months = this.months(),
    logs = this.logs(),
    heard = this.heard(),
  ): {
    entries: Map<string, HabitEntry>;
    read: boolean;
    all: boolean;
    createdOn?: string;
    loadedFrom?: string;
  } {
    const ids = (months.get(h.id) ?? []).map((m) => habitLogId(h.id, m));
    const entries = habitEntries(
      ids
        .filter((id) => id in logs)
        .map((id) => ({
          month: id.slice(-7),
          days: logs[id] as unknown as Record<string, HabitEntry>,
        })),
    );
    // The streak is counted on the newest months heard, so while a
    // further month is read back it stays as it was, `complete:
    // false` ("at least"); unknown only while the months the strip
    // needs are not all heard (review of #328, 2026-11-21).
    const run = heard.get(h.id)?.months ?? [];
    const base = habitLogMonths(h.schedule, this.today(), this.weekStart()).length;
    const createdOn = h.createdAt === undefined ? undefined : zonedDay(h.createdAt, this.tz);
    const firstMonth = run[0];
    const loadedFrom =
      firstMonth && !(createdOn && habitMonth(createdOn) >= firstMonth)
        ? `${firstMonth}-01`
        : undefined;
    return {
      entries,
      read: run.length >= base,
      all: !!heard.get(h.id)?.all,
      ...(createdOn !== undefined ? { createdOn } : {}),
      ...(loadedFrom !== undefined ? { loadedFrom } : {}),
    };
  }

  /**
   * A screen showing streaks; call the result when it goes. Once none
   * does, the months read back for them are let go (review of #328,
   * 2026-11-21).
   */
  showStreaks(): () => void {
    this.streakViewers.update((n) => n + 1);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.streakViewers.update((n) => n - 1);
      if (this.streakViewers() === 0) this.extra.set({});
    };
  }

  /**
   * Adds a habit, daily unless a schedule is given (step 5 of #324),
   * done unless an answer is (step 6), with its choices or template; a
   * name past HABIT_NAME_MAX is cut. None is made for an answer it
   * cannot hold (`answerFields`).
   */
  add(input: NewHabit): string | undefined {
    const made = this.newHabit(input);
    if (!made) return undefined;
    const { id, name, data } = made;
    this.write({
      path: (uid) => paths.habit(uid, id),
      data,
      merge: false,
      about: { key: `habit:${id}`, habit: id, name, kind: 'add' },
    });
    this.clock.set(this.now());
    return id;
  }

  /**
   * Makes a habit at its given id only if none is there (review of
   * #333, 2026-11-22), for the feelings journal's move: a transaction,
   * so a habit another device made, renamed, retimed or archived is
   * never written over. Needs the server: offline, or with the
   * gardener not known, it rejects and nothing is written. Its name is
   * never cut: one past HABIT_NAME_MAX is refused, as is a given id a
   * habit could not have. True when made, false when one was there.
   */
  addIfAbsent(input: NewHabit & { id: string }): Promise<boolean> {
    const uid = this.auth.user()?.uid;
    const made = this.newHabit(input);
    if (!uid) return Promise.reject(new Error('not signed in'));
    if (!made || made.id !== input.id || made.name !== input.name.trim()) {
      return Promise.reject(new Error('not a habit'));
    }
    return this.db.setIf(paths.habit(uid, made.id), absent, made.data);
  }

  /** A new habit's id, name and document, as `add` writes it. */
  private newHabit(
    input: NewHabit,
  ): { id: string; name: string; data: Record<string, unknown> } | undefined {
    const name = input.name.trim().slice(0, HABIT_NAME_MAX).trim();
    if (!name) return undefined;
    const answer = answerFields(input.answer ?? 'done', input.choices, input.template);
    if (!answer) return undefined;
    const now = this.now();
    const id = input.id && HABIT_ID.test(input.id) ? input.id : autoId(this.random);
    const time = input.time && TIME.test(input.time) ? input.time : undefined;
    const tz = input.tz && input.tz.length <= 64 ? input.tz : this.tz;
    const schedule =
      input.schedule && SCHEDULES.includes(input.schedule) ? input.schedule : 'daily';
    const times = storedTimes(schedule, input.times);
    const weekday = storedWeekday(schedule, input.times, input.weekday);
    const data: Record<string, unknown> = {
      name,
      schedule,
      ...(times !== undefined ? { times } : {}),
      ...(weekday !== undefined ? { weekday } : {}),
      tz,
      ...answer,
      nudge: !!input.nudge && time !== undefined,
      archived: false,
      createdAt: this.db.timestamp(now),
      updatedAt: this.db.timestamp(now),
      createdBy: 'user',
    };
    if (time !== undefined) data['time'] = time;
    return { id, name, data };
  }

  rename(id: string, name: string): void {
    const trimmed = name.trim().slice(0, HABIT_NAME_MAX).trim();
    if (!trimmed) return;
    this.update(id, { name: trimmed });
  }

  /**
   * A time of day, "HH:MM", or none (any time); the zone becomes the
   * device's. The nudge is written with it, as a nudge needs a time:
   * with none, it is off.
   */
  setTime(id: string, time: string | undefined, nudge = false): void {
    if (time !== undefined && !TIME.test(time)) return;
    this.update(id, {
      time: time ?? this.db.deleteField(),
      tz: this.tz,
      nudge: time !== undefined && nudge,
    });
  }

  /**
   * The nudge on or off (step 4 of #324), its time and zone as they are;
   * on only with a time, as the rules hold.
   */
  setNudge(id: string, nudge: boolean): void {
    const h = this.habits().find((x) => x.id === id);
    if (nudge && h?.time === undefined) return;
    this.update(id, { nudge });
  }

  /**
   * How often (step 5 of #324, 2026-11-22): only the schedule is
   * written. The logs stay as they are and are read again by the new
   * schedule's periods, so nothing logged is lost and a change back
   * reads them as before. A nudge stays as it was, sent or not by
   * `habitNudgePlan`. With it a weekly habit's days a week (2026-11-23):
   * 2 to 7 written, else removed, so a habit made daily or monthly loses
   * its target in the same write, as the rules require. And its own day
   * of the week (2026-11-25), written or removed the same way: a habit
   * made daily or monthly, or given a target, loses it in that write.
   */
  setSchedule(id: string, schedule: HabitSchedule, times?: number, weekday?: Weekday): void {
    if (!SCHEDULES.includes(schedule)) return;
    const target = storedTimes(schedule, times);
    const day = storedWeekday(schedule, times, weekday);
    this.update(id, {
      schedule,
      times: target ?? this.db.deleteField(),
      weekday: day ?? this.db.deleteField(),
    });
  }

  /**
   * What a habit is answered with (step 6 of #324, 2026-11-22): its kind
   * and its choices or template, the other removed. The logs stay as
   * they are: every entry shows what it holds whatever the kind now (an
   * answer, opened; a note, its link), and a new tick asks for the new
   * kind's answer. Nothing for an answer the habit cannot hold.
   */
  setAnswer(id: string, answer: HabitAnswer, choices?: string[], template?: string): void {
    const fields = answerFields(answer, choices, template);
    if (!fields) return;
    this.update(id, {
      answer: fields.answer,
      choices: fields.choices ?? this.db.deleteField(),
      template: fields.template ?? this.db.deleteField(),
    });
  }

  archive(id: string, archived: boolean): void {
    this.update(id, { archived });
  }

  /**
   * Logs `shown` (the screen's today, or its yesterday after the fact)
   * as done or skipped, with Undo; a merged write of that one day to the
   * month's log, on the day `dayOf` makes of it.
   */
  log(
    habit: HabitRecord,
    shown: string,
    state: 'done' | 'skipped',
    answer?: HabitAnswerGiven,
  ): void {
    const day = this.dayOf(shown);
    if (day && onItsDay(habit, day)) this.logOn(habit, day, state, answer);
  }

  /**
   * A note habit's tick (step 6 of #324, 2026-11-22): a new entry from
   * its template, made as From template makes one (TemplatesService.use:
   * a living template's note, or a fresh entry), the day marked done at
   * the tap with the entry's note id, and the entry opened to write in,
   * the capture loop taking over. A template that is gone logs the day
   * done with no note. Returns the note opened, if one was.
   */
  logNote(habit: HabitRecord, shown: string): { id: string; text: string } | undefined {
    const day = this.dayOf(shown);
    if (!day || !onItsDay(habit, day)) return undefined;
    // A second tap (review of #332, 2026-11-22): the day already being
    // logged, or already holding its entry, makes no second one; the
    // entry it has is opened instead.
    const k = `${habit.id}_${day}`;
    const stored = this.entry(habit.id, day);
    const has =
      this.noting.get(k) ??
      (stored?.state === 'done' && typeof stored['noteId'] === 'string'
        ? stored['noteId']
        : undefined);
    if (has) {
      void this.injector.get(Router).navigate(['/n', has]);
      return undefined;
    }
    // Lazily: the notes and the editor are not the Habits screen's own.
    const note = habit.template
      ? this.injector.get(TemplatesService).use(habit.template)
      : undefined;
    this.logOn(habit, day, 'done', note ? { noteId: note.id } : undefined);
    if (!note) return undefined;
    this.noting.set(k, note.id);
    this.injector.get(CaptureService).openNote(note.id, note.text);
    void this.injector.get(Router).navigate(['/n', note.id]);
    return note;
  }

  /**
   * Logs `day` as `state` with `answer`. A choice or a line of text is
   * sealed with the note key before it is written, under the day's own
   * aad (`sealHabitAnswer`, padded); without the key on this device the
   * tick is written at once without it, and the answer is held here
   * (HELD_ANSWERS_KEY) and written into that entry, sealed, once the key
   * comes: it is never written plain, and a reload keeps it. A skip
   * holds no answer.
   */
  private logOn(
    habit: HabitRecord,
    day: string,
    state: 'done' | 'skipped',
    answer?: HabitAnswerGiven,
  ): void {
    const before = this.entry(habit.id, day);
    const heldBefore = this.held()[`${habit.id}_${day}`];
    const at = this.now();
    this.noting.delete(`${habit.id}_${day}`);
    this.unhold(habit.id, day);
    this.dropDraft(habit.id, day);
    const entry: Record<string, unknown> = {
      state,
      at: this.db.timestamp(at),
      answer: this.db.deleteField(),
      noteId: this.db.deleteField(),
    };
    const kind: HabitAnswerKind = habit.answer === 'choice' ? 'choice' : 'text';
    const max = kind === 'choice' ? HABIT_CHOICE_MAX : HABIT_TEXT_MAX;
    const text =
      state === 'done' && answer && 'text' in answer ? habitAnswerLine(answer.text, max) : '';
    if (state === 'done' && answer && 'noteId' in answer) entry['noteId'] = answer.noteId;
    if (text) {
      const key = this.keys.key();
      const uid = this.auth.user()?.uid;
      if (key && uid) entry['answer'] = sealHabitAnswer(key, uid, habit.id, day, kind, text);
      else if (uid) this.hold({ uid, habit: habit.id, day, kind, text, at });
      else this.unowned.push({ habit: habit.id, day, kind, text, at });
    }
    this.writeDay(habit.id, day, entry);
    const when = day === this.today() ? '' : ' yesterday';
    const what = state === 'done' ? (kind === 'choice' && text ? text : 'done') : 'skipped';
    // Undo takes back the tick, never the note it made (review of #332).
    const note = state === 'done' && !!answer && 'noteId' in answer;
    this.offerUndo({
      habit: habit.id,
      day,
      message: `${habit.name}: ${what}${when}${note ? ' · Undo keeps the entry' : ''}`,
      before,
      ...(heldBefore ? { heldBefore } : {}),
      ...(state === 'done' && before?.state !== 'done' ? { ticked: true as const } : {}),
    });
    // After the write, never before it, and never waited on.
    this.noticeTick(habit.id, day, state, before?.state);
  }

  /**
   * Noticed (step 8 of #324, Eric 2026-12-02, "surprise me"): a done
   * tick made on this device is looked at, from the entries already
   * heard with the tick laid over them, right after its write was made
   * (offline as online). A line is shown at most once a day on this
   * device, and a moment once; a later tick that day that makes one gets
   * its leaf only. Never for a skip, a clear, or a day logged elsewhere.
   */
  private noticeTick(
    habit: string,
    day: string,
    state: 'done' | 'skipped',
    before: 'done' | 'skipped' | undefined,
  ): void {
    this.endPending();
    const uid = this.auth.user()?.uid;
    if (state !== 'done' || before === 'done' || !uid || !this.noticing()) return;
    this.pendingNotice.set({ uid, habit, day, ...(before ? { before } : {}) });
    this.tryNotice();
  }

  /**
   * The waiting tick's line, if it can be said now: once its habit's
   * months are heard, and with a run longer than them, once the months
   * before are (one more at a time, to NOTICE_READ_BACK_MONTHS, for that
   * habit alone). Let go when its Undo goes, or it is said.
   */
  private tryNotice(): void {
    const p = this.pendingNotice();
    if (!p) return;
    const u = this.undoable();
    const h = this.habits().find((x) => x.id === p.habit);
    if (this.auth.user()?.uid !== p.uid || u?.habit !== p.habit || u.day !== p.day || !h) {
      return this.endPending();
    }
    const { entries, read, all, createdOn, loadedFrom } = this.history(h);
    if (!read) return;
    const after = new Map<string, { state: 'done' | 'skipped' }>(entries);
    after.set(p.day, { state: 'done' });
    const record = this.noticeRecord(p.uid);
    const notice = habitNotice({
      habitId: h.id,
      name: h.name,
      habit: h,
      after,
      day: p.day,
      ...(p.before ? { before: { state: p.before } } : {}),
      today: this.today(),
      weekStart: this.weekStart(),
      ...(loadedFrom !== undefined ? { loadedFrom } : {}),
      ...(createdOn !== undefined ? { createdOn } : {}),
      ...(record.last[h.id] ? { avoidLineId: record.last[h.id] } : {}),
    });
    if (notice && 'needMore' in notice) {
      const more = this.extra()[h.id] ?? 0;
      if (!all) return;
      if (more >= NOTICE_READ_BACK_MONTHS) return this.endPending();
      this.extra.update((e) => ({ ...e, [h.id]: more + 1 }));
      return;
    }
    this.endPending();
    if (!notice) return;
    // Said already here, or a line already shown today: the leaf only.
    if (record.said.includes(notice.key) || record.shown) return;
    const prevLast = record.last[h.id];
    this.setNoticeRecord(p.uid, {
      day: record.day,
      said: [...record.said, notice.key],
      last: { ...record.last, [h.id]: notice.lineId },
      shown: {
        habit: h.id,
        day: p.day,
        on: record.day,
        key: notice.key,
        line: notice.line,
        ...(prevLast ? { prevLast } : {}),
      },
    });
  }

  /** Lets the waiting tick go, and the months read back for it alone. */
  private endPending(): void {
    const p = this.pendingNotice();
    if (!p) return;
    this.pendingNotice.set(null);
    if (this.streakViewers() === 0 && this.extra()[p.habit] !== undefined) {
      this.extra.update(({ [p.habit]: _gone, ...rest }) => rest);
    }
  }

  /**
   * This device's record for `uid`, as of today: a new day starts a new
   * budget and forgets what was said, keeping the last line per habit.
   */
  private noticeRecord(uid: string): NoticeRecord {
    const today = this.today();
    // Read afresh (review of #379): another tab may have said a line, or
    // put one away, since this one last looked.
    const kept = this.freshNotices()[uid];
    if (kept?.day === today) return kept;
    return { day: today, said: [], last: kept?.last ?? {} };
  }

  /**
   * What is kept, read afresh from storage, so two tabs share one record
   * and one line a day; what this tab holds when storage cannot be read.
   */
  private freshNotices(): Record<string, NoticeRecord> {
    const stored =
      this.store.get(HABIT_NOTICES_KEY) === undefined ? undefined : readNotices(this.store);
    const all = stored ?? this.noticeRecords();
    if (stored) this.noticeRecords.set(stored);
    return all;
  }

  /** Writes `uid`'s record over a fresh read, leaving every other as stored. */
  private setNoticeRecord(uid: string, record: NoticeRecord): void {
    const all = { ...this.freshNotices(), [uid]: record };
    this.noticeRecords.set(all);
    this.store.set(HABIT_NOTICES_KEY, all);
  }

  /** Puts the standing line away for the day; it stays said (step 8 of #324). */
  putNoticeAway(): void {
    const uid = this.auth.user()?.uid;
    if (!uid) return;
    const record = this.noticeRecord(uid);
    if (!record.shown) return;
    this.setNoticeRecord(uid, { ...record, shown: { ...record.shown, away: true } });
  }

  /**
   * A tick taken back (Undo, or refused by the server): its line goes,
   * and is forgotten, so ticking again says it again.
   */
  private forgetNotice(habit: string, day: string): void {
    const p = this.pendingNotice();
    if (p?.habit === habit && p.day === day) this.endPending();
    const uid = this.auth.user()?.uid;
    if (!uid) return;
    const record = this.noticeRecord(uid);
    const shown = record.shown;
    if (!shown || shown.habit !== habit || shown.day !== day) return;
    const last = { ...record.last };
    if (shown.prevLast) last[habit] = shown.prevLast;
    else delete last[habit];
    this.setNoticeRecord(uid, {
      day: record.day,
      said: record.said.filter((k) => k !== shown.key),
      last,
    });
  }

  /** The line being typed for a habit's day, kept on this device until saved. */
  draft(habit: string, day: string): string {
    const uid = this.auth.user()?.uid;
    const d = owned<Draft>(this.store, ANSWER_DRAFTS_KEY)[`${habit}_${day}`];
    return uid && d?.uid === uid ? d.text : '';
  }

  /** Keeps what is typed for a habit's day, so a reload does not lose it. */
  setDraft(habit: string, day: string, text: string): void {
    if (!text) return this.dropDraft(habit, day);
    // Whose, always (review of #332): no habit is listed before the
    // gardener is known, so a line is never typed without him.
    const uid = this.auth.user()?.uid;
    if (!uid) return;
    const all = owned<Draft>(this.store, ANSWER_DRAFTS_KEY);
    this.store.set(ANSWER_DRAFTS_KEY, { ...all, [`${habit}_${day}`]: { uid, text } });
  }

  dropDraft(habit: string, day: string): void {
    const all = this.store.get<Record<string, unknown>>(ANSWER_DRAFTS_KEY);
    if (!all || !(`${habit}_${day}` in all)) return;
    const { [`${habit}_${day}`]: _gone, ...rest } = all;
    this.store.set(ANSWER_DRAFTS_KEY, rest);
  }

  /**
   * A day's answer as shown: one held here for the key, on the tick it
   * was given with; else the stored one, opened with this device's key
   * (or `sealed` when there is none, or it does not open); else the
   * note the entry opened.
   */
  private shownAnswer(
    habit: string,
    day: string,
    raw: HabitEntry | undefined,
  ): HabitShownAnswer | undefined {
    if (!raw) return undefined;
    const held = this.held()[`${habit}_${day}`];
    if (
      held &&
      raw.state === 'done' &&
      raw.answer === undefined &&
      millisOf(raw.at) === held.at &&
      held.uid === this.uid
    ) {
      return { text: held.text, held: true };
    }
    if (typeof raw.answer === 'string') {
      const text = this.open(habit, day, raw.answer);
      return text === null ? { sealed: true } : { text };
    }
    if (typeof raw.noteId === 'string') return { noteId: raw.noteId };
    return undefined;
  }

  /** A stored answer's text, or null when this device cannot open it. */
  private open(habit: string, day: string, sealed: string): string | null {
    const key = this.keys.key();
    const uid = this.uid;
    if (!key || !uid) return null;
    if (key !== this.openedWith) {
      this.opened.clear();
      this.openedWith = key;
    }
    const at = `${uid}|${habit}|${day}|${sealed}`;
    let text = this.opened.get(at);
    if (text === undefined) {
      try {
        text = openHabitAnswer(key, uid, habit, day, sealed);
      } catch {
        text = null;
      }
      this.opened.set(at, text);
    }
    return text;
  }

  private hold(answer: HeldAnswer): void {
    this.setHeld({ ...this.held(), [`${answer.habit}_${answer.day}`]: answer });
  }

  private unhold(habit: string, day: string): void {
    const all = this.held();
    if (!(`${habit}_${day}` in all)) return;
    const { [`${habit}_${day}`]: _gone, ...rest } = all;
    this.setHeld(rest);
  }

  private setHeld(next: Record<string, HeldAnswer>): void {
    this.held.set(next);
    this.store.set(HELD_ANSWERS_KEY, next);
  }

  /**
   * The answers held for the key, now that it is here: each written,
   * sealed, into the entry it was given with, as a merged write of that
   * day's `answer` alone, once the day's log is heard and the entry is
   * still that tick (done at the same moment, with no answer); let go
   * when the entry has changed since (undone, skipped, answered on
   * another device, or by the assistant), and said so (`lostAnswers`,
   * review of #332, 2026-11-22): this device's own changes to the day
   * take the held answer with them first, so a change found here was
   * made elsewhere. Another gardener's are left as they are, and so is
   * one whose tick the server refused while that refusal stands (its
   * Try again sends the same tick back).
   */
  private writeHeld(key: DataKey, uid: string): void {
    for (const h of Object.values(this.held())) {
      if (h.uid !== uid) continue;
      const logId = habitLogId(h.habit, habitMonth(h.day));
      if (!(logId in this.logs())) continue;
      if (this.refused().some((r) => r.about.key === `log:${h.habit}:${h.day}`)) continue;
      const raw = this.entry(h.habit, h.day);
      this.unhold(h.habit, h.day);
      const same =
        raw?.state === 'done' &&
        raw['answer'] === undefined &&
        raw['noteId'] === undefined &&
        millisOf(raw['at']) === h.at;
      if (!same) {
        const k = `${h.habit}_${h.day}`;
        this.lost.update((list) => [
          ...list.filter((l) => l.key !== k),
          { key: k, habit: h.habit, day: h.day, name: this.nameOf(h.habit) },
        ]);
        continue;
      }
      const answer = sealHabitAnswer(key, uid, h.habit, h.day, h.kind, h.text);
      this.writeDay(h.habit, h.day, { answer });
    }
  }

  /** Puts a lost answer's line away. */
  dismissLost(key: string): void {
    this.lost.update((list) => list.filter((l) => l.key !== key));
  }

  /** Whether the month log holding `day` has been heard for `habit`. */
  dayHeard(habit: string, day: string): boolean {
    return habitLogId(habit, habitMonth(day)) in this.logs();
  }

  /** The state stored for a habit's day, as heard; none when empty. */
  stateOn(habit: string, day: string): 'done' | 'skipped' | undefined {
    return this.entry(habit, day)?.state;
  }

  /**
   * Marks a day done with nothing in it, offering no Undo: for a habit
   * the app makes itself out of a reminder already done that day (a
   * feelings journal's, step 7 of #324, 2026-11-22), so its nudge does
   * not push for a day already tended. Only a day that holds nothing on
   * the server is written (review of #333, 2026-11-22): a transaction,
   * so a day logged on another device, its entry's note with it, is
   * never written over. Needs the server: offline, or with the gardener
   * not known, it rejects and nothing is written. False when the day
   * held an entry, or cannot be logged. With `forUid`, it rejects unless
   * that gardener is the one signed in and the habits heard are his.
   */
  markDoneIfEmpty(habit: string, day: string, forUid?: string): Promise<boolean> {
    const uid = this.auth.user()?.uid;
    if (!uid) return Promise.reject(new Error('not signed in'));
    // Asked for one gardener (review of #333, 2026-11-22): refused once
    // another is signed in, or while the habits heard are not his yet.
    if (forUid !== undefined && (forUid !== uid || forUid !== this.uid))
      return Promise.reject(new Error('signed in as someone else'));
    if (!canLogHabitDay(day, this.today())) return Promise.resolve(false);
    const month = habitMonth(day);
    const key = habitDayKey(day);
    return this.db.setIf(
      paths.habitLog(uid, habitLogId(habit, month)),
      dayEmpty(key),
      {
        habit,
        month,
        days: { [key]: { state: 'done', at: this.db.timestamp(this.now()) } },
        updatedAt: this.db.timestamp(this.now()),
      },
      { merge: true },
    );
  }

  /** Clears a day's check-in, the day as `dayOf` makes it. */
  clear(habit: HabitRecord, shown: string): void {
    const day = this.dayOf(shown);
    if (!day) return;
    const before = this.entry(habit.id, day);
    if (!before) return;
    const heldBefore = this.held()[`${habit.id}_${day}`];
    this.noting.delete(`${habit.id}_${day}`);
    this.unhold(habit.id, day);
    this.writeDay(habit.id, day, undefined);
    const when = day === this.today() ? 'today' : 'yesterday';
    // The entry it made stays in his notes (review of #332, 2026-11-22).
    const note = typeof before['noteId'] === 'string' ? ' · the entry stays in your notes' : '';
    this.offerUndo({
      habit: habit.id,
      day,
      message: `${habit.name}: cleared ${when}${note}`,
      before,
      ...(heldBefore ? { heldBefore } : {}),
    });
  }

  /** Puts the day back as it was before the last log or clear. */
  undo(): void {
    const last = this.undoable();
    if (!last) return;
    this.undoable.set(null);
    clearTimeout(this.undoTimer);
    this.noting.delete(`${last.habit}_${last.day}`);
    this.unhold(last.habit, last.day);
    // Only a tick's Undo takes its line back (review of #379): the Undo
    // of a clear or a skip puts the day back done, and its line with it.
    if (last.ticked) this.forgetNotice(last.habit, last.day);
    // An answer that was waiting for the key waits again, on its tick.
    if (last.heldBefore) this.hold(last.heldBefore);
    if (!last.before) {
      this.writeDay(last.habit, last.day, undefined);
      return;
    }
    const restored: Record<string, unknown> = {
      answer: this.db.deleteField(),
      noteId: this.db.deleteField(),
      ...last.before,
    };
    this.writeDay(last.habit, last.day, restored);
  }

  /** Sends a refused write again; refused again, it says so again. */
  retry(key: string): void {
    const found = this.refused().find((r) => r.about.key === key);
    if (!found) return;
    this.dismiss(key);
    this.write(found.write);
  }

  /** Puts a refused write's line away; the write is not sent again. */
  dismiss(key: string): void {
    this.refused.update((list) => list.filter((r) => r.about.key !== key));
  }

  /**
   * The day a tap means, the clock read afresh as it is made (review of
   * #328, 2026-11-21); none when that day can no longer be logged. With
   * the clock still fresh (`FRESH_MS`), the screen was showing the day
   * it was tapped on, so it means that day, even if midnight came
   * between: a tick at 00:00:05 on a row that said today at 23:59:50
   * goes to that day, yesterday now and still loggable. With a stale
   * clock (the app was away, and the screen not yet redrawn) the screen
   * showed a day that has gone, so its today means today and its
   * yesterday yesterday.
   */
  private dayOf(shown: string): string | undefined {
    const now = this.now();
    const fresh = now - this.clock() <= FRESH_MS;
    const was = { today: this.today(), yesterday: this.yesterday() };
    this.clock.set(now);
    const day = fresh
      ? shown
      : shown === was.today
        ? this.today()
        : shown === was.yesterday
          ? this.yesterday()
          : shown;
    return canLogHabitDay(day, this.today()) ? day : undefined;
  }

  /** The stored entry for a habit's day, as it was heard. */
  private entry(habit: string, day: string): RawEntry | undefined {
    return this.logs()[habitLogId(habit, habitMonth(day))]?.[habitDayKey(day)];
  }

  private offerUndo(u: HabitUndoable): void {
    this.undoable.set(u);
    clearTimeout(this.undoTimer);
    this.undoTimer = setTimeout(() => this.undoable.set(null), UNDO_MS);
  }

  /** Writes one day of a month log, or removes it with `entry` undefined. */
  private writeDay(habit: string, day: string, entry: Record<string, unknown> | undefined): void {
    const month = habitMonth(day);
    const id = habitLogId(habit, month);
    this.write({
      path: (uid) => paths.habitLog(uid, id),
      data: {
        habit,
        month,
        days: { [habitDayKey(day)]: entry ?? this.db.deleteField() },
        updatedAt: this.db.timestamp(this.now()),
      },
      merge: true,
      about: { key: `log:${habit}:${day}`, habit, day, name: this.nameOf(habit), kind: 'log' },
    });
  }

  private update(id: string, change: Record<string, unknown>): void {
    this.write({
      path: (uid) => paths.habit(uid, id),
      data: { ...change, updatedAt: this.db.timestamp(this.now()) },
      merge: true,
      about: { key: `habit:${id}`, habit: id, name: this.nameOf(id), kind: 'change' },
    });
  }

  private nameOf(id: string): string {
    return this.habits().find((h) => h.id === id)?.name ?? 'A habit';
  }

  private write(w: Waiting): void {
    const user = this.auth.user();
    if (user === null) return;
    if (user === undefined) {
      this.waiting.push(w);
      return;
    }
    this.send(user.uid, w);
  }

  /**
   * Sends a write, never awaited. Saved, it clears a refusal of the
   * same thing; refused, it says so, and a refused day takes its Undo
   * with it, the tick it offered to undo being gone.
   */
  private send(uid: string, w: Waiting): void {
    const key = w.about.key;
    this.db.set(w.path(uid), w.data, { merge: w.merge }).then(
      () => {
        if (this.auth.user()?.uid === uid) this.dismiss(key);
      },
      (err) => {
        console.error('habit write failed', err);
        if (this.auth.user()?.uid !== uid) return;
        this.refused.update((list) => [
          ...list.filter((r) => r.about.key !== key),
          { about: w.about, write: w },
        ]);
        // A refused tick to done takes its line back; a refused clear or
        // skip leaves the day done, and its line standing.
        if (w.about.kind === 'log' && w.about.day !== undefined && wroteDone(w, w.about.day)) {
          this.forgetNotice(w.about.habit, w.about.day);
        }
        const last = this.undoable();
        if (w.about.kind === 'log' && last?.habit === w.about.habit && last.day === w.about.day) {
          this.undoable.set(null);
          clearTimeout(this.undoTimer);
        }
      },
    );
  }

  /** Listens to `uid`'s habits, or to nothing. */
  private follow(uid: string | undefined): void {
    if (uid === this.uid) return;
    this.stopHabits?.();
    this.stopHabits = undefined;
    for (const stop of this.listening.values()) stop();
    this.listening.clear();
    this.uid = uid;
    this.habits.set([]);
    this.logs.set({});
    this.extra.set({});
    this.loaded.set(false);
    this.undoable.set(null);
    this.refused.set([]);
    this.lost.set([]);
    this.pendingNotice.set(null);
    this.noting.clear();
    if (!uid) return;
    this.stopHabits = this.db.listenDocs(
      paths.habits(uid),
      {},
      {},
      (docs) => {
        this.habits.set(
          docs.flatMap((d) => {
            const h = toRecord(d.id, d.data);
            return h ? [h] : [];
          }),
        );
        this.loaded.set(true);
      },
      (err) => console.error('habits listener', err),
    );
  }

  /** Listens to exactly the month logs `months` names, by their derived ids. */
  private listenLogs(months: ReadonlyMap<string, string[]>): void {
    const uid = this.uid;
    const wanted = new Set<string>();
    if (uid) {
      for (const [habit, list] of months) for (const m of list) wanted.add(habitLogId(habit, m));
    }
    for (const [id, stop] of this.listening) {
      if (wanted.has(id)) continue;
      stop();
      this.listening.delete(id);
      this.logs.update((l) => {
        const { [id]: _gone, ...rest } = l;
        return rest;
      });
    }
    if (!uid) return;
    for (const id of wanted) {
      if (this.listening.has(id)) continue;
      this.listening.set(
        id,
        this.db.listenDoc(
          paths.habitLog(uid, id),
          {},
          (data) => this.logs.update((l) => ({ ...l, [id]: readDays(data, id.slice(-7)) })),
          (err) => console.error('habit log listener', err),
        ),
      );
    }
  }
}

/** What Noticed kept on this device, each uid's record checked in shape. */
function readNotices(store: LocalStore): Record<string, NoticeRecord> {
  const all = store.get<Record<string, unknown>>(HABIT_NOTICES_KEY);
  if (!all || typeof all !== 'object') return {};
  const out: Record<string, NoticeRecord> = {};
  for (const [uid, r] of Object.entries(all)) {
    const rec = r as Partial<NoticeRecord> | null;
    if (!rec || typeof rec.day !== 'string' || !Array.isArray(rec.said)) continue;
    const last = rec.last && typeof rec.last === 'object' ? rec.last : {};
    const shown =
      rec.shown && typeof rec.shown.line === 'string' && typeof rec.shown.habit === 'string'
        ? rec.shown
        : undefined;
    out[uid] = {
      day: rec.day,
      said: rec.said.filter((k): k is string => typeof k === 'string'),
      last,
      ...(shown ? { shown } : {}),
    };
  }
  return out;
}

/** Whether a day write `w` makes `day` done: a tick's, not a clear's or a skip's. */
function wroteDone(w: Waiting, day: string): boolean {
  const days = w.data['days'] as Record<string, unknown> | undefined;
  const entry = days?.[habitDayKey(day)] as { state?: unknown } | undefined;
  return entry?.state === 'done';
}
