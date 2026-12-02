import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SEALED_FIELDS } from '@mossgoblin/schema';
import { describe, expect, it } from 'vitest';

// Always sealed (2026-11-15; from the gardener's switch the same day):
// every direct write of note text goes through the sealing helper. On
// the server that is `sealFields` (mcp/note-text.ts), which seals every
// sealed field it is given, and nothing decides a plain form or reads a
// setting to do so. In the app it is the write seam (`sealWrite`,
// notes.service.ts) every NotesService write goes through. This reads
// the functions' and the app's source and fails where a writer would
// seal, or write note text, around that helper. A guard, not a proof;
// the sealing specs check what each writer stores.

const FUNCTIONS = fileURLToPath(new URL('..', import.meta.url));
const FRONTEND = fileURLToPath(new URL('../../../frontend/src', import.meta.url));

function sources(root: string, dir = root): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === 'node_modules' ? [] : sources(root, path);
    return name.endsWith('.ts') && !name.endsWith('.spec.ts') ? [relative(root, path)] : [];
  });
}
/**
 * The lines of `text` that hold code. A comment opened and closed on one
 * line is taken out and the code after it kept, so `/** x *\/ inject(...)`
 * is read (review of #365, 2026-12-02); a line that is then a comment
 * (`//`, a line of a block comment, or one opening it) is dropped.
 * Strings are not parsed.
 */
const codeLines = (text: string) =>
  text
    .split('\n')
    .map((l) => l.replace(/\/\*.*?\*\//g, ''))
    .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l));
const code = (path: string) => codeLines(readFileSync(path, 'utf8'));
const where = (root: string, test: (line: string) => boolean) =>
  sources(root)
    .filter((f) => code(join(root, f)).some(test))
    .sort();

/**
 * How many times `text` asks for the raw notes seam: `inject(NOTES_API)`
 * with a type argument, more arguments, a namespace, or an injector's
 * `get`, over lines.
 */
const injectsNotesApi = (text: string) =>
  text.match(/(?:\binject|\.get)\s*(?:<[^()]*?>\s*)?\(\s*(?:[\w$]+\.)*NOTES_API\b(?![\w$])/g)
    ?.length ?? 0;
/** The app's non-spec files that may name NOTES_API: where it is defined and held. */
const NAMES_NOTES_API = ['app/notes/notes.service.ts'];
/** Files under `app/testing/` that provide a fake NOTES_API; none yet. */
const FAKES_OF_NOTES_API: string[] = [];

/** `notes.service.ts` as an import names it, from anywhere in the app. */
const SERVICE = String.raw`['"](?:\.{1,2}/)+(?:[\w-]+/)*notes\.service(?:\.[jt]s)?['"]`;
/**
 * Whether `text` imports notes.service.ts at runtime: any import or
 * re-export of it but `import type` and `export type`, an import for
 * its side effects, or a dynamic import or require.
 */
const importsService = (text: string) =>
  new RegExp(
    String.raw`\b(?:import|export)\s+(?!type\b)[^;]*?\bfrom\s*${SERVICE}|\bimport\s*\(?\s*${SERVICE}|\brequire\s*\(\s*${SERVICE}`,
  ).test(text);
/** Whether `text` imports the Firestore SDK in any form, its types included. */
const importsFirestore = (text: string) =>
  /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)['"](?:firebase|@firebase|@angular\/fire)\/firestore(?:\/[\w-]+)?['"]/.test(
    text,
  );

/** Every top-level field that holds a sealed field: `source` holds `source.text`. */
const SEALED_KEYS = [...new Set(SEALED_FIELDS.map((f) => f.split('.')[0]))].join('|');
/** A sealed field written by name: `body: ...`, `'title': ...`, `update['body'] = ...`, shorthand `{ body }`. */
const SEALED_KEY = new RegExp(
  `(?:^|[\\s{,])(?:${SEALED_KEYS})\\s*[:,}]|\\[\\s*'(?:${SEALED_KEYS})(?:\\.text)?'\\s*\\]\\s*=|['"](?:${SEALED_KEYS})(?:\\.text)?['"]\\s*:`,
);
/** What names a note document: its path, the notes collection, or a fixed note's id. */
const NOTE_DOC = /paths\.note\(|paths\.notes\(|notes\(\)|notesCol|CONTEXT_ID|PANTRY_ID|FISH_ID/;

/** The call starting on line `i`, to its closing parenthesis. */
function statement(lines: string[], i: number): string {
  let depth = 0;
  const out: string[] = [];
  for (let j = i; j < lines.length && j < i + 60; j++) {
    out.push(lines[j]);
    for (const c of lines[j]) depth += c === '(' ? 1 : c === ')' ? -1 : 0;
    if (depth <= 0) break;
  }
  return out.join('\n');
}

/** The first comma of `call` outside brackets: the end of its first argument. */
function topLevelComma(call: string): number {
  let depth = 0;
  for (let i = 0; i < call.length; i++) {
    const c = call[i];
    if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) depth--;
    else if (c === ',' && depth === 0) return i;
  }
  return call.length;
}

/** Where `name` was last given a value or declared, at or before line `at`. */
function definitionOf(lines: string[], name: string, at: number) {
  const re = new RegExp(
    `\\b(?:const|let)\\s+(?:\\{[^}]*\\b${name}\\b[^}]*\\}|${name}\\b)|\\b${name}\\s*:\\s*\\w|^\\s*${name}\\s*=[^=]`,
  );
  for (let i = at; i >= 0; i--) if (re.test(lines[i])) return { i, text: statement(lines, i) };
  return undefined;
}

/** The expression a `.method(` at `dot` is called on: walked back over names, dots and calls. */
function receiverAt(text: string, dot: number): string {
  let i = dot;
  for (;;) {
    let j = i;
    while (j > 0 && /\s/.test(text[j - 1])) j--;
    if (text[j - 1] === ')') {
      let depth = 0;
      let k = j - 1;
      for (; k >= 0; k--) {
        if (text[k] === ')') depth++;
        else if (text[k] === '(' && --depth === 0) break;
      }
      j = k;
    }
    let k = j;
    while (k > 0 && /[\w$!?]/.test(text[k - 1])) k--;
    if (k === j && text[j] !== '(') return text.slice(i, dot).trim();
    i = k;
    let b = i;
    while (b > 0 && /\s/.test(text[b - 1])) b--;
    if (text[b - 1] !== '.') return text.slice(i, dot).trim();
    i = b - 1;
  }
}

/** The arguments of the call whose `(` is at `open`, split at top-level commas. */
function argsAt(text: string, open: number): string[] {
  const out: string[] = [];
  let depth = 0;
  let from = open + 1;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) {
      if (--depth === 0) {
        out.push(text.slice(from, i).trim());
        break;
      }
    } else if (c === ',' && depth === 1) {
      out.push(text.slice(from, i).trim());
      from = i + 1;
    }
  }
  return out.filter(Boolean);
}

/**
 * The direct Firestore writes in `source` (`.create(`, `.set(`,
 * `.update(` or `.add(`, on a transaction, a batch, a ref or a chain
 * such as `db.doc(paths.note(uid, id)).update(`, whatever the receiver
 * is called) that land on a note document or the notes collection, or
 * on a ref handed in as a DocumentReference, and carry a sealed field,
 * a parsed note or a variable built with one, without going through
 * `sealFields`. A guard, not a proof: a value built in another function
 * and passed in is not followed.
 */
function directNoteWrites(source: string): string[] {
  const lines = source.split('\n').map((l) => (/^\s*(\/\/|\*)/.test(l) ? '' : l));
  const text = lines.join('\n');
  const lineAt = (at: number) => text.slice(0, at).split('\n').length - 1;
  /** What `expr` names: its definition when it is a bare name, with itself. */
  const about = (expr: string, at: number) =>
    `${expr}\n${/^\w+$/.test(expr) ? (definitionOf(lines, expr, at)?.text ?? '') : ''}`;
  const isNote = (expr: string, at: number) => {
    const known = about(expr, at);
    return NOTE_DOC.test(known) || /:\s*DocumentReference/.test(known);
  };
  const found: string[] = [];
  for (const m of text.matchAll(/\.\s*(create|set|update|add)\(/g)) {
    const at = lineAt(m.index);
    const receiver = receiverAt(text, m.index);
    const args = argsAt(text, m.index + m[0].length - 1);
    if (!receiver || !args.length) continue;
    // A writer (transaction, batch) takes the ref first, then the data;
    // a ref or a collection takes the data. Told by the arguments, not
    // by the receiver's name.
    const writer =
      m[1] !== 'add' && args.length >= 2 && !/^[{[]/.test(args[0]) && isNote(args[0], at);
    const target = writer ? args[0] : receiver;
    const data = writer ? args[1] : args[0];
    if (!isNote(target, at)) continue;
    if (/^await sealFields\(/.test(data)) continue;
    let held = data;
    const name = /^(\w+)$/.exec(data)?.[1];
    if (name) {
      const d = definitionOf(lines, name, at);
      if (d && /=\s*await sealFields\(/.test(d.text)) continue;
      if (d) held = lines.slice(d.i, at + 1).join('\n');
    }
    const spread = /^\{\s*\.\.\.(\w+)/.exec(data)?.[1];
    if (spread) {
      const d = definitionOf(lines, spread, at);
      if (d) held += `\n${lines.slice(d.i, at + 1).join('\n')}`;
    }
    const plainText = held.replace(/['"]?[\w.]+['"]?\s*:\s*FieldValue\.delete\(\)/g, '');
    if (/Note\.parse\(/.test(data) || SEALED_KEY.test(plainText)) {
      found.push(lines[at].trim() || text.slice(m.index, m.index + 60).trim());
    }
  }
  return found;
}

describe('the sealing boundary', () => {
  it('names no plain form on the server, and reads no sealing setting', () => {
    // PLAIN or PLAIN_FORMS handed to a writer would choose plain; nothing
    // may, since every write is sealed.
    const plain = (l: string) => /\bPLAIN(?:_FORMS)?\b|\bwrittenForms\(/.test(l);
    expect(where(FUNCTIONS, plain)).toEqual([]);
    // The gardener's switch is gone: nothing reads it to decide (its
    // stored field is kept only so old documents still validate).
    const setting = (l: string) => /sealNotes|sealingOn|sealingIn/.test(l);
    expect(where(FUNCTIONS, setting)).toEqual([]);
  });

  it('seals note text on the server only in the codec, and History’s copies always', () => {
    // `sealText(` is the library's; `codec.seal(` the codec's own, which
    // sealFields calls for every field, and History's and a replaced
    // text's copies (`keptForm`) for every plain value.
    const raw = (l: string) => /\bsealText\(/.test(l);
    expect(where(FUNCTIONS, raw)).toEqual(['mcp/note-text.ts']);
    const codec = (l: string) => /\bcodec\.seal\(/.test(l);
    expect(where(FUNCTIONS, codec)).toEqual(['mcp/note-text.ts', 'notes/firestore-store.ts']);
    const kept = readFileSync(join(FUNCTIONS, 'notes/firestore-store.ts'), 'utf8');
    expect(kept).toMatch(
      /async function keptForm[\s\S]*?if \(isSealed\(value\)\) return value;[\s\S]*?codec\.seal\(/,
    );
  });

  it('seals every field a write holds in sealFields, with no form to choose plain', () => {
    const text = readFileSync(join(FUNCTIONS, 'mcp/note-text.ts'), 'utf8');
    const body = text.slice(text.indexOf('export async function sealFields('));
    const fn = body.slice(0, body.indexOf('\n}\n'));
    expect(fn).toMatch(/return codec\.seal\(noteId, field, text\);/);
    expect(fn).not.toMatch(/plain/);
    // The codec's own seal has no plain way out.
    const seal = text.slice(text.indexOf('  async seal('));
    expect(seal.slice(0, seal.indexOf('\n  }\n'))).not.toMatch(/plain/);
  });

  it('writes no note document directly with note text, but through sealFields', () => {
    const flagged = sources(FUNCTIONS).flatMap((f) =>
      directNoteWrites(readFileSync(join(FUNCTIONS, f), 'utf8')).map((l) => `${f}: ${l}`),
    );
    expect(flagged).toEqual([]);
    // What it is for: the writes that slipped past it before are caught.
    const planted = [
      // The put back's context note, made with no form decided (review on #276).
      `async function f(tx: Transaction, ref: DocumentReference) {\n  tx.create(\n    ref,\n    Note.parse({ kind: 'context', body, title: 'Context for Claude' }),\n  );\n}`,
      `const ref = db.doc(paths.note(uid, id));\nawait ref.update({ title, titleSource: 'llm' });`,
      `const update: Data = { updatedAt: now };\nupdate['body'] = next;\ntx.update(this.notes().doc(id), update);`,
      `batch.set(notesCol.doc(id), { ...base, instructions: text });`,
      // Chained onto a note path or the notes collection (re-review on #276).
      `await db.doc(paths.note(uid, id)).update({ body });`,
      `await db\n  .doc(paths.note(uid, id))\n  .set({ title: next }, { merge: true });`,
      `await db.collection(paths.notes(uid)).doc(id).create(Note.parse(made));`,
      `await this.notes().add({ kind: 'text', body: words });`,
      // Whatever the writer is called.
      `await db.runTransaction(async (txn) => {\n  txn.update(db.doc(paths.note(uid, id)), { sendAsk: ask });\n});`,
      `const ops = db.batch();\nops.set(this.notes().doc(id), { synonyms: names });`,
    ];
    for (const p of planted) expect(directNoteWrites(p), p).not.toEqual([]);
    // And what it lets through: sealed writes, and writes with no note text.
    const fine = [
      `tx.update(ref, await sealFields(codec, ref.id, update));`,
      `const ref = db.doc(paths.note(uid, id));\nawait ref.update({ archived: true, sendAsk: FieldValue.delete() });`,
      `const out = await sealFields(this.codec, ref.id, data);\nwriter.set(ref, out);`,
      `batch.update(feedRef, { noteId: id, title: 'x' });`,
      `await db.doc(paths.note(uid, id)).update({ archived: true });`,
      `await db.doc(paths.run(uid, id)).set({ outcome, title: 'x' });`,
      `await db.collection(paths.notes(uid)).doc(id).update(await sealFields(codec, id, d));`,
      `const names = new Map<string, string>();\nnames.set(normalizeName(title), id);`,
      `txn.update(db.doc(paths.note(uid, id)), { settledAt: now });`,
    ];
    for (const p of fine) expect(directNoteWrites(p), p).toEqual([]);
  });

  it('seals note text in the app only at the write seam and its kept writes', () => {
    const raw = (l: string) => /\bsealText\(/.test(l);
    expect(where(FRONTEND, raw)).toEqual(['app/notes/notes.service.ts']);
    // Nothing in the app chooses a plain form, or reads a sealing setting;
    // the key service only clears what the old switch left on the device.
    const decides = (l: string) =>
      /\bwrittenForms\(|\bPLAIN_FORMS\b|sealNotes|NOTE_SEALING/.test(l);
    expect(where(FRONTEND, decides)).toEqual(['app/notes/note-key.service.ts']);
    const keys = code(join(FRONTEND, 'app/notes/note-key.service.ts')).filter(decides);
    expect(keys).toEqual([`export const OLD_SEALING_PREFIX = 'goblin.sealNotes.';`]);
    const service = readFileSync(join(FRONTEND, 'app/notes/notes.service.ts'), 'utf8');
    // Every NotesService write goes through the seam that seals it.
    expect(service).toMatch(
      /private readonly api = refusingLocked\(\s*sealingNotes\(inject\(NOTES_API\)/,
    );
    expect(service.match(/inject\(NOTES_API\)/g)).toHaveLength(1);
    // The seam seals every sealed field a write holds, or refuses it.
    const seam = service.slice(service.indexOf('  private sealWrite('));
    const body = seam.slice(0, seam.indexOf('\n  }\n'));
    expect(body).toMatch(/for \(const field of SEALED_FIELDS\)/);
    expect(body).toMatch(/isSealed\(v\) \? v : sealText\(key, aad, v\)/);
    expect(body).toMatch(/if \(!key\) \{[\s\S]*?throw new KeyWaitError/);
    expect(body).not.toMatch(/plain/);
  });

  // The raw notes seam, NOTES_API, writes note text as it is given:
  // only NotesService may hold it, and only wrapped in the seal, so no
  // module (a region moved out of the service, a new service) can write
  // notes around `sealWrite` (#349, 2026-12-02). Naming the token at all
  // is limited to the files listed above, so a new one is a deliberate
  // edit of this spec.
  it('injects the raw notes seam only in NotesService, wrapped in the seal', () => {
    const text = (f: string) => code(join(FRONTEND, f)).join('\n');
    const injecting = sources(FRONTEND).filter((f) => injectsNotesApi(text(f)) > 0);
    expect(injecting).toEqual(['app/notes/notes.service.ts']);
    const service = text('app/notes/notes.service.ts');
    expect(injectsNotesApi(service)).toBe(1);
    // That one is the sealed field's.
    expect(
      service.match(/private readonly api = refusingLocked\(\s*sealingNotes\(inject\(NOTES_API\)/g),
    ).toHaveLength(1);
    const naming = sources(FRONTEND).filter((f) => /\bNOTES_API\b/.test(text(f)));
    expect(naming.sort()).toEqual([...NAMES_NOTES_API, ...FAKES_OF_NOTES_API].sort());
    for (const f of FAKES_OF_NOTES_API) expect(f).toMatch(/^app\/testing\//);

    // What it is for: every way the code could ask for the token.
    const planted = [
      `private readonly raw = inject(NOTES_API);`,
      `private readonly raw = inject(NOTES_API, { optional: true });`,
      `const raw = inject<NotesApi>(NOTES_API);`,
      `const raw = inject<Readonly<NotesApi>>(\n    NOTES_API,\n  );`,
      `const raw = inject (NOTES_API);`,
      `const raw = this.injector.get(NOTES_API);`,
      `const raw = injector.get<NotesApi>(NOTES_API, undefined);`,
      `const raw = inject(notes.NOTES_API);`,
    ];
    for (const p of planted) expect(injectsNotesApi(p), p).toBe(1);
    // Behind a comment that closes on its line, it is still read (review
    // of #365); a line that is only a comment is not.
    const hidden = [`/** x */ inject(NOTES_API);`, `/* x */ const a = inject(NOTES_API);`];
    for (const p of hidden) expect(injectsNotesApi(codeLines(p).join('\n')), p).toBe(1);
    const comments = [
      `// inject(NOTES_API);`,
      `/** inject(NOTES_API) */`,
      `/**\n * inject(NOTES_API);\n */`,
    ];
    for (const p of comments) expect(injectsNotesApi(codeLines(p).join('\n')), p).toBe(0);
    const fine = [
      `private readonly notes = inject(NotesService);`,
      `{ provide: NOTES_API, useValue: api }`,
      `const raw = inject(NOTES_API_KEY);`,
      `const raw = reinject(NOTES_API);`,
    ];
    for (const p of fine) expect(injectsNotesApi(p), p).toBe(0);
  });

  // The modules NotesService hands its context to (notes/notes-context.ts,
  // #349 pass 4, 2026-12-02) write only through it: no Firestore SDK of
  // their own, not even its types, and no runtime import of
  // notes.service.ts, where the raw seam is. The context's api, the
  // class's sealed one, is then their only way to a write. Type imports
  // of notes.service.ts (`import type`) are fine: they run nothing.
  it('lets the modules over NotesContext write only through it', () => {
    const text = (f: string) => code(join(FRONTEND, f)).join('\n');
    const modules = sources(FRONTEND).filter(
      (f) => f !== 'app/notes/notes.service.ts' && /\bNotesContext\b/.test(text(f)),
    );
    // Not vacuous: the context and the first module over it are read.
    expect(modules).toContain('app/notes/notes-context.ts');
    expect(modules).toContain('app/notes/note-shares.ts');
    const flagged = modules.filter((f) => importsFirestore(text(f)) || importsService(text(f)));
    expect(flagged).toEqual([]);

    // What it is for: each way a module could reach the SDK or the raw seam.
    const planted = [
      `import { NOTES_API } from './notes.service';`,
      `import {\n  type BatchWrite,\n  NotesService,\n} from './notes.service';`,
      `import { type BatchWrite } from './notes.service';`,
      `import { NotesService } from '../notes/notes.service';`,
      `export { report } from './notes.service';`,
      `export * from './notes.service';`,
      `import './notes.service';`,
      `const s = await import('./notes.service');`,
      `const s = require('./notes.service.ts');`,
      `import { writeBatch } from 'firebase/firestore';`,
      `import type { Firestore } from 'firebase/firestore';`,
      `import * as fs from 'firebase/firestore/lite';`,
      `const { setDoc } = await import('firebase/firestore');`,
      `import { doc } from '@firebase/firestore';`,
    ];
    for (const p of planted) expect(importsFirestore(p) || importsService(p), p).toBe(true);
    const fine = [
      `import type { BatchWrite } from './notes.service';`,
      `import type {\n  BatchWrite,\n  NotesApi,\n} from './notes.service';`,
      `export type { BatchWrite } from './notes.service';`,
      `import type { NoteRecord } from './note-record';\nimport { paths } from '@mossgoblin/schema';`,
      `import { NoteKeyService } from './note-key.service';`,
      `import { shareCopyOf } from '../public-copy/share-copy';`,
      `import type { FirebaseHandles } from '../firebase';`,
    ];
    for (const p of fine) expect(importsFirestore(p) || importsService(p), p).toBe(false);
  });

  it('writes no note document in the app but through NotesService', () => {
    const notePath = (l: string) => /paths\.note\(|paths\.notes\(/.test(l);
    const writes = (l: string) =>
      /\b(?:setDoc|updateDoc|addDoc|writeBatch|runTransaction)\(/.test(l);
    const both = sources(FRONTEND).filter((f) => {
      const lines = code(join(FRONTEND, f));
      return lines.some(notePath) && lines.some(writes);
    });
    expect(both).toEqual(['app/notes/notes.service.ts']);
  });
});
