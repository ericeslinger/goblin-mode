// The records registry (2026-12-05, Eric, #392: "Build it in an
// extensible way - I suspect things like projects and habits are going
// to need structured metadata as well"; DESIGN.md, Records and note
// meta). One entry per record: a module's own collection of small
// records under `users/{uid}`, or a typed entry on a note
// (`Note.meta.<kind>`). From each entry come its generated rules
// (rules/records.ts), its rules tests (packages/rules-tests,
// records.rules.spec.ts), its census line (plain-census.ts), the app's
// RecordStore and spec helper (frontend data/records.ts,
// testing/records.ts) and the tools' `ctx.records`.
//
// Habits are the first, re-declared here as they were built by hand
// (#324), without changing a stored byte: their ids, their fields, the
// sealed answer under each day and the per-day checks are what they
// were. Kitchen's ingredients, weeks and recipe meta come next, each a
// definition here (the design's stage 2 and 4).
import {
  HABIT_ANSWER_STORED_MAX,
  HABIT_CHOICES_MAX,
  HABIT_CHOICE_MAX,
  HABIT_DAY_KEYS,
  HABIT_ID,
  HABIT_NAME_MAX,
  Habit,
  HabitEntry,
  HabitLog,
} from '../model';
import { habitLogId } from '../habits';
import { type RecordDef, defineRecord, isCollectionHome } from './def';

/** HABIT_ID without its anchors, as an id pattern is written. */
const HABIT_ID_BODY = HABIT_ID.source.replace(/^\^/, '').replace(/\$$/, '');

/** A value of the sealed shape, `size` characters long, for the worst cases. */
const sealedOf = (size: number) => 'mg1.' + 'A'.repeat(size - 5);

/** A habit (#324): plain, its name never sealed, so a push can name it. */
export const HabitDef = defineRecord({
  name: 'Habit',
  module: 'habits',
  home: { collection: 'habits', id: { pattern: HABIT_ID_BODY } },
  schema: Habit,
  version: 0,
  rules: { checks: ['isHabitInBounds'] },
  // As built by hand (#324): each bounded in isHabitInBounds, `time` by
  // its pattern, `template` (a note id) held to at least 1 there only.
  bounds: Object.fromEntries(
    ['name', 'time', 'tz', 'choices', 'template', 'agent'].map((f) => [
      f,
      { by: 'isHabitInBounds' },
    ]),
  ),
  example: (now) => ({
    id: 'h1',
    data: {
      name: 'Stretch',
      schedule: 'daily',
      time: '11:00',
      tz: 'America/Los_Angeles',
      answer: 'done',
      nudge: true,
      archived: false,
      createdAt: now(),
      updatedAt: now(),
      createdBy: 'user',
    },
  }),
  worstCase: (now) => ({
    id: 'h'.repeat(64),
    writes: [
      {
        name: 'n'.repeat(HABIT_NAME_MAX),
        schedule: 'weekly',
        weekday: 'Wed',
        time: '23:59',
        tz: 'z'.repeat(64),
        answer: 'choice',
        choices: Array.from({ length: HABIT_CHOICES_MAX }, (_, i) =>
          `${i}`.padStart(HABIT_CHOICE_MAX, 'c'),
        ),
        nudge: true,
        archived: false,
        createdAt: now(),
        updatedAt: now(),
        createdBy: 'claude',
        agent: 'a'.repeat(100),
      },
    ],
  }),
});

/**
 * A habit's check-ins for one month (#324), at the derived id
 * `{habit}_{YYYY-MM}`, keyed by day; each answer sealed under its day's
 * own path (`habitAnswerAadFor` is this path's aad), padded first by
 * habit-answer.ts, which the generic codec does not do: `sealedBy` keeps
 * the codec, the app's RecordStores and `ctx.records` off it (review of
 * #395), so an answer's length never leaks through an unpadded path.
 */
export const HabitLogDef = defineRecord({
  name: 'HabitLog',
  module: 'habits',
  home: {
    collection: 'habitLogs',
    id: {
      pattern: `${HABIT_ID_BODY}_[0-9]{4}-(0[1-9]|1[0-2])`,
      derive: {
        rules: "data.habit + '_' + data.month",
        of: (d) => habitLogId(String(d['habit']), String(d['month'])),
      },
    },
  },
  schema: HabitLog,
  version: 0,
  sealed: ['days.*.answer'],
  sealedBy: 'habit-answer.ts',
  maps: {
    days: {
      keys: HABIT_DAY_KEYS,
      entry: { name: 'HabitEntry', schema: HabitEntry, rules: 'isHabitEntry' },
      // A request may evaluate 1,000 expressions and a checked entry
      // costs about 150 (review of #327, 2026-11-21).
      maxChanged: 4,
    },
  },
  rules: { checks: ['isHabitLogInBounds'] },
  bounds: { habit: { by: 'isHabitLogInBounds' }, month: { by: 'isHabitLogInBounds' } },
  example: (now) => ({
    id: 'h1_2026-11',
    data: {
      habit: 'h1',
      month: '2026-11',
      days: { '21': { state: 'done', at: now() } },
      updatedAt: now(),
    },
  }),
  // A full month built four days a write, as the app builds one, each
  // entry the costliest the rules check: done, with an answer at its
  // stored bound (review of #395), so the last writes are checked over a
  // nearly full `days`.
  worstCase: (now) => {
    const entry = () => ({ state: 'done', at: now(), answer: sealedOf(HABIT_ANSWER_STORED_MAX) });
    const writes = [];
    for (let from = 0; from < 31; from += 4) {
      const days = Object.fromEntries(
        HABIT_DAY_KEYS.slice(from, from + 4).map((k) => [k, entry()]),
      );
      writes.push({ habit: 'h'.repeat(64), month: '2026-12', days, updatedAt: now() });
    }
    return { id: `${'h'.repeat(64)}_2026-12`, writes };
  },
});

/** Every registered record, in the order the rules give them. */
export const RECORDS: readonly RecordDef[] = [HabitDef, HabitLogDef];

/** The registered record kept in `collection`, if any. */
export function recordOfCollection(collection: string): RecordDef | undefined {
  return RECORDS.find((d) => isCollectionHome(d.home) && d.home.collection === collection);
}
