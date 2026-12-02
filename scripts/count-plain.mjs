// npm run count:plain -- --project <id>: a census of what is stored
// plain in a garden (#349 pass 2, 2026-12-02; DESIGN.md, Note
// encryption, Cleanup pass 2). Read only, a report and never a gate. It
// reads every note (archived and in Trash too), its History versions
// and replaced texts, the suggestions, runs, activity entries and habit
// logs under users/{uid}, and asks the schema's classifier
// (packages/schema/src/plain-census.ts, bundled here with esbuild,
// since Node's type stripping cannot load the schema's sources) how
// each field that holds note text, or a hash or label of it, is stored.
// It prints counts, and with --ids document paths and field names:
// never a value, never text, never a hash.
//
// It writes nothing. It only ever lists documents (`listDocuments`)
// and gets pages of a collection ordered by document id; every handle
// it is given goes through `readOnly`, which throws on set, update,
// delete, create, add, batch, bulkWriter, runTransaction and
// recursiveDelete, so a write cannot reach Firestore whatever the code
// below says (count-plain.spec.ts). No query needs an index: each
// reads one collection in document id order, which Firestore serves
// without one; History and replaced texts are read note by note, never
// by a collection group.
//
// The project comes from --project and nothing else (CLAUDE.md, No
// deployment in the code). Credentials are application default ones
// (`gcloud auth application-default login`); --emulator, or
// FIRESTORE_EMULATOR_HOST, reads the emulator instead. Exit 0 when
// nothing is stored plain, 1 when something is, 2 on an error. README,
// Checks, says how to run it and read it.
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const USAGE = `Usage: node scripts/count-plain.mjs --project <id> [--uid <uid>] [--ids] [--emulator]

Counts what is stored plain in a garden's Firestore, read only.

  --project <id>  the Firebase project to read (required)
  --uid <uid>     only this user (default: every user under users/)
  --ids           also print the path and field names of each document
                  holding something plain (never its text or a hash)
  --emulator      read the Firestore emulator (FIRESTORE_EMULATOR_HOST,
                  or 127.0.0.1:8080, firebase.json's port)
  --help          this

Exit status: 0 nothing stored plain, 1 something is, 2 an error.`;

/** A page of documents, as each collection is read. */
export const PAGE = 300;

/** The Firestore emulator's port in firebase.json, when FIRESTORE_EMULATOR_HOST is not set. */
const EMULATOR_HOST = '127.0.0.1:8080';

const CLASSIFIER = resolve(import.meta.dirname, '../packages/schema/src/plain-census.ts');

export class UsageError extends Error {}

/** The command line, or a UsageError saying what is wrong with it. */
export function parseArgs(argv) {
  const out = { help: false, project: undefined, uid: undefined, ids: false, emulator: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const [name, inline] = arg.startsWith('--') ? arg.split(/=(.*)/s, 2) : [arg, undefined];
    const value = () => {
      const v = inline ?? argv[++i];
      if (!v || v.startsWith('--')) throw new UsageError(`${name} needs a value`);
      return v;
    };
    if (name === '--help' || name === '-h') out.help = true;
    else if (name === '--project') out.project = value();
    else if (name === '--uid') out.uid = value();
    else if (name === '--ids') out.ids = true;
    else if (name === '--emulator') out.emulator = true;
    else throw new UsageError(`unknown argument: ${arg}`);
  }
  if (!out.help && !out.project) throw new UsageError('--project <id> is required');
  return out;
}

/** The names a write goes by, on the database, a reference, a query or a snapshot's ref. */
export const WRITES = new Set([
  'set',
  'update',
  'delete',
  'create',
  'add',
  'batch',
  'bulkWriter',
  'runTransaction',
  'recursiveDelete',
]);

/**
 * `target` as this script may use it: every property read through it,
 * and everything a method of it returns (a promise's value, a list's
 * elements), is wrapped the same way, and reading a write's name
 * throws, so neither a method on the database nor one on any
 * reference, query or snapshot it leads to can write. Setting a
 * property throws too. A snapshot's `data()` comes back as it is:
 * stored data holds no methods, and its keys are the garden's.
 */
export function readOnly(target) {
  if (target === null || (typeof target !== 'object' && typeof target !== 'function')) {
    return target;
  }
  if (target instanceof Promise) return target.then(readOnly);
  // A copy, each element wrapped, so `map` or `find` hands out none raw.
  if (Array.isArray(target)) return target.map(readOnly);
  return new Proxy(target, {
    get(t, prop) {
      if (WRITES.has(prop)) throw new Error(`count-plain reads only: ${String(prop)} refused`);
      const v = Reflect.get(t, prop, t);
      if (typeof v !== 'function') return readOnly(v);
      if (prop === 'data') return (...args) => v.apply(t, args);
      return (...args) => readOnly(v.apply(t, args));
    },
    set() {
      throw new Error('count-plain reads only: nothing is changed');
    },
  });
}

/** Every document of collection `path`, a page at a time, in document id order. */
export async function* pages(db, path, byId, size = PAGE) {
  let after;
  for (;;) {
    let query = db.collection(path).orderBy(byId).limit(size);
    if (after !== undefined) query = query.startAfter(after);
    const page = await query.get();
    yield* page.docs;
    if (page.docs.length < size) return;
    after = page.docs[page.docs.length - 1].id;
  }
}

/** The kinds, in the order the report gives them, and how it names each. */
export const KINDS = [
  ['note', 'notes'],
  ['version', 'history versions'],
  ['replaced', 'replaced texts'],
  ['proposal', 'suggestions'],
  ['run', 'runs'],
  ['activity', 'activity entries'],
  ['habitLog', 'habit logs'],
];

/** The collections under users/{uid} read whole, by kind. */
const TOP = [
  ['proposal', 'proposals'],
  ['run', 'runs'],
  ['activity', 'activity'],
  ['habitLog', 'habitLogs'],
];

const RUN_STATUSES = ['done', 'failed', 'requested', 'working', 'other'];

function emptyTally() {
  return { read: 0, sealed: 0, plain: 0, none: 0, fields: {}, statuses: {}, docs: [] };
}

/**
 * The census of `db` (already `readOnly`): every user, or `uid` alone.
 * `classifier` is plain-census.ts; `byId` is `FieldPath.documentId()`.
 * Counts by kind; the documents holding anything plain or odd by path
 * and field names. Holds no value read.
 *
 * @param {any} db
 * @param {any} classifier
 * @param {{ uid?: string, byId: unknown, size?: number }} options
 */
export async function census(db, classifier, { uid, byId, size = PAGE }) {
  const { censusOf, shownId } = classifier;
  const kinds = Object.fromEntries(KINDS.map(([k]) => [k, emptyTally()]));
  const report = { users: 0, kinds, orphans: 0 };

  const count = (kind, path, id, data) => {
    const c = censusOf(kind, id, data);
    const t = kinds[kind];
    t.read++;
    if (c.plain.length) t.plain++;
    else if (c.sealed) t.sealed++;
    else t.none++;
    const odd = [];
    for (const [field, form] of Object.entries(c.fields)) {
      if (form !== 'plain' && form !== 'empty' && form !== 'other') continue;
      const f = (t.fields[field] ??= { plain: 0, empty: 0, other: 0 });
      f[form === 'other' ? 'other' : 'plain']++;
      if (form === 'empty') f.empty++;
      if (form === 'other') odd.push(field);
    }
    if (c.status) t.statuses[c.status] = (t.statuses[c.status] ?? 0) + 1;
    if (c.plain.length || odd.length) {
      t.docs.push({ path: `${path}/${shownId(kind, id)}`, plain: [...c.plain], odd });
    }
  };

  const users = uid
    ? [uid]
    : (await db.collection('users').listDocuments()).map((r) => r.id).sort();
  for (const u of users) {
    report.users++;
    const notesPath = `users/${u}/notes`;
    const noteIds = [];
    for await (const d of pages(db, notesPath, byId, size)) {
      noteIds.push(d.id);
      count('note', notesPath, d.id, d.data());
    }
    const seen = new Set(noteIds);
    // Every note id with a document or a subcollection: a note deleted
    // other than by the Trash sweep (which deletes recursively) can
    // leave History or replaced texts behind, and they are read too.
    const refs = await db.collection(notesPath).listDocuments();
    for (const id of refs.map((r) => r.id).sort()) {
      let kept = 0;
      for (const [kind, sub] of [
        ['version', 'history'],
        ['replaced', 'replaced'],
      ]) {
        const path = `${notesPath}/${id}/${sub}`;
        for await (const d of pages(db, path, byId, size)) {
          kept++;
          count(kind, path, d.id, d.data());
        }
      }
      if (kept && !seen.has(id)) report.orphans++;
    }
    for (const [kind, sub] of TOP) {
      const path = `users/${u}/${sub}`;
      for await (const d of pages(db, path, byId, size)) count(kind, path, d.id, d.data());
    }
  }
  return report;
}

/** How many documents hold anything plain, and in how many kinds. */
export function plainTotal(report) {
  const kinds = Object.values(report.kinds).filter((t) => t.plain > 0);
  return { docs: kinds.reduce((n, t) => n + t.plain, 0), kinds: kinds.length };
}

/** The report as lines: counts, then what is plain by field, then with `ids` the paths. */
export function format(report, { where, at, ids = false }) {
  const pad = (s, n) => String(s).padStart(n);
  const lines = [
    `count-plain: ${where}, read only, ${at}`,
    `users: ${report.users}`,
    '',
    `${'kind'.padEnd(18)}${pad('read', 8)}${pad('sealed', 8)}${pad('plain', 8)}${pad('no text', 9)}`,
  ];
  for (const [kind, name] of KINDS) {
    const t = report.kinds[kind];
    lines.push(
      `${name.padEnd(18)}${pad(t.read, 8)}${pad(t.sealed, 8)}${pad(t.plain, 8)}${pad(t.none, 9)}`,
    );
  }
  if (report.orphans) {
    lines.push(
      '',
      `Notes no longer stored whose History or replaced texts remain: ${report.orphans} (counted above).`,
    );
  }
  for (const [kind, name] of KINDS) {
    const t = report.kinds[kind];
    const fields = Object.entries(t.fields);
    const plain = fields.filter(([, f]) => f.plain > 0);
    const odd = fields.filter(([, f]) => f.other > 0);
    if (!plain.length && !odd.length) continue;
    lines.push('');
    if (plain.length) {
      const said = plain.map(
        ([field, f]) => `${field} ${f.plain}${f.empty ? ` (${f.empty} of them '')` : ''}`,
      );
      lines.push(`${name}, plain: ${said.join(', ')}`);
    }
    if (kind === 'run' && Object.keys(t.statuses).length) {
      const said = RUN_STATUSES.filter((s) => s !== 'other' || t.statuses.other).map(
        (s) => `${s} ${t.statuses[s] ?? 0}`,
      );
      lines.push(`runs under a plain item id, by status: ${said.join(', ')}`);
    }
    if (odd.length) {
      const said = odd.map(([field, f]) => `${field} ${f.other}`);
      lines.push(`${name}, not text where text goes (not counted as plain): ${said.join(', ')}`);
    }
    if (ids) {
      for (const d of t.docs) {
        const parts = [
          d.plain.length ? `plain: ${d.plain.join(',')}` : '',
          d.odd.length ? `not text: ${d.odd.join(',')}` : '',
        ].filter(Boolean);
        lines.push(`  ${d.path}  ${parts.join('; ')}`);
      }
    }
  }
  const total = plainTotal(report);
  lines.push(
    '',
    total.docs === 0
      ? 'Nothing stored plain.'
      : `Stored plain: ${total.docs} documents in ${total.kinds} kinds.`,
  );
  return lines;
}

/** plain-census.ts, bundled with its schema imports and loaded from memory. */
export async function loadClassifier() {
  const { build } = await import('esbuild');
  const bundled = await build({
    entryPoints: [CLASSIFIER],
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    logLevel: 'warning',
  });
  const source = bundled.outputFiles[0].text;
  return import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
}

/** Runs the command line `argv`; answers the exit status. */
export async function main(
  argv,
  { out = console.log, err = console.error, env = process.env } = {},
) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    err(`error: ${e.message}\n\n${USAGE}`);
    return 2;
  }
  if (args.help) {
    out(USAGE);
    return 0;
  }
  try {
    if (args.emulator && !env.FIRESTORE_EMULATOR_HOST) env.FIRESTORE_EMULATOR_HOST = EMULATOR_HOST;
    const emulator = env.FIRESTORE_EMULATOR_HOST;
    const classifier = await loadClassifier();
    const { initializeApp } = await import('firebase-admin/app');
    const { FieldPath, getFirestore } = await import('firebase-admin/firestore');
    const app = initializeApp({ projectId: args.project }, 'count-plain');
    const db = readOnly(getFirestore(app));
    const report = await census(db, classifier, {
      uid: args.uid,
      byId: FieldPath.documentId(),
    });
    const where = [
      `project ${args.project}`,
      emulator ? `emulator ${emulator}` : undefined,
      args.uid ? `user ${args.uid}` : 'every user',
    ].filter(Boolean);
    for (const line of format(report, {
      where: where.join(', '),
      at: new Date().toISOString(),
      ids: args.ids,
    })) {
      out(line);
    }
    return plainTotal(report).docs === 0 ? 0 : 1;
  } catch (e) {
    err(`error: ${e instanceof Error ? e.message : String(e)}`);
    return 2;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
  // The admin SDK keeps its channels open; the report is out, so end.
  process.exit();
}
