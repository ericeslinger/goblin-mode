import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import type { User } from 'firebase/auth';
import { AuthService } from '../auth.service';
import { NOW, RANDOM_BYTES } from '../platform/platform';
import { FakeDb, isServerTime, provideFakeDb } from '../testing/fake-db';
import {
  PENDING_LINKS_KEY,
  READING_QUERY,
  ReadingService,
  WAITED_MS,
  linkOf,
} from './reading.service';

const NOW_MS = Date.parse('2026-10-08T12:00:00Z');
const stamp = (ms: number) => ({ toMillis: () => ms });
const QUEUE = 'users/u1/attachments';

function setup() {
  localStorage.clear();
  const db = new FakeDb({ now: () => NOW_MS });
  const user = signal<User | null | undefined>({ uid: 'u1' } as User);
  TestBed.configureTestingModule({
    providers: [
      ...provideFakeDb(db),
      { provide: AuthService, useValue: { user } },
      { provide: NOW, useValue: () => NOW_MS },
      { provide: RANDOM_BYTES, useValue: (b: Uint8Array) => b.fill(7) },
    ],
  });
  const reading = TestBed.inject(ReadingService);
  TestBed.tick();
  return { reading, db, user };
}

describe('ReadingService', () => {
  it('lists what is saved to read, newest first, and what has waited a week', () => {
    const { reading, db } = setup();
    // A pending time reads as an estimate, not null.
    expect(db.listeners()).toEqual([
      {
        path: QUEUE,
        query: READING_QUERY,
        opts: { estimate: true },
        stopped: false,
        failed: false,
      },
    ]);
    expect(READING_QUERY).toEqual({ where: [['toRead', '==', true]] });
    db.load(QUEUE, [
      {
        id: 'old',
        data: {
          kind: 'pdf',
          name: 'Old paper',
          toRead: true,
          read: false,
          pages: 9,
          createdAt: stamp(NOW_MS - WAITED_MS - 1),
        },
      },
      {
        id: 'new',
        data: {
          kind: 'link',
          name: 'Fresh',
          url: 'https://x.test',
          toRead: true,
          read: false,
          createdAt: stamp(NOW_MS - 1000),
        },
      },
      {
        id: 'done',
        data: {
          kind: 'link',
          name: 'Done',
          toRead: true,
          read: true,
          createdAt: stamp(NOW_MS - 2 * WAITED_MS),
        },
      },
      { id: 'pending', data: { kind: 'link', name: 'Just saved', toRead: true, read: false } },
      // Not in the queue: saved as a note's attachment.
      { id: 'attached', data: { kind: 'pdf', name: 'Filed', toRead: false, read: false } },
    ]);
    expect(reading.queue().map((i) => i.id)).toEqual(['pending', 'new', 'old', 'done']);
    expect(reading.unread().map((i) => i.id)).toEqual(['pending', 'new', 'old']);
    expect(reading.waited().map((i) => i.id)).toEqual(['old']);
    expect(reading.queue()[2]).toMatchObject({ kind: 'pdf', pages: 9 });
  });

  it('saves a link at once, as the gardener’s, and marks things read', () => {
    const { reading, db } = setup();
    db.offline();
    const id = reading.save('  https://example.com/seeds  ');
    expect(id).toBeDefined();
    const [path, data, opts] = db.set.mock.lastCall!;
    expect(path).toBe(`users/u1/attachments/${id}`);
    expect(opts).toBeUndefined();
    expect(isServerTime(data['createdAt'])).toBe(true);
    expect(data['updatedAt']).toBe(data['createdAt']);
    expect(data).toMatchObject({
      kind: 'link',
      name: 'https://example.com/seeds',
      url: 'https://example.com/seeds',
      toRead: true,
      read: false,
      createdBy: 'user',
    });
    // At once, offline too, its pending time read as now.
    expect(reading.queue()).toEqual([
      expect.objectContaining({ id, url: 'https://example.com/seeds', savedAt: NOW_MS }),
    ]);
    db.online();
    expect(reading.save('not a link')).toBeUndefined();
    expect(reading.save('javascript:alert(1)')).toBeUndefined();
    reading.setRead('x', true);
    const [markPath, mark, markOpts] = db.set.mock.lastCall!;
    expect([markPath, Object.keys(mark), mark['read'], markOpts]).toEqual([
      'users/u1/attachments/x',
      ['read', 'updatedAt'],
      true,
      { merge: true },
    ]);
    expect(isServerTime(mark['updatedAt'])).toBe(true);
  });

  it('holds a link saved while the account restores, and writes it once known', () => {
    const { reading, db, user } = setup();
    user.set(undefined);
    TestBed.tick();
    const id = reading.save('https://example.com/later');
    expect(db.set).not.toHaveBeenCalled();
    // On the device, so a reload before sign-in keeps it.
    expect(JSON.parse(localStorage.getItem(PENDING_LINKS_KEY)!)).toEqual([
      { id, url: 'https://example.com/later' },
    ]);
    user.set({ uid: 'u1' } as User);
    TestBed.tick();
    expect(db.set.mock.lastCall![0]).toBe(`users/u1/attachments/${id}`);
    expect(localStorage.getItem(PENDING_LINKS_KEY)).toBeNull();
  });

  it('knows a link', () => {
    expect(linkOf('http://a.test/b')?.hostname).toBe('a.test');
    expect(linkOf('ftp://a.test')).toBeUndefined();
    expect(linkOf('')).toBeUndefined();
  });
});
