import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RECORDS, isCollectionHome, paths } from '@mossgoblin/schema';
import { describe, expect, it } from 'vitest';

// The app's records seam (2026-12-05, review of #395): a registered
// record's documents are written by RecordStores alone
// (`app/data/records.ts`), which stamps the version, seals, never sends
// an empty map and holds writes for the key. This reads the app's
// source and fails where another file names a registered collection's
// path, so a `DB.set` or `DB.update` around the store cannot be written
// without a spec saying so. Habits kept the writer they had before the
// registry (HabitsService, whose answers are padded, `sealedBy`). A
// guard, not a proof; the store's specs check what it writes. The
// server's side is note-boundary.spec.ts, The records seam.

const FRONTEND = fileURLToPath(new URL('../../../frontend/src', import.meta.url));

function sources(root: string, dir = root): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === 'node_modules' ? [] : sources(root, path);
    return name.endsWith('.ts') && !name.endsWith('.spec.ts') ? [relative(root, path)] : [];
  });
}

/** The lines of `text` that hold code: comments taken out, as sealing-boundary.spec.ts reads. */
const codeLines = (text: string) =>
  text
    .split('\n')
    .map((l) => l.replace(/\/\*.*?\*\//g, ''))
    .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l));

/** The store, and the spec support that fakes the server's documents. */
const SEAM = 'app/data/records.ts';
const SPEC_SUPPORT = 'app/testing/';

/** Registered collections written before the registry, and the file that still writes each. */
const WRITERS_BEFORE_REGISTRY: Record<string, string> = {
  habits: 'app/habits/habits.service.ts',
  habitLogs: 'app/habits/habits.service.ts',
};

const COLLECTIONS = RECORDS.flatMap((d) => (isCollectionHome(d.home) ? [d.home.collection] : []));

/**
 * Whether `line` names collection `c`'s path: a `paths` helper of it
 * (the collection's name, or one document's, singular), or a path
 * written out (`users/${uid}/c`).
 */
function namesPath(line: string, c: string): boolean {
  const one = c.replace(/s$/, '');
  return (
    new RegExp(`\\bpaths\\.(?:${c}|${one})\\s*\\(`).test(line) ||
    new RegExp(`users\\/[^'"\`]*\\/${c}(?![A-Za-z0-9])`).test(line)
  );
}

describe('the app’s records seam', () => {
  const files = sources(FRONTEND).filter((f) => !f.startsWith(SPEC_SUPPORT));
  const code = new Map(files.map((f) => [f, codeLines(readFileSync(join(FRONTEND, f), 'utf8'))]));

  it('reads a path however it is written', () => {
    expect(namesPath('this.db.set(paths.shelf(uid, id), data)', 'shelves')).toBe(false);
    expect(namesPath('this.db.set(paths.shelve(uid, id), data)', 'shelves')).toBe(true);
    expect(namesPath('this.db.update(paths.shelves(uid) + "/" + id, d)', 'shelves')).toBe(true);
    expect(namesPath('this.db.set(`users/${uid}/shelves/${id}`, d)', 'shelves')).toBe(true);
    expect(namesPath("link: '/habits'", 'habits')).toBe(false);
  });

  it('lets only the store name a registered collection, but for habits’ own writer', () => {
    for (const c of Object.keys(WRITERS_BEFORE_REGISTRY)) expect(COLLECTIONS).toContain(c);
    for (const c of COLLECTIONS) {
      const allowed = [SEAM, WRITERS_BEFORE_REGISTRY[c]].filter(Boolean);
      const naming = files.filter(
        (f) => !allowed.includes(f) && code.get(f)!.some((l) => namesPath(l, c)),
      );
      expect(naming, `files naming ${c}`).toEqual([]);
    }
  });

  it('gives no registered record but habits a `paths` helper', () => {
    const helpers = Object.keys(paths);
    for (const c of COLLECTIONS.filter((c) => !(c in WRITERS_BEFORE_REGISTRY))) {
      expect(helpers).not.toContain(c);
      expect(helpers).not.toContain(c.replace(/s$/, ''));
    }
  });

  it('writes from the store only as merges and batches of them', () => {
    const lines = code.get(SEAM)!;
    const writes = lines.flatMap((l) => [...l.matchAll(/\bthis\.db\.(\w+)\(/g)].map((m) => m[1]));
    // getDoc reads a document from the cache before stamping its version
    // (`stampOnceRead`, review of #395, 2026-12-05); getDocs reads
    // records once (`readOnce`, review of #400, 2026-12-06). Neither writes.
    expect([...new Set(writes)].sort()).toEqual([
      'commit',
      'deleteField',
      'getDoc',
      'getDocs',
      'listenDoc',
      'listenDocs',
      'set',
    ]);
    const sets = lines.filter((l) => /\bthis\.db\.set\(/.test(l));
    for (const l of sets) expect(l).toMatch(/\{ merge: true \}\)/);
    expect(lines.join('\n')).toMatch(/return \{ path: .*, data, merge: true \};/);
  });
});
