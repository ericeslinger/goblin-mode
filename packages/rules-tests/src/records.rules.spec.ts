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
import { RECORDS, isCollectionHome } from '@mossgoblin/schema';

// The records registry's rules (2026-12-05, #392; DESIGN.md, Records and
// note meta), table-driven: every registered collection record gets
// these cases by being registered. Module-specific cases stay in
// firestore.rules.spec.ts. Runs inside `npm run e2e`, against the e2e
// Firestore emulator, under a project id of its own.
let env: RulesTestEnvironment;

beforeAll(async () => {
  const [host, port] = (process.env['FIRESTORE_EMULATOR_HOST'] ?? '127.0.0.1:8180').split(':');
  env = await initializeTestEnvironment({
    projectId: 'demo-mossgoblin-records',
    firestore: {
      rules: readFileSync(new URL('../../../firestore.rules', import.meta.url), 'utf8'),
      host,
      port: Number(port),
    },
  });
});

beforeEach(() => env.clearFirestore());
afterAll(() => env.cleanup());

const owner = () => env.authenticatedContext('owner').firestore();
const intruder = () => env.authenticatedContext('intruder').firestore();
const anonymous = () => env.unauthenticatedContext().firestore();
const now = () => firebase.firestore.Timestamp.now();

async function seed(path: string, data: object): Promise<void> {
  await env.withSecurityRulesDisabled((ctx) => ctx.firestore().doc(path).set(data));
}

for (const def of RECORDS) {
  const home = def.home;
  if (!isCollectionHome(home)) continue;
  const at = (id: string) => `users/owner/${home.collection}/${id}`;
  const example = () => def.example(now);

  describe(`${def.name} (${home.collection}), from the registry`, () => {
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

    it.runIf(def.version >= 1)('never lowers v', async () => {
      const { id, data } = example();
      const ref = owner().doc(at(id));
      await seed(at(id), { ...data, v: def.version + 1 });
      await assertFails(ref.set({ ...data, v: def.version }, { merge: true }));
      const { v: _v, ...unversioned } = data;
      await assertFails(ref.set(unversioned));
      // A merge that leaves v alone keeps it.
      const [other] = Object.keys(unversioned);
      await assertSucceeds(ref.set({ [other]: unversioned[other] }, { merge: true }));
    });

    it('takes its worst-case writes, within the expressions a request may evaluate', async () => {
      const { id, writes } = def.worstCase(now);
      const ref = owner().doc(at(id));
      for (const w of writes) await assertSucceeds(ref.set(w, { merge: true }));
    });
  });
}

describe('the cutover fence, from the registry', () => {
  const fenced = [...new Set(RECORDS.flatMap((d) => d.fences))];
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

  it('refuses a new note of a fenced kind, or a note made one; reads, edits and deletes old ones', async () => {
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
  });

  it('lets every other kind be made', async () => {
    for (const kind of ['text', 'recipe', 'mealplan', 'pantry'].filter(
      (k) => !fenced.includes(k as never),
    )) {
      await assertSucceeds(owner().doc(`users/owner/notes/${kind}`).set(note(kind)));
    }
  });

  it('refuses meta on a note while no meta kind is registered', async () => {
    await assertFails(
      owner()
        .doc('users/owner/notes/n1')
        .set({ ...note('recipe'), meta: { recipe: { v: 1 } } }),
    );
  });
});
