// Spec-support helpers; never imported from production code.
import type { HabitsApi } from '../habits/habits.service';
import { stamp } from './auth.fakes';

/**
 * A stand-in Firestore seam for HabitsService (#324): `pushHabits` is a
 * snapshot of the habits, `pushLog` one of a month log by its id; the
 * logs listened to are in `logs`, and writes in `set`.
 */
export class FakeHabitsApi implements HabitsApi {
  private nextHabits: (docs: { id: string; data: Record<string, unknown> }[]) => void = () =>
    undefined;
  readonly logs = new Map<string, (data: Record<string, unknown> | undefined) => void>();
  readonly stopped: string[] = [];
  listenHabits = vi.fn(
    (
      _db: unknown,
      _path: string,
      next: (docs: { id: string; data: Record<string, unknown> }[]) => void,
    ) => {
      this.nextHabits = next;
      return vi.fn();
    },
  );
  listenLog = vi.fn(
    (_db: unknown, path: string, next: (data: Record<string, unknown> | undefined) => void) => {
      const id = path.split('/').pop()!;
      this.logs.set(id, next);
      return () => {
        this.stopped.push(id);
        this.logs.delete(id);
      };
    },
  );
  set = vi.fn((_db: unknown, _path: string, _data: Record<string, unknown>, _merge: boolean) =>
    Promise.resolve(),
  );
  /** Made, unless a spec says the server had one, or was not reached. */
  createIfAbsent = vi.fn((_db: unknown, _path: string, _data: Record<string, unknown>) =>
    Promise.resolve(true),
  );
  /** Written, unless a spec says the day held an entry, or the server was not reached. */
  setDayIfEmpty = vi.fn(
    (_db: unknown, _path: string, _key: string, _data: Record<string, unknown>) =>
      Promise.resolve(true),
  );
  remove = () => 'DELETE';
  timestamp = (ms: number) => stamp(ms);

  pushHabits(docs: { id: string; data: Record<string, unknown> }[]): void {
    this.nextHabits(docs);
  }

  /** A month log's snapshot, its days as given; undefined: it does not exist. */
  pushLog(
    id: string,
    days?: Record<
      string,
      { state: 'done' | 'skipped'; at?: number; answer?: string; noteId?: string }
    >,
  ): void {
    const next = this.logs.get(id);
    if (!next) throw new Error(`not listening to ${id}`);
    next(
      days && {
        days: Object.fromEntries(
          Object.entries(days).map(([k, e]) => [k, { ...e, at: stamp(e.at ?? 0) }]),
        ),
      },
    );
  }

  /** Every month log listened to that has not been heard yet, heard as empty. */
  pushEmptyLogs(): void {
    for (const next of this.logs.values()) next(undefined);
  }
}

/**
 * A stored habit as a snapshot doc: daily and done-only unless given,
 * made at `createdAt` (milliseconds; the epoch unless given).
 */
export function habitDoc(
  id: string,
  fields: { name: string; createdAt?: number; [k: string]: unknown },
): { id: string; data: Record<string, unknown> } {
  const { createdAt = 0, ...rest } = fields;
  return {
    id,
    data: {
      schedule: 'daily',
      answer: 'done',
      tz: 'America/New_York',
      nudge: false,
      archived: false,
      createdBy: 'user',
      createdAt: stamp(createdAt),
      updatedAt: stamp(createdAt),
      ...rest,
    },
  };
}
