import { type FirebaseApp, deleteApp, initializeApp } from 'firebase/app';
import {
  type Firestore,
  Timestamp,
  connectFirestoreEmulator,
  disableNetwork,
  initializeFirestore,
  memoryLocalCache,
  terminate,
} from 'firebase/firestore';
import {
  type Data,
  type Db,
  type DocData,
  type SnapMeta,
  firestoreDb,
  normalPath,
  refusal,
} from './db';

describe('the Db guard (#349, 2026-12-01)', () => {
  it('names a note, anything under one, and a share; nothing else', () => {
    for (const path of ['users/u1/notes/n1', 'users/u1/notes/n1/history/v1', 'shares/s1'])
      expect(refusal(path)).toMatch(/NotesService/);
    for (const path of [
      'users/u1/proposals/p1',
      'users/u1/settings/app',
      'users/u1/settings/notes',
      'users/u1/notesX/n1',
      'users/notes/settings/app',
      '/users/u1/settings/modules/',
    ])
      expect(refusal(path), path).toBeUndefined();
  });

  it('reads a path as Firestore does first: outer slashes dropped, // refused (review of #351)', () => {
    for (const path of [
      '/users/u1/notes/n1',
      'users/u1/notes/n1/',
      '/shares/s1',
      'shares/s1/',
      '/users/u1/notes/n1/history/v1/',
    ])
      expect(refusal(path), path).toMatch(/NotesService/);
    expect(normalPath('/users/u1/x/')).toBe('users/u1/x');
    // The SDK throws on // (ResourcePath.fromString); so does the guard.
    expect(() => normalPath('users//u1/x')).toThrow(/\/\//);
    expect(() => refusal('users/u1//notes/n1')).toThrow(/\/\//);
  });

  it('refuses every write to a note or a share before it reaches Firestore', async () => {
    // Not a Firestore: any call that got past the guard would throw.
    const db = firestoreDb({} as Firestore);
    const note = 'users/u1/notes/n1';
    const share = 'shares/s1';
    const refused = /Db refuses a write to .*: notes and shares are written by NotesService only/;
    await expect(db.set(note, { body: 'x' })).rejects.toThrow(refused);
    await expect(db.set(share, { body: 'x' }, { merge: true })).rejects.toThrow(refused);
    await expect(db.set(`/${note}/`, { body: 'x' })).rejects.toThrow(refused);
    await expect(db.update(note, { body: 'x' })).rejects.toThrow(refused);
    await expect(db.delete(share)).rejects.toThrow(refused);
    await expect(db.setIf(note, () => true, { body: 'x' })).rejects.toThrow(refused);
    await expect(
      db.commit([
        { path: 'users/u1/reminders/r1', data: { text: 'x' } },
        { path: note, delete: true },
      ]),
    ).rejects.toThrow(refused);
  });
});

/**
 * The adapter over the real SDK (2026-12-01), on a memory cache with
 * the network off: a write lands in the cache, pending, and is never
 * acknowledged, so its promise is left unsettled. What the server does
 * with a write is the journeys' to show.
 */
describe('firestoreDb, on the SDK offline', () => {
  let app: FirebaseApp;
  let fs: Firestore;
  let db: Db;
  let n = 0;

  beforeEach(async () => {
    app = initializeApp({ projectId: 'demo-db-spec', apiKey: 'x', appId: 'x' }, `db-spec-${n++}`);
    fs = initializeFirestore(app, { localCache: memoryLocalCache() });
    // Nothing here may leave the box: a transaction ignores
    // disableNetwork (it reached the real backend when tried), so the
    // SDK is pointed at a closed local port too. setIf's transaction is
    // not run here for that reason: offline it only fails after the
    // SDK's retries, about 8 s; the guard in front of it is above.
    connectFirestoreEmulator(fs, '127.0.0.1', 9);
    await disableNetwork(fs);
    db = firestoreDb(fs);
  });

  afterEach(async () => {
    await terminate(fs);
    await deleteApp(app);
  });

  /** Unacknowledged for good: its rejection at terminate is not this spec's. */
  const unsettled = (p: Promise<unknown>) => void p.catch(() => undefined);
  /**
   * Until what the SDK delivered is as expected, not for a fixed pause
   * (review of #352: 20 ms was a guess a loaded machine could beat).
   */
  const heardThat = (check: () => void) => vi.waitFor(check, { timeout: 5000, interval: 5 });
  /** A listener's error, other than the one every listener hears at terminate. */
  let errors: unknown[] = [];
  const fail = (err: unknown) => {
    if ((err as { code?: string }).code !== 'aborted') errors.push(err);
  };
  afterEach(() => expect(errors).toEqual([]));
  beforeEach(() => (errors = []));

  function watchDoc(path: string, opts = {}) {
    const heard: { data: Data | undefined; meta: SnapMeta }[] = [];
    const stop = db.listenDoc(path, opts, (data, meta) => heard.push({ data, meta }), fail);
    return { heard, stop, last: () => heard[heard.length - 1] };
  }

  it('set lands in the cache pending; merge keeps the other fields and takes deleteField', async () => {
    const path = 'users/u1/settings/theme';
    const doc = watchDoc(path, { metadata: true });
    unsettled(db.set(path, { theme: 'moss', mode: 'dark', n: 1 }));
    await heardThat(() => {
      expect(doc.last()).toEqual({
        data: { theme: 'moss', mode: 'dark', n: 1 },
        meta: { fromCache: true, pending: true },
      });
    });
    unsettled(db.set(path, { mode: 'light', n: db.deleteField() }, { merge: true }));
    await heardThat(() => {
      expect(doc.last().data).toEqual({ theme: 'moss', mode: 'light' });
    });
    unsettled(db.set(path, { theme: 'fern' }));
    await heardThat(() => {
      expect(doc.last().data).toEqual({ theme: 'fern' });
    });
    expect(await db.getDoc(path)).toEqual({ theme: 'fern' });
    doc.stop();
  });

  it('a pending server time reads null, or the estimate when asked', async () => {
    const path = 'users/u1/settings/theme';
    const plain = watchDoc(path);
    const estimated = watchDoc(path, { estimate: true });
    unsettled(db.set(path, { at: db.serverTime() }));
    await heardThat(() => {
      expect(plain.last().data).toEqual({ at: null });
      expect(estimated.last().data?.['at']).toBeInstanceOf(Timestamp);
    });
  });

  it('commit lands its sets and deletes together, and a query hears them', async () => {
    const heard: { docs: DocData[]; changes: number }[] = [];
    db.listenDocs(
      'users/u1/feeds',
      { where: [['k', '==', 1]], orderBy: ['o', 'desc'], limit: 2 },
      {},
      (docs, meta) => heard.push({ docs, changes: meta.changes }),
      fail,
    );
    unsettled(
      db.commit([
        { path: 'users/u1/feeds/a', data: { k: 1, o: 1 } },
        { path: 'users/u1/feeds/b', data: { k: 1, o: 2 } },
        { path: 'users/u1/feeds/c', data: { k: 1, o: 3 } },
        { path: 'users/u1/feeds/d', data: { k: 2, o: 4 } },
      ]),
    );
    await heardThat(() => {
      expect(heard[heard.length - 1].docs.map((d) => d.id)).toEqual(['c', 'b']);
    });
    unsettled(
      db.commit([
        { path: 'users/u1/feeds/c', delete: true },
        { path: 'users/u1/feeds/b', data: { x: 1 }, merge: true },
      ]),
    );
    await heardThat(() => {
      expect(heard[heard.length - 1].docs).toEqual([
        { id: 'b', data: { k: 1, o: 2, x: 1 } },
        { id: 'a', data: { k: 1, o: 1 } },
      ]);
    });
  });

  it('a refused write never reaches the cache', async () => {
    const doc = watchDoc('shares/s1');
    await expect(db.set('/shares/s1', { x: 1 })).rejects.toThrow(/NotesService/);
    await expect(
      db.commit([
        { path: 'users/u1/feeds/a', data: { x: 1 } },
        { path: 'users/u1/notes/n1/', data: { x: 1 } },
      ]),
    ).rejects.toThrow(/NotesService/);
    const other = watchDoc('users/u1/feeds/a');
    await heardThat(() => {
      expect(doc.heard.length).toBeGreaterThan(0);
      expect(other.heard.length).toBeGreaterThan(0);
    });
    expect(doc.heard.every((h) => h.data === undefined)).toBe(true);
    expect(other.heard.every((h) => h.data === undefined)).toBe(true);
  });
});
