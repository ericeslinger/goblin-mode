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
// never a value, never text, never a hash. "Sealed" means the stored
// value has the sealed shape; it holds no key and opens nothing.
//
// It makes no write call: it only lists documents (`listDocuments`)
// and gets pages of one collection at a time, ordered by document id.
// As a tripwire, not a sandbox, every handle it holds goes through
// `readOnly`, under which a method or property named as a write (the
// names in WRITES) throws; code that went round it (a prototype, a
// second app) could still write, so the protection that holds is an
// account that can only read (README, Checks). No query needs an
// index: each reads one collection in document id order, which
// Firestore serves without one; History and replaced texts are read
// note by note, never by a collection group.
//
// The project comes from --project and nothing else (CLAUDE.md, No
// deployment in the code). Credentials are application default ones
// (`gcloud auth application-default login`). --emulator reads the
// emulator; FIRESTORE_EMULATOR_HOST set without --emulator is refused,
// so a variable left in the shell never stands in for the project.
// Since 2026-12-05 (#392) it also reads every collection the records
// registry declares (packages/schema/src/records/registry.ts), counts
// the sealed paths of those that have them as kinds of their own, and
// counts every record by its stored version, so that when no document
// of an old version is left its upgrade step can go.
// Exit 0 when nothing is stored plain and every record is at its
// current version; 1 when something is plain, a value was not
// understood, or a record is at an old or unknown version; 2 when
// nothing was read, or on an error. README, Checks, says how to run it
// and read it.
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const USAGE = `Usage: node scripts/count-plain.mjs --project <id> [--uid <uid>] [--ids] [--emulator]

Counts what is stored plain in a garden's Firestore, read only.

  --project <id>  the Firebase project to read (required)
  --uid <uid>     only this user (default: every user under users/)
  --ids           also print the path and field names of each document
                  holding something plain or not understood (never its
                  text or a hash; paths name notes by id)
  --emulator      read the Firestore emulator (FIRESTORE_EMULATOR_HOST,
                  or 127.0.0.1:8080, firebase.json's port); without it,
                  FIRESTORE_EMULATOR_HOST must not be set
  --help          this

Exit status: 0 nothing stored plain, every record at its current version;
1 something is plain, a value was not understood, or a record is at an
old or unknown version; 2 nothing was read, or an error.`;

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

/**
 * The names a write or a change of the client goes by in the admin
 * SDK's Firestore (@google-cloud/firestore's typings): on the database,
 * a reference, a query, a transaction, a batch, a bulk writer and a
 * pipeline (whose `delete` and `update` stages are writes).
 */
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
  'settings',
  'terminate',
  'pipeline',
  'execute',
  'commit',
  'flush',
  'close',
]);

/**
 * `target` behind a tripwire: every property read through it, and
 * everything a method of it returns (a promise's value, a list's
 * elements), is wrapped the same way, and reading a name in WRITES
 * throws, as does setting a property. A write by name throws; it is not
 * a sandbox (a prototype reached with `Object.getPrototypeOf` is not
 * wrapped). A snapshot's `data()` comes back as it is: stored data
 * holds no methods, and its keys are the garden's.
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

/**
 * The kinds, in the order the report gives them, and how it names each;
 * the registered records holding sealed text follow, from the
 * classifier's RECORD_CENSUS (`kindsOf`).
 */
export const KINDS = [
  ['note', 'notes'],
  ['version', 'history versions'],
  ['replaced', 'replaced texts'],
  ['proposal', 'suggestions'],
  ['run', 'runs'],
  ['activity', 'activity entries'],
];

/** Every kind the census counts with `classifier`, in report order. */
export function kindsOf(classifier) {
  const records = classifier.RECORD_CENSUS.filter((r) => r.sealed);
  return [...KINDS, ...records.map((r) => [r.kind, r.label])];
}

/** The collections under users/{uid} read whole, by kind; then the records. */
const TOP = [
  ['proposal', 'proposals'],
  ['run', 'runs'],
  ['activity', 'activity'],
];

const RUN_STATUSES = ['done', 'failed', 'requested', 'working', 'other'];

function emptyTally() {
  return {
    read: 0,
    sealed: 0,
    plain: 0,
    odd: 0,
    oddAny: 0,
    none: 0,
    unchecked: 0,
    fields: {},
    statuses: {},
    docs: [],
  };
}

/**
 * The census of `db` (already `readOnly`): every user, or `uid` alone.
 * `classifier` is plain-census.ts; `byId` is `FieldPath.documentId()`.
 * Counts by kind and by user; the documents holding anything plain or
 * not understood by path and field names. Holds no value read.
 *
 * @param {any} db
 * @param {any} classifier
 * @param {{ uid?: string, byId: unknown, size?: number }} options
 */
export async function census(db, classifier, { uid, byId, size = PAGE }) {
  const { censusOf, shownId, recordVersionOf, RECORD_CENSUS } = classifier;
  const order = kindsOf(classifier);
  const kinds = Object.fromEntries(order.map(([k]) => [k, emptyTally()]));
  const records = Object.fromEntries(
    RECORD_CENSUS.map((r) => [
      r.kind,
      {
        label: r.label,
        version: r.version,
        read: 0,
        versions: {},
        old: 0,
        newer: 0,
        other: 0,
        docs: [],
      },
    ]),
  );
  const report = { users: 0, usersRead: 0, read: 0, kinds, order, records, orphans: 0 };

  // A record's version, never a value but `v` (2026-12-05).
  const version = (kind, path, id, data) => {
    const r = records[kind];
    const { v, state } = recordVersionOf(kind, data);
    r.read++;
    r.versions[v] = (r.versions[v] ?? 0) + 1;
    if (state !== 'current') {
      r[state]++;
      r.docs.push({ path: `${path}/${id}`, v });
    }
  };

  const count = (kind, path, id, data) => {
    const c = censusOf(kind, id, data);
    const t = kinds[kind];
    t.read++;
    report.read++;
    // Each document once, by the worst it holds.
    if (c.plain.length) t.plain++;
    else if (c.odd.length) t.odd++;
    else if (c.sealed) t.sealed++;
    else t.none++;
    if (c.odd.length) t.oddAny++;
    if (c.unchecked.length) t.unchecked++;
    for (const [field, form] of Object.entries(c.fields)) {
      if (form !== 'plain' && form !== 'empty' && form !== 'other') continue;
      const f = (t.fields[field] ??= { plain: 0, empty: 0, other: 0 });
      f[form === 'other' ? 'other' : 'plain']++;
      if (form === 'empty') f.empty++;
    }
    if (c.status) t.statuses[c.status] = (t.statuses[c.status] ?? 0) + 1;
    if (c.plain.length || c.odd.length) {
      t.docs.push({ path: `${path}/${shownId(kind, id)}`, plain: [...c.plain], odd: [...c.odd] });
    }
  };

  const users = uid
    ? [uid]
    : (await db.collection('users').listDocuments()).map((r) => r.id).sort();
  for (const u of users) {
    report.users++;
    const before = report.read;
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
    let recordsRead = 0;
    for (const r of RECORD_CENSUS) {
      const path = `users/${u}/${r.collection}`;
      for await (const d of pages(db, path, byId, size)) {
        recordsRead++;
        const data = d.data();
        if (r.sealed) count(r.kind, path, d.id, data);
        version(r.kind, path, d.id, data);
      }
    }
    if (report.read > before || recordsRead > 0) report.usersRead++;
  }
  return report;
}

/** Documents holding anything plain, and those holding a value not understood, and in how many kinds. */
export function totals(report) {
  const all = Object.values(report.kinds);
  const sum = (key) => all.reduce((n, t) => n + t[key], 0);
  return {
    plain: sum('plain'),
    plainKinds: all.filter((t) => t.plain > 0).length,
    odd: sum('oddAny'),
    oddKinds: all.filter((t) => t.oddAny > 0).length,
    unchecked: sum('unchecked'),
  };
}

/** Records read, and those at an old, a newer or an unknown version, and in how many records. */
export function recordTotals(report) {
  const all = Object.values(report.records ?? {});
  const sum = (key) => all.reduce((n, r) => n + r[key], 0);
  return {
    read: sum('read'),
    old: sum('old'),
    oldRecords: all.filter((r) => r.old > 0).length,
    newer: sum('newer'),
    other: sum('other'),
  };
}

/**
 * The exit status a report gives: 2 when nothing was read, 1 when
 * anything is plain or odd, or a record is not at its current version.
 */
export function exitStatus(report) {
  if ((report.read === 0 && recordTotals(report).read === 0) || report.users === 0) return 2;
  const t = totals(report);
  const r = recordTotals(report);
  return t.plain > 0 || t.odd > 0 || r.old > 0 || r.newer > 0 || r.other > 0 ? 1 : 0;
}

/**
 * The report as lines: counts, then what is plain or not understood by
 * field, then with `ids` the paths, then the closing block. `where`
 * names what was read: the project, the emulator host or none, the user.
 */
export function format(report, { where, at, ids = false }) {
  const pad = (s, n) => String(s).padStart(n);
  const row = (name, ...cols) =>
    `${String(name).padEnd(18)}${cols.map((c, i) => pad(c, i === 3 ? 16 : i === 4 ? 9 : 8)).join('')}`;
  const lines = [`count-plain: ${where}, read only, ${at}`];
  if (exitStatus(report) === 2) {
    lines.push(
      '',
      `Read nothing: ${report.users === 0 ? 'no user found' : 'no document found'} (${where}).`,
      'Wrong project, wrong user, or an empty emulator? Nothing here says anything is sealed.',
    );
    return lines;
  }
  if (ids) {
    lines.push(
      'Paths name notes by id, and a concept id spells its name: for your eyes, or this chat, only.',
    );
  }
  const order = report.order ?? KINDS;
  lines.push(
    `users: ${report.users}`,
    '',
    row('kind', 'read', 'sealed', 'plain', 'not understood', 'no text'),
  );
  for (const [kind, name] of order) {
    const t = report.kinds[kind];
    lines.push(row(name, t.read, t.sealed, t.plain, t.odd, t.none));
  }
  if (report.orphans) {
    lines.push(
      '',
      `Notes no longer stored whose History or replaced texts remain: ${report.orphans} (counted above).`,
    );
  }
  for (const [kind, name] of order) {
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
      lines.push(`${name}, not understood (a value of the wrong type): ${said.join(', ')}`);
    }
    if (ids) {
      for (const d of t.docs) {
        const parts = [
          d.plain.length ? `plain: ${d.plain.join(',')}` : '',
          d.odd.length ? `not understood: ${d.odd.join(',')}` : '',
        ].filter(Boolean);
        lines.push(`  ${d.path}  ${parts.join('; ')}`);
      }
    }
  }
  const t = totals(report);
  const docs = (n) => `${n} document${n === 1 ? '' : 's'}`;
  // Records by version (2026-12-05): an upgrade step goes only when no
  // document of its version is left.
  const r = recordTotals(report);
  if (r.read > 0) {
    lines.push('', 'records by version:');
    for (const rec of Object.values(report.records)) {
      if (!rec.read) continue;
      const said = Object.entries(rec.versions)
        .sort(([a], [b]) => (a === 'other' ? 1 : b === 'other' ? -1 : Number(a) - Number(b)))
        .map(([v, n]) => {
          const what =
            v === 'other'
              ? 'not a version'
              : Number(v) === rec.version
                ? 'current'
                : Number(v) < rec.version
                  ? 'old'
                  : 'newer than this census';
          return `${v === 'other' ? '' : 'v'}${v} ${n} (${what})`;
        });
      lines.push(`  ${rec.label}: ${said.join(', ')}`);
      if (ids) for (const d of rec.docs) lines.push(`    ${d.path}  version ${d.v}`);
    }
    if (r.old) {
      lines.push(
        `Old versions: ${docs(r.old)} in ${r.oldRecords} record${r.oldRecords === 1 ? '' : 's'} still read through an upgrade step; keep it.`,
      );
    }
    if (r.newer || r.other) {
      lines.push(
        `Not understood: ${docs(r.newer + r.other)} at a version this census does not know; run it from the newest code.`,
      );
    }
    if (!r.old && !r.newer && !r.other) {
      lines.push('Every record is at its current version.');
    }
  }
  lines.push(
    '',
    `Read ${docs(report.read)} for ${report.users} user${report.users === 1 ? '' : 's'}.`,
  );
  if (report.users > report.usersRead) {
    lines.push(`Users with no document read: ${report.users - report.usersRead}.`);
  }
  if (t.unchecked) {
    lines.push(
      `Not checked: the summaries of ${t.unchecked} activity entries naming no note (reminders, plain on purpose).`,
    );
  }
  if (t.plain) lines.push(`Stored plain: ${t.plain} documents in ${t.plainKinds} kinds.`);
  if (t.odd) {
    lines.push(
      `Not understood: ${docs(t.odd)} in ${t.oddKinds} kinds ${t.odd === 1 ? 'holds' : 'hold'} a value of the wrong type where text goes; look before believing the rest.`,
    );
  }
  if (!t.plain && !t.odd) {
    lines.push(
      'Sealed here means the stored value has the sealed shape: the census holds no key and opened nothing.',
      'Nothing stored plain.',
    );
  }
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

/**
 * Runs the command line `argv`; answers the exit status. `connect`
 * gives the database handle for a project (the admin SDK's, by
 * default), so a spec can run the whole of it over a fake.
 *
 * @param {string[]} argv
 * @param {{
 *   out?: (line: string) => void,
 *   err?: (line: string) => void,
 *   env?: Record<string, string | undefined>,
 *   connect?: (project: string) => Promise<{ db: any, byId: unknown }>,
 *   classifier?: any,
 * }} [options]
 */
export async function main(
  argv,
  { out = console.log, err = console.error, env = process.env, connect = adminDb, classifier } = {},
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
  if (env.FIRESTORE_EMULATOR_HOST && !args.emulator) {
    err(
      `error: FIRESTORE_EMULATOR_HOST is set (${env.FIRESTORE_EMULATOR_HOST}), so the emulator ` +
        `would be read instead of project ${args.project}. Unset it, or pass --emulator to read the emulator.`,
    );
    return 2;
  }
  try {
    if (args.emulator && !env.FIRESTORE_EMULATOR_HOST) env.FIRESTORE_EMULATOR_HOST = EMULATOR_HOST;
    const emulator = env.FIRESTORE_EMULATOR_HOST;
    const { db, byId } = await connect(args.project);
    const report = await census(readOnly(db), classifier ?? (await loadClassifier()), {
      uid: args.uid,
      byId,
    });
    const where = [
      `project ${args.project}`,
      emulator ? `emulator ${emulator}` : 'no emulator',
      args.uid ? `user ${args.uid}` : 'every user',
    ].join(', ');
    const lines = format(report, { where, at: new Date().toISOString(), ids: args.ids });
    const status = exitStatus(report);
    for (const line of lines) (status === 2 ? err : out)(line);
    return status;
  } catch (e) {
    err(`error: ${e instanceof Error ? e.message : String(e)}`);
    return 2;
  }
}

/** The admin SDK's Firestore for `project`, under application default credentials. */
async function adminDb(project) {
  const { initializeApp } = await import('firebase-admin/app');
  const { FieldPath, getFirestore } = await import('firebase-admin/firestore');
  const app = initializeApp({ projectId: project }, 'count-plain');
  return { db: getFirestore(app), byId: FieldPath.documentId() };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
  // The admin SDK keeps its channels open; the report is out, so end.
  process.exit();
}
