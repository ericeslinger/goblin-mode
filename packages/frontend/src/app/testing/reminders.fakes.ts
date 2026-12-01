// Spec-support helpers; never imported from production code.
import { RunsService } from '../agent/runs.service';
import { FIREBASE } from '../firebase';
import { HABITS_API } from '../habits/habits.service';
import { KeysService } from '../keys/keys.service';
import { ModulesService } from '../modules/modules.service';
import { NoteKeyService } from '../notes/note-key.service';
import { NOW, TIME_ZONE } from '../platform/platform';
import { PushService } from '../push/push.service';
import { ITEMS_API } from '../reader/items.service';
import { READER_API } from '../reader/reader.service';
import { READING_API } from '../reading/reading.service';
import { REMINDERS_API, type RemindersApi } from '../reminders/reminders.service';
import { SETTINGS_API } from '../theme/theme-sync.service';
import { fakeFirebase } from './auth.fakes';
import { FakeHabitsApi } from './habits.fakes';
import { FakeKeys, FakeModules, FakePush, FakeRuns, FakeSettingsApi } from './misc.fakes';
import { FakeNoteKeys } from './notes.fakes';
import { FakeItemsApi, FakeReaderApi, FakeReadingApi } from './reader.fakes';

/** A stand-in Firestore seam for RemindersService; `push` is a snapshot. */
export class FakeRemindersApi implements RemindersApi {
  private next: (docs: { id: string; data: Record<string, unknown> }[]) => void = () => undefined;
  listen = vi.fn(
    (
      _db: unknown,
      _path: string,
      next: (docs: { id: string; data: Record<string, unknown> }[]) => void,
    ) => {
      this.next = next;
      return vi.fn();
    },
  );
  set = vi.fn((_db: unknown, _path: string, _data: Record<string, unknown>, _merge: boolean) =>
    Promise.resolve(),
  );
  drop = vi.fn((_db: unknown, _path: string) => Promise.resolve());
  remove = () => 'DELETE';
  timestamp = (ms: number) => ({ toMillis: () => ms });

  push(docs: { id: string; data: Record<string, unknown> }[]): void {
    this.next(docs);
  }
}

/** A stored reminder as a snapshot doc; times in milliseconds. */
export function reminderDoc(
  id: string,
  fields: { text: string; dueAt?: number; snoozedUntil?: number; [k: string]: unknown },
): { id: string; data: Record<string, unknown> } {
  const stamp = (ms?: number) => (ms === undefined ? undefined : { toMillis: () => ms });
  const { dueAt, snoozedUntil, ...rest } = fields;
  const data: Record<string, unknown> = { status: 'open', createdBy: 'user', ...rest };
  if (dueAt !== undefined) data['dueAt'] = stamp(dueAt);
  if (snoozedUntil !== undefined) data['snoozedUntil'] = stamp(snoozedUntil);
  return { id, data };
}

/**
 * Providers for the real RemindersService over a fake seam, with the
 * clock and time zone fixed. Auth is provided by each spec.
 */
export function remindersTestProviders(api: FakeRemindersApi, now: () => number) {
  return [
    { provide: PushService, useValue: new FakePush() },
    { provide: ModulesService, useValue: new FakeModules() },
    { provide: KeysService, useValue: new FakeKeys() },
    { provide: NoteKeyService, useValue: new FakeNoteKeys() },
    { provide: RunsService, useValue: new FakeRuns() },
    { provide: FIREBASE, useValue: fakeFirebase(true) },
    { provide: READING_API, useValue: new FakeReadingApi() },
    { provide: READER_API, useValue: new FakeReaderApi() },
    { provide: ITEMS_API, useValue: new FakeItemsApi() },
    { provide: SETTINGS_API, useValue: new FakeSettingsApi() },
    { provide: REMINDERS_API, useValue: api },
    { provide: HABITS_API, useValue: new FakeHabitsApi() },
    { provide: NOW, useValue: now },
    { provide: TIME_ZONE, useValue: 'America/New_York' },
  ];
}
