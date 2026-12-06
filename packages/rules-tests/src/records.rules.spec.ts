import {
  RulesTestEnvironment,
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
} from '@firebase/rules-unit-testing';
import firebase from 'firebase/compat/app';
import 'firebase/compat/firestore';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, it } from 'vitest';
import { z } from 'zod';
import {
  RECORDS,
  type RecordDef,
  RecordMapKey,
  SEALED_STAND_IN,
  Timestamp,
  defineRecord,
  fenceKind,
  fenceOnce,
  isCollectionHome,
  sealedText,
} from '@mossgoblin/schema';
// The rules generator, which the schema package's index leaves out.
import { rulesFor } from '../../schema/src/rules/index';

// The records registry's rules (2026-12-05, #392; DESIGN.md, Records and
// note meta), table-driven: every registered collection record gets
// these cases by being registered. Module-specific cases stay in
// firestore.rules.spec.ts. Runs inside `npm run e2e`, against the e2e
// Firestore emulator, under project ids of its own.
//
// No registered record is fenced yet and none is above version 1, so
// (review of #395) a second environment loads firestore.rules with both
// generated regions made again from the registry plus Shelf, a
// test-only record at version 2 that fences a note kind, and Pouch, a
// test-only note meta at version 2 with a map and a list (2026-12-05,
// #392 stage 2b, carried from the review of #395), and runs the same
// tables there. Neither is ever registered. Since stage 2b the registry
// holds Ingredient (a versioned record) and RecipeMeta (note meta), so
// the registry's own environment runs those cases too.

const Shelf = z.object({
  v: z.literal(2),
  names: z.array(sealedText()).min(1).max(20),
  note: sealedText().optional(),
  stock: z.enum(['have', 'out']).optional(),
  bins: z.record(RecordMapKey, z.object({ label: sealedText(), at: Timestamp })).optional(),
  label: sealedText().optional(),
  updatedAt: Timestamp,
});

const shelf = defineRecord({
  name: 'Shelf',
  module: 'kitchen',
  home: { collection: 'shelves', id: { pattern: 's-[a-z0-9]{1,20}' } },
  schema: Shelf,
  version: 2,
  upgrade: { 0: (old) => old, 1: (old) => old },
  sealed: ['names', 'note', 'bins.*.label', 'label'],
  sealedLists: ['names'],
  maps: { bins: { maxKeys: 50 } },
  bounds: { names: { min: 1, max: 20 }, note: { max: 4000 }, label: { max: 4000 } },
  fences: ['mealplan'],
  example: (now) => ({
    id: 's-1',
    data: {
      v: 2,
      names: [SEALED_STAND_IN],
      note: SEALED_STAND_IN,
      label: SEALED_STAND_IN,
      bins: { a: { label: SEALED_STAND_IN, at: now() } },
      updatedAt: now(),
    },
  }),
  worstCase: (now) => ({
    id: 's-' + 'z'.repeat(18),
    writes: [
      {
        v: 2,
        names: Array.from({ length: 20 }, () => SEALED_STAND_IN.padEnd(4000, 'A')),
        note: SEALED_STAND_IN.padEnd(4000, 'A'),
        label: SEALED_STAND_IN.padEnd(4000, 'A'),
        updatedAt: now(),
      },
      {
        bins: Object.fromEntries(
          Array.from({ length: 50 }, (_, i) => [
            `b${i}`,
            { label: SEALED_STAND_IN.padEnd(400, 'A'), at: now() },
          ]),
        ),
      },
    ],
  }),
});

/**
 * A test-only note meta at version 2, on context notes (on pantry notes
 * until #392 stage 3 registered the pantry's own): a map, a list, a string.
 */
const Pouch = z.object({
  v: z.literal(2),
  bins: z.record(RecordMapKey, z.string()),
  tags: z.array(z.string()).max(5).optional(),
  label: z.string().max(40).optional(),
});

const pouch = defineRecord({
  name: 'Pouch',
  module: 'kitchen',
  home: { metaOf: 'context' },
  schema: Pouch,
  version: 2,
  upgrade: { 0: (old) => old, 1: (old) => old },
  maps: { bins: { maxKeys: 10 } },
  bounds: { tags: { max: 5 }, label: { max: 40 } },
  example: () => ({ id: 'p1', data: { v: 2, bins: { a: 'x' }, tags: ['t'], label: 'l' } }),
  worstCase: () => ({
    id: 'p1',
    writes: [
      {
        v: 2,
        bins: Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`b${i}`, 'x'])),
        tags: Array.from({ length: 5 }, () => 't'),
        label: 'l'.repeat(40),
      },
    ],
  }),
});

const RULES = readFileSync(new URL('../../../firestore.rules', import.meta.url), 'utf8');

let registry: RulesTestEnvironment;
let fixture: RulesTestEnvironment;

beforeAll(async () => {
  const [host, port] = (process.env['FIRESTORE_EMULATOR_HOST'] ?? '127.0.0.1:8180').split(':');
  const made = rulesFor(RULES, [...RECORDS, shelf, pouch]);
  if (made.warnings.length || made.missing.length) {
    throw new Error(`the fixture rules: ${[...made.warnings, ...made.missing].join('; ')}`);
  }
  const at = (projectId: string, rules: string) =>
    initializeTestEnvironment({ projectId, firestore: { rules, host, port: Number(port) } });
  registry = await at('demo-mossgoblin-records', RULES);
  fixture = await at('demo-mossgoblin-records-fixture', made.rules);
});

beforeEach(async () => {
  await registry.clearFirestore();
  await fixture.clearFirestore();
});
afterAll(async () => {
  await registry.cleanup();
  await fixture.cleanup();
});

const now = () => firebase.firestore.Timestamp.now();

/** What a case needs of one environment. */
function within(env: () => RulesTestEnvironment) {
  return {
    owner: () => env().authenticatedContext('owner').firestore(),
    intruder: () => env().authenticatedContext('intruder').firestore(),
    anonymous: () => env().unauthenticatedContext().firestore(),
    seed: (path: string, data: object) =>
      env().withSecurityRulesDisabled((ctx) => ctx.firestore().doc(path).set(data)),
  };
}

/** A field of `data` a writer might change: never `v`. */
const otherField = (data: Record<string, unknown>) => Object.keys(data).find((k) => k !== 'v')!;

/** The standard cases of record `def`, against `env`'s rules. */
function describeRecordRules(def: RecordDef, env: () => RulesTestEnvironment, where: string) {
  const home = def.home;
  if (!isCollectionHome(home)) return;
  const { owner, intruder, anonymous, seed } = within(env);
  const at = (id: string) => `users/owner/${home.collection}/${id}`;
  const example = () => def.example(now);

  // Server only (2026-12-06, review of #398): the owner reads it, and
  // no client, the owner included, makes, changes or deletes it.
  if (def.serverOnly) {
    describe(`${def.name} (${home.collection}), server only, ${where}`, () => {
      it('the owner reads one, and never creates, merges into or deletes it', async () => {
        const { id, data } = example();
        const ref = owner().doc(at(id));
        await assertFails(ref.set(data));
        await seed(at(id), data);
        await assertSucceeds(ref.get());
        await assertFails(ref.set(data));
        await assertFails(ref.set(data, { merge: true }));
        await assertFails(ref.update({ [otherField(data)]: data[otherField(data)] }));
        await assertFails(ref.delete());
      });

      it('another user and a signed-out client can do nothing', async () => {
        const { id, data } = example();
        await seed(at(id), data);
        for (const db of [intruder(), anonymous()]) {
          await assertFails(db.doc(at(id)).get());
          await assertFails(db.doc(at(id)).set(data));
          await assertFails(db.doc(at(id)).delete());
        }
      });
    });
    return;
  }

  describe(`${def.name} (${home.collection}), ${where}`, () => {
    it('the owner creates, reads, merges into and deletes one', async () => {
      const { id, data } = example();
      const ref = owner().doc(at(id));
      await assertSucceeds(ref.set(data));
      await assertSucceeds(ref.get());
      await assertSucceeds(ref.set(data, { merge: true }));
      await assertSucceeds(ref.delete());
    });

    it('another user and a signed-out client can do nothing', async () => {
      const { id, data } = example();
      await seed(at(id), data);
      for (const db of [intruder(), anonymous()]) {
        await assertFails(db.doc(at(id)).get());
        await assertFails(db.doc(at(id)).set(data));
        await assertFails(db.doc(at(id)).delete());
        await assertFails(db.collection(`users/owner/${home.collection}`).get());
      }
    });

    it('refuses an id it may not have', async () => {
      const { data } = example();
      await assertFails(owner().doc(at('~bad~')).set(data));
    });

    it('refuses a field the schema does not know', async () => {
      const { id, data } = example();
      await assertFails(
        owner()
          .doc(at(id))
          .set({ ...data, zzUnknown: 1 }),
      );
    });

    for (const [field, m] of Object.entries(def.maps)) {
      it(`caps ${field}: no key outside its list, no more than its size`, async () => {
        const { id, data } = example();
        const entries = (data[field] as Record<string, unknown> | undefined) ?? {};
        const entry = Object.values(entries)[0] ?? {};
        if (m.keys) {
          await assertFails(
            owner()
              .doc(at(id))
              .set({ ...data, [field]: { ...entries, zzNotAKey: entry } }),
          );
        }
        if (m.maxKeys !== undefined && !m.keys) {
          const many = Object.fromEntries(
            Array.from({ length: m.maxKeys + 1 }, (_, i) => [`k${i}`, entry]),
          );
          await assertFails(
            owner()
              .doc(at(id))
              .set({ ...data, [field]: many }),
          );
        }
        if (m.maxChanged !== undefined && m.keys) {
          const many = Object.fromEntries(m.keys.slice(0, m.maxChanged + 1).map((k) => [k, entry]));
          await assertFails(
            owner()
              .doc(at(id))
              .set({ ...data, [field]: many }),
          );
        }
      });
    }

    for (const [field, b] of Object.entries(def.bounds)) {
      if ('by' in b) continue;
      // A field the id is derived from (a week's start) is held by the
      // id's own pattern: no other value of it can be stored there.
      const derive = home.id.derive;
      const shown = example().data;
      if (derive && derive.of({ ...shown, [field]: '' }) !== derive.of(shown)) continue;
      it(`holds ${field} to its bound, ${b.min ?? 0} to ${b.max}`, async () => {
        const { id, data } = example();
        const ref = owner().doc(at(id));
        const one = Array.isArray(data[field]) ? (data[field] as unknown[])[0] : undefined;
        const sized = (n: number) =>
          Array.isArray(data[field])
            ? Array.from({ length: n }, () => one)
            : SEALED_STAND_IN.padEnd(n, 'A').slice(0, n);
        await assertSucceeds(ref.set({ ...data, [field]: sized(b.max) }));
        await assertFails(ref.set({ ...data, [field]: sized(b.max + 1) }));
        if (b.min) await assertFails(ref.set({ ...data, [field]: sized(b.min - 1) }));
      });
    }

    if (def.version >= 1) {
      const v = def.version;
      it('takes this version, or an older build’s merge that leaves v as stored', async () => {
        const { id, data } = example();
        const ref = owner().doc(at(id));
        const field = otherField(data);
        // A new record at this version.
        await assertSucceeds(ref.set(data));
        // An older build's merge, which names no v: v stays as stored.
        await assertSucceeds(ref.set({ [field]: data[field] }, { merge: true }));
        // This build's merge into a document an older build left behind.
        await seed(at(id), { ...data, v: v - 1 });
        await assertSucceeds(ref.set({ [field]: data[field], v }, { merge: true }));
        // A document from before versions, with none.
        const { v: _v, ...unversioned } = data;
        await ref.delete();
        await assertSucceeds(ref.set(unversioned));
      });

      it('never lowers v, never drops it, never takes one past its own', async () => {
        const { id, data } = example();
        const ref = owner().doc(at(id));
        const field = otherField(data);
        await seed(at(id), data);
        // An older build's merge that sends its own, lower, v.
        await assertFails(ref.set({ [field]: data[field], v: v - 1 }, { merge: true }));
        // A whole write without v over a versioned document.
        const { v: _v, ...unversioned } = data;
        await assertFails(ref.set(unversioned));
        // A version no build has, or not a whole number.
        for (const bad of [v + 1, v - 0.5, String(v), -1]) {
          await assertFails(ref.set({ ...data, v: bad }));
        }
      });
    }

    it('takes its worst-case writes, within the expressions a request may evaluate', async () => {
      const { id, writes } = def.worstCase(now);
      const ref = owner().doc(at(id));
      for (const w of writes) await assertSucceeds(ref.set(w, { merge: true }));
    });
  });
}

for (const def of RECORDS) describeRecordRules(def, () => registry, 'from the registry');
describeRecordRules(shelf, () => fixture, 'a test-only record at version 2');

/** A valid note of `kind`. */
const note = (kind: string) => ({
  kind,
  body: 'x',
  title: 'x',
  titleSource: 'words',
  links: [],
  tags: [],
  archived: false,
  createdAt: now(),
  updatedAt: now(),
  updatedBy: 'user',
  deviceId: 'phone',
});

/** The fence and note meta, as `records` make them, against `env`. */
function describeNoteRules(
  records: readonly RecordDef[],
  env: () => RulesTestEnvironment,
  where: string,
) {
  const { owner, seed } = within(env);
  // Fenced always; a fence that waits for a gardener's mark has its own cases.
  const fenced = [
    ...new Set(
      records.flatMap((d) => d.fences.filter((f) => fenceOnce(f) === undefined).map(fenceKind)),
    ),
  ];

  describe(`the cutover fence and note meta, ${where}`, () => {
    it.runIf(fenced.length > 0)(
      'refuses a new note of a fenced kind, or a note made one; reads, edits and deletes old ones',
      async () => {
        for (const kind of fenced) {
          await assertFails(owner().doc('users/owner/notes/n1').set(note(kind)));
          await seed('users/owner/notes/n2', note('text'));
          await assertFails(owner().doc('users/owner/notes/n2').set(note(kind)));
          await seed('users/owner/notes/old', note(kind));
          await assertSucceeds(owner().doc('users/owner/notes/old').get());
          await assertSucceeds(
            owner().doc('users/owner/notes/old').set({ deletedAt: now() }, { merge: true }),
          );
          await assertSucceeds(owner().doc('users/owner/notes/old').delete());
        }
      },
    );

    it('lets every other kind be made', async () => {
      for (const kind of ['text', 'recipe', 'mealplan', 'pantry'].filter(
        (k) => !fenced.includes(k as never),
        // A kind fenced once moved is open to a gardener not moved.
      )) {
        await assertSucceeds(owner().doc(`users/owner/notes/${kind}`).set(note(kind)));
      }
    });

    it.runIf(!records.some((d) => !isCollectionHome(d.home)))(
      'refuses meta on a note while no meta kind is registered',
      async () => {
        await assertFails(
          owner()
            .doc('users/owner/notes/n1')
            .set({ ...note('recipe'), meta: { recipe: { v: 1 } } }),
        );
      },
    );

    it('refuses a meta kind no record declares, and meta that is not a map', async () => {
      await assertFails(
        owner()
          .doc('users/owner/notes/n1')
          .set({ ...note('text'), meta: { zzNotAKind: { v: 1 } } }),
      );
      await assertFails(
        owner()
          .doc('users/owner/notes/n1')
          .set({ ...note('text'), meta: 'recipe' }),
      );
    });
  });

  for (const def of records) {
    if (isCollectionHome(def.home)) continue;
    const kind = def.home.metaOf;
    const v = def.version;
    const at = `users/owner/notes/m-${kind}`;
    const withMeta = (meta: unknown) => ({ ...note(kind), meta: { [kind]: meta } });
    const example = () => def.example(now).data;

    describe(`${def.name} (meta.${kind}), ${where}`, () => {
      it('the owner writes it with its note, and a merge of the note alone keeps it', async () => {
        const ref = owner().doc(at);
        await assertSucceeds(ref.set(withMeta(example())));
        await assertSucceeds(ref.set({ body: 'y', updatedAt: now() }, { merge: true }));
        const read = await assertSucceeds(ref.get());
        if (JSON.stringify(read.data()?.['meta']?.[kind]) !== JSON.stringify(example())) {
          throw new Error(`meta.${kind} was not kept by a merge of the body`);
        }
        // A merge of one entry of the meta, as noteMetaWrite makes it.
        await assertSucceeds(
          ref.set({ meta: { [kind]: { v } }, updatedAt: now() }, { merge: true }),
        );
      });

      it('takes its worst-case writes', async () => {
        const ref = owner().doc(at);
        await assertSucceeds(ref.set(note(kind)));
        for (const w of def.worstCase(now).writes) {
          await assertSucceeds(ref.set({ meta: { [kind]: w } }, { merge: true }));
        }
      });

      it('needs a whole v up to its version, never lowered', async () => {
        const ref = owner().doc(at);
        const { v: _v, ...unversioned } = example();
        for (const bad of [unversioned, { ...example(), v: v + 1 }, { ...example(), v: v - 0.5 }]) {
          await assertFails(ref.set(withMeta(bad)));
        }
        await seed(at, withMeta(example()));
        await assertFails(ref.set({ meta: { [kind]: { v: v - 1 } } }, { merge: true }));
        await assertSucceeds(ref.set({ meta: { [kind]: { v } } }, { merge: true }));
      });

      for (const [field, m] of Object.entries(def.maps)) {
        if (m.maxKeys === undefined || m.keys) continue;
        it(`caps ${field} at ${m.maxKeys} entries`, async () => {
          const data = example();
          const entry = Object.values((data[field] as Record<string, unknown>) ?? {})[0];
          const many = Object.fromEntries(
            Array.from({ length: m.maxKeys! + 1 }, (_, i) => [`k${i}`, entry]),
          );
          await assertFails(
            owner()
              .doc(at)
              .set(withMeta({ ...data, [field]: many })),
          );
        });
      }

      for (const [field, b] of Object.entries(def.bounds)) {
        if ('by' in b) continue;
        it(`holds ${field} to its bound, at most ${b.max}`, async () => {
          const data = example();
          const one = Array.isArray(data[field]) ? (data[field] as unknown[])[0] : undefined;
          const sized = (n: number) =>
            Array.isArray(data[field]) ? Array.from({ length: n }, () => one) : 'x'.repeat(n);
          await assertSucceeds(
            owner()
              .doc(at)
              .set(withMeta({ ...data, [field]: sized(b.max) })),
          );
          await assertFails(
            owner()
              .doc(at)
              .set(withMeta({ ...data, [field]: sized(b.max + 1) })),
          );
        });
      }
    });
  }
}

describeNoteRules(RECORDS, () => registry, 'from the registry');

// The pantry's fence (#392 stage 3, 2026-12-06): a pantry note may be
// made only while the gardener's own mark, kitchenMoves/pantry, which
// the move writes with the stock in one transaction, is not there. Old
// pantry notes read, change and go to Trash as ever.
describe('the pantry fence, once the pantry has moved', () => {
  const { owner, seed } = within(() => registry);
  const MARK = 'users/owner/kitchenMoves/pantry';
  const mark = () => ({ v: 1, run: 'run-1', movedAt: now(), updatedAt: now() });

  it('lets a gardener not moved make a pantry note, as today', async () => {
    await assertSucceeds(owner().doc('users/owner/notes/pantry').set(note('pantry')));
    // Another gardener's mark fences only that gardener.
    await seed('users/someone/kitchenMoves/pantry', mark());
    await assertSucceeds(owner().doc('users/owner/notes/p2').set(note('pantry')));
  });

  it('refuses a new pantry note, or a note made one, once moved', async () => {
    await seed(MARK, mark());
    await assertFails(owner().doc('users/owner/notes/pantry').set(note('pantry')));
    await seed('users/owner/notes/n2', note('text'));
    await assertFails(owner().doc('users/owner/notes/n2').set(note('pantry')));
    await assertFails(owner().doc('users/owner/notes/n2').set({ kind: 'pantry' }, { merge: true }));
    // Every other kind is made as ever.
    await assertSucceeds(owner().doc('users/owner/notes/n3').set(note('text')));
  });

  it('reads, edits, archives and deletes the old pantry note once moved', async () => {
    await seed('users/owner/notes/pantry', note('pantry'));
    await seed(MARK, mark());
    const ref = owner().doc('users/owner/notes/pantry');
    await assertSucceeds(ref.get());
    await assertSucceeds(ref.set({ body: 'y', updatedAt: now() }, { merge: true }));
    await assertSucceeds(
      ref.set({ archived: true, meta: { pantry: { v: 1, migrated: 'run-1' } } }, { merge: true }),
    );
    await assertSucceeds(ref.set({ deletedAt: now() }, { merge: true }));
    await assertSucceeds(ref.delete());
  });
});

// The moved pantry note, shut (2026-12-06, review of #398): once the
// mark exists, a note whose stored meta holds `pantry` takes only what
// the app does to an archived note (archive, Trash, restore, unshare,
// garden hold); an edit from a stale or offline device is refused.
describe('the moved pantry note, shut once the mark exists', () => {
  const { owner, seed } = within(() => registry);
  const MARK = 'users/owner/kitchenMoves/pantry';
  const AT = 'users/owner/notes/pantry';
  const mark = () => ({ v: 1, run: 'run-1', movedAt: now(), updatedAt: now() });
  const moved = () => ({
    ...note('pantry'),
    archived: true,
    meta: { pantry: { v: 1, migrated: 'run-1' } },
  });
  const stamp = () => ({ updatedAt: now(), updatedBy: 'user', deviceId: 'd2' });

  it('refuses an edit of its text, title or kind once moved', async () => {
    await seed(AT, moved());
    await seed(MARK, mark());
    const ref = owner().doc(AT);
    await assertFails(ref.set({ body: '- limes\n', ...stamp() }, { merge: true }));
    await assertFails(ref.set({ title: 'Pantry', ...stamp() }, { merge: true }));
    await assertFails(ref.set({ ...moved(), body: '- limes\n', ...stamp() }));
    await assertFails(ref.set({ kind: 'text', ...stamp() }, { merge: true }));
  });

  it('archives, unarchives, holds, goes to Trash, is restored and deleted', async () => {
    await seed(AT, { ...moved(), shareId: 'S'.repeat(22) });
    await seed(MARK, mark());
    const ref = owner().doc(AT);
    await assertSucceeds(ref.get());
    await assertSucceeds(ref.set({ archived: false, ...stamp() }, { merge: true }));
    await assertSucceeds(ref.set({ archived: true, ...stamp() }, { merge: true }));
    await assertSucceeds(ref.set({ gardenHold: true, ...stamp() }, { merge: true }));
    await assertSucceeds(
      ref.set(
        { deletedAt: now(), shareId: firebase.firestore.FieldValue.delete(), ...stamp() },
        { merge: true },
      ),
    );
    await assertSucceeds(
      ref.set({ deletedAt: firebase.firestore.FieldValue.delete(), ...stamp() }, { merge: true }),
    );
    await assertSucceeds(ref.delete());
  });

  it('is edited as ever before the mark, and other notes after it', async () => {
    // Meta without the mark: the move did not commit (it writes both).
    await seed(AT, moved());
    await assertSucceeds(
      owner()
        .doc(AT)
        .set({ body: '- limes\n', ...stamp() }, { merge: true }),
    );
    await seed(MARK, mark());
    // A pantry note without the move's meta, and any other note.
    await seed('users/owner/notes/p2', note('pantry'));
    await assertSucceeds(
      owner()
        .doc('users/owner/notes/p2')
        .set({ body: 'x', ...stamp() }, { merge: true }),
    );
    await seed('users/owner/notes/n1', note('text'));
    await assertSucceeds(
      owner()
        .doc('users/owner/notes/n1')
        .set({ body: 'x', ...stamp() }, { merge: true }),
    );
  });
});
describeNoteRules([...RECORDS, shelf, pouch], () => fixture, 'with test-only records');

// A recipe's meta as #392 stage 2c (2026-12-05) writes it: a recipe the
// migration marked done with nothing to tie holds no `items`; pins are a
// map merged key by key; #396's `pinned` list still reads.
describe('RecipeMeta, its own cases', () => {
  const { owner } = within(() => registry);
  const at = 'users/owner/notes/r-done';
  const recipe = (meta: unknown) => ({ ...note('recipe'), meta: { recipe: meta } });

  // `items` is required, as #396 has it (review of #397, 2026-12-06): a
  // recipe with no lines is marked done with it empty.
  it('takes a recipe marked done with items empty, and a pin merged as its own key', async () => {
    const ref = owner().doc(at);
    await assertSucceeds(ref.set(recipe({ v: 1, items: {}, migrated: 'run-1' })));
    await assertSucceeds(
      ref.set(
        { meta: { recipe: { v: 1, items: { k1: 'i-' + 'A'.repeat(22) }, pins: { k1: true } } } },
        { merge: true },
      ),
    );
    await assertSucceeds(ref.set(recipe({ v: 1, pinned: ['k1'], items: {} })));
  });

  it('refuses a meta without items', async () => {
    await assertFails(
      owner()
        .doc(at)
        .set(recipe({ v: 1, migrated: 'run-1' })),
    );
  });

  it('refuses pins that are not a map and an empty run id', async () => {
    const ref = owner().doc(at);
    await assertFails(ref.set(recipe({ v: 1, items: {}, pins: ['k1'] })));
    await assertFails(ref.set(recipe({ v: 1, items: {}, migrated: '' })));
  });
});

describe('Ingredient, its own cases', () => {
  const { owner } = within(() => registry);
  const at = 'users/owner/ingredients/i-' + 'M'.repeat(22);
  const base = () => ({
    v: 1,
    names: [SEALED_STAND_IN],
    createdAt: new Date(),
    updatedAt: new Date(),
    updatedBy: 'user',
  });

  // A merge keeps the ids it took in (review of #397, 2026-12-06).
  it('takes the ids merged into it as a list, up to its bound', async () => {
    const ref = owner().doc(at);
    await assertSucceeds(ref.set({ ...base(), was: ['i-' + 'A'.repeat(22)] }));
    await assertFails(ref.set({ ...base(), was: 'i-' + 'A'.repeat(22) }));
    await assertFails(
      ref.set({ ...base(), was: Array.from({ length: 101 }, () => 'i-' + 'A'.repeat(22)) }),
    );
  });
});

// The week's record and the list's mark (#392 stage 4a, 2026-12-06).
describe('KitchenWeek, its own cases', () => {
  const { owner, seed } = within(() => registry);
  const W = '2026-12-07';
  const at = `users/owner/kitchenWeeks/${W}`;
  const entry = (over: object = {}) => ({ at: new Date(), ...over });
  const base = (list: object) => ({ v: 1, start: W, list, updatedAt: new Date() });

  it('takes a tick merged as its own entry, and a full Done shopping write', async () => {
    const ref = owner().doc(at);
    await assertSucceeds(
      ref.set(base({ 'i-onions': entry({ state: 'bought', for: ['Mon-dinner-x'] }) })),
    );
    await assertSucceeds(
      ref.set(
        { list: { ['o-' + 'A'.repeat(16)]: entry({ text: SEALED_STAND_IN, done: true }) } },
        { merge: true },
      ),
    );
    await assertSucceeds(
      ref.set(
        { list: { 'i-eggs': entry({ state: 'skipped' }) }, updatedAt: new Date() },
        { merge: true },
      ),
    );
    // Done shopping: the bought act and his done item leave, in one write.
    await assertSucceeds(
      ref.update({
        'list.i-onions': firebase.firestore.FieldValue.delete(),
        [`list.o-${'A'.repeat(16)}`]: firebase.firestore.FieldValue.delete(),
        updatedAt: new Date(),
        v: 1,
      }),
    );
  });

  it('refuses a week whose id is not its start, and a list past its cap', async () => {
    await assertFails(owner().doc('users/owner/kitchenWeeks/2026-12-14').set(base({})));
    const full = Object.fromEntries(
      Array.from({ length: 251 }, (_, i) => [`i-${String(i).padStart(22, '0')}`, entry()]),
    );
    await assertFails(owner().doc(at).set(base(full)));
  });

  it('keeps the list’s mark server only, as the pantry’s', async () => {
    const mark = 'users/owner/kitchenMoves/list';
    const data = { v: 1, run: 'r1', movedAt: new Date(), updatedAt: new Date() };
    await assertFails(owner().doc(mark).set(data));
    await seed(mark, data);
    await assertSucceeds(owner().doc(mark).get());
    await assertFails(owner().doc(mark).delete());
  });
});

// The plan's move (#392 stage 4b, 2026-12-06): once the gardener's own
// mark kitchenMoves/plan exists, no meal plan note is made, nor a note
// made one, and every old one takes only what the app does to an
// archived note: archive, Trash, restore, unshare, garden hold. Nothing
// reads a plan note after the move, so a stale device's edit is refused
// rather than lost. Before the mark, plans are made and edited as ever.
describe('the meal plan fence and shut, once the plan has moved', () => {
  const { owner, seed } = within(() => registry);
  const MARK = 'users/owner/kitchenMoves/plan';
  const AT = 'users/owner/notes/meals-2026-12-07';
  const mark = () => ({ v: 1, run: 'run-1', movedAt: now(), updatedAt: now() });
  const stamp = () => ({ updatedAt: now(), updatedBy: 'user', deviceId: 'd2' });

  it('makes and edits plans as ever before the mark, and fences only that gardener', async () => {
    await assertSucceeds(owner().doc(AT).set(note('mealplan')));
    await assertSucceeds(
      owner()
        .doc(AT)
        .set({ body: '- [ ] Mon dinner: [[Dal]]\n', ...stamp() }, { merge: true }),
    );
    await seed('users/someone/kitchenMoves/plan', mark());
    await assertSucceeds(owner().doc('users/owner/notes/meals-2').set(note('mealplan')));
  });

  it('refuses a new plan note, or a note made one, once moved', async () => {
    await seed(MARK, mark());
    await assertFails(owner().doc(AT).set(note('mealplan')));
    await seed('users/owner/notes/n2', note('text'));
    await assertFails(
      owner().doc('users/owner/notes/n2').set({ kind: 'mealplan' }, { merge: true }),
    );
    // A written-out week is a plain note, made as ever.
    await assertSucceeds(owner().doc('users/owner/notes/n3').set(note('text')));
  });

  it('refuses an edit of an old plan’s text, title or kind once moved', async () => {
    await seed(AT, note('mealplan'));
    await seed(MARK, mark());
    const ref = owner().doc(AT);
    await assertFails(
      ref.set({ body: '- [x] Mon dinner: [[Dal]]\n', ...stamp() }, { merge: true }),
    );
    await assertFails(ref.set({ title: 'Meals', ...stamp() }, { merge: true }));
    await assertFails(ref.set({ kind: 'text', ...stamp() }, { merge: true }));
    await assertFails(ref.set({ ...note('mealplan'), body: 'x', ...stamp() }));
  });

  it('archives, holds, goes to Trash, is restored and deleted once moved', async () => {
    await seed(AT, { ...note('mealplan'), shareId: 'S'.repeat(22) });
    await seed(MARK, mark());
    const ref = owner().doc(AT);
    await assertSucceeds(ref.get());
    await assertSucceeds(ref.set({ archived: true, ...stamp() }, { merge: true }));
    await assertSucceeds(ref.set({ gardenHold: true, ...stamp() }, { merge: true }));
    await assertSucceeds(
      ref.set(
        { deletedAt: now(), shareId: firebase.firestore.FieldValue.delete(), ...stamp() },
        { merge: true },
      ),
    );
    await assertSucceeds(
      ref.set({ deletedAt: firebase.firestore.FieldValue.delete(), ...stamp() }, { merge: true }),
    );
    await assertSucceeds(ref.delete());
  });

  it('leaves every other note open once moved', async () => {
    await seed(MARK, mark());
    await seed('users/owner/notes/n1', note('text'));
    await assertSucceeds(
      owner()
        .doc('users/owner/notes/n1')
        .set({ body: 'x', ...stamp() }, { merge: true }),
    );
  });

  it('keeps the plan’s mark server only', async () => {
    await assertFails(owner().doc(MARK).set(mark()));
    await seed(MARK, mark());
    await assertFails(owner().doc(MARK).delete());
  });
});

// The week's slots (#392 stage 4b): a slot merged as its own key, so two
// devices plan offline and merge slot by slot; a week of slots alone,
// before anything is ticked; and every slot full with sealed notes.
describe('KitchenWeek, its slots', () => {
  const { owner } = within(() => registry);
  const W = '2026-12-07';
  const at = `users/owner/kitchenWeeks/${W}`;
  const slot = (over: object = {}) => ({ dishes: [{ recipe: 'r1' }], ...over });

  it('takes a week of slots alone, and a slot merged as its own key', async () => {
    const ref = owner().doc(at);
    await assertSucceeds(
      ref.set({ v: 1, start: W, slots: { 'Mon-dinner': slot() }, updatedAt: new Date() }),
    );
    await assertSucceeds(
      ref.set(
        {
          slots: { 'Tue-breakfast': slot({ notes: [SEALED_STAND_IN], made: true }) },
          updatedAt: new Date(),
        },
        { merge: true },
      ),
    );
    await assertSucceeds(
      ref.set({ slots: { 'Sun-prep': slot({ words: SEALED_STAND_IN }) } }, { merge: true }),
    );
    await assertSucceeds(
      ref.update({ 'slots.Mon-dinner.made': firebase.firestore.FieldValue.delete(), v: 1 }),
    );
  });

  it('refuses a slot key outside the week’s 28', async () => {
    await assertFails(
      owner()
        .doc(at)
        .set({ v: 1, start: W, slots: { 'Mon-supper': slot() }, updatedAt: new Date() }),
    );
  });
});
