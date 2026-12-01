import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { type DataKey, aadFor, newDataKey, recordAadFor, sealText } from '@mossgoblin/schema';
import type { User } from 'firebase/auth';
import { AuthService } from '../auth.service';
import { NoteKeyService } from '../notes/note-key.service';
import { NOW } from '../platform/platform';
import { FakeDb, fakeStamp, provideFakeDb } from '../testing/fake-db';
import { FakeAuthService } from '../testing/fakes';
import type { DocData } from '../data/db';
import { FAILED_SHOWN_MS, ProposalsService } from './proposals.service';

const T = Date.parse('2026-10-07T12:00:00Z');
const at = (ms: number) => ({ toMillis: () => ms });

function setup(key = signal<DataKey | undefined>(undefined)) {
  // Offline, a decision never settles; nothing may wait on it.
  const db = new FakeDb({ online: false });
  const auth = new FakeAuthService();
  auth.user.set({ uid: 'u1' } as User);
  TestBed.configureTestingModule({
    providers: [
      ...provideFakeDb(db),
      { provide: AuthService, useValue: auth },
      { provide: NOW, useValue: () => T },
      { provide: NoteKeyService, useValue: { key } },
    ],
  });
  const service = TestBed.inject(ProposalsService);
  TestBed.tick();
  return {
    service,
    db,
    auth,
    push: (docs: DocData[]) => db.emit('users/u1/proposals', docs),
  };
}

const doc = (id: string, status: string, over: Record<string, unknown> = {}) => ({
  id,
  data: {
    kind: 'merge',
    reason: 'Same firing.',
    notes: [
      { id: 'a', title: 'A' },
      { id: 'b', title: 'B' },
    ],
    status,
    createdAt: at(T - 1000),
    ...over,
  },
});

describe('ProposalsService', () => {
  it("listens to the owner's proposals and shows the ones still in play", () => {
    const { service, db, push } = setup();
    expect(db.listenDocs).toHaveBeenCalledWith(
      'users/u1/proposals',
      { orderBy: ['createdAt', 'desc'], limit: 100 },
      {},
      expect.any(Function),
      expect.any(Function),
    );
    push([
      doc('open', 'open'),
      doc('accepted', 'accepted'),
      doc('applying', 'applying'),
      doc('applied', 'applied'),
      doc('dismissed', 'dismissed'),
      doc('failed-now', 'failed', { decidedAt: at(T - 1000) }),
      doc('failed-old', 'failed', { decidedAt: at(T - FAILED_SHOWN_MS - 1) }),
    ]);
    expect(service.shown().map((p) => p.id)).toEqual([
      'open',
      'accepted',
      'applying',
      'failed-now',
    ]);
    expect(service.open()).toBe(1);
  });

  it('accepts and dismisses at once, through the cache, only while open', () => {
    const { service, db, push } = setup();
    push([doc('p1', 'open'), doc('p2', 'open'), doc('p3', 'applied')]);
    service.accept('p1');
    service.dismiss('p2');
    service.accept('p3');
    service.accept('p1');
    expect(db.update.mock.calls).toEqual([
      ['users/u1/proposals/p1', { status: 'accepted', decidedAt: fakeStamp(T) }],
      ['users/u1/proposals/p2', { status: 'dismissed', decidedAt: fakeStamp(T) }],
    ]);
    expect(service.shown().map((p) => [p.id, p.status])).toEqual([['p1', 'accepted']]);
  });

  it('stops listening and forgets everything on sign-out', () => {
    const { service, auth, db, push } = setup();
    push([doc('p1', 'open')]);
    auth.user.set(null);
    TestBed.tick();
    expect(db.listeners('users/u1/proposals')).toMatchObject([{ stopped: true }]);
    expect(service.shown()).toEqual([]);
  });
});

describe('ProposalsService, sealed suggestions (step 3e, 2026-11-13)', () => {
  const dataKey = newDataKey();
  const seal = (id: string, field: 'title' | 'reason' | 'synonyms', text: string) =>
    sealText(dataKey, recordAadFor('u1', 'proposals', id, field), text);

  it('opens a refile’s sealed other names one by one (2026-11-15)', () => {
    const { service, push } = setup(signal<DataKey | undefined>(dataKey));
    push([
      doc('p1', 'open', {
        kind: 'refile',
        synonyms: [seal('p1', 'synonyms', 'Firebox'), seal('p1', 'synonyms', 'Oven')],
        reason: seal('p1', 'reason', 'You fire it'),
      }),
    ]);
    expect(service.shown()[0]).toMatchObject({ synonyms: ['Firebox', 'Oven'] });
    expect(service.shown()[0].sealed).toBeUndefined();
  });

  it('opens a sealed title and reason with the key', () => {
    const { service, push } = setup(signal<DataKey | undefined>(dataKey));
    push([
      doc('p1', 'open', {
        title: seal('p1', 'title', 'Kiln'),
        reason: seal('p1', 'reason', 'Both fire'),
      }),
    ]);
    const [p] = service.shown();
    expect(p).toMatchObject({ title: 'Kiln', reason: 'Both fire' });
    expect(p.sealed).toBeUndefined();
  });

  it('shows no sealed text without the key, and opens it when the key arrives', () => {
    const key = signal<DataKey | undefined>(undefined);
    const { service, push } = setup(key);
    push([
      doc('p1', 'open', {
        title: seal('p1', 'title', 'Kiln'),
        reason: seal('p1', 'reason', 'Both fire'),
      }),
    ]);
    const [locked] = service.shown();
    expect(locked).toMatchObject({ reason: '', sealed: true });
    expect(locked.title).toBeUndefined();
    expect(JSON.stringify(service.shown())).not.toContain('\uE000');
    key.set(dataKey);
    expect(service.shown()[0]).toMatchObject({ title: 'Kiln', reason: 'Both fire' });
    expect(service.shown()[0].sealed).toBeUndefined();
  });

  it('does not open a value sealed for another proposal, field or note', () => {
    const { service, push } = setup(signal<DataKey | undefined>(dataKey));
    push([
      doc('p1', 'open', { reason: seal('p2', 'reason', 'moved') }),
      doc('p3', 'open', { reason: seal('p3', 'title', 'swapped') }),
      doc('p4', 'open', { reason: sealText(dataKey, aadFor('u1', 'p4', 'title'), 'a note') }),
    ]);
    expect(service.shown().map((p) => [p.reason, p.sealed])).toEqual([
      ['', true],
      ['', true],
      ['', true],
    ]);
  });

  it('keeps a decision made here over a sealed one, as for a plain one', () => {
    const { service, push } = setup(signal<DataKey | undefined>(dataKey));
    push([doc('p1', 'open', { reason: seal('p1', 'reason', 'Both fire') })]);
    service.accept('p1');
    expect(service.shown()[0]).toMatchObject({ status: 'accepted', reason: 'Both fire' });
  });
});
