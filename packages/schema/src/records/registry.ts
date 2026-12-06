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
// were. Kitchen's ingredients and recipe meta followed (stage 2b of
// #392, 2026-12-05); its weeks come at stage 4.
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
import {
  INGREDIENT_ID_BODY,
  INGREDIENT_NAMES_MAX,
  INGREDIENT_WAS_MAX,
  INGREDIENT_TEXT_STORED_MAX,
  IngredientRecord,
  KitchenMove,
  PANTRY_MOVED,
  PantryMeta,
  RECIPE_ITEMS_MAX,
  RECIPE_RUN_MAX,
  RecipeMeta,
} from '../ingredients';
import { type RecordDef, SEALED_STAND_IN, defineRecord, isCollectionHome } from './def';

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

/** A sealed stand-in `size` characters long, which `sealedText` takes. */
const sealedAt = (size: number) => SEALED_STAND_IN.padEnd(size, 'A');

/** An ingredient id for the examples: `i-` and 22 characters. */
const EXAMPLE_INGREDIENT = 'i-' + 'A'.repeat(22);

/**
 * An ingredient (#392 stage 2b, 2026-12-05; ingredients.ts): its names,
 * section and how it is bought. Names, section, amount and the word it
 * is sold by are sealed; numbers, units, ids and flags plain. Its id is
 * a keyed digest of its first name, which the rules cannot derive, so
 * they hold it to its pattern only.
 */
export const IngredientDef = defineRecord({
  name: 'Ingredient',
  module: 'kitchen',
  home: { collection: 'ingredients', id: { pattern: INGREDIENT_ID_BODY } },
  schema: IngredientRecord,
  version: 1,
  // A document with no `v` reads as 0: none is written so (every writer
  // stamps it), but the rules take one, so it reads as it is.
  upgrade: { 0: (old) => old },
  sealed: ['names', 'section', 'amount', 'sold.word'],
  sealedLists: ['names'],
  maps: {
    sold: { keys: ['word', 'size', 'unit'] },
    from: { keys: ['id', 'per', 'unit'] },
  },
  bounds: {
    names: { min: 1, max: INGREDIENT_NAMES_MAX },
    was: { max: INGREDIENT_WAS_MAX },
    section: { max: INGREDIENT_TEXT_STORED_MAX },
    amount: { max: INGREDIENT_TEXT_STORED_MAX },
    agent: { min: 1, max: 100 },
  },
  // The pantry moves to `stock` (#392 stage 3, 2026-12-06): a gardener
  // whose pantry has moved can make no pantry note again; one whose has
  // not makes it as before.
  fences: [{ kind: 'pantry', once: `kitchenMoves/${PANTRY_MOVED}` }],
  example: (now) => ({
    id: EXAMPLE_INGREDIENT,
    data: {
      v: 1,
      names: [SEALED_STAND_IN],
      section: SEALED_STAND_IN,
      amount: SEALED_STAND_IN,
      sold: { word: SEALED_STAND_IN, size: 12 },
      from: { id: 'i-' + 'B'.repeat(22), per: 3, unit: 'tbsp' },
      was: ['i-' + 'C'.repeat(22)],
      createdAt: now(),
      updatedAt: now(),
      updatedBy: 'user',
    },
  }),
  // Every name, the section, the amount and the word at their stored
  // bound, bought as another ingredient, every flag set, and as many
  // merged into it as it may answer for.
  worstCase: (now) => ({
    id: 'i-' + 'z'.repeat(22),
    writes: [
      {
        v: 1,
        names: Array.from({ length: INGREDIENT_NAMES_MAX }, () =>
          sealedAt(INGREDIENT_TEXT_STORED_MAX),
        ),
        section: sealedAt(INGREDIENT_TEXT_STORED_MAX),
        amount: sealedAt(INGREDIENT_TEXT_STORED_MAX),
        stock: 'always',
        weekly: true,
        never: true,
        sold: { word: sealedAt(INGREDIENT_TEXT_STORED_MAX), size: 4, unit: 'cup' },
        from: { id: EXAMPLE_INGREDIENT, per: 3, unit: 'tbsp' },
        was: Array.from({ length: INGREDIENT_WAS_MAX }, (_, i) => `i-${`${i}`.padStart(22, 'w')}`),
        createdAt: now(),
        updatedAt: now(),
        updatedBy: 'claude',
        agent: 'a'.repeat(100),
      },
    ],
  }),
});

/**
 * A recipe's meta, `Note.meta.recipe` (#392 stage 2b; ingredients.ts):
 * which ingredient an item is, by keyed digest; which of those Eric
 * pinned (`pins`, a map since stage 2c, so pins merge key by key and the
 * migration's ties are told from them; #396's `pinned` list still
 * reads); and the migration run that tied it. Written with its note
 * (`noteMetaWrite`), never by a RecordStore.
 */
export const RecipeMetaDef = defineRecord({
  name: 'RecipeMeta',
  module: 'kitchen',
  home: { metaOf: 'recipe' },
  schema: RecipeMeta,
  version: 1,
  // As for an ingredient: a `v` of 0, which the rules take, reads as it is.
  upgrade: { 0: (old) => old },
  maps: { items: { maxKeys: RECIPE_ITEMS_MAX }, pins: { maxKeys: RECIPE_ITEMS_MAX } },
  bounds: { pinned: { max: RECIPE_ITEMS_MAX }, migrated: { min: 1, max: RECIPE_RUN_MAX } },
  example: () => ({
    id: 'r1',
    data: {
      v: 1,
      items: { ['k'.repeat(22)]: EXAMPLE_INGREDIENT, ['t'.repeat(22)]: EXAMPLE_INGREDIENT },
      pins: { ['k'.repeat(22)]: true },
      pinned: ['k'.repeat(22)],
      migrated: 'run1',
    },
  }),
  // Every item a recipe may record, each pinned, in the map and in
  // #396's list, and the longest run id.
  worstCase: () => {
    const keys = Array.from({ length: RECIPE_ITEMS_MAX }, (_, i) => `${i}`.padStart(22, 'k'));
    return {
      id: 'r1',
      writes: [
        {
          v: 1,
          items: Object.fromEntries(keys.map((k) => [k, EXAMPLE_INGREDIENT])),
          pins: Object.fromEntries(keys.map((k) => [k, true])),
          pinned: keys,
          migrated: 'm'.repeat(RECIPE_RUN_MAX),
        },
      ],
    };
  },
});

/**
 * The mark a part of Kitchen's move writes (#392 stage 3, 2026-12-06;
 * ingredients.ts): `kitchenMoves/pantry` once the pantry is stock. The
 * fence on pantry notes waits for it; the app and the tools read stock
 * with it and the note without it. Only the move writes it.
 */
export const KitchenMoveDef = defineRecord({
  name: 'KitchenMove',
  module: 'kitchen',
  home: { collection: 'kitchenMoves', id: { pattern: PANTRY_MOVED } },
  schema: KitchenMove,
  // No client makes, changes or deletes it (2026-12-06, review of #398):
  // deleting it would reopen the pantry note the move closed.
  serverOnly: true,
  version: 1,
  upgrade: { 0: (old) => old },
  bounds: { run: { min: 1, max: RECIPE_RUN_MAX } },
  example: (now) => ({
    id: PANTRY_MOVED,
    data: { v: 1, run: 'run1', movedAt: now(), updatedAt: now() },
  }),
  worstCase: (now) => ({
    id: PANTRY_MOVED,
    writes: [{ v: 1, run: 'm'.repeat(RECIPE_RUN_MAX), movedAt: now(), updatedAt: now() }],
  }),
});

/**
 * The pantry note's meta once its items moved (#392 stage 3,
 * 2026-12-06; ingredients.ts): the run that moved them. Written with the
 * note by the move (`noteMetaWrite`), never by a RecordStore.
 */
export const PantryMetaDef = defineRecord({
  name: 'PantryMeta',
  module: 'kitchen',
  home: { metaOf: 'pantry' },
  schema: PantryMeta,
  // Once moved, the archived note takes no edit but archiving, Trash,
  // restore and unsharing (2026-12-06, review of #398): a stale device's
  // edit is refused and set aside, never landing where nothing reads it.
  shut: {
    once: `kitchenMoves/${PANTRY_MOVED}`,
    open: [
      'archived',
      'deletedAt',
      'gardenHold',
      'shareId',
      'updatedAt',
      'updatedBy',
      'agent',
      'deviceId',
    ],
  },
  version: 1,
  upgrade: { 0: (old) => old },
  bounds: { migrated: { min: 1, max: RECIPE_RUN_MAX } },
  example: () => ({ id: 'pantry', data: { v: 1, migrated: 'run1' } }),
  worstCase: () => ({
    id: 'pantry',
    writes: [{ v: 1, migrated: 'm'.repeat(RECIPE_RUN_MAX) }],
  }),
});

/** Every registered record, in the order the rules give them. */
export const RECORDS: readonly RecordDef[] = [
  HabitDef,
  HabitLogDef,
  IngredientDef,
  RecipeMetaDef,
  KitchenMoveDef,
  PantryMetaDef,
];

/** The registered record kept in `collection`, if any. */
export function recordOfCollection(collection: string): RecordDef | undefined {
  return RECORDS.find((d) => isCollectionHome(d.home) && d.home.collection === collection);
}
