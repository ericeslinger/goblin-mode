import type { DocData, DocsMeta, Query, ReadOptions, SnapMeta } from '../data/db';
import { DELETED, FakeDb, FakeDbError, type FakeStamp, fakeStamp, isServerTime } from './fake-db';

/** A query listener that keeps what it heard. */
function listen(db: FakeDb, path: string, query: Query = {}, opts: ReadOptions = {}) {
  const heard: { docs: DocData[]; meta: DocsMeta }[] = [];
  const errors: unknown[] = [];
  const stop = db.listenDocs(
    path,
    query,
    opts,
    (docs, meta) => heard.push({ docs, meta: { ...meta, changes: meta.changes } }),
    (err) => errors.push(err),
  );
  return {
    heard,
    errors,
    stop,
    ids: () => heard[heard.length - 1]?.docs.map((d) => d.id),
    last: () => heard[heard.length - 1],
  };
}

function listenOne(db: FakeDb, path: string, opts: ReadOptions = {}) {
  const heard: { data: Record<string, unknown> | undefined; meta: SnapMeta }[] = [];
  db.listenDoc(
    path,
    opts,
    (data, meta) => heard.push({ data, meta }),
    () => undefined,
  );
  return heard;
}

const C = 'users/u1/things';

describe('FakeDb queries', () => {
  it("where: '==', 'in' and '<=', stamps compared by their millis", async () => {
    const db = new FakeDb();
    db.load(C, [
      { id: 'a', data: { s: 'open', n: 1, at: fakeStamp(10) } },
      { id: 'b', data: { s: 'snoozed', n: 2, at: fakeStamp(20) } },
      { id: 'c', data: { s: 'done', n: 3, at: fakeStamp(30) } },
      { id: 'd', data: { n: 4 } },
    ]);
    const ids = async (q: Query) => (await db.getDocs(C, q)).map((d) => d.id);
    expect(await ids({ where: [['s', '==', 'open']] })).toEqual(['a']);
    expect(await ids({ where: [['s', 'in', ['open', 'snoozed']]] })).toEqual(['a', 'b']);
    expect(await ids({ where: [['at', '<=', fakeStamp(20)]] })).toEqual(['a', 'b']);
    expect(await ids({ where: [['at', '==', { toMillis: () => 30 }]] })).toEqual(['c']);
  });

  it('orderBy leaves out docs without the field, breaks ties by id, and limit comes after', async () => {
    const db = new FakeDb();
    db.load(C, [
      { id: 'a', data: { q: 2 } },
      { id: 'b', data: {} },
      { id: 'c', data: { q: 1 } },
      { id: 'd', data: { q: 2 } },
    ]);
    const ids = async (q: Query) => (await db.getDocs(C, q)).map((d) => d.id);
    expect(await ids({ orderBy: ['q'] })).toEqual(['c', 'a', 'd']);
    expect(await ids({ orderBy: ['q', 'desc'] })).toEqual(['d', 'a', 'c']);
    expect(await ids({ orderBy: ['q', 'desc'], limit: 2 })).toEqual(['d', 'a']);
    // Only the collection's own docs, not a subcollection's.
    db.put(`${C}/a/sub/x`, { q: 0 });
    expect(await ids({})).toEqual(['a', 'b', 'c', 'd']);
  });

  it("orders mixed types in Firestore's type order, never as strings (review of #351)", async () => {
    const db = new FakeDb();
    db.load(C, [
      { id: 's10', data: { v: '10' } },
      { id: 's9', data: { v: '9' } },
      { id: 'n10', data: { v: 10 } },
      { id: 'n9', data: { v: 9 } },
      { id: 'nan', data: { v: NaN } },
      { id: 't', data: { v: fakeStamp(1) } },
      { id: 'b', data: { v: true } },
      { id: 'z', data: { v: null } },
    ]);
    const ids = async (q: Query) => (await db.getDocs(C, q)).map((d) => d.id);
    expect(await ids({ orderBy: ['v'] })).toEqual(['z', 'b', 'nan', 'n9', 'n10', 't', 's10', 's9']);
    // A range filter holds only values of its operand's type.
    const numbers = await ids({ where: [['v', '<=', 10]] });
    expect(numbers.filter((id) => id !== 'nan')).toEqual(['n10', 'n9']);
    expect(await ids({ where: [['v', '<=', '9']] })).toEqual(['s10', 's9']);
    // Strings by code point, as Firestore orders their UTF-8 bytes.
    db.load(C, [
      { id: 'a', data: { v: '\u{1F600}' } },
      { id: 'b', data: { v: '\uFF5E' } },
    ]);
    expect(await ids({ orderBy: ['v'] })).toEqual(['b', 'a']);
    // What it does not model, it refuses to guess.
    db.put(`${C}/m`, { v: { x: 1 } });
    await expect(ids({ orderBy: ['v'] })).rejects.toMatchObject({ code: 'unimplemented' });
  });
});

describe('FakeDb writes', () => {
  it('set replaces; set with merge merges maps field by field; DELETED removes a field', async () => {
    const db = new FakeDb();
    await db.set(`${C}/a`, { x: 1, m: { p: 1, q: 2 } });
    await db.set(`${C}/a`, { m: { q: 3 }, x: DELETED }, { merge: true });
    expect(db.server.get(`${C}/a`)).toEqual({ m: { p: 1, q: 3 } });
    await db.set(`${C}/a`, { y: 1 });
    expect(db.server.get(`${C}/a`)).toEqual({ y: 1 });
    expect(db.writes.map((w) => [w.op, w.merge])).toEqual([
      ['set', false],
      ['set', true],
      ['set', false],
    ]);
  });

  it('throws, as the SDK does, on undefined and on DELETED outside a merge', () => {
    const db = new FakeDb();
    expect(() => db.set(`${C}/a`, { x: undefined })).toThrow(FakeDbError);
    expect(() => db.set(`${C}/a`, { m: { x: undefined } }, { merge: true })).toThrow();
    expect(() => db.set(`${C}/a`, { x: DELETED })).toThrow();
    expect(db.server.size).toBe(0);
  });

  it('update takes deleteField() only at the top level, a dotted key included, as the SDK does', async () => {
    const db = new FakeDb();
    db.put(`${C}/a`, { m: { p: 1, q: 2 } });
    expect(() => db.update(`${C}/a`, { m: { p: DELETED } })).toThrow(/top level/);
    expect(() => db.update(`${C}/a`, { l: [DELETED] })).toThrow(FakeDbError);
    expect(db.writes).toEqual([]);
    await db.update(`${C}/a`, { 'm.p': DELETED });
    expect(db.server.get(`${C}/a`)).toEqual({ m: { q: 2 } });
    // A merge takes it nested.
    await db.set(`${C}/a`, { m: { q: DELETED } }, { merge: true });
    expect(db.server.get(`${C}/a`)).toEqual({ m: {} });
  });

  it('update rejects not-found when the doc is not there; dotted keys are field paths', async () => {
    const db = new FakeDb();
    await expect(db.update(`${C}/a`, { x: 1 })).rejects.toMatchObject({ code: 'not-found' });
    db.put(`${C}/a`, { m: { p: 1, q: 2 }, x: 1 });
    await db.update(`${C}/a`, { 'm.q': 3, x: DELETED });
    expect(db.server.get(`${C}/a`)).toEqual({ m: { p: 1, q: 3 } });
    await db.update(`${C}/a`, { m: { r: 1 } });
    expect(db.server.get(`${C}/a`)).toEqual({ m: { r: 1 } });
  });

  it('commit writes all or none, and logs each write under its batch', async () => {
    const db = new FakeDb();
    db.put(`${C}/gone`, { x: 1 });
    await db.commit([
      { path: `${C}/a`, data: { x: 1 } },
      { path: `${C}/gone`, delete: true },
    ]);
    expect([...db.server.keys()]).toEqual([`${C}/a`]);
    db.refuse(`${C}/b`);
    await expect(
      db.commit([
        { path: `${C}/c`, data: { x: 1 } },
        { path: `${C}/b`, data: { x: 1 } },
      ]),
    ).rejects.toMatchObject({ code: 'permission-denied' });
    expect([...db.server.keys()]).toEqual([`${C}/a`]);
    expect(db.writes.map((w) => [w.op, w.path, w.batch])).toEqual([
      ['set', `${C}/a`, 0],
      ['delete', `${C}/gone`, 0],
      ['set', `${C}/c`, 1],
      ['set', `${C}/b`, 1],
    ]);
  });

  it('setIf writes only when the predicate holds, and needs the server', async () => {
    const db = new FakeDb();
    const absent = (d: unknown) => d === undefined;
    expect(await db.setIf(`${C}/a`, absent, { x: 1 })).toBe(true);
    expect(await db.setIf(`${C}/a`, absent, { x: 2 })).toBe(false);
    expect(db.server.get(`${C}/a`)).toEqual({ x: 1 });
    db.offline();
    await expect(db.setIf(`${C}/b`, absent, { x: 1 })).rejects.toMatchObject({
      code: 'unavailable',
    });
  });

  it('refuses notes and shares, as the adapter does, and logs no refused write', async () => {
    const db = new FakeDb();
    await expect(db.set('users/u1/notes/n1', { body: 'x' })).rejects.toThrow(/NotesService/);
    await expect(db.update('shares/s1', { x: 1 })).rejects.toThrow(/NotesService/);
    await expect(db.delete('users/u1/notes/n1/history/v1')).rejects.toThrow(/NotesService/);
    await expect(
      db.commit([
        { path: `${C}/a`, data: { x: 1 } },
        { path: 'shares/s1', delete: true },
      ]),
    ).rejects.toThrow(/NotesService/);
    await expect(db.setIf('users/u1/notes/n1', () => true, {})).rejects.toThrow(/NotesService/);
    expect(db.server.size).toBe(0);
    expect(db.writes).toEqual([]);
    // The next commit is still the first logged.
    await db.commit([{ path: `${C}/a`, data: { x: 1 } }]);
    expect(db.writes).toEqual([
      { op: 'set', path: `${C}/a`, data: { x: 1 }, merge: false, batch: 0 },
    ]);
  });

  it('reads a path as Firestore does: outer slashes dropped, // refused (review of #351)', async () => {
    const db = new FakeDb();
    await expect(db.set('/users/u1/notes/n1', { x: 1 })).rejects.toThrow(/NotesService/);
    await expect(db.set('users/u1/notes/n1/', { x: 1 })).rejects.toThrow(/NotesService/);
    await expect(db.set('/shares/s1', { x: 1 })).rejects.toThrow(/NotesService/);
    expect(() => db.set('users/u1//notes/n1', { x: 1 })).toThrow(/\/\//);
    await db.set(`/${C}/a/`, { x: 1 });
    expect(db.server.get(`${C}/a`)).toEqual({ x: 1 });
    expect(db.writes[0].path).toBe(`${C}/a`);
    expect(await db.getDoc(`${C}/a/`)).toEqual({ x: 1 });
  });

  it('every method is a spy that a spec can override', async () => {
    const db = new FakeDb();
    db.set.mockReturnValueOnce(new Promise(() => undefined));
    void db.set(`${C}/a`, { x: 1 });
    expect(db.set).toHaveBeenCalledWith(`${C}/a`, { x: 1 });
    expect(db.server.size).toBe(0);
    expect(db.timestamp(5)).toEqual(fakeStamp(5));
    expect((db.timestamp(5) as FakeStamp).toMillis()).toBe(5);
  });
});

describe('FakeDb listeners', () => {
  it('hear their first snapshot at once, then each change, until stopped', async () => {
    const db = new FakeDb();
    db.put(`${C}/a`, { n: 1 });
    const l = listen(db, C, { orderBy: ['n'] });
    expect(l.ids()).toEqual(['a']);
    expect(l.last().meta).toMatchObject({ fromCache: false, pending: false, changes: 1 });
    await db.set(`${C}/b`, { n: 2 });
    expect(l.ids()).toEqual(['a', 'b']);
    // Not in the query: nothing to hear.
    const count = l.heard.length;
    await db.set('users/u1/other/x', { n: 0 });
    expect(l.heard.length).toBe(count);
    l.stop();
    db.put(`${C}/c`, { n: 3 });
    expect(l.heard.length).toBe(count);
    expect(db.listeners(C)).toMatchObject([{ query: { orderBy: ['n'] }, stopped: true }]);
  });

  it('a doc listener hears the doc, and its absence', () => {
    const db = new FakeDb();
    const heard = listenOne(db, `${C}/a`);
    db.put(`${C}/a`, { n: 1 });
    db.put(`${C}/a`, undefined);
    expect(heard.map((h) => h.data)).toEqual([undefined, { n: 1 }, undefined]);
  });

  it('offline, a write is seen pending at once and acknowledged on online()', async () => {
    const db = new FakeDb({ online: false });
    const l = listen(db, C, {}, { metadata: true });
    let done = false;
    void db.set(`${C}/a`, { n: 1 }).then(() => (done = true));
    expect(l.ids()).toEqual(['a']);
    expect(l.last().meta.pending).toBe(true);
    expect(db.server.size).toBe(0);
    await Promise.resolve();
    expect(done).toBe(false);
    db.online();
    await Promise.resolve();
    expect(done).toBe(true);
    // The acknowledgement is a snapshot of its own, with no changes.
    expect(l.last().meta).toMatchObject({ pending: false, changes: 0 });
  });

  it('without metadata, an acknowledgement that changes nothing is not heard', () => {
    const db = new FakeDb({ online: false });
    const l = listen(db, C);
    void db.set(`${C}/a`, { n: 1 });
    const count = l.heard.length;
    db.online();
    expect(l.heard.length).toBe(count);
  });

  it('a server time reads null pending without estimate, now with it, and the ack time after', () => {
    let now = 100;
    const db = new FakeDb({ online: false, now: () => now });
    const plain = listen(db, C);
    const estimated = listen(db, C, {}, { estimate: true });
    const t = db.serverTime();
    expect(isServerTime(t)).toBe(true);
    expect(db.serverTime()).not.toBe(t);
    void db.set(`${C}/a`, { at: t });
    expect(plain.last().docs[0].data['at']).toBeNull();
    expect((estimated.last().docs[0].data['at'] as { toMillis(): number }).toMillis()).toBe(100);
    now = 200;
    db.online();
    expect((plain.last().docs[0].data['at'] as { toMillis(): number }).toMillis()).toBe(200);
  });

  it('a refused write lands, then rolls back and rejects', async () => {
    const db = new FakeDb({ online: false });
    db.refuse(/\/a$/);
    const l = listen(db, C);
    const write = db.set(`${C}/a`, { n: 1 });
    expect(l.ids()).toEqual(['a']);
    db.online();
    await expect(write).rejects.toMatchObject({ code: 'permission-denied' });
    expect(l.ids()).toEqual([]);
    expect(db.server.size).toBe(0);
  });

  it('cacheFirst answers from the cache, then from the server on serve()', () => {
    const db = new FakeDb({ cacheFirst: true });
    const l = listen(db, C);
    expect(l.last().meta.fromCache).toBe(true);
    db.serve();
    expect(l.last().meta.fromCache).toBe(false);
    expect(l.heard.length).toBe(2);
  });

  it('held answers nothing until serve() or an emit', () => {
    const db = new FakeDb({ held: true });
    const l = listen(db, C);
    db.put(`${C}/a`, { n: 1 });
    expect(l.heard).toEqual([]);
    db.serve();
    expect(l.ids()).toEqual(['a']);
  });

  it('serve(path) answers only the listeners on that path', () => {
    const db = new FakeDb({ held: true });
    const l = listen(db, C);
    const one = listenOne(db, `${C}/a`);
    db.put(`${C}/a`, { n: 1 });
    db.serve(`/${C}/a`);
    expect(one.map((h) => h.data)).toEqual([{ n: 1 }]);
    expect(l.heard).toEqual([]);
    // Answered, it hears what changes as ever.
    db.put(`${C}/a`, { n: 2 });
    expect(one.map((h) => h.data)).toEqual([{ n: 1 }, { n: 2 }]);
    db.serve(C);
    expect(l.ids()).toEqual(['a']);
  });

  it('serve(path, { query }) answers only the listeners with that query there (#349, sixth change)', () => {
    const db = new FakeDb({ held: true });
    const byN = listen(db, C, { orderBy: ['n'] });
    const all = listen(db, C);
    db.put(`${C}/a`, { n: 1 });
    db.put(`${C}/z`, {});
    db.serve(C, { query: { orderBy: ['n'] } });
    expect(byN.ids()).toEqual(['a']);
    expect(byN.last().meta.fromCache).toBe(false);
    expect(all.heard).toEqual([]);
    // Answered, it hears what changes; the other still hears nothing.
    db.put(`${C}/b`, { n: 0 });
    expect(byN.ids()).toEqual(['b', 'a']);
    expect(all.heard).toEqual([]);
    db.serve(C);
    expect(all.ids()).toEqual(['a', 'b', 'z']);
    expect(byN.heard.length).toBe(2);
  });

  it('emit hands a canned snapshot to the listeners on a path, and the query when given', () => {
    const db = new FakeDb();
    const byN = listen(db, C, { orderBy: ['n'] });
    const all = listen(db, C);
    const one = listenOne(db, `${C}/a`);
    // In the order given, though the query would drop or sort them.
    const docs = [
      { id: 'z', data: {} },
      { id: 'a', data: { n: 1 } },
    ];
    db.emit(C, docs, { query: { orderBy: ['n'] }, fromCache: true });
    expect(byN.ids()).toEqual(['z', 'a']);
    expect(byN.last().meta).toMatchObject({ fromCache: true, pending: false, changes: 2 });
    expect(all.ids()).toEqual([]);
    db.emit(C, []);
    expect(all.heard.length).toBe(2);
    db.emit(`${C}/a`, { n: 5 });
    expect(one.map((h) => h.data)).toEqual([undefined, { n: 5 }]);
    // A write elsewhere leaves the canned one; one the query holds answers from the store.
    db.emit(C, docs, { query: { orderBy: ['n'] } });
    db.put('users/u1/other/x', { n: 0 });
    expect(byN.ids()).toEqual(['z', 'a']);
    db.put(`${C}/b`, { n: 2 });
    expect(byN.ids()).toEqual(['b']);
  });

  it('emit, as the SDK, raises a change of only fromCache or pending to a metadata listener (review of #384)', () => {
    const db = new FakeDb({ held: true });
    const plain = listenOne(db, `${C}/a`);
    const meta = listenOne(db, `${C}/a`, { metadata: true });
    // The cache's answer, then the server confirming the same data.
    db.emit(`${C}/a`, { n: 1 }, { fromCache: true });
    db.emit(`${C}/a`, { n: 1 });
    db.emit(`${C}/a`, { n: 1 }, { pending: true });
    expect(plain.map((h) => h.meta.fromCache)).toEqual([true]);
    expect(meta.map((h) => [h.meta.fromCache, h.meta.pending])).toEqual([
      [true, false],
      [false, false],
      [false, true],
    ]);
    // New data is heard by both.
    db.emit(`${C}/a`, { n: 2 });
    expect(plain.map((h) => h.data)).toEqual([{ n: 1 }, { n: 2 }]);
    expect(meta).toHaveLength(4);
  });

  it('fail errors the live listeners on a path, which then hear nothing more', () => {
    const db = new FakeDb();
    const l = listen(db, C);
    const err = new FakeDbError('permission-denied');
    db.fail(C, err);
    expect(l.errors).toEqual([err]);
    db.put(`${C}/a`, { n: 1 });
    expect(l.ids()).toEqual([]);
    expect(db.listeners(C)).toMatchObject([{ failed: true, stopped: false }]);
  });

  it('fail errors every listener started on the path afterwards too, until unfail', () => {
    const db = new FakeDb();
    const err = new FakeDbError('permission-denied');
    db.fail(`${C}/a`, err);
    const heard = listenOne(db, `${C}/a`);
    const errors: unknown[] = [];
    db.listenDoc(
      `/${C}/a`,
      {},
      () => undefined,
      (e) => errors.push(e),
    );
    expect(heard).toEqual([]);
    expect(errors).toEqual([err]);
    // Another path is answered as ever.
    expect(listen(db, C).heard.length).toBe(1);
    db.unfail(`${C}/a`);
    expect(listenOne(db, `${C}/a`)).toEqual([
      { data: undefined, meta: { fromCache: false, pending: false } },
    ]);
  });

  it('synced resolves once the writes so far are acknowledged', async () => {
    const db = new FakeDb({ online: false });
    await db.synced();
    void db.set(`${C}/a`, { n: 1 });
    let synced = false;
    void db.synced().then(() => (synced = true));
    await Promise.resolve();
    expect(synced).toBe(false);
    db.online();
    await new Promise((r) => setTimeout(r));
    expect(synced).toBe(true);
  });

  it('a range filter passes over a map or an array, as Firestore does (review of #352)', () => {
    const db = new FakeDb();
    db.put('users/u1/feeds/a', { at: 5 });
    db.put('users/u1/feeds/b', { at: { nested: 1 } });
    db.put('users/u1/feeds/c', { at: [1, 2] });
    const heard: string[][] = [];
    db.listenDocs(
      'users/u1/feeds',
      { where: [['at', '<=', 9]] },
      {},
      (docs) => heard.push(docs.map((d) => d.id)),
      () => undefined,
    );
    expect(heard[heard.length - 1]).toEqual(['a']);
  });

  it('a range filter on an operand it cannot order still throws (review of #353)', async () => {
    const db = new FakeDb();
    db.put('users/u1/feeds/a', { at: 5 });
    db.put('users/u1/feeds/b', { at: { nested: 1 } });
    await expect(
      db.getDocs('users/u1/feeds', { where: [['at', '<=', { nested: 9 }]] }),
    ).rejects.toMatchObject({ code: 'unimplemented' });
    // A spec's stand-in time, a plain object with toMillis, is no map:
    // it is compared, not passed over.
    db.put('users/u1/feeds/c', { at: { seconds: 0, nanoseconds: 3e6, toMillis: () => 3 } });
    const docs = await db.getDocs('users/u1/feeds', { where: [['at', '<=', fakeStamp(4)]] });
    expect(docs.map((d) => d.id)).toEqual(['c']);
  });

  it('setIf refuses a note path however it is spelled, as the other writes do', async () => {
    const db = new FakeDb();
    await expect(db.setIf('/users/u1/notes/n1/', () => true, { x: 1 })).rejects.toThrow(
      /NotesService/,
    );
    expect(db.writes).toEqual([]);
  });
});
