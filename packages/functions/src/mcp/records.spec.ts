import {
  HabitDef,
  HabitLogDef,
  RecordMapKey,
  SEALED_STAND_IN,
  Timestamp as StoredTime,
  defineRecord,
  isSealed,
  newDataKey,
  sealRecord,
  sealedText,
} from '@mossgoblin/schema';
import { Timestamp } from 'firebase-admin/firestore';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { type Store, fakeDb } from '../testing/fake-firestore';
import { TEST_KEY, testKeyFor } from '../testing/test-key';
import { NoteCodec } from './note-text';
import { recordsOf } from './records';
import { ToolError } from './tool-error';

// `ctx.records(def)` and `ctx.recordsBatch` (2026-12-05, #392; review of
// #395): reads as the app reads, writes a sealed merge stamped with this
// build's version and checked whole, with its activity entry, in one
// transaction; an older record is written forward from its opened text.

const UID = 'u1';
const T = Timestamp.fromMillis(Date.parse('2026-12-05T12:00:00Z'));

function setup(keyFor = testKeyFor) {
  const store: Store = new Map();
  const db = fakeDb(store);
  const access = recordsOf(db, UID, new NoteCodec(UID, keyFor), (tool, summary) => [
    db.collection(`users/${UID}/activity`).doc(`a${store.size}`),
    { tool, summary },
  ]);
  return { store, records: access.of, batch: access.batch };
}

const activities = (store: Store) =>
  [...store].filter(([p]) => p.startsWith(`users/${UID}/activity/`)).map(([, d]) => d);

const habit = () => HabitDef.example(() => T).data;

/**
 * A made-up record at version 2, shaped as Kitchen's will be: version 1
 * added `stock`, version 2 a `label` made from the first name's text.
 */
const Shelf = z.object({
  v: z.literal(2),
  names: z.array(sealedText()).min(1).max(20),
  note: sealedText().optional(),
  stock: z.enum(['have', 'out']).optional(),
  bins: z.record(RecordMapKey, z.object({ label: sealedText(), at: StoredTime })).optional(),
  label: sealedText().optional(),
  updatedAt: StoredTime,
});
const shelf = defineRecord({
  name: 'Shelf',
  module: 'kitchen',
  home: { collection: 'shelves', id: { pattern: 's-[0-9]+' } },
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

/** `data` sealed as Shelf `id` stores it. */
const sealedShelf = (id: string, data: Record<string, unknown>) =>
  sealRecord(shelf, TEST_KEY, UID, id, data);

describe('ctx.records', () => {
  it('creates a record as a merge, with its activity entry', async () => {
    const { store, records } = setup();
    store.set(`users/${UID}/habits/h1`, { zzNewer: 'kept' });
    const read = await records(HabitDef).update('h1', habit(), {
      tool: 'create_habit',
      summary: 'Made the habit Stretch',
      create: true,
    });
    expect(read.value?.name).toBe('Stretch');
    expect(store.get(`users/${UID}/habits/h1`)?.['zzNewer']).toBe('kept');
    // A record declared before versions stores none.
    expect(store.get(`users/${UID}/habits/h1`)).not.toHaveProperty('v');
    expect(activities(store)).toEqual([
      { tool: 'create_habit', summary: 'Made the habit Stretch' },
    ]);
  });

  it('stamps a new versioned record with its version (review of #395)', async () => {
    const { store, records } = setup();
    const read = await records(shelf).update(
      's-1',
      { names: ['salt'], updatedAt: T },
      { tool: 't', summary: 'Made a shelf', create: true },
    );
    const stored = store.get(`users/${UID}/shelves/s-1`)!;
    expect(stored['v']).toBe(2);
    expect(read.storedVersion).toBe(2);
    // Read back, nothing is upgraded again: no label made over it.
    const again = await records(shelf).get('s-1');
    expect(again?.storedVersion).toBe(2);
    expect(again?.value).not.toHaveProperty('label');
    expect(again?.value?.names).toEqual(['salt']);
  });

  it('refuses a missing record, a bad shape, a bad id and a dotted key, writing nothing', async () => {
    const { store, records } = setup();
    const how = { tool: 't', summary: 's' };
    await expect(records(HabitDef).update('h1', { archived: true }, how)).rejects.toThrow(
      /no Habit h1/,
    );
    await expect(
      records(HabitDef).update('h1', { ...habit(), nudge: 'yes' }, { ...how, create: true }),
    ).rejects.toThrow(ToolError);
    await expect(
      records(HabitDef).update('h_1', habit(), { ...how, create: true }),
    ).rejects.toThrow(/not a Habit id/);
    await expect(
      records(shelf).update(
        's-1',
        { names: ['salt'], bins: { 'a.b': { label: 'x', at: T } }, updatedAt: T },
        { ...how, create: true },
      ),
    ).rejects.toThrow(/cannot hold a dot: bins.a.b/);
    expect(store.size).toBe(0);
  });

  it('keeps habit logs, whose answers are padded elsewhere, off this path', () => {
    const { records } = setup();
    expect(() => records(HabitLogDef)).toThrow(/written by habit-answer.ts/);
  });

  it('seals a sealed path, and reads it back opened', async () => {
    const { store, records } = setup();
    const read = await records(shelf).update(
      's-1',
      { names: ['salt'], bins: { a: { label: 'left', at: T } }, updatedAt: T },
      { tool: 't', summary: 'Made a shelf', create: true },
    );
    const stored = store.get(`users/${UID}/shelves/s-1`)!;
    expect((stored['names'] as string[]).every(isSealed)).toBe(true);
    const bin = (stored['bins'] as Record<string, Record<string, unknown>>)['a'];
    expect(isSealed(bin['label'])).toBe(true);
    expect(read.value?.bins?.['a'].label).toBe('left');
    const again = await records(shelf).get('s-1');
    expect(again?.value?.bins?.['a'].label).toBe('left');
  });

  it('refuses a summary naming sealed text, and sealing without the key', async () => {
    const { records } = setup();
    const set = { names: ['calm water'], updatedAt: T };
    await expect(
      records(shelf).update('s-1', set, { tool: 't', summary: 'Made calm water', create: true }),
    ).rejects.toThrow(/names sealed text/);
    const none = setup(async () => {
      throw new Error('no key');
    });
    await expect(
      none.records(shelf).update('s-1', set, { tool: 't', summary: 's', create: true }),
    ).rejects.toThrow(/cannot be sealed or opened here/);
  });

  it('writes an old version forward from its opened text, and deletes what remove names', async () => {
    const { store, records } = setup();
    store.set(`users/${UID}/shelves/s-1`, {
      ...sealedShelf('s-1', { names: ['salt'], note: 'top' }),
      updatedAt: T,
    });
    await records(shelf).update(
      's-1',
      { updatedAt: T },
      { tool: 't', summary: 'Tidied a shelf', remove: ['note'] },
    );
    const stored = store.get(`users/${UID}/shelves/s-1`)!;
    expect(stored['v']).toBe(2);
    expect(stored['stock']).toBe('have');
    expect(stored).not.toHaveProperty('note');
    // The label the step made from the opened name is stored sealed.
    expect(isSealed(stored['label'])).toBe(true);
    const read = await records(shelf).get('s-1');
    expect(read?.value?.label).toBe('SALT');
    // A newer build's record: its version and fields kept.
    store.set(`users/${UID}/shelves/s-2`, {
      ...sealedShelf('s-2', { names: ['pepper'] }),
      v: 3,
      updatedAt: T,
      extra: 1,
    });
    await records(shelf).update('s-2', { stock: 'out' }, { tool: 't', summary: 's' });
    expect(store.get(`users/${UID}/shelves/s-2`)).toMatchObject({ v: 3, extra: 1, stock: 'out' });
  });

  it('never writes forward from a record it cannot open', async () => {
    const { store, records } = setup();
    const other = sealRecord(shelf, newDataKey(), UID, 's-1', { names: ['salt'] });
    store.set(`users/${UID}/shelves/s-1`, { ...other, updatedAt: T });
    await expect(
      records(shelf).update('s-1', { stock: 'out' }, { tool: 't', summary: 's' }),
    ).rejects.toThrow(/cannot be opened here/);
    expect(store.get(`users/${UID}/shelves/s-1`)).not.toHaveProperty('v');
  });

  it('never wipes a map with an empty one (review of #395)', async () => {
    const { store, records } = setup();
    store.set(`users/${UID}/shelves/s-1`, {
      ...sealedShelf('s-1', { names: ['salt'], bins: { a: { label: 'left' } } }),
      v: 2,
      updatedAt: T,
    });
    (store.get(`users/${UID}/shelves/s-1`)!['bins'] as Record<string, Record<string, unknown>>)[
      'a'
    ]['at'] = T;
    await records(shelf).update(
      's-1',
      { names: ['salt'], bins: {}, updatedAt: T },
      { tool: 't', summary: 's', create: true },
    );
    const bins = store.get(`users/${UID}/shelves/s-1`)!['bins'] as Record<string, unknown>;
    expect(Object.keys(bins)).toEqual(['a']);
  });
});

describe('ctx.recordsBatch', () => {
  it('writes several records in one transaction with one activity entry', async () => {
    const { store, batch } = setup();
    const reads = await batch(
      [
        { def: shelf, id: 's-1', set: { names: ['salt'], updatedAt: T }, create: true },
        { def: shelf, id: 's-2', set: { names: ['pepper'], updatedAt: T }, create: true },
        { def: HabitDef, id: 'h1', set: habit(), create: true },
      ],
      { tool: 'done_shopping', summary: 'Put away the shopping' },
    );
    expect(reads.map((r) => r.id)).toEqual(['s-1', 's-2', 'h1']);
    expect(store.get(`users/${UID}/shelves/s-1`)?.['v']).toBe(2);
    expect(store.has(`users/${UID}/shelves/s-2`)).toBe(true);
    expect(store.has(`users/${UID}/habits/h1`)).toBe(true);
    expect(activities(store)).toEqual([
      { tool: 'done_shopping', summary: 'Put away the shopping' },
    ]);
  });

  it('writes none when one is refused, and names each record once', async () => {
    const { store, batch } = setup();
    const how = { tool: 't', summary: 's' };
    await expect(
      batch(
        [
          { def: shelf, id: 's-1', set: { names: ['salt'], updatedAt: T }, create: true },
          { def: shelf, id: 's-2', set: { stock: 'out' } },
        ],
        how,
      ),
    ).rejects.toThrow(/no Shelf s-2/);
    expect(store.size).toBe(0);
    await expect(
      batch(
        [
          { def: shelf, id: 's-1', set: { names: ['salt'], updatedAt: T }, create: true },
          { def: shelf, id: 's-1', set: { stock: 'out' } },
        ],
        how,
      ),
    ).rejects.toThrow(/each record once/);
    await expect(
      batch([{ def: HabitLogDef, id: 'h1_2026-11', set: {}, create: true }], how),
    ).rejects.toThrow(/habit-answer/);
  });
  // Deletes in the same commit (2026-12-07, merge_ingredients).
  it('removes the records deletes names in the same commit, or none when a write is refused', async () => {
    const { store, batch } = setup();
    const how = { tool: 'merge', summary: 'Merged one shelf into another' };
    await batch(
      [
        { def: shelf, id: 's-1', set: { names: ['salt'], updatedAt: T }, create: true },
        { def: shelf, id: 's-2', set: { names: ['sel'], updatedAt: T }, create: true },
      ],
      how,
    );
    await expect(
      batch([{ def: shelf, id: 's-3', set: { stock: 'out' } }], how, [{ def: shelf, id: 's-2' }]),
    ).rejects.toThrow(/no Shelf s-3/);
    expect(store.has(`users/${UID}/shelves/s-2`)).toBe(true);
    await expect(
      batch([{ def: shelf, id: 's-1', set: { stock: 'out' } }], how, [{ def: shelf, id: 's-1' }]),
    ).rejects.toThrow(/each record once/);
    await expect(batch([], how, [{ def: HabitLogDef, id: 'h1_2026-11' }])).rejects.toThrow(
      /habit-answer/,
    );
    await batch([{ def: shelf, id: 's-1', set: { stock: 'out' } }], how, [
      { def: shelf, id: 's-2' },
    ]);
    expect(store.has(`users/${UID}/shelves/s-2`)).toBe(false);
    expect(store.get(`users/${UID}/shelves/s-1`)?.['stock']).toBe('out');
    expect(activities(store)).toHaveLength(2);
  });
});
