import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { beforeEach, describe, expect, it } from 'vitest';
import { type Data, type Store, fakeDb } from './fake-firestore';

// The fake's set, as the specs that use it lean on it (review of #358,
// 2026-12-01): a merge keeps what it does not name at every depth, as
// Firestore's field mask does; without merge the document is replaced.

const PATH = 'users/u1/habitLogs/h1-2026-12';
const at = Timestamp.fromMillis(Date.parse('2026-12-01T09:00:00Z'));

let store: Store;
const ref = () => fakeDb(store).doc(PATH);
const stored = () => store.get(PATH) as Data;

beforeEach(() => {
  store = new Map();
  store.set(PATH, {
    habit: 'h1',
    month: '2026-12',
    days: {
      '01': { state: 'done', at, answer: 'Yes' },
      '02': { state: 'skipped', at },
    },
    tags: ['a', 'b'],
  });
});

describe('the fake Firestore’s set', () => {
  it('merges nested maps with merge, keeping what it does not name', async () => {
    await ref().set({ days: { '03': { state: 'done', at } } }, { merge: true });
    expect(stored()).toEqual({
      habit: 'h1',
      month: '2026-12',
      days: {
        '01': { state: 'done', at, answer: 'Yes' },
        '02': { state: 'skipped', at },
        '03': { state: 'done', at },
      },
      tags: ['a', 'b'],
    });
    await ref().set({ days: { '01': { state: 'skipped' } } }, { merge: true });
    expect(stored()['days']).toMatchObject({ '01': { state: 'skipped', at, answer: 'Yes' } });
  });

  it('takes only the one field a nested delete names', async () => {
    await ref().set({ days: { '01': { answer: FieldValue.delete() } } }, { merge: true });
    expect(stored()['days']).toEqual({
      '01': { state: 'done', at },
      '02': { state: 'skipped', at },
    });
    await ref().set({ days: { '02': FieldValue.delete() } }, { merge: true });
    expect(stored()['days']).toEqual({ '01': { state: 'done', at } });
  });

  it('takes an empty map as a value of its own, replacing what was there', async () => {
    await ref().set({ days: {} }, { merge: true });
    expect(stored()).toEqual({ habit: 'h1', month: '2026-12', days: {}, tags: ['a', 'b'] });
  });

  it('replaces an array whole, even with merge', async () => {
    await ref().set({ tags: ['c'] }, { merge: true });
    expect(stored()['tags']).toEqual(['c']);
  });

  it('replaces the whole document without merge', async () => {
    await ref().set({ days: { '03': { state: 'done', at } } });
    expect(stored()).toEqual({ days: { '03': { state: 'done', at } } });
  });

  it('stores a server time as a time, at the top and inside a merged map', async () => {
    await ref().set(
      {
        updatedAt: FieldValue.serverTimestamp(),
        days: { '04': { at: FieldValue.serverTimestamp() } },
      },
      { merge: true },
    );
    expect(stored()['updatedAt']).toBeInstanceOf(Timestamp);
    expect((stored()['days'] as Data)['04']).toEqual({ at: expect.any(Timestamp) });
  });
});
