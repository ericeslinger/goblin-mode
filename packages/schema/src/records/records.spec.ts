import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { habitLogId } from '../habits';
import { sealHabitAnswer, openHabitAnswer } from '../habit-answer';
import { HABIT_ANSWER_STORED_MAX, HABIT_ID, Timestamp } from '../model';
import {
  SEALED_RECORD_FIELDS,
  habitAnswerAadFor,
  isSealed,
  newDataKey,
  openText,
  sealText,
} from '../sealed';
import {
  dottedKeys,
  forwardOf,
  openRecord,
  plainSealedPaths,
  readRecord,
  recordPathAad,
  sealRecord,
  sealedPathsIn,
  upgradeRecord,
  withoutEmptyMaps,
} from './codec';
import {
  RecordMapKey,
  SEALED_STAND_IN,
  defineRecord,
  isCollectionHome,
  recordDefProblems,
  recordIdOk,
  sealedText,
} from './def';
import { noteMetaWrite } from './meta';
import { HabitDef, HabitLogDef, RECORDS } from './registry';

// The records registry and its codec (2026-12-05, #392): every entry is
// sound, habits are declared as they are stored, and a record seals,
// opens, upgrades and reads leniently the same way in the app and the
// tools.

const key = newDataKey();
const now = () => ({ seconds: 1_790_000_000, nanoseconds: 0 });
const sealedLike = (n: number) => 'mg1.' + 'A'.repeat(n - 5);

describe('the registry', () => {
  it('holds sound definitions, each collection once', () => {
    expect(RECORDS.flatMap(recordDefProblems)).toEqual([]);
    const homes = RECORDS.filter((d) => isCollectionHome(d.home)).map(
      (d) => (d.home as { collection: string }).collection,
    );
    expect(new Set(homes).size).toBe(homes.length);
    // Collections that hold sealed records about notes are not records here.
    for (const c of Object.keys(SEALED_RECORD_FIELDS)) expect(homes).not.toContain(c);
  });

  it('gives each record a valid example and worst case', () => {
    for (const def of RECORDS) {
      const ex = def.example(now);
      expect(def.schema.safeParse(ex.data).success, def.name).toBe(true);
      // Note meta has no id of its own: it is on its note.
      const own = isCollectionHome(def.home);
      expect(recordIdOk(def, ex.id, ex.data), def.name).toBe(own);
      expect(recordIdOk(def, '~bad~'), def.name).toBe(false);
      const worst = def.worstCase(now);
      expect(worst.writes.length, def.name).toBeGreaterThan(0);
      // The writes merged in order make a document of the schema's shape.
      const merged = worst.writes.reduce<Record<string, unknown>>((at, w) => {
        const out = { ...at, ...w };
        for (const field of Object.keys(def.maps)) {
          if (w[field]) out[field] = { ...(at[field] as object), ...(w[field] as object) };
        }
        return out;
      }, {});
      expect(def.schema.safeParse(merged).success, def.name).toBe(true);
      expect(recordIdOk(def, worst.id, merged), def.name).toBe(own);
      for (const [field, m] of Object.entries(def.maps)) {
        for (const w of worst.writes) {
          const n = Object.keys((w[field] as object) ?? {}).length;
          if (m.maxChanged !== undefined) expect(n, def.name).toBeLessThanOrEqual(m.maxChanged);
        }
      }
    }
  });

  it('declares habits as they are stored: ids, the sealed answer, the days', () => {
    for (const id of ['h1', 'feelings-lunch', 'a'.repeat(64)]) {
      expect(recordIdOk(HabitDef, id)).toBe(HABIT_ID.test(id));
    }
    expect(recordIdOk(HabitDef, 'h_1')).toBe(false);
    expect(recordIdOk(HabitDef, 'a'.repeat(65))).toBe(false);
    const log = { habit: 'h1', month: '2026-11', days: {}, updatedAt: now() };
    expect(recordIdOk(HabitLogDef, habitLogId('h1', '2026-11'), log)).toBe(true);
    expect(recordIdOk(HabitLogDef, 'h2_2026-11', log)).toBe(false);
    expect(recordIdOk(HabitLogDef, 'h1_2026-13')).toBe(false);
    expect(HabitLogDef.sealed).toEqual(['days.*.answer']);
    expect(HabitDef.version).toBe(0);
    expect(HabitLogDef.version).toBe(0);
  });

  it('binds a habit answer exactly as habitAnswerAadFor does, so stored answers open', () => {
    const id = habitLogId('h1', '2026-11');
    const aad = recordPathAad(HabitLogDef, 'u1', id, 'days.21.answer');
    expect(aad).toEqual(habitAnswerAadFor('u1', id, '21'));
    expect(() => recordPathAad(HabitLogDef, 'u1', id, 'days.21.noteId')).toThrow(/not a sealed/);
    expect(() => recordPathAad(HabitDef, 'u1', 'h1', 'name')).toThrow(/not a sealed/);
    // An answer the app sealed opens under the registry's aad (padded as stored).
    const answer = sealHabitAnswer(key, 'u1', 'h1', '2026-11-21', 'choice', 'calm');
    expect(openText(key, aad, answer).replace(/\u0000+$/, '')).toBe('calm');
    expect(openHabitAnswer(key, 'u1', 'h1', '2026-11-21', answer)).toBe('calm');
  });

  it('keeps habit answers off the generic codec, which does not pad (review of #395)', () => {
    const id = habitLogId('h1', '2026-11');
    expect(HabitLogDef.sealedBy).toBe('habit-answer.ts');
    const write = { days: { '21': { state: 'done', answer: 'calm' } } };
    expect(() => sealRecord(HabitLogDef, key, 'u1', id, write)).toThrow(/sealed by habit-answer/);
    expect(() => openRecord(HabitLogDef, key, 'u1', id, write)).toThrow(/sealed by habit-answer/);
    expect(() => readRecord(HabitLogDef, write, { key, uid: 'u1', id })).toThrow(
      /sealed by habit-answer/,
    );
  });

  it('makes each habit log worst-case write four answered entries, the costliest', () => {
    for (const w of HabitLogDef.worstCase(now).writes) {
      const days = Object.values(w['days'] as Record<string, Record<string, unknown>>);
      for (const d of days) {
        expect(d['state']).toBe('done');
        expect((d['answer'] as string).length).toBe(HABIT_ANSWER_STORED_MAX);
      }
    }
    const first = HabitLogDef.worstCase(now).writes[0];
    expect(Object.keys(first['days'] as object)).toHaveLength(4);
  });
});

describe('recordDefProblems', () => {
  const Base = z.object({
    v: z.literal(1),
    name: sealedText(),
    tags: z.record(RecordMapKey, z.boolean()),
    updatedAt: Timestamp,
  });
  const base = defineRecord({
    name: 'Jar',
    module: 'kitchen',
    home: { collection: 'jars', id: { pattern: 'j-[0-9]+' } },
    schema: Base,
    version: 1,
    sealed: ['name'],
    maps: { tags: { maxKeys: 10 } },
    bounds: { name: { min: 1, max: 4000 } },
    example: (t) => ({
      id: 'j-1',
      data: { v: 1, name: SEALED_STAND_IN, tags: {}, updatedAt: t() },
    }),
    worstCase: () => ({ id: 'j-1', writes: [] }),
  });
  const problems = (over: Partial<Parameters<typeof defineRecord>[0]>) =>
    recordDefProblems(defineRecord({ ...base, ...over } as Parameters<typeof defineRecord>[0]));

  it('finds nothing wrong with a sound definition', () => {
    expect(recordDefProblems(base)).toEqual([]);
  });

  it('wants every map or object field declared with a cap', () => {
    expect(problems({ maps: {} })).toContain(
      'Jar: map tags is not declared in maps, so the rules would not cap it',
    );
  });

  it('wants v the literal version', () => {
    const schema = Base.extend({ v: z.number() });
    expect(problems({ schema })).toContain(
      "Jar: 'v' must be z.literal(1), the version it is stored at",
    );
  });

  it('wants every string and list bounded, by size or by a named check', () => {
    expect(problems({ bounds: {} })).toContain(
      'Jar: name has no bound: give it { min, max } or the check that bounds it',
    );
    expect(problems({ bounds: { name: { by: 'isJarOk' } } })).toContain(
      'Jar: bound name is by isJarOk, not one of its checks',
    );
    expect(problems({ bounds: { name: { min: 5, max: 2 } } })).toContain(
      'Jar: bound name is not whole numbers, min to max',
    );
  });

  it('wants plain text refused at every sealed path, and room for it in the example', () => {
    const schema = Base.extend({ name: z.string() });
    expect(problems({ schema })).toContain(
      'Jar: name takes plain text: its schema must refuse it (sealedText)',
    );
    const Tagged = Base.extend({
      tags: z.record(RecordMapKey, z.object({ note: sealedText() })),
    });
    expect(problems({ schema: Tagged, sealed: ['name', 'tags.*.note'] })).toContain(
      'Jar: the example has no tags.*.note, so its sealing cannot be checked',
    );
  });

  it('wants a map without a key list to refuse a dotted key', () => {
    const schema = Base.extend({ tags: z.record(z.string(), z.boolean()) });
    expect(problems({ schema })).toContain("Jar: map tags's keys must refuse a dot (RecordMapKey)");
  });

  it('wants a whole example at an id it may have', () => {
    expect(problems({ example: () => ({ id: 'j-1', data: { v: 1 } }) })).toEqual([
      'Jar: the example does not parse at name, tags, updatedAt',
    ]);
    expect(problems({ example: (t) => ({ id: 'nope', data: base.example(t).data }) })).toContain(
      "Jar: the example's id nope is not one it may have",
    );
  });
});

/**
 * A made-up record at version 2, shaped as Kitchen's will be: version 1
 * added `stock`, version 2 a `label` made from the first name's text.
 */
const Shelf = z.object({
  v: z.literal(2),
  names: z.array(sealedText()).min(1).max(20),
  note: sealedText().optional(),
  stock: z.enum(['have', 'out']).optional(),
  bins: z.record(RecordMapKey, z.object({ label: sealedText(), at: Timestamp })).optional(),
  label: sealedText().optional(),
  updatedAt: Timestamp,
});
const shelf = defineRecord({
  name: 'Shelf',
  module: 'kitchen',
  home: { collection: 'shelves', id: { pattern: 's-[a-z0-9]{1,20}' } },
  schema: Shelf,
  version: 2,
  upgrade: {
    0: (old) => (old['stock'] === undefined ? { ...old, stock: 'have' } : old),
    1: (old) => {
      const first = (old['names'] as unknown[] | undefined)?.[0];
      if (old['label'] !== undefined || typeof first !== 'string') return old;
      return { ...old, label: first.toUpperCase() };
    },
  },
  sealed: ['names', 'note', 'bins.*.label', 'label'],
  sealedLists: ['names'],
  maps: { bins: { maxKeys: 50 } },
  bounds: { names: { min: 1, max: 20 }, note: { max: 4000 }, label: { max: 4000 } },
  example: (t) => ({
    id: 's-1',
    data: {
      v: 2,
      names: [SEALED_STAND_IN],
      note: SEALED_STAND_IN,
      label: SEALED_STAND_IN,
      bins: { a: { label: SEALED_STAND_IN, at: t() } },
      updatedAt: t(),
    },
  }),
  worstCase: () => ({ id: 's-1', writes: [] }),
});

describe('the codec', () => {
  it('seals every sealed path in a write, a list element by element, and opens it again', () => {
    const write = {
      names: ['salt', 'sea salt'],
      note: 'top shelf',
      stock: 'have',
      bins: { a: { label: 'left', at: now() } },
    };
    expect(plainSealedPaths(shelf, write).sort()).toEqual(['bins.a.label', 'names', 'note']);
    const sealed = sealRecord(shelf, key, 'u1', 's-1', write);
    expect(plainSealedPaths(shelf, sealed)).toEqual([]);
    expect((sealed['names'] as string[]).every(isSealed)).toBe(true);
    expect(sealed['stock']).toBe('have');
    expect(sealedPathsIn(shelf, sealed).map((p) => p.path)).toEqual([
      'names',
      'note',
      'bins.a.label',
    ]);
    const opened = openRecord(shelf, key, 'u1', 's-1', sealed);
    expect(opened.data).toEqual(write);
    expect(opened.locked).toEqual([]);
    // Moved to another record, or opened without the key: left out, named.
    const moved = openRecord(shelf, key, 'u1', 's-2', sealed);
    expect(moved.locked.sort()).toEqual(['bins.a.label', 'names', 'note']);
    expect(moved.data['note']).toBeUndefined();
    expect(openRecord(shelf, undefined, 'u1', 's-1', sealed).locked).toHaveLength(3);
    // A delete or any non-text at a sealed path is passed through.
    const del = Symbol('delete');
    expect(sealRecord(shelf, key, 'u1', 's-1', { note: del })['note']).toBe(del);
  });

  it('is a sound definition', () => {
    expect(recordDefProblems(shelf)).toEqual([]);
  });

  it('upgrades an old version in memory, stamping v, and leaves a newer one as it is', () => {
    expect(upgradeRecord(shelf, { names: ['salt'] }).data).toEqual({
      v: 2,
      names: ['salt'],
      stock: 'have',
      label: 'SALT',
    });
    // A step that forgets v still leaves the record at its version.
    const forgetful = defineRecord({ ...shelf, upgrade: { ...shelf.upgrade, 0: (old) => old } });
    expect(upgradeRecord(forgetful, { v: 0, names: ['x'] }).data['v']).toBe(2);
    expect(upgradeRecord(shelf, { v: 3, extra: 1 })).toEqual({
      data: { v: 3, extra: 1 },
      from: 3,
      newer: true,
    });
    const gap = defineRecord({ ...shelf, upgrade: { 1: shelf.upgrade[1] } });
    expect(() => upgradeRecord(gap, {})).toThrow(/no upgrade from version 0/);
  });

  it('runs upgrade steps on the opened record, so a step can make text from text', () => {
    const raw = sealRecord(shelf, key, 'u1', 's-1', { names: ['salt'], updatedAt: now() });
    const read = readRecord<z.infer<typeof Shelf>>(shelf, raw, { key, uid: 'u1', id: 's-1' });
    expect(read.problem).toBeUndefined();
    expect(read.storedVersion).toBe(0);
    expect(read.value).toMatchObject({ v: 2, names: ['salt'], stock: 'have', label: 'SALT' });
    // Without the key the names stay shut, so the step makes no label.
    const shut = readRecord<z.infer<typeof Shelf>>(shelf, raw, {
      key: undefined,
      uid: 'u1',
      id: 's-1',
    });
    expect(shut.locked).toEqual(['names']);
    expect(shut.value).not.toHaveProperty('label');
    expect(shut.value).not.toHaveProperty('names');
  });

  it('gives what a writer adds to bring a record forward: changed fields and v', () => {
    expect(forwardOf(shelf, { v: 1, names: ['salt'], stock: 'out' })).toEqual({
      v: 2,
      label: 'SALT',
    });
    expect(forwardOf(shelf, { v: 2, names: ['salt'] })).toEqual({});
    expect(forwardOf(shelf, { v: 3, names: ['salt'] })).toEqual({});
    expect(forwardOf(HabitDef, { name: 'x' })).toEqual({});
  });

  it('reads a map key holding a dot as dropped, never throwing (review of #395)', () => {
    const label = sealText(key, recordPathAad(shelf, 'u1', 's-1', 'bins.a.label'), 'left');
    const raw = {
      v: 2,
      names: [sealText(key, recordPathAad(shelf, 'u1', 's-1', 'names'), 'salt')],
      bins: { a: { label, at: now() }, 'b.c': { label, at: now() } },
      updatedAt: now(),
    };
    const read = readRecord<z.infer<typeof Shelf>>(shelf, raw, { key, uid: 'u1', id: 's-1' });
    expect(read.problem).toBeUndefined();
    expect(read.dropped).toEqual(['bins.b.c']);
    expect(Object.keys(read.value!.bins!)).toEqual(['a']);
    expect(read.value!.bins!['a'].label).toBe('left');
    // And opening alone names it locked rather than throwing.
    expect(openRecord(shelf, key, 'u1', 's-1', raw).locked).toEqual(['bins.b.c.label']);
    expect(dottedKeys({ bins: { 'b.c': { x: 1 } }, list: [{ 'd.e': 1 }] })).toEqual([
      'bins.b.c',
      'list.d.e',
    ]);
  });

  it('takes empty maps out of a write, keeping only those named', () => {
    expect(withoutEmptyMaps({ bins: {}, a: { b: {} }, n: 1, t: new Date(0) })).toEqual({
      n: 1,
      t: new Date(0),
    });
    expect(withoutEmptyMaps({ bins: {}, days: {} }, ['days'])).toEqual({ days: {} });
  });

  it('reads leniently: a bad map entry is dropped, not the record', () => {
    const raw = sealRecord(shelf, key, 'u1', 's-1', {
      v: 2,
      names: ['salt'],
      bins: { a: { label: 'left', at: now() }, b: { label: 3 } },
      updatedAt: now(),
    });
    const read = readRecord<z.infer<typeof Shelf>>(shelf, raw, { key, uid: 'u1', id: 's-1' });
    expect(read.value?.names).toEqual(['salt']);
    expect(Object.keys(read.value!.bins!)).toEqual(['a']);
    expect(read.dropped).toEqual(['bins.b']);
    expect(read.storedVersion).toBe(2);
  });

  it('reads a newer build’s record under this build’s version, its own fields aside', () => {
    const names = sealRecord(shelf, key, 'u1', 's-1', { names: ['salt'] })['names'];
    const read = readRecord<z.infer<typeof Shelf>>(
      shelf,
      { v: 3, names, bins: {}, updatedAt: now(), shelfLife: 'long' },
      { key, uid: 'u1', id: 's-1' },
    );
    expect(read.newer).toBe(true);
    expect(read.value?.names).toEqual(['salt']);
    expect(read.value).not.toHaveProperty('shelfLife');
  });

  it('says why a record would not read, never its text', () => {
    const read = readRecord(shelf, { v: 2, names: [], bins: {} }, { key, uid: 'u1', id: 's-1' });
    expect(read.value).toBeUndefined();
    expect(read.problem).toBe('does not parse at names, updatedAt');
    // Plain text where sealed text belongs does not read either.
    const plain = readRecord(
      shelf,
      { v: 2, names: ['salt'], updatedAt: now() },
      {
        key,
        uid: 'u1',
        id: 's-1',
      },
    );
    expect(plain.plain).toEqual(['names']);
    expect(plain.problem).toBe('does not parse at names');
    expect(readRecord(shelf, { v: 'two' }, { key, uid: 'u1', id: 's-1' }).problem).toBe(
      'v is not a version',
    );
  });
});

describe('noteMetaWrite', () => {
  const Dish = z.object({
    v: z.literal(2),
    items: z.record(RecordMapKey, z.object({ have: z.boolean() })),
    serves: z.number().optional(),
    portions: z.number().optional(),
  });
  const dish = defineRecord({
    name: 'DishMeta',
    module: 'kitchen',
    home: { metaOf: 'recipe' },
    schema: Dish,
    version: 2,
    upgrade: {
      0: (old) => old,
      1: (old) => (old['portions'] === undefined ? { ...old, portions: old['serves'] ?? 1 } : old),
    },
    maps: { items: { maxKeys: 200 } },
    example: () => ({ id: 'n1', data: { v: 2, items: { a: { have: true } } } }),
    worstCase: () => ({ id: 'n1', writes: [] }),
  });

  it('is a sound definition', () => {
    expect(recordDefProblems(dish)).toEqual([]);
  });

  it('makes a kind’s meta as a merge under meta.<kind>, stamped, its first entry with it', () => {
    const out = noteMetaWrite(dish, undefined, { items: { a: { have: false } } });
    expect(out.set).toEqual({ meta: { recipe: { items: { a: { have: false } }, v: 2 } } });
    expect(() => noteMetaWrite(dish, undefined, { items: {} })).toThrow(/first entry/);
    expect(() => noteMetaWrite(dish, undefined, { serves: 2 })).toThrow(
      /would not be whole: items/,
    );
  });

  it('changes one entry, deletes by path, and never wipes a map', () => {
    const stored = { v: 2, items: { a: { have: true }, b: { have: true } } };
    const out = noteMetaWrite(dish, stored, { items: { b: { have: false } } }, ['items.a']);
    expect(out.set.meta['recipe']).toEqual({ items: { b: { have: false } }, v: 2 });
    expect(out.remove).toEqual(['meta.recipe.items.a']);
    expect(out.after).toEqual({ v: 2, items: { b: { have: false } } });
    expect(noteMetaWrite(dish, stored, { items: {} }).set.meta['recipe']).toEqual({ v: 2 });
    expect(() => noteMetaWrite(dish, stored, { items: { 'a.b': { have: true } } })).toThrow(
      /cannot hold a dot/,
    );
  });

  it('brings an older meta forward and leaves a newer one’s v', () => {
    const old = { v: 1, items: { a: { have: true } }, serves: 4 };
    expect(noteMetaWrite(dish, old, { serves: 4 }).set.meta['recipe']).toEqual({
      serves: 4,
      portions: 4,
      v: 2,
    });
    const newer = { v: 3, items: { a: { have: true } }, colour: 'red' };
    expect(noteMetaWrite(dish, newer, { serves: 2 }).set.meta['recipe']).toEqual({ serves: 2 });
    expect(() => noteMetaWrite(HabitDef, undefined, {})).toThrow(/not note meta/);
  });
});
