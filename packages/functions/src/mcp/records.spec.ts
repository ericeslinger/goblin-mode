import {
  HabitDef,
  HabitLogDef,
  Timestamp as StoredTime,
  defineRecord,
  isSealed,
} from '@mossgoblin/schema';
import { Timestamp } from 'firebase-admin/firestore';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { type Store, fakeDb } from '../testing/fake-firestore';
import { testKeyFor } from '../testing/test-key';
import { NoteCodec } from './note-text';
import { recordsOf } from './records';
import { ToolError } from './tool-error';

// `ctx.records(def)` (2026-12-05, #392): reads as the app reads, writes a
// sealed merge checked whole, with its activity entry, in one transaction.

const UID = 'u1';
const T = Timestamp.fromMillis(Date.parse('2026-12-05T12:00:00Z'));

function setup(keyFor = testKeyFor) {
  const store: Store = new Map();
  const db = fakeDb(store);
  const records = recordsOf(db, UID, new NoteCodec(UID, keyFor), (tool, summary) => [
    db.collection(`users/${UID}/activity`).doc(`a${store.size}`),
    { tool, summary },
  ]);
  return { store, records };
}

const habit = () => HabitDef.example(() => T).data;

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
    const entries = [...store].filter(([p]) => p.startsWith(`users/${UID}/activity/`));
    expect(entries.map(([, d]) => d)).toEqual([
      { tool: 'create_habit', summary: 'Made the habit Stretch' },
    ]);
  });

  it('refuses a missing record, a bad shape and a bad id, writing nothing', async () => {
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
    expect(store.size).toBe(0);
  });

  it('seals a sealed path, and reads it back opened', async () => {
    const { store, records } = setup();
    const log = HabitLogDef.example(() => T).data;
    store.set(`users/${UID}/habitLogs/h1_2026-11`, log);
    const read = await records(HabitLogDef).update(
      'h1_2026-11',
      { days: { '21': { answer: 'calm' } } },
      { tool: 'log_habit', summary: 'Logged Stretch' },
    );
    const stored = store.get(`users/${UID}/habitLogs/h1_2026-11`)!;
    const day = (stored['days'] as Record<string, Record<string, unknown>>)['21'];
    expect(isSealed(day['answer'])).toBe(true);
    expect(day['state']).toBe('done');
    expect((read.value?.days['21'] as { answer?: string }).answer).toBe('calm');
    const again = await records(HabitLogDef).get('h1_2026-11');
    expect((again?.value?.days['21'] as { answer?: string }).answer).toBe('calm');
  });

  it('refuses a summary naming sealed text, and sealing without the key', async () => {
    const { records } = setup();
    const how = { tool: 'log_habit', summary: 'Logged calm' };
    await expect(
      records(HabitLogDef).update('h1_2026-11', { days: { '21': { answer: 'calm' } } }, how),
    ).rejects.toThrow(/names sealed text/);
    const none = setup(async () => {
      throw new Error('no key');
    });
    await expect(
      none
        .records(HabitLogDef)
        .update('h1_2026-11', { days: { '21': { answer: 'calm' } } }, { tool: 't', summary: 's' }),
    ).rejects.toThrow(/cannot be sealed or opened here/);
  });

  it('writes an old version forward in the same merge, and deletes what remove names', async () => {
    const Shelf = z.object({
      v: z.literal(1),
      names: z.array(z.string()).min(1),
      note: z.string().optional(),
      updatedAt: StoredTime,
    });
    const shelf = defineRecord({
      name: 'Shelf',
      module: 'kitchen',
      home: { collection: 'shelves', id: { pattern: 's-[0-9]+' } },
      schema: Shelf,
      version: 1,
      upgrade: { 0: (old) => ({ ...old, v: 1, names: [old['name']] }) },
      example: () => ({ id: 's-1', data: {} }),
      worstCase: () => ({ id: 's-1', writes: [] }),
    });
    const { store, records } = setup();
    store.set(`users/${UID}/shelves/s-1`, { name: 'salt', note: 'top', updatedAt: T });
    await records(shelf).update(
      's-1',
      { updatedAt: T },
      { tool: 't', summary: 'Tidied a shelf', remove: ['note'] },
    );
    const stored = store.get(`users/${UID}/shelves/s-1`)!;
    expect(stored['v']).toBe(1);
    expect(stored['names']).toEqual(['salt']);
    expect(stored).not.toHaveProperty('note');
    // The old field stays: a merge never drops what it does not name.
    expect(stored['name']).toBe('salt');
    // A newer build's record: its version and fields kept.
    store.set(`users/${UID}/shelves/s-2`, { v: 2, names: ['pepper'], updatedAt: T, extra: 1 });
    await records(shelf).update('s-2', { updatedAt: T }, { tool: 't', summary: 's' });
    expect(store.get(`users/${UID}/shelves/s-2`)).toMatchObject({ v: 2, extra: 1 });
  });
});
