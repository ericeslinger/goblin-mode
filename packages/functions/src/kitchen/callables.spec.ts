import { HttpsError } from 'firebase-functions/v2/https';
import { describe, expect, it, vi } from 'vitest';
import { ToolError } from '../mcp/tools';
import type { MigrateResult } from '../mcp/tools/migrate-kitchen';
import { MIGRATE_BUDGET_MS, migrateKitchenFor } from './callables';

// The migrateKitchen callable's handler (#392 stage 2c; review of #397,
// 2026-12-06): who may call it, what it asks for, and how it stops.

const answer: MigrateResult = {
  dryRun: true,
  recipes: 0,
  done: 0,
  todo: 0,
  items: { exact: 0, otherName: 0, probably: 0, none: 0, pinned: 0 },
  created: 0,
  refused: { count: 0, ids: [] },
  left: 0,
  pantry: {
    state: 'todo',
    note: true,
    counts: {
      items: 0,
      matched: 0,
      created: 0,
      near: 0,
      left: 0,
      long: 0,
      otherNotes: 0,
      notItems: { headings: 0, checkboxes: 0, other: 0 },
    },
  },
  list: {
    state: 'waiting',
    note: false,
    counts: { lines: 0, bought: 0, own: 0, planned: 0, left: 0, staples: 0, staplesUnsure: 0 },
  },
  plan: {
    state: 'waiting',
    counts: {
      weeks: 0,
      slots: 0,
      dishes: 0,
      words: 0,
      notes: 0,
      left: 0,
      earlier: 0,
      made: 0,
      madeDropped: 0,
    },
  },
};

describe('migrateKitchenFor', () => {
  it('refuses a call with no one signed in, reaching nothing', async () => {
    const tools = vi.fn();
    const call = migrateKitchenFor({ data: { run: true } }, tools);
    await expect(call).rejects.toBeInstanceOf(HttpsError);
    await expect(call).rejects.toMatchObject({ code: 'unauthenticated' });
    expect(tools).not.toHaveBeenCalled();
  });

  it('runs as the caller, a dry run unless run is true, and stops at its budget', async () => {
    let now = 0;
    const migrateKitchen = vi.fn(async (_args: { run: boolean; stop: () => boolean }) => answer);
    const tools = vi.fn(() => ({ migrateKitchen }));
    await migrateKitchenFor({ auth: { uid: 'u1' }, data: null }, tools, () => now);
    await migrateKitchenFor({ auth: { uid: 'u1' }, data: { run: 'yes' } }, tools, () => now);
    await migrateKitchenFor({ auth: { uid: 'u1' }, data: { run: true } }, tools, () => now);
    expect(tools).toHaveBeenCalledWith('u1');
    expect(migrateKitchen.mock.calls.map(([a]) => a.run)).toEqual([false, false, true]);
    const { stop } = migrateKitchen.mock.calls[2][0];
    expect(stop()).toBe(false);
    now = MIGRATE_BUDGET_MS + 1;
    expect(stop()).toBe(true);
  });

  it('says a refusal as failed-precondition', async () => {
    const tools = () => ({
      migrateKitchen: async () => {
        throw new ToolError('Kitchen is off');
      },
    });
    await expect(migrateKitchenFor({ auth: { uid: 'u1' }, data: {} }, tools)).rejects.toMatchObject(
      { code: 'failed-precondition', message: 'Kitchen is off' },
    );
  });
});
