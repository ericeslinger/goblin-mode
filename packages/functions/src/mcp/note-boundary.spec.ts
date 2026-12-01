import { readFileSync, readdirSync } from 'node:fs';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

// Note encryption step 3b (2026-11-12): the tools read and write note
// documents only through the note text boundary in tools.ts (readNote,
// readNotes, queryNotes, writeNote), which opens and seals body and
// title, and since 2026-11-13 every sealed field (SEALED_FIELDS). This
// reads the source and fails on a Firestore read or write outside it
// that is not plainly about another collection, or a stored value read
// off a NoteSnap, so a new tool cannot reach a note's raw text by
// accident. A guard, not a proof: the specs in note-text.spec.ts check
// what the boundary does.
//
// Since 2026-12-01 (#349 pass 4) it reads tools.ts and every module
// file under mcp/tools/ (the directory, so a later slice is covered
// without another edit). In a module `ctx.` stands where `this.` stood
// in tools.ts, and a moved collection helper is called as `habits(ctx)`;
// a module reads every line, as it holds no part of the boundary.
const source = readFileSync(new URL('./tools.ts', import.meta.url), 'utf8');

const TOOLS_DIR = new URL('./tools/', import.meta.url);
/** The module files under mcp/tools/, specs aside, by name. */
const modules = readdirSync(TOOLS_DIR)
  .filter((f) => f.endsWith('.ts') && !f.endsWith('.spec.ts'))
  .sort()
  .map((name) => ({ name, source: readFileSync(new URL(name, TOOLS_DIR), 'utf8') }));

/**
 * The collection helpers a module defines for itself, each of the
 * collection it names (checked below), so a call of one is about
 * another collection than the notes. A later slice adds its own
 * (the third, 2026-12-01: attachments, feeds and feedItems, each named
 * as its `paths` function is).
 */
const MODULE_COLLECTIONS = ['habits', 'habitLogs', 'attachments', 'feeds', 'feedItems'] as const;

/** The one shape a module collection helper may take. */
const helperShape = (name: string) =>
  `function ${name}(ctx: ToolsContext) {\n  return ctx.db.collection(paths.${name}(ctx.uid));\n}`;

/**
 * For each name in MODULE_COLLECTIONS, what is wrong with it across
 * `files` (the module files by default): the compiler parses and binds
 * them (no type check, no imports followed), so a call resolves to the
 * declaration its scope gives it.
 */
function collectionHelpers(files: { name: string; source: string }[] = modules) {
  const host = ts.createCompilerHost({});
  const texts = new Map(files.map((f) => [`/tools/${f.name}`, f.source]));
  host.getSourceFile = (fileName, version) => {
    const text = texts.get(fileName);
    return text === undefined ? undefined : ts.createSourceFile(fileName, text, version, true);
  };
  host.fileExists = (fileName) => texts.has(fileName);
  host.readFile = (fileName) => texts.get(fileName);
  const program = ts.createProgram(
    [...texts.keys()],
    { noResolve: true, noLib: true, types: [] },
    host,
  );
  const checker = program.getTypeChecker();
  const sources = program.getSourceFiles().filter((sf) => texts.has(sf.fileName));
  return MODULE_COLLECTIONS.map((name) => {
    const problems: string[] = [];
    const where = (n: ts.Node) =>
      `${n.getSourceFile().fileName}:${n.getSourceFile().getLineAndCharacterOfPosition(n.getStart()).line + 1}`;
    // Every declaration of the name at the top of a module.
    const top = sources.flatMap((sf) =>
      sf.statements.filter(
        (st) =>
          (ts.isFunctionDeclaration(st) && st.name?.text === name) ||
          (ts.isVariableStatement(st) &&
            st.declarationList.declarations.some(
              (d) => ts.isIdentifier(d.name) && d.name.text === name,
            )) ||
          (ts.isClassDeclaration(st) && st.name?.text === name),
      ),
    );
    const exact = top.filter((st) => st.getText() === helperShape(name));
    if (exact.length !== 1)
      problems.push(`${exact.length} definitions of ${name} in the one shape, not 1`);
    for (const st of top)
      if (!exact.includes(st)) problems.push(`${where(st)}: ${name} declared another way`);
    // Every call by the name resolves to the one definition.
    const visit = (n: ts.Node): void => {
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === name) {
        const decls = checker.getSymbolAtLocation(n.expression)?.declarations ?? [];
        if (exact.length !== 1 || decls.length !== 1 || (decls[0] as ts.Node) !== exact[0])
          problems.push(`${where(n)}: ${name}(...) is not the one definition`);
      }
      ts.forEachChild(n, visit);
    };
    sources.forEach(visit);
    return { name, problems };
  });
}

/** tools.ts without the boundary itself, and without checkParent (below). */
function outsideBoundary(): string[] {
  const start = source.indexOf('// The note text boundary (2026-11-12).');
  const end = source.indexOf('// End of the note text boundary.');
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  // checkParent is exported for put back and reads only a project's
  // filing, never its text.
  const pStart = source.indexOf('export async function checkParent(');
  const pEnd = source.indexOf('\n}\n', pStart);
  expect(pStart).toBeGreaterThan(0);
  return [source.slice(0, pStart), source.slice(pEnd, start), source.slice(end)].flatMap((part) =>
    part.split('\n'),
  );
}

/**
 * The patterns for one file: `this` is the receiver in tools.ts, `ctx`
 * in a module, each held to the same rules as the other.
 */
function rulesFor(recv: 'this' | 'ctx') {
  // A bare call only: `other.habits(ctx)` is not the module's helper,
  // and the compiler check below sees bare calls only (review of #360).
  const helpers = recv === 'ctx' ? `|(?<![.\\w])(?:${MODULE_COLLECTIONS.join('|')})\\(ctx\\)` : '';
  return {
    recv,
    /**
     * What a raw call may be about: another collection than the notes.
     * A habit and its month logs (#324 step 3) hold no note text.
     */
    OTHER: new RegExp(
      `${recv}\\.(attachments|feeds|feedItems|reminders|habits|habitLogs)\\(\\)${helpers}|paths\\.modules`,
    ),
    NOTES: new RegExp(`${recv}\\.notes\\(\\)`),
    ACTIVITY_SET: new RegExp(`^\\s*(tx|batch)\\.set\\((\\.\\.\\.${recv}\\.activity\\(|$)`),
    ACTIVITY: new RegExp(`${recv}\\.activity\\(`),
    BATCH: new RegExp(`(\\w+)\\s*=\\s*${recv}\\.db\\.batch\\(\\)`, 'g'),
    BATCH_CHAINED: new RegExp(`${recv}\\.db\\.batch\\(\\)\\s*\\.`),
    RAW_READ: new RegExp(`${recv}\\.notes\\(\\)(\\s*\\.\\w+\\([^)]*\\))*\\s*\\.get\\(`),
    CHAINED: new RegExp(
      `${recv}\\.notes\\(\\)(?:\\s*\\.(?:doc|where|orderBy|select|limit)\\((?:[^()]|\\([^()]*\\))*\\))*\\s*\\.(get|set|update|create|delete)\\(`,
      'g',
    ),
  };
}
type Rules = ReturnType<typeof rulesFor>;

/** Each file the guard reads: its name, the lines it checks and its rules. */
function checked(): { file: string; lines: string[]; rules: Rules }[] {
  return [
    { file: 'tools.ts', lines: outsideBoundary(), rules: rulesFor('this') },
    ...modules.map((m) => ({
      file: `tools/${m.name}`,
      lines: m.source.split('\n'),
      rules: rulesFor('ctx'),
    })),
  ];
}

/**
 * A Firestore read or write call. A NoteSnap's `get('field')` is the
 * boundary's own, opened; a snapshot read is `.get()` with no field.
 */
const CALL =
  /\btx\.(get|getAll)\(|\b(tx|batch|ref)\.(set|update|create|delete)\(|\.get\(\)|\.getAll\(/;

/** The line where `name` was last given a value, at or before line `at`. */
function definition(r: Rules, lines: string[], name: string, at: number, depth = 0): string {
  const assigned = new RegExp(`\\b(const|let)\\s+${name}\\b|^\\s*${name}\\s*=[^=]`);
  for (let i = at; i >= 0; i--) {
    if (!assigned.test(lines[i])) continue;
    const text = `${lines[i]}\n${lines[i + 1] ?? ''}`;
    if (r.OTHER.test(text) || r.NOTES.test(text) || depth > 2) return text;
    // Built from another query (`items.where(...)`): follow that one.
    const from = [...text.matchAll(/\b(\w+)\.(?:where|orderBy|select|limit|doc)\(/g)]
      .map((m) => m[1])
      .filter((n) => n !== name && n !== r.recv);
    return from.map((n) => definition(r, lines, n, i, depth + 1)).join('\n') || text;
  }
  return '';
}

/** What the call on line `i` reads or writes, as the source names it. */
function target(r: Rules, lines: string[], i: number): string {
  const line = lines[i];
  // tx.get(ref), tx.update(ref, ...): the first argument.
  const arg = /\b(?:tx|batch)\.\w+\(\s*(\w+)/.exec(line)?.[1];
  if (arg) return definition(r, lines, arg, i);
  // ref.get(), q.get(): the receiver.
  const receiver = /\b(\w+)\.(?:get|getAll|set|update)\(/.exec(line)?.[1];
  if (receiver && receiver !== r.recv)
    return r.OTHER.test(line) ? line : definition(r, lines, receiver, i);
  // A chain ending `.get()` on its own line: the statement it ends.
  let j = i;
  while (j > 0 && !/\bawait\s/.test(lines[j])) j--;
  const start = /await\s+(\w+)\s*$|await\s+(\w+)\./.exec(lines[j]);
  const name = start?.[1] ?? start?.[2];
  return name && name !== r.recv ? definition(r, lines, name, j) : lines[j];
}

/** The raw note calls in `lines`: Firestore calls not plainly about another collection. */
function rawCalls(r: Rules, lines: string[]): string[] {
  return lines.flatMap((line, i) => {
    if (!CALL.test(line)) return [];
    // The run's activity entry, written beside the change.
    if (r.ACTIVITY_SET.test(line)) {
      if (r.ACTIVITY.test(line + lines[i + 1])) return [];
    }
    if (r.OTHER.test(line)) return [];
    const about = target(r, lines, i);
    return r.OTHER.test(about) && !r.NOTES.test(about) ? [] : [line.trim()];
  });
}

/**
 * A stored value read off a NoteSnap: `stored()` gives sealed fields as
 * they are, so outside the boundary a sealed field's raw value would be
 * read as its text (step 3d, 2026-11-13: every sealed field, not only
 * body and title). The boundary's own `touchedFieldsOf` keeps values
 * before as stored on purpose.
 */
const STORED = /\.stored\(\)/;

describe('the note text boundary', () => {
  it('reads tools.ts and each module under mcp/tools/', () => {
    const names = modules.map((m) => m.name);
    for (const known of ['context.ts', 'habits.ts', 'reminders.ts', 'shared.ts'])
      expect(names).toContain(known);
  });

  it('reads no stored value off a NoteSnap outside the boundary', () => {
    for (const { file, lines } of checked())
      expect(
        lines.filter((line) => STORED.test(line)),
        file,
      ).toEqual([]);
    // What it is for: a planted raw read of a sealed field is caught.
    for (const planted of [
      "const ask = doc.stored()!['sendAsk'];",
      'const names = (note.stored()?.synonyms as string[]) ?? [];',
      "return String(found.stored()?.['instructions'] ?? '');",
      "const t = (await ctx.readNote(id)).stored()?.['body'];",
    ])
      expect(STORED.test(planted)).toBe(true);
  });

  it('is the only place the tools read or write a note document', () => {
    for (const { file, lines, rules } of checked())
      expect(rawCalls(rules, lines), file).toEqual([]);
    // What it is for, in a module: planted raw note calls are caught,
    // and the module's own calls on other collections are not.
    const ctx = rulesFor('ctx');
    for (const planted of [
      ['const raw = await ctx.notes().doc(id).get();'],
      ['const raw = await other.habits(ctx).doc(id).get();'],
      ["tx.update(ctx.notes().doc(id), { body: 'x' });"],
      ['const ref = ctx.notes().doc(id);', '', "await ref.set({ title: 'x' });"],
      ['const ref = ctx.db.collection(paths.notes(ctx.uid)).doc(id);', 'await ref.get();'],
    ])
      expect(rawCalls(ctx, planted), planted.join(' / ')).not.toEqual([]);
    for (const fine of [
      ['const snap = tx ? await tx.get(habits(ctx)) : await habits(ctx).get();'],
      ['const ref = habitLogs(ctx).doc(id);', 'tx.set(ref, day, { merge: true });'],
      ['const ref = ctx.reminders().doc(args.id);', 'const doc = await tx.get(ref);'],
      ["tx.set(...ctx.activity('log_habit', 'Logged', []));"],
    ])
      expect(rawCalls(ctx, fine), fine.join(' / ')).toEqual([]);
  });

  it('leaves no raw note collection read', () => {
    for (const { file, lines, rules } of checked())
      // this.notes() (ctx.notes() in a module) goes to queryNotes, or to
      // .doc(id) for a ref that writeNote writes; never straight to a read.
      expect(lines.join('\n'), file).not.toMatch(rules.RAW_READ);
  });

  it('builds the note collection only in tools.ts', () => {
    for (const m of modules)
      // A module reaches the notes through ctx.notes() and the boundary,
      // never by building the collection, which the checks would not see.
      expect(m.source, m.name).not.toMatch(/paths\.notes\(/);
  });

  // A call of a module collection helper passes as about another
  // collection (MODULE_COLLECTIONS), so each must be what its name says
  // (review of #359, 2026-12-01): defined once across mcp/tools/, at the
  // top of a module, in exactly the one-line shape below; never declared
  // again at the top of any module, in any form; and every call by that
  // name must resolve, by the compiler's own scoping, to that one
  // definition, so a local of the same name (a const, a parameter)
  // cannot stand in for it. Anything else fails, so a helper written
  // another way is not silently exempt.
  it('holds each module collection helper to the one shape, and its calls to it', () => {
    for (const { name, problems } of collectionHelpers()) expect(problems, name).toEqual([]);
    // What it is for: a helper written another way, or a stand-in, fails.
    const planted = (text: string) =>
      collectionHelpers([{ name: 'planted.ts', source: text }]).find((h) => h.name === 'habits')!
        .problems;
    const exact =
      'function habits(ctx: ToolsContext) {\n  return ctx.db.collection(paths.habits(ctx.uid));\n}\n';
    expect(planted(`${exact}habits(ctx).doc('x');\n`)).toEqual([]);
    expect(
      planted('const habits = (ctx: ToolsContext) => ctx.notes();\nhabits(ctx);\n'),
    ).not.toEqual([]);
    expect(planted(`${exact}export const habitsAgain = 1;\nvar habits = 2;\n`)).not.toEqual([]);
    expect(
      planted(`${exact}function f(habits: (c: unknown) => unknown) {\n  return habits(ctx);\n}\n`),
    ).not.toEqual([]);
  });

  // The first check knows a write by its receiver's name, so the names
  // are fixed here too (review on #263: `t.set(...)` and a write
  // chained straight onto a note ref slipped past it).
  it('names every transaction tx and every batch batch, so their writes are seen', () => {
    for (const { file, lines, rules } of checked()) {
      const all = lines.join('\n');
      const params = [...all.matchAll(/runTransaction\(\s*(?:async\s*)?\(?\s*(\w+)/g)].map(
        (m) => m[1],
      );
      if (file === 'tools.ts') expect(params.length).toBeGreaterThan(0);
      expect(
        params.filter((p) => p !== 'tx'),
        file,
      ).toEqual([]);
      const batches = [...all.matchAll(rules.BATCH)].map((m) => m[1]);
      expect(
        batches.filter((b) => b !== 'batch'),
        file,
      ).toEqual([]);
      expect(all, file).not.toMatch(rules.BATCH_CHAINED);
    }
    // What it is for, in a module.
    const ctx = rulesFor('ctx');
    expect([...'const batch2 = ctx.db.batch();'.matchAll(ctx.BATCH)].map((m) => m[1])).toEqual([
      'batch2',
    ]);
  });

  it('leaves no read or write chained onto the note collection or a doc of it', () => {
    for (const { file, lines, rules } of checked()) {
      // `this.notes()` (`ctx.notes()`) then anything up to the end of its
      // statement, ending in a Firestore call made on it directly.
      const chained = [...lines.join('\n').matchAll(rules.CHAINED)].map((m) =>
        m[0].replace(/\s+/g, ' '),
      );
      expect(chained, file).toEqual([]);
    }
  });
});
