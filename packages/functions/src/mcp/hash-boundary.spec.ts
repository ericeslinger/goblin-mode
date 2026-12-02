import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// Keyed hashes (2026-11-14): a hash of a note's text is stored or
// matched only through the helpers that key it for a sealed note
// (packages/schema/src/text-hash.ts): on the server through NoteCodec
// (`hashText`, `hashMatcher`, `itemHash`), in the app through
// `noteTextHash` and `noteTextHashMatches` where the key is at hand.
// This reads the functions' and the app's source and fails on a bare
// `textHash(`, or a hash of text made some other way, outside them. A
// guard, not a proof; the sealed specs check what each site stores.

const FUNCTIONS = fileURLToPath(new URL('..', import.meta.url));
const FRONTEND = fileURLToPath(new URL('../../../frontend/src', import.meta.url));
const SCHEMA = fileURLToPath(new URL('../../../schema/src', import.meta.url));

function sources(root: string, dir = root): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === 'node_modules' ? [] : sources(root, path);
    return name.endsWith('.ts') && !name.endsWith('.spec.ts') ? [relative(root, path)] : [];
  });
}
/**
 * The lines of `text` that hold code. A comment opened and closed on one
 * line is taken out and the code after it kept, so `/** x *\/ noteTextHash(`
 * is read (as in sealing-boundary.spec.ts since the review of #365,
 * 2026-12-02); a line that is then a comment (`//`, a line of a block
 * comment, or one opening it) is dropped. Strings are not parsed.
 */
const codeLines = (text: string) =>
  text
    .split('\n')
    .map((l) => l.replace(/\/\*.*?\*\//g, ''))
    .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l));
const code = (path: string) => codeLines(readFileSync(path, 'utf8'));
const where = (root: string, test: (line: string) => boolean) =>
  sources(root).filter((f) => code(join(root, f)).some(test));

/** The schema's helpers, called only where the key comes from. */
const HELPERS = /\b(?:noteTextHash|noteTextHashMatches|itemHash|refileNamesHash)\(/;

describe('the hash boundary', () => {
  it('names the plain textHash nowhere in the functions or the app', () => {
    const bare = (l: string) => /\btextHash\b/.test(l);
    expect(where(FUNCTIONS, bare)).toEqual([]);
    expect(where(FRONTEND, bare)).toEqual([]);
  });

  it('stores only keyed hashes: noteTextHash has no plain way out', () => {
    // Its plain form went on 2026-12-02 (#349 pass 2). Matching keeps
    // the plain kind (`noteTextHashMatches`), for a hash stored before
    // or an out-of-date app's `baseHash`; making one does not.
    const text = readFileSync(join(SCHEMA, 'text-hash.ts'), 'utf8');
    const at = text.indexOf('export function noteTextHash(');
    expect(at).toBeGreaterThan(-1);
    const fn = text.slice(at, text.indexOf('\n}\n', at));
    expect(fn).not.toMatch(/\btextHash\(|plain|\bform\b/);
    expect(fn).toMatch(/keyedHex\(/);
  });

  it('calls the schema’s hash helpers on the server only in the codec', () => {
    // `codec.itemHash(` and `this.codec.hashText(` are the codec's own.
    const helper = (l: string) => HELPERS.test(l.replace(/\.(?:itemHash)\(/g, '.x('));
    expect(where(FUNCTIONS, helper)).toEqual(['mcp/note-text.ts']);
  });

  it('reads the code after a one-line comment, and no comment', () => {
    const calls = (text: string) => codeLines(text).some((l) => HELPERS.test(l));
    // Behind a comment that closes on its line, a call is still read:
    // each a form the filter before #365 dropped (review of #368).
    const oldCalls = (text: string) =>
      text
        .split('\n')
        .filter((l) => !/^\s*(\/\/|\*|\/\*\*)/.test(l))
        .some((l) => HELPERS.test(l));
    const hidden = [
      `/** x */ const h = noteTextHash(key, aad, text);`,
      `  /** sealed */ noteTextHashMatches(key, aad, text, h);`,
      `/** the item's */ const h = itemHash(key, line);`,
    ];
    for (const p of hidden) {
      expect(calls(p), p).toBe(true);
      expect(oldCalls(p), p).toBe(false);
    }
    // A line that is only a comment is not.
    const comments = [
      `// noteTextHash(key, aad, text)`,
      `/** noteTextHash(key, aad, text) */`,
      `/**\n * noteTextHash(key, aad, text)\n */`,
      `/* refileNamesHash(\n   key, names) */`,
    ];
    for (const p of comments) expect(calls(p), p).toBe(false);
  });

  it('calls them in the app only where a note’s key is at hand', () => {
    expect(where(FRONTEND, (l) => HELPERS.test(l)).sort()).toEqual([
      'app/claude/run-changes.ts',
      'app/notes/notes.service.ts',
    ]);
  });

  it('makes no hash of text some other way, outside the places that hash secrets', () => {
    const hashing = (l: string) => /\bcreateH(?:ash|mac)\(|subtle\.digest\(/.test(l);
    // OAuth codes and tokens, and the local key sealer's secret: no note text.
    expect(where(FUNCTIONS, hashing).sort()).toEqual(['keys/local-sealer.ts', 'oauth/core.ts']);
    expect(where(FRONTEND, hashing)).toEqual([]);
  });
});
