import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { habitLogId } from '../habits';
import { sealHabitAnswer, openHabitAnswer } from '../habit-answer';
import { HABIT_ID, HabitLog, Timestamp } from '../model';
import { SEALED_RECORD_FIELDS, habitAnswerAadFor, isSealed, newDataKey } from '../sealed';
import {
  openRecord,
  plainSealedPaths,
  readRecord,
  recordPathAad,
  sealRecord,
  sealedPathsIn,
  upgradeRecord,
} from './codec';
import { defineRecord, isCollectionHome, recordDefProblems, recordIdOk } from './def';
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
      expect(recordIdOk(def, ex.id, ex.data), def.name).toBe(true);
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
      expect(recordIdOk(def, worst.id, merged), def.name).toBe(true);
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
    expect(recordPathAad(HabitLogDef, 'u1', id, 'days.21.answer')).toEqual(
      habitAnswerAadFor('u1', id, '21'),
    );
    expect(() => recordPathAad(HabitLogDef, 'u1', id, 'days.21.noteId')).toThrow(/not a sealed/);
    expect(() => recordPathAad(HabitDef, 'u1', 'h1', 'name')).toThrow(/not a sealed/);
    // An answer the app sealed opens through the registry's codec (padded as stored).
    const answer = sealHabitAnswer(key, 'u1', 'h1', '2026-11-21', 'choice', 'calm');
    const raw = {
      habit: 'h1',
      month: '2026-11',
      days: { '21': { state: 'done', at: now(), answer } },
      updatedAt: now(),
    };
    const { data, locked } = openRecord(HabitLogDef, key, 'u1', id, raw);
    expect(locked).toEqual([]);
    const opened = (data['days'] as Record<string, { answer: string }>)['21'].answer;
    expect(opened.replace(/\u0000+$/, '')).toBe('calm');
    expect(openHabitAnswer(key, 'u1', 'h1', '2026-11-21', answer)).toBe('calm');
  });
});

/** A made-up record at version 2, shaped as Kitchen's will be. */
const Shelf = z.object({
  v: z.literal(2),
  names: z.array(z.string()).min(1),
  note: z.string().optional(),
  stock: z.enum(['have', 'out']).optional(),
  bins: z.record(z.string(), z.object({ label: z.string(), at: Timestamp })),
  updatedAt: Timestamp,
});
const shelf = defineRecord({
  name: 'Shelf',
  module: 'kitchen',
  home: { collection: 'shelves', id: { pattern: 's-[a-z0-9]{1,20}' } },
  schema: Shelf,
  version: 2,
  upgrade: {
    0: (old) => ({ ...old, v: 1, names: old['names'] ?? [old['name']] }),
    1: (old) => ({ ...old, v: 2, bins: old['bins'] ?? {} }),
  },
  sealed: ['names', 'note', 'bins.*.label'],
  sealedLists: ['names'],
  maps: { bins: { maxKeys: 50 } },
  example: () => ({ id: 's-1', data: {} }),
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

  it('upgrades an old version in memory and leaves a newer one as it is', () => {
    expect(upgradeRecord(shelf, { name: 'salt' }).data).toEqual({
      name: 'salt',
      v: 2,
      names: ['salt'],
      bins: {},
    });
    expect(upgradeRecord(shelf, { v: 3, extra: 1 })).toEqual({
      data: { v: 3, extra: 1 },
      from: 3,
      newer: true,
    });
    const gap = defineRecord({ ...shelf, upgrade: { 1: shelf.upgrade[1] } });
    expect(() => upgradeRecord(gap, {})).toThrow(/no upgrade from version 0/);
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
    expect(Object.keys(read.value!.bins)).toEqual(['a']);
    expect(read.dropped).toEqual(['bins.b']);
    expect(read.storedVersion).toBe(2);
  });

  it('reads a newer build’s record under this build’s version, its own fields aside', () => {
    const read = readRecord<z.infer<typeof Shelf>>(
      shelf,
      { v: 3, names: ['salt'], bins: {}, updatedAt: now(), shelfLife: 'long' },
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
    expect(readRecord(shelf, { v: 'two' }, { key, uid: 'u1', id: 's-1' }).problem).toBe(
      'v is not a version',
    );
  });

  it('reads a habit log as the app stores one', () => {
    const id = habitLogId('h1', '2026-11');
    const answer = sealHabitAnswer(key, 'u1', 'h1', '2026-11-21', 'text', 'ok');
    const raw = {
      habit: 'h1',
      month: '2026-11',
      days: {
        '21': { state: 'done', at: now(), answer },
        '22': { state: 'missed', at: now() },
      },
      updatedAt: now(),
    };
    const read = readRecord<HabitLog>(HabitLogDef, raw, { key, uid: 'u1', id });
    expect(read.dropped).toEqual(['days.22']);
    expect(read.value?.days['21']?.state).toBe('done');
    // Opened, the answer is no longer of the sealed shape the schema keeps.
    const stored = readRecord<HabitLog>(HabitLogDef, raw, { key: undefined, uid: 'u1', id });
    expect(stored.locked).toEqual(['days.21.answer']);
  });
});
