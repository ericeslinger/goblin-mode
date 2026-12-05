// The census script's own logic (#349 pass 2, 2026-12-02), over the
// functions' in-memory Firestore, so it runs in the gate with no
// emulator and no credentials: the walk's counts, its pages, what
// --ids prints, and that nothing it is given can write.
import { readFileSync } from 'node:fs';
import { FieldPath } from 'firebase-admin/firestore';
import { describe, expect, it, vi } from 'vitest';
import { textHash } from '../packages/schema/src/merge';
import * as classifier from '../packages/schema/src/plain-census';
import { SEALED_NOTE_LABEL } from '../packages/schema/src/plain-census';
import {
  aadFor,
  habitAnswerAadFor,
  newDataKey,
  recordAadFor,
  sealText,
} from '../packages/schema/src/sealed';
import { itemHash, noteTextHash } from '../packages/schema/src/text-hash';
import { type Store, fakeDb } from '../packages/functions/src/testing/fake-firestore';
import {
  PAGE,
  census,
  format,
  loadClassifier,
  main,
  parseArgs,
  exitStatus,
  recordTotals,
  totals,
  WRITES,
  readOnly,
} from './count-plain.mjs';

const key = newDataKey();
const has = () => key;
const byId = FieldPath.documentId();

// Words no path, field name or form contains, so a leak is plain to see.
const WORDS = [
  'Quokka body',
  'Wombat title',
  'Numbat name',
  'Possum reason',
  'Wallaby item',
  'Bilby outcome',
  'Cassowary answer',
  'Dingo version',
];
const [BODY, TITLE, NAME, REASON, ITEM, OUTCOME, ANSWER, VERSION] = WORDS;

const seal = (uid: string, note: string, field: 'body' | 'title' | 'synonyms', text: string) =>
  sealText(key, aadFor(uid, note, field), text);
const sealRecord = (uid: string, c: 'proposals' | 'runs', id: string, f: string, text: string) =>
  sealText(key, recordAadFor(uid, c, id, f as never), text);

/**
 * The fake with `listDocuments` on a collection, as the admin SDK has
 * it: every child id with a document or anything under it.
 */
function withListing(store: Store) {
  const db = fakeDb(store) as unknown as Record<string, (...a: unknown[]) => unknown>;
  const listing = (path: string) => async () => {
    const ids = new Set<string>();
    for (const p of store.keys()) {
      if (p.startsWith(`${path}/`)) ids.add(p.slice(path.length + 1).split('/')[0]);
    }
    return [...ids].sort().map((id) => db['doc'](`${path}/${id}`));
  };
  return {
    ...db,
    collection: (path: string) =>
      Object.assign(db['collection'](path) as object, { listDocuments: listing(path) }),
  };
}

const PLAIN_HASH = textHash(BODY);
const KEYED = (note: string) => noteTextHash(note, BODY, has)!;
const PLAIN_ITEM = itemHash('n2', ITEM, 'plain', has)!;
const KEYED_ITEM = itemHash('n1', ITEM, 'sealed', has)!;
const HASHES = [PLAIN_HASH, KEYED('n1'), PLAIN_ITEM, KEYED_ITEM];

/** A garden of two users: alice with some of everything plain, bob all sealed. */
function garden(): Store {
  const s: Store = new Map();
  const a = 'users/alice';
  // Notes: n1 sealed, n2 plain body and baseHash, n3 '' body.
  s.set(`${a}/notes/n1`, {
    body: seal('alice', 'n1', 'body', BODY),
    title: seal('alice', 'n1', 'title', TITLE),
    synonyms: [seal('alice', 'n1', 'synonyms', NAME)],
    baseHash: KEYED('n1'),
  });
  s.set(`${a}/notes/n2`, {
    body: BODY,
    title: seal('alice', 'n2', 'title', TITLE),
    baseHash: PLAIN_HASH,
  });
  s.set(`${a}/notes/n3`, { body: '', title: seal('alice', 'n3', 'title', '') });
  s.set(`${a}/notes/n4`, { body: seal('alice', 'n4', 'body', BODY), title: 42 });
  // History: one sealed, one with a plain title; one under a note gone.
  s.set(`${a}/notes/n1/history/v1`, {
    body: seal('alice', 'n1', 'body', VERSION),
    title: seal('alice', 'n1', 'title', TITLE),
  });
  s.set(`${a}/notes/n2/history/v1`, { body: seal('alice', 'n2', 'body', VERSION), title: TITLE });
  s.set(`${a}/notes/gone/history/v1`, { body: VERSION, title: TITLE });
  // Replaced texts: one keyed and sealed, one under a plain id.
  s.set(`${a}/notes/n1/replaced/${KEYED('n1')}`, { body: seal('alice', 'n1', 'body', BODY) });
  s.set(`${a}/notes/n2/replaced/${PLAIN_HASH}`, { body: BODY });
  // Suggestions: one sealed, one naming a note in the clear.
  s.set(`${a}/proposals/p1`, {
    kind: 'merge',
    reason: sealRecord('alice', 'proposals', 'p1', 'reason', REASON),
    notes: [{ id: 'n1', title: SEALED_NOTE_LABEL }],
    key: 'merge:n1,n2',
    status: 'open',
  });
  s.set(`${a}/proposals/p2`, {
    kind: 'link',
    reason: sealRecord('alice', 'proposals', 'p2', 'reason', REASON),
    notes: [{ id: 'n1', title: TITLE }],
    key: 'link:n1>n2',
    status: 'open',
  });
  // Runs: one sealed under its keyed id, one done under a plain id,
  // one with a plain outcome, one with no text at all.
  const keyedRun = `item-n1-${KEYED_ITEM}`;
  const plainRun = `item-n2-${PLAIN_ITEM}`;
  s.set(`${a}/runs/${keyedRun}`, {
    kind: 'item',
    itemText: sealRecord('alice', 'runs', keyedRun, 'itemText', ITEM),
    itemKey: sealRecord('alice', 'runs', keyedRun, 'itemKey', ITEM),
    status: 'working',
  });
  s.set(`${a}/runs/${plainRun}`, {
    kind: 'item',
    itemText: sealRecord('alice', 'runs', plainRun, 'itemText', ITEM),
    status: 'done',
  });
  s.set(`${a}/runs/r3`, { kind: 'queued-note', outcome: OUTCOME, status: 'done' });
  s.set(`${a}/runs/r4`, { kind: 'queued-note', status: 'requested' });
  // Activity: one sealed, one with a plain before.body.
  s.set(`${a}/activity/e1`, {
    notes: [{ id: 'n1', title: SEALED_NOTE_LABEL, before: { body: KEYED('n1') } }],
    reminders: [],
  });
  s.set(`${a}/activity/e2`, {
    notes: [{ id: 'n2', title: SEALED_NOTE_LABEL, before: { body: PLAIN_HASH } }],
    reminders: [],
  });
  // Habit logs: one sealed answer, one plain.
  s.set(`${a}/habitLogs/h1_2026-11`, {
    days: {
      '01': { answer: sealText(key, habitAnswerAadFor('alice', 'h1_2026-11', '01'), ANSWER) },
    },
  });
  s.set(`${a}/habitLogs/h2_2026-11`, { days: { '02': { answer: ANSWER } } });
  // Plain on purpose, never read: shares, reminders, attachments.
  s.set(`shares/s1`, { owner: 'alice', title: TITLE, body: BODY });
  s.set(`${a}/reminders/r1`, { text: TITLE });
  s.set(`${a}/attachments/a1`, { text: BODY });
  // Bob: all sealed. users/bob itself has no document.
  s.set(`users/bob/notes/b1`, {
    body: seal('bob', 'b1', 'body', BODY),
    title: seal('bob', 'b1', 'title', TITLE),
  });
  return s;
}

const run = (store: Store, opts: { uid?: string; size?: number } = {}) =>
  census(readOnly(withListing(store)), classifier, { byId, ...opts });

const lines = (report: unknown, ids = false) =>
  format(report, { where: 'project test, every user', at: 'now', ids }).join('\n');

describe('census', () => {
  it('counts a seeded mix by kind', async () => {
    const store = garden();
    const before = JSON.stringify([...store]);
    const report = await run(store);
    expect(report.users).toBe(2);
    const k = report.kinds;
    expect(k.note).toMatchObject({ read: 5, sealed: 2, plain: 2, odd: 1, none: 0 });
    expect(k.note.fields).toEqual({
      body: { plain: 2, empty: 1, other: 0 },
      baseHash: { plain: 1, empty: 0, other: 0 },
      title: { plain: 0, empty: 0, other: 1 },
    });
    expect(k.version).toMatchObject({ read: 3, sealed: 1, plain: 2 });
    expect(k.replaced).toMatchObject({ read: 2, sealed: 1, plain: 1 });
    expect(k.replaced.fields).toEqual({
      body: { plain: 1, empty: 0, other: 0 },
      id: { plain: 1, empty: 0, other: 0 },
    });
    expect(k.proposal).toMatchObject({ read: 2, sealed: 1, plain: 1 });
    expect(k.run).toMatchObject({ read: 4, sealed: 1, plain: 2, none: 1 });
    expect(k.run.statuses).toEqual({ done: 1 });
    expect(k.activity).toMatchObject({ read: 2, sealed: 1, plain: 1 });
    expect(k.habitLog).toMatchObject({ read: 2, sealed: 1, plain: 1 });
    expect(report.orphans).toBe(1);
    expect(report.read).toBe(20);
    expect(totals(report)).toMatchObject({ plain: 10, plainKinds: 7, odd: 1, oddKinds: 1 });
    expect(exitStatus(report)).toBe(1);
    // Read, not written.
    expect(JSON.stringify([...store])).toBe(before);
  });

  it('reads one user with uid', async () => {
    const report = await run(garden(), { uid: 'bob' });
    expect(report.users).toBe(1);
    expect(report.kinds.note).toMatchObject({ read: 1, sealed: 1, plain: 0 });
    expect(totals(report)).toMatchObject({ plain: 0, odd: 0 });
    expect(exitStatus(report)).toBe(0);
    const out = lines(report);
    expect(out).toContain('\nRead 1 document for 1 user.\n');
    expect(out).toContain('the census holds no key and opened nothing');
    expect(out).toMatch(/\nNothing stored plain\.$/);
  });

  it('visits every document across pages', async () => {
    const store: Store = new Map();
    const sealedNote = (i: number) => ({ body: seal('u', `n${i}`, 'body', BODY) });
    for (let i = 0; i < 7; i++) store.set(`users/u/notes/n${i}`, sealedNote(i));
    for (let i = 0; i < PAGE * 2 + 1; i++) {
      store.set(`users/u/activity/e${String(i).padStart(4, '0')}`, {
        notes: [{ id: 'n0', title: SEALED_NOTE_LABEL }],
      });
    }
    const db = withListing(store);
    const collection = vi.spyOn(db, 'collection');
    const small = await census(readOnly(db), classifier, { byId, size: 3 });
    expect(small.kinds.note.read).toBe(7);
    expect(small.kinds.activity.read).toBe(PAGE * 2 + 1);
    // 7 notes at 3 a page is 3 pages.
    expect(collection.mock.calls.filter(([p]) => p === 'users/u/notes').length).toBe(1 + 3);
    const full = await run(store);
    expect(full.kinds.activity.read).toBe(PAGE * 2 + 1);
    expect(full.kinds.note.read).toBe(7);
  });
});

describe('the report', () => {
  it('prints counts, fields and paths, never text or a hash', async () => {
    const report = await run(garden());
    const plain = lines(report);
    const ids = lines(report, true);
    expect(plain).toContain("notes, plain: body 2 (1 of them ''), baseHash 1");
    expect(plain).toContain('runs under a plain item id, by status: done 1, failed 0');
    expect(plain).toContain('notes, not understood (a value of the wrong type): title 1');
    expect(plain).toContain('Notes no longer stored whose History or replaced texts remain: 1');
    expect(plain).toContain('\nRead 20 documents for 2 users.\n');
    expect(plain).toContain('\nStored plain: 10 documents in 7 kinds.\n');
    expect(plain).toMatch(/\nNot understood: 1 document in 1 kinds .*\.$/);
    expect(plain).not.toContain('Nothing stored plain');
    expect(plain).not.toContain('for your eyes');
    expect(ids).toContain('a concept id spells its name: for your eyes, or this chat, only.');
    expect(plain).not.toContain('users/alice/');
    expect(ids).toContain('  users/alice/notes/n2  plain: body,baseHash');
    expect(ids).toContain('  users/alice/notes/n3  plain: body');
    expect(ids).toContain('  users/alice/notes/n4  not understood: title');
    expect(ids).toContain('  users/alice/notes/n2/replaced/(hash)  plain: body,id');
    expect(ids).toContain('  users/alice/runs/item-n2-(hash)  plain: id');
    expect(ids).toContain('  users/alice/notes/gone/history/v1  plain: body,title');
    expect(ids).toContain('  users/alice/habitLogs/h2_2026-11  plain: days.answer');
    for (const out of [plain, ids]) {
      for (const t of [...WORDS, ...HASHES]) expect(out).not.toContain(t);
      expect(out).not.toContain('');
    }
  });
});

describe('readOnly', () => {
  it('refuses every write, on the database and on what it leads to', async () => {
    const store = garden();
    const before = JSON.stringify([...store]);
    const db = readOnly(withListing(store));
    expect(() => db.batch()).toThrow(/reads only: batch/);
    expect(() => db.runTransaction(async () => {})).toThrow(/reads only/);
    expect(() => db.bulkWriter()).toThrow(/reads only/);
    expect(() => db.recursiveDelete(db.doc('users/alice'))).toThrow(/reads only/);
    const ref = db.collection('users/alice/notes').doc('n1');
    expect(() => ref.set({ body: 'x' })).toThrow(/reads only: set/);
    expect(() => ref.update({ body: 'x' })).toThrow(/reads only: update/);
    expect(() => ref.delete()).toThrow(/reads only: delete/);
    expect(() => ref.create({ body: 'x' })).toThrow(/reads only: create/);
    expect(() => db.collection('users/alice/notes').add({})).toThrow(/reads only: add/);
    expect(() => db.doc('users/alice/notes/n1').set({})).toThrow(/reads only/);
    // A reference reached through a query, a listing or a snapshot is guarded too.
    const page = await db.collection('users/alice/notes').orderBy(byId).limit(1).get();
    expect(() => page.docs[0].ref.delete()).toThrow(/reads only: delete/);
    const [listed] = await db.collection('users').listDocuments();
    expect(() => listed.collection('notes').doc('n1').update({})).toThrow(/reads only/);
    const snap = await ref.get();
    expect(() => snap.ref.set({})).toThrow(/reads only/);
    expect(() => {
      db.collection = () => undefined;
    }).toThrow(/reads only/);
    // Every name in WRITES throws, on the database and on a reference.
    for (const name of WRITES) {
      expect(() => db[name], name).toThrow(/reads only/);
      expect(() => ref[name], name).toThrow(/reads only/);
    }
    for (const name of ['settings', 'terminate', 'pipeline']) expect(WRITES.has(name)).toBe(true);
    // Reading still works, and the data comes back as stored.
    expect(snap.data().baseHash).toBe(KEYED('n1'));
    expect(JSON.stringify([...store])).toBe(before);
  });

  it('is what the script reads through, and the script names no write', () => {
    const source = readFileSync(new URL('./count-plain.mjs', import.meta.url), 'utf8');
    // The one handle main gets is wrapped where census is handed it.
    expect(source).toMatch(/await census\(readOnly\(db\), /);
    expect(source.match(/getFirestore\(/g)).toHaveLength(1);
    expect(source.match(/await census\(/g)).toHaveLength(1);
    // Calls of a write anywhere in the script (the guard's list names
    // them as strings, never as calls).
    const writes =
      /\.(set|update|delete|create|add|batch|bulkWriter|runTransaction|recursiveDelete|settings|terminate|pipeline|execute|commit|flush|close)\(/g;
    expect(source.match(writes)).toBeNull();
    expect(source).not.toMatch(/collectionGroup\(/);
  });
});

describe('the command line', () => {
  it('takes --project, --uid, --ids and --emulator', () => {
    expect(parseArgs(['--project', 'p'])).toMatchObject({ project: 'p', ids: false });
    expect(parseArgs(['--project=p', '--uid', 'u', '--ids', '--emulator'])).toEqual({
      help: false,
      project: 'p',
      uid: 'u',
      ids: true,
      emulator: true,
    });
  });

  it('prints its usage for --help, with no credentials, and exits 0', async () => {
    const out: string[] = [];
    expect(await main(['--help'], { out: (l: string) => out.push(l), err: () => {} })).toBe(0);
    expect(out.join('\n')).toContain('--project <id>');
  });

  it('refuses to run without a project, or with an unknown argument: exit 2', async () => {
    const err: string[] = [];
    const quiet = { out: () => {}, err: (l: string) => err.push(l) };
    expect(await main([], quiet)).toBe(2);
    expect(err[0]).toContain('--project <id> is required');
    expect(await main(['--project'], quiet)).toBe(2);
    expect(await main(['--project', 'p', '--write'], quiet)).toBe(2);
  });

  /** main over `store`, as the script runs it, with what it printed. */
  async function runMain(store: Store, argv: string[], env: Record<string, string> = {}) {
    const out: string[] = [];
    const err: string[] = [];
    const connect = vi.fn(async () => ({ db: withListing(store), byId }));
    const status = await main(argv, {
      out: (l: string) => out.push(l),
      err: (l: string) => err.push(l),
      env,
      connect,
      classifier,
    });
    return { status, out: out.join('\n'), err: err.join('\n'), connect };
  }

  it('reads nothing from an empty project: says so and exits 2, never "Nothing stored plain"', async () => {
    const r = await runMain(new Map(), ['--project', 'wrong-project']);
    expect(r.status).toBe(2);
    expect(r.err).toContain(
      'Read nothing: no user found (project wrong-project, no emulator, every user).',
    );
    expect(r.out + r.err).not.toContain('Nothing stored plain');
  });

  it('reads nothing for a uid with no documents: exit 2, naming the uid', async () => {
    const r = await runMain(garden(), ['--project', 'p', '--uid', 'mistyped']);
    expect(r.status).toBe(2);
    expect(r.err).toContain(
      'Read nothing: no document found (project p, no emulator, user mistyped).',
    );
    expect(r.out + r.err).not.toContain('Nothing stored plain');
  });

  it('refuses FIRESTORE_EMULATOR_HOST without --emulator, before connecting', async () => {
    const r = await runMain(garden(), ['--project', 'p'], {
      FIRESTORE_EMULATOR_HOST: '127.0.0.1:1',
    });
    expect(r.status).toBe(2);
    expect(r.err).toContain('FIRESTORE_EMULATOR_HOST is set (127.0.0.1:1)');
    expect(r.err).toContain('instead of project p');
    expect(r.connect).not.toHaveBeenCalled();
  });

  it('reads the emulator with --emulator, and says so', async () => {
    const env: Record<string, string> = {};
    const r = await runMain(garden(), ['--project', 'demo-x', '--uid', 'bob', '--emulator'], env);
    expect(r.status).toBe(0);
    expect(env['FIRESTORE_EMULATOR_HOST']).toBe('127.0.0.1:8080');
    expect(r.out).toContain('project demo-x, emulator 127.0.0.1:8080, user bob');
    expect(r.out).toMatch(/Nothing stored plain\.$/);
  });

  it('exits 1 on a garden holding plain or not understood values', async () => {
    expect((await runMain(garden(), ['--project', 'p'])).status).toBe(1);
    const odd: Store = new Map([
      ['users/u/notes/n1', { body: seal('u', 'n1', 'body', BODY), synonyms: [3] }],
    ]);
    const r = await runMain(odd, ['--project', 'p']);
    expect(r.status).toBe(1);
    expect(r.out).toContain('Not understood: 1 document in 1 kinds');
    expect(r.out).not.toContain('Nothing stored plain');
    // A document holding both is in the plain column, and named in both closing lines.
    const both: Store = new Map([['users/u/notes/n1', { body: BODY, synonyms: [3] }]]);
    const b = await runMain(both, ['--project', 'p']);
    expect(b.status).toBe(1);
    expect(b.out).toContain('Stored plain: 1 documents in 1 kinds.');
    expect(b.out).toContain('Not understood: 1 document in 1 kinds');
  });

  it('counts a user with no documents beside one with some', async () => {
    const store = garden();
    store.set('users/carol/devices/d1', { token: 't' });
    const r = await runMain(store, ['--project', 'p']);
    expect(r.out).toContain('Users with no document read: 1.');
  });

  it('loads the schema classifier as the script does, bundled', async () => {
    const loaded = await loadClassifier();
    expect(loaded.censusOf('note', 'n', { body: 'x' }).plain).toEqual(['body']);
    expect(loaded.SEALED_NOTE_LABEL).toBe(SEALED_NOTE_LABEL);
  });
});

// The registered records (2026-12-05, #392): every registered collection
// read, each record counted by its stored version, an old or unknown one
// exiting 1, and never a value but `v`.
describe('records by version', () => {
  it('counts habits and habit logs by version, and says when every one is current', async () => {
    const store = garden();
    store.set('users/alice/habits/h1', { name: NAME, schedule: 'daily' });
    const report = await run(store);
    expect(report.records.habit).toMatchObject({ read: 1, versions: { 0: 1 }, old: 0 });
    expect(report.records.habitLog).toMatchObject({ read: 2, versions: { 0: 2 } });
    // The habit, holding no sealed text, is not a kind of the plain census.
    expect(report.read).toBe(20);
    expect(recordTotals(report)).toMatchObject({ read: 3, old: 0, newer: 0, other: 0 });
    const out = lines(report);
    expect(out).toContain('\nrecords by version:\n  habits: v0 1 (current)\n');
    expect(out).toContain('  habit logs: v0 2 (current)\n');
    expect(out).toContain('Every record is at its current version.');
    expect(out).not.toContain(NAME);
  });

  it('exits 1 on a record at a version this census does not know, and names it with --ids', async () => {
    const store: Store = new Map([
      ['users/u/notes/n1', { body: seal('u', 'n1', 'body', BODY) }],
      ['users/u/habits/h1', { v: 3, name: NAME }],
      ['users/u/habits/h2', { v: 'two', name: NAME }],
    ]);
    const report = await run(store);
    expect(report.records.habit).toMatchObject({ read: 2, newer: 1, other: 1 });
    expect(exitStatus(report)).toBe(1);
    const out = lines(report, true);
    expect(out).toContain('  habits: v3 1 (newer than this census), other 1 (not a version)');
    expect(out).toContain('    users/u/habits/h1  version 3');
    expect(out).toContain('Not understood: 2 documents at a version this census does not know');
    expect(out).not.toContain(NAME);
  });
});

describe('the label', () => {
  it('is the words the functions and the app name a sealed note by', () => {
    const constant = (path: string) =>
      /export const SEALED_TITLE = '([^']*)';/.exec(
        readFileSync(new URL(path, import.meta.url), 'utf8'),
      )?.[1];
    expect(constant('../packages/functions/src/mcp/note-text.ts')).toBe(SEALED_NOTE_LABEL);
    expect(constant('../packages/frontend/src/app/notes/note-record.ts')).toBe(SEALED_NOTE_LABEL);
  });
});
