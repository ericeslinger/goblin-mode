import { readFileSync, readdirSync } from 'node:fs';
import { RECORDS, isCollectionHome } from '@mossgoblin/schema';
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

/**
 * The registered records (2026-12-05, #392) a module reaches with a
 * collection helper of its own, as it did before the registry: habits,
 * declared by hand (#324) and re-declared in the registry unchanged.
 * Every other registered record is reached only through `ctx.records`
 * (mcp/records.ts), which seals, checks and records each write; a record
 * moved onto it leaves this list, and none joins it.
 */
const RECORD_HELPERS_BEFORE_REGISTRY = ['habits', 'habitLogs'] as const;

/** The one shape a module collection helper may take. */
const helperShape = (name: string) =>
  `function ${name}(ctx: ToolsContext) {\n  return ctx.db.collection(paths.${name}(ctx.uid));\n}`;

const programs = new Map<string, { program: ts.Program; checker: ts.TypeChecker }>();

/**
 * `texts` (path to source) parsed and bound by the compiler, with no
 * type check and no imports followed; the same texts give the same
 * program back.
 */
function bound(texts: Map<string, string>) {
  const key = [...texts].map(([k, v]) => `${k}\0${v}`).join('\0');
  const had = programs.get(key);
  if (had) return had;
  const host = ts.createCompilerHost({});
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
  const made = { program, checker: program.getTypeChecker() };
  programs.set(key, made);
  return made;
}

/**
 * For each name in MODULE_COLLECTIONS, what is wrong with it across
 * `files` (the module files by default): the compiler parses and binds
 * them (no type check, no imports followed), so a call resolves to the
 * declaration its scope gives it.
 */
function collectionHelpers(files: { name: string; source: string }[] = modules) {
  const texts = new Map(files.map((f) => [`/tools/${f.name}`, f.source]));
  // Read with tools.ts beside the modules, as noteRefProblems reads them,
  // so the two share one bound program (it takes most of a second).
  if (files === modules) texts.set('/tools.ts', source);
  const { program, checker } = bound(texts);
  const sources = program
    .getSourceFiles()
    .filter((sf) => texts.has(sf.fileName) && sf.fileName.startsWith('/tools/'));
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

/** The one function outside the boundary that reads note documents. */
const CHECK_PARENT = 'export async function checkParent(';

/**
 * The spans of `source` the guard does not read: in tools.ts the
 * boundary itself; and checkParent, wherever it is (mcp/tools/organize.ts
 * since #349 pass 4's fourth slice, 2026-12-01), exported for put back
 * and reading only a project's filing, never its text. It is found by
 * its exact first line, and must be defined exactly once (below).
 */
function exempt(file: string, source: string): [number, number][] {
  const out: [number, number][] = [];
  if (file === 'tools.ts') {
    const start = source.indexOf('// The note text boundary (2026-11-12).');
    const end = source.indexOf('// End of the note text boundary.');
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    out.push([start, end]);
  }
  const pStart = source.indexOf(CHECK_PARENT);
  if (pStart >= 0) out.push([pStart, source.indexOf('\n}\n', pStart)]);
  return out.sort((a, b) => a[0] - b[0]);
}

/** `source` without its exempt spans, as lines. */
function outside(file: string, source: string): string[] {
  const parts: string[] = [];
  let at = 0;
  for (const [s, e] of exempt(file, source)) {
    parts.push(source.slice(at, s));
    at = e;
  }
  parts.push(source.slice(at));
  return parts.flatMap((part) => part.split('\n'));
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
    { file: 'tools.ts', lines: outside('tools.ts', source), rules: rulesFor('this') },
    ...modules.map((m) => ({
      file: `tools/${m.name}`,
      lines: outside(m.name, m.source),
      rules: rulesFor('ctx'),
    })),
  ];
}

/**
 * A Firestore read or write call. A NoteSnap's `get('field')` is the
 * boundary's own, opened; a snapshot read is `.get()` with no field.
 */
const CALL =
  /\btx\.(get|getAll)\(|\b(tx|batch|ref|\w+Ref)\.(set|update|create|delete)\(|\b(ref|\w+Ref)\.get\(|\.get\(\)|\.getAll\(/;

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
  const receiver = /\b(\w+)\.(?:get|getAll|set|update|create|delete)\(/.exec(line)?.[1];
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
 * The functions outside mcp/ a module may hand `ctx.db` to, by name
 * (2026-12-01): each reads or writes its own collections, under its own
 * guards (sealing-boundary.spec.ts sees every note write in the
 * functions). A new one is a deliberate edit here.
 */
const DB_TAKERS: Record<string, { from: string; db: number }> = {
  // Each by the module that defines it, as a module imports it, and the
  // argument it takes its db in (review of #362, 2026-12-01).
  searchItems: { from: '../../reader/firestore-store', db: 0 },
  storeSuggestions: { from: '../../organize/store', db: 0 },
  // The records seam (2026-12-05, #392): only tools.ts imports it by this
  // specifier, to make `ctx.records`; a module reaches records through that.
  recordsOf: { from: './records', db: 0 },
};

/**
 * What may follow a Firestore collection or document a module reaches
 * (a collection helper's call, `ctx.reminders()`, the module settings
 * doc; in tools.ts its own collections): the member calls the real code
 * makes today, and nothing else, so `.parent`, `.firestore` or a
 * `.collection(` on a document cannot climb to another (review of #362).
 */
const CHAIN = ['doc', 'where', 'orderBy', 'select', 'limit', 'get', 'update', 'id'];

/** Writers whose calls may be handed such a ref or query: a transaction's, a batch's. */
const WRITER = /^(tx|batch)$/;

/** The collections tools.ts builds itself, each by its `paths` function. */
const TOOLS_COLLECTIONS = ['notes', 'reminders', 'activity'];

/** The context's members a module may read as values, not only call. */
const CTX_VALUES = ['uid', 'agent', 'codec', 'fetchRecipe'];

/** A name a note ref may have: `ref`, or one ending in `Ref`. */
const REF_NAME = /^ref$|Ref$/;

/**
 * What is wrong with the note refs in `files` (the module files and
 * tools.ts by default), outside the exempt spans (review on #349,
 * 2026-12-01): the checks above know a write by its receiver's name, so
 * a ref to a note document must carry a ref's name, and stay where they
 * see it. The compiler parses and binds the files (no types, no imports
 * followed). A note ref is `this.notes().doc(...)` or `ctx.notes().doc(...)`,
 * or any `.ref` (a NoteSnap's, or a snapshot's: a snapshot of another
 * collection is held to it too). One may only:
 * - initialise or be assigned to a variable named as REF_NAME says;
 * - be writeNote's third argument.
 * A variable holding one may only be read for its `.id`, given to
 * writeNote, or passed to a function of the same file whose parameter
 * at that place is named as REF_NAME says, which is then held to the
 * same. The notes collection itself (`this.notes()`, `ctx.notes()`) may
 * only be followed by `.doc(...)`, or by a query (where, orderBy,
 * select, limit) handed straight to queryNotes, or be given to
 * queryNotes or checkParent. So a ref passed to a helper under another
 * name, kept in an array or map, returned, spread, or put in an object
 * fails. A module also builds no document or collection of its own but
 * its collection helpers and the module settings (`paths.modules`).
 */
function noteRefProblems(
  files: { file: string; source: string }[] = [
    ...modules.map((m) => ({ file: m.name, source: m.source })),
    { file: 'tools.ts', source },
  ],
): string[] {
  const texts = new Map(
    files.map((f) => [f.file === 'tools.ts' ? '/tools.ts' : `/tools/${f.file}`, f.source]),
  );
  const { program, checker } = bound(texts);
  const problems: string[] = [];
  for (const sf of program.getSourceFiles().filter((f) => texts.has(f.fileName))) {
    const file = sf.fileName === '/tools.ts' ? 'tools.ts' : sf.fileName.slice('/tools/'.length);
    const spans = exempt(file, sf.text);
    const isExempt = (n: ts.Node) => spans.some(([a, b]) => n.getStart() >= a && n.getEnd() <= b);
    const say = (n: ts.Node, what: string) =>
      problems.push(
        `${file}:${sf.getLineAndCharacterOfPosition(n.getStart()).line + 1}: ${what}: ${n.getText().slice(0, 60)}`,
      );
    const receiver = (e: ts.Expression) =>
      e.kind === ts.SyntaxKind.ThisKeyword || (ts.isIdentifier(e) && e.text === 'ctx');
    const isNotes = (n: ts.Node): n is ts.CallExpression =>
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      n.expression.name.text === 'notes' &&
      receiver(n.expression.expression);
    const isNoteRef = (n: ts.Node) =>
      (ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        n.expression.name.text === 'doc' &&
        isNotes(n.expression.expression)) ||
      (ts.isPropertyAccessExpression(n) && n.name.text === 'ref') ||
      (ts.isElementAccessExpression(n) &&
        ts.isStringLiteralLike(n.argumentExpression) &&
        n.argumentExpression.text === 'ref');
    const callOf = (n: ts.Node, name: string) =>
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      n.expression.name.text === name &&
      receiver(n.expression.expression);
    const writeNoteRef = (n: ts.Node) =>
      !!n.parent &&
      callOf(n.parent, 'writeNote') &&
      (n.parent as ts.CallExpression).arguments[2] === n;
    const refVars = new Set<ts.Symbol>();
    const queryVars = new Set<ts.Symbol>();
    const symbolOf = (id: ts.Identifier) => checker.getSymbolAtLocation(id);
    // A call of checkParent passes only when it names the one exempt
    // declaration (found by its first line), not a lookalike or an import.
    const isCheckParent = (id: ts.Identifier) => {
      const decl = symbolOf(id)?.declarations?.[0];
      return (
        !!decl &&
        ts.isFunctionDeclaration(decl) &&
        decl.getSourceFile().text.startsWith(CHECK_PARENT, decl.getStart())
      );
    };
    // What an identifier names; in `{ ref }` the variable, not the property.
    const refersTo = (n: ts.Identifier, sym: ts.Symbol) =>
      (ts.isShorthandPropertyAssignment(n.parent) && n.parent.name === n
        ? checker.getShorthandAssignmentValueSymbol(n.parent)
        : symbolOf(n)) === sym;
    const visit = (n: ts.Node): void => {
      if (isExempt(n)) return;
      if (isNotes(n)) {
        const p = n.parent;
        const access = ts.isPropertyAccessExpression(p) && p.expression === n ? p.name.text : '';
        if (access === 'doc') {
          // Held to the note ref rule below.
        } else if (['where', 'orderBy', 'select', 'limit'].includes(access)) {
          let top: ts.Node = p;
          while (
            (ts.isCallExpression(top.parent) && top.parent.expression === top) ||
            (ts.isPropertyAccessExpression(top.parent) && top.parent.expression === top)
          )
            top = top.parent;
          const handed =
            callOf(top.parent, 'queryNotes') &&
            (top.parent as ts.CallExpression).arguments.includes(top as ts.Expression);
          // Or held in a variable only narrowed and handed to queryNotes
          // (list_notes builds its query a step at a time).
          const held =
            ts.isVariableDeclaration(top.parent) && ts.isIdentifier(top.parent.name)
              ? symbolOf(top.parent.name)
              : undefined;
          if (held) queryVars.add(held);
          else if (!handed) say(n, 'a query of the notes not handed to queryNotes');
        } else if (!(
          ts.isCallExpression(p) &&
          (callOf(p, 'queryNotes') ||
            (ts.isIdentifier(p.expression) && isCheckParent(p.expression))) &&
          p.arguments.includes(n)
        )) {
          // The context hands the collection to the modules, and nothing else.
          const inContext =
            file === 'tools.ts' &&
            ts.isArrowFunction(p) &&
            ts.isPropertyAssignment(p.parent) &&
            p.parent.name.getText() === 'notes';
          if (!inContext) say(n, 'the notes collection kept or passed on');
        }
      }
      // A ref taken by destructuring (`const { ref } = snap`, `{ ref: r }`,
      // `for (const { ref } of ...)`) is a note ref under its bound name.
      if (
        ts.isBindingElement(n) &&
        ts.isObjectBindingPattern(n.parent) &&
        (n.propertyName ?? n.name).getText() === 'ref'
      ) {
        if (!ts.isIdentifier(n.name) || !REF_NAME.test(n.name.text))
          say(n, 'a note ref not named ref or *Ref');
        else {
          const sym = symbolOf(n.name);
          if (sym) refVars.add(sym);
        }
      }
      if (isNoteRef(n)) {
        const p = n.parent;
        if (ts.isVariableDeclaration(p) && p.initializer === n && ts.isIdentifier(p.name)) {
          if (!REF_NAME.test(p.name.text)) say(p, 'a note ref not named ref or *Ref');
          const sym = symbolOf(p.name);
          if (sym) refVars.add(sym);
        } else if (
          ts.isBinaryExpression(p) &&
          p.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          p.right === n &&
          ts.isIdentifier(p.left)
        ) {
          if (!REF_NAME.test(p.left.text)) say(p, 'a note ref not named ref or *Ref');
          const sym = symbolOf(p.left);
          if (sym) refVars.add(sym);
        } else if (!writeNoteRef(n)) say(n, 'a note ref used other than by writeNote');
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
    // Every use of a variable holding a query of the notes: narrowed
    // into itself, or handed to queryNotes.
    for (const sym of queryVars) {
      const decl = sym.declarations?.[0] as ts.NamedDeclaration | undefined;
      const uses = (n: ts.Node): void => {
        if (ts.isIdentifier(n) && n !== decl?.name && refersTo(n, sym) && !isExempt(n)) {
          let top: ts.Node = n;
          while (
            (ts.isCallExpression(top.parent) && top.parent.expression === top) ||
            (ts.isPropertyAccessExpression(top.parent) &&
              top.parent.expression === top &&
              (top === n
                ? ['where', 'orderBy', 'select', 'limit'].includes(top.parent.name.text)
                : true))
          )
            top = top.parent;
          const p = top.parent;
          const narrowed =
            ts.isBinaryExpression(p) &&
            p.right === top &&
            ts.isIdentifier(p.left) &&
            symbolOf(p.left) === sym;
          const handed =
            callOf(p, 'queryNotes') &&
            (p as ts.CallExpression).arguments.includes(top as ts.Expression);
          const assigned = ts.isBinaryExpression(n.parent) && n.parent.left === n;
          if (!narrowed && !handed && !assigned)
            say(n, 'a query of the notes used other than by queryNotes');
        }
        ts.forEachChild(n, uses);
      };
      uses(sf);
    }
    // Every read of a note ref variable, and of a parameter given one.
    const seen = new Set<ts.Symbol>();
    const queue = [...refVars];
    while (queue.length) {
      const sym = queue.pop()!;
      if (seen.has(sym)) continue;
      seen.add(sym);
      const decl = sym.declarations?.[0];
      const uses = (n: ts.Node): void => {
        if (
          ts.isIdentifier(n) &&
          n !== (decl as ts.NamedDeclaration | undefined)?.name &&
          refersTo(n, sym) &&
          !isExempt(n)
        ) {
          const p = n.parent;
          const assigned =
            ts.isBinaryExpression(p) &&
            p.left === n &&
            p.operatorToken.kind === ts.SyntaxKind.EqualsToken;
          const idRead =
            ts.isPropertyAccessExpression(p) && p.expression === n && p.name.text === 'id';
          let passed = false;
          if (ts.isCallExpression(p) && p.arguments.includes(n) && ts.isIdentifier(p.expression)) {
            const target = symbolOf(p.expression)?.declarations?.[0];
            const param =
              target && ts.isFunctionDeclaration(target)
                ? target.parameters[p.arguments.indexOf(n)]
                : undefined;
            if (param && ts.isIdentifier(param.name) && REF_NAME.test(param.name.text)) {
              const ps = symbolOf(param.name);
              if (ps) queue.push(ps);
              passed = true;
            }
          }
          if (!assigned && !idRead && !writeNoteRef(n) && !passed)
            say(n, 'a note ref used other than for its id, by writeNote or a ref parameter');
        }
        ts.forEachChild(n, uses);
      };
      uses(sf);
    }
    // Firestore itself (`ctx.db`, `this.db` in tools.ts) only in the
    // enumerated uses (DB_USES), whatever the layout: never aliased,
    // destructured, returned, stored or chained to a document of its own.
    const recv = file === 'tools.ts' ? 'this' : 'ctx';
    const takesCtx = (fn: ts.FunctionDeclaration) =>
      fn.parameters[0]?.getText() === 'ctx: ToolsContext';
    // The exported function declaration `id` names, imported under its own
    // name from a module under mcp/tools/ read here; else undefined. It
    // must be the one exported declaration of that name, with a body: an
    // overload signature has none, and the body that runs could take
    // anything (review of #365, 2026-12-02). No module overloads, so more
    // than one fails.
    const importedFunction = (id: ts.Identifier): ts.FunctionDeclaration | undefined => {
      const spec = symbolOf(id)?.declarations?.[0];
      if (!spec || !ts.isImportSpecifier(spec)) return undefined;
      if ((spec.propertyName ?? spec.name).text !== id.text) return undefined;
      const from = (spec.parent.parent.parent.moduleSpecifier as ts.StringLiteral).text;
      const m = /^\.\/([\w-]+)$/.exec(from);
      const target = m && program.getSourceFile(`/tools/${m[1]}.ts`);
      if (!target) return undefined;
      const exported = target.statements.filter(
        (st): st is ts.FunctionDeclaration =>
          ts.isFunctionDeclaration(st) &&
          st.name?.text === id.text &&
          !!st.modifiers?.some((mod) => mod.kind === ts.SyntaxKind.ExportKeyword),
      );
      if (exported.length > 1)
        say(id, `${exported.length} exported declarations of ${id.text}, not 1`);
      return exported.length === 1 && exported[0].body ? exported[0] : undefined;
    };
    // Whether `id` names `name` imported, under that name, from `from`.
    const importedFrom = (id: ts.Identifier, from: string, name: string) => {
      const decl = symbolOf(id)?.declarations?.[0];
      if (!decl || !ts.isImportSpecifier(decl)) return false;
      const imp = decl.parent.parent.parent;
      return (
        (decl.propertyName ?? decl.name).text === name &&
        ts.isStringLiteral(imp.moduleSpecifier) &&
        imp.moduleSpecifier.text === from
      );
    };
    // A Firestore collection or document reached here: a collection
    // helper's call, the reminders collection, the module settings doc,
    // and in tools.ts its own collections. What follows it, and every use
    // of a variable it is held in, is held to CHAIN.
    const isRoot = (n: ts.Node): boolean => {
      if (!ts.isCallExpression(n)) return false;
      const e = n.expression;
      if (ts.isIdentifier(e)) return (MODULE_COLLECTIONS as readonly string[]).includes(e.text);
      if (!ts.isPropertyAccessExpression(e)) return false;
      if (receiver(e.expression)) return e.name.text === 'reminders';
      return (
        ts.isPropertyAccessExpression(e.expression) &&
        e.expression.name.text === 'db' &&
        receiver(e.expression.expression) &&
        (e.name.text === 'doc' || e.name.text === 'collection')
      );
    };
    const heldVars = new Set<ts.Symbol>();
    // Follows `start` up through CHAIN members to where its value goes,
    // and says whether that is a place the checks see.
    const chainEnds = (start: ts.Expression): boolean => {
      let top: ts.Node = start;
      for (;;) {
        const p = top.parent;
        if (ts.isPropertyAccessExpression(p) && p.expression === top) {
          if (!CHAIN.includes(p.name.text)) {
            say(p, `.${p.name.text} on a Firestore collection or document`);
            return true;
          }
          // Its id is a string, not a ref.
          if (p.name.text === 'id') return true;
          // A read or an update made: what comes back is a snapshot (its
          // `.ref` held by the note ref rule) or nothing, not a ref.
          if (
            (p.name.text === 'get' || p.name.text === 'update') &&
            ts.isCallExpression(p.parent) &&
            p.parent.expression === p
          )
            return true;
          top = p;
        } else if (ts.isCallExpression(p) && p.expression === top) top = p;
        else if (ts.isConditionalExpression(p) && p.condition !== top) top = p;
        else if (ts.isParenthesizedExpression(p) || ts.isAwaitExpression(p)) top = p;
        else break;
      }
      const p = top.parent;
      // Held in a variable: every use of it is followed in turn.
      if (ts.isVariableDeclaration(p) && p.initializer === top && ts.isIdentifier(p.name)) {
        const sym = symbolOf(p.name);
        if (sym) heldVars.add(sym);
        return true;
      }
      // Handed to a transaction's or a batch's call, or to a getAll.
      if (ts.isCallExpression(p) && p.arguments.includes(top as ts.Expression)) {
        const c = p.expression;
        return (
          ts.isPropertyAccessExpression(c) &&
          ((ts.isIdentifier(c.expression) && WRITER.test(c.expression.text)) ||
            (c.name.text === 'getAll' &&
              ts.isPropertyAccessExpression(c.expression) &&
              c.expression.name.text === 'db'))
        );
      }
      // In tools.ts, the context's own accessors and an activity entry's ref.
      if (
        file === 'tools.ts' &&
        ((ts.isArrowFunction(p) &&
          ts.isPropertyAssignment(p.parent) &&
          ['notes', 'reminders'].includes(p.parent.name.getText())) ||
          (ts.isArrayLiteralExpression(p) &&
            ts.findAncestor(p, ts.isMethodDeclaration)?.name.getText() === 'activity'))
      )
        return true;
      // `ids.map((id) => helper(ctx).doc(id))` spread into a getAll.
      if (ts.isArrowFunction(p) && p.body === top) {
        const map = p.parent;
        const spread = map.parent;
        const getAll = spread?.parent;
        return (
          ts.isCallExpression(map) &&
          ts.isSpreadElement(spread) &&
          !!getAll &&
          ts.isCallExpression(getAll) &&
          ts.isPropertyAccessExpression(getAll.expression) &&
          getAll.expression.name.text === 'getAll'
        );
      }
      // A statement on its own (an awaited get or update), a returned
      // collection helper, and in tools.ts its accessors and the context.
      if (ts.isExpressionStatement(p)) return true;
      // Only a collection helper (or tools.ts's accessor) returns one.
      if (ts.isReturnStatement(p))
        return (
          ts.isCallExpression(top) &&
          ts.isPropertyAccessExpression(top.expression) &&
          top.expression.name.text === 'collection' &&
          isRoot(top)
        );
      return false;
    };
    const checkChains = (n: ts.Node): void => {
      if (isExempt(n)) return;
      if (isRoot(n) && !chainEnds(n as ts.Expression))
        say(n, 'a Firestore collection or document taken where the checks do not follow it');
      // `.firestore` has no use here; `.parent` only as a tool's argument.
      if (
        ts.isPropertyAccessExpression(n) &&
        (n.name.text === 'firestore' ||
          (n.name.text === 'parent' &&
            !(ts.isIdentifier(n.expression) && n.expression.text === 'args')))
      )
        say(n, `.${n.name.text}, which climbs out of a document or collection`);
      ts.forEachChild(n, checkChains);
    };
    checkChains(sf);
    for (const sym of [...heldVars]) {
      const decl = sym.declarations?.[0] as ts.NamedDeclaration | undefined;
      const uses = (n: ts.Node): void => {
        if (ts.isIdentifier(n) && n !== decl?.name && refersTo(n, sym) && !isExempt(n)) {
          const assigned =
            ts.isBinaryExpression(n.parent) &&
            n.parent.left === n &&
            n.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken;
          if (!assigned && !chainEnds(n))
            say(
              n,
              'a held Firestore collection or document used where the checks do not follow it',
            );
        }
        ts.forEachChild(n, uses);
      };
      uses(sf);
    }
    const dbUse = (access: ts.PropertyAccessExpression): boolean => {
      const p = access.parent;
      if (ts.isPropertyAccessExpression(p) && p.expression === access) {
        const call = p.parent;
        if (!ts.isCallExpression(call) || call.expression !== p) return false;
        const m = p.name.text;
        if (m === 'runTransaction' || m === 'getAll') return true;
        if (m === 'batch') return call.arguments.length === 0;
        // Layout aside: compared with every space and line break taken out.
        const text = call.getText().replace(/\s+/g, '');
        if (m === 'doc') return text === `${recv}.db.doc(paths.modules(${recv}.uid))`;
        if (m !== 'collection') return false;
        if (recv === 'this')
          return TOOLS_COLLECTIONS.some((c) => text === `this.db.collection(paths.${c}(this.uid))`);
        // A module's one-line collection helper, in its one shape.
        const fn = ts.findAncestor(call, ts.isFunctionDeclaration);
        return MODULE_COLLECTIONS.some(
          (c) =>
            text === `ctx.db.collection(paths.${c}(ctx.uid))` && fn?.getText() === helperShape(c),
        );
      }
      // Handed to an outside function that takes the db (DB_TAKERS).
      if (ts.isCallExpression(p) && p.arguments.includes(access)) {
        if (!ts.isIdentifier(p.expression)) return false;
        const taker = DB_TAKERS[p.expression.text];
        return (
          !!taker &&
          importedFrom(p.expression, taker.from, p.expression.text) &&
          p.arguments.indexOf(access) === taker.db
        );
      }
      // The context's own `db`, in tools.ts.
      return (
        recv === 'this' &&
        ts.isPropertyAssignment(p) &&
        p.name.getText() === 'db' &&
        p.initializer === access
      );
    };
    // In a module, `ctx` itself: a parameter named so, typed ToolsContext;
    // read only as `ctx.<member>` (a method called at once, or a value
    // member), or handed on as a call's first argument. Never aliased,
    // destructured, cast, spread, returned, stored or indexed.
    const ctxUse = (id: ts.Identifier): boolean => {
      const p = id.parent;
      if (ts.isParameter(p) && p.name === id) return true;
      if (ts.isPropertyAccessExpression(p) && p.expression === id) {
        const m = p.name.text;
        if (m === 'db' || CTX_VALUES.includes(m)) return true;
        return ts.isCallExpression(p.parent) && p.parent.expression === p;
      }
      if (!ts.isCallExpression(p) || p.arguments[0] !== id) return false;
      // Handed only to a function the guard reads as taking a context:
      // one whose first parameter is exactly `ctx: ToolsContext`, either
      // of this file or an export of a module under mcp/tools/, found by
      // its import in that module's own source (review of #362 and #363),
      // so its body is held to the ctx rule as well.
      if (!ts.isIdentifier(p.expression)) return false;
      const decl = symbolOf(p.expression)?.declarations?.[0];
      if (decl && ts.isFunctionDeclaration(decl) && decl.getSourceFile() === sf)
        return takesCtx(decl);
      const target = importedFunction(p.expression);
      return !!target && takesCtx(target);
    };
    const checkDb = (n: ts.Node): void => {
      if (!isExempt(n)) {
        if (
          ts.isPropertyAccessExpression(n) &&
          n.name.text === 'db' &&
          (recv === 'this'
            ? n.expression.kind === ts.SyntaxKind.ThisKeyword
            : ts.isIdentifier(n.expression) && n.expression.text === 'ctx') &&
          !dbUse(n)
        )
          say(n, `Firestore used other than as DB_USES allows`);
        if (recv === 'ctx') {
          if (ts.isIdentifier(n) && n.text === 'ctx' && !ctxUse(n))
            say(n, 'ctx used other than as a context');
          // A parameter named ctx is a context, typed so exactly.
          if (
            ts.isParameter(n) &&
            n.name.getText() === 'ctx' &&
            n.type?.getText() !== 'ToolsContext'
          )
            say(n, 'a ctx not typed ToolsContext');
          // A context goes by one name, so the checks above see it.
          if (
            (ts.isParameter(n) || ts.isVariableDeclaration(n)) &&
            n.type?.getText() === 'ToolsContext' &&
            !(ts.isParameter(n) && n.name.getText() === 'ctx')
          )
            say(n, 'a ToolsContext not named ctx');
        }
      }
      ts.forEachChild(n, checkDb);
    };
    checkDb(sf);
  }
  return problems;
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
    // Every non-spec .ts file there is read, and there is nothing below it
    // (a subdirectory would not be read: fail rather than miss it).
    const entries = readdirSync(TOOLS_DIR, { withFileTypes: true });
    expect(entries.filter((e) => e.isDirectory()).map((e) => e.name)).toEqual([]);
    const names = modules.map((m) => m.name);
    expect(names).toEqual(
      entries
        .map((e) => e.name)
        .filter((f) => f.endsWith('.ts') && !f.endsWith('.spec.ts'))
        .sort(),
    );
    // And the modules as they stand (2026-12-01); a new one is added here.
    expect(names).toEqual([
      'attachments.ts',
      'context.ts',
      'feed-view.ts',
      'habits.ts',
      'ingredient.ts',
      'kitchen.ts',
      'lines.ts',
      'migrate-kitchen.ts',
      'organize.ts',
      'queue.ts',
      'reader.ts',
      'reminders.ts',
      'shared.ts',
      'shopping.ts',
      'templates.ts',
      // The week as a record (#392 stage 4b, 2026-12-06).
      'week.ts',
    ]);
    // checkParent, the one exempt function, is defined exactly once.
    const defs = [source, ...modules.map((m) => m.source)].map(
      (text) => text.split(CHECK_PARENT).length - 1,
    );
    expect(defs.reduce((a, b) => a + b, 0)).toBe(1);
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

  // The checks above know a write by its receiver's name; a note ref
  // is held to a ref's name too, and to the places they read (#349,
  // 2026-12-01; see noteRefProblems).
  it('keeps note refs, Firestore and the context where the checks see them', () => {
    expect(noteRefProblems()).toEqual([]);
    // A planted file, read beside the real modules it imports when named.
    const planted = (text: string, beside: string[] = []) =>
      noteRefProblems([
        { file: 'planted.ts', source: text },
        ...modules
          .filter((m) => beside.includes(m.name))
          .map((m) => ({ file: m.name, source: m.source })),
      ]);
    const fine = [
      "async function f(ctx: ToolsContext, tx: Transaction, id: string) {\n  const ref = ctx.notes().doc(id);\n  await ctx.writeNote(tx, 'set', ref, {});\n  return { id: ref.id };\n}",
      "async function f(ctx: ToolsContext, id: string) {\n  const oldRef = ctx.notes().doc(id);\n  await g(ctx, oldRef);\n}\nasync function g(ctx: ToolsContext, ref: unknown) {\n  await ctx.writeNote(null, 'update', ref, {});\n}",
      "async function f(ctx: ToolsContext, snap: NoteSnap) {\n  await ctx.writeNote(null, 'update', snap.ref, {});\n}",
      "async function f(ctx: ToolsContext) {\n  return ctx.queryNotes(ctx.notes().where('kind', '==', 'template').select('title'));\n}",
    ];
    for (const text of fine) expect(planted(text), text).toEqual([]);
    const caught = [
      // A ref under another name (the checks above would not see its write).
      "async function f(ctx: ToolsContext, id: string) {\n  const ref2 = ctx.notes().doc(id);\n  await ref2.set({ title: 'x' });\n}",
      // Its write, under a ref's name.
      "async function f(ctx: ToolsContext, id: string) {\n  const ref = ctx.notes().doc(id);\n  await ref.set({ title: 'x' });\n}",
      // Passed to a helper whose parameter is not a ref's name.
      'async function f(ctx: ToolsContext, id: string) {\n  const ref = ctx.notes().doc(id);\n  await g(ref);\n}\nasync function g(r: unknown) {\n  return r;\n}',
      // Passed to a function of another file, or a method.
      'async function f(ctx: ToolsContext, id: string) {\n  const ref = ctx.notes().doc(id);\n  await other.g(ref);\n}',
      // Kept in an array, or a map, and read back.
      'async function f(ctx: ToolsContext, ids: string[]) {\n  const refs = ids.map((id) => ctx.notes().doc(id));\n  await refs[0].set({});\n}',
      "async function f(ctx: ToolsContext, id: string) {\n  const ref = ctx.notes().doc(id);\n  const m = new Map();\n  m.set('a', ref);\n}",
      // Returned, or put in an object.
      'function f(ctx: ToolsContext, id: string) {\n  return ctx.notes().doc(id);\n}',
      'function f(ctx: ToolsContext, id: string) {\n  const ref = ctx.notes().doc(id);\n  return { ref };\n}',
      // A snapshot's ref written to directly.
      "async function f(snap: NoteSnap) {\n  await snap.ref.update({ body: 'x' });\n}",
      // The collection kept, or a query of it read directly.
      'function f(ctx: ToolsContext) {\n  const col = ctx.notes();\n  return col;\n}',
      "async function f(ctx: ToolsContext) {\n  return ctx.notes().where('kind', '==', 'x').get();\n}",
      // A query of the notes held, then read directly.
      "async function f(ctx: ToolsContext) {\n  let q = ctx.notes().orderBy('updatedAt');\n  q = q.limit(5);\n  return q.get();\n}",
      // A note document built from a path in a module.
      "async function f(ctx: ToolsContext) {\n  return ctx.db.doc('users/u/notes/n').get();\n}",
      // Review of #362: Firestore reached however it is laid out.
      "async function f(ctx: ToolsContext, id: string) {\n  await ctx.db\n    .collection('users')\n    .doc(ctx.uid)\n    .collection('notes')\n    .doc(id)\n    .set({ body: 'x' });\n}",
      "async function f(ctx: ToolsContext) {\n  const d = ctx.db;\n  await d.doc('users/u/notes/n').set({});\n}",
      "async function f(ctx: ToolsContext, id: string) {\n  const { db } = ctx;\n  await db.collection('users/u/notes').doc(id).set({});\n}",
      'function f(ctx: ToolsContext) {\n  return ctx.db;\n}',
      "async function f(ctx: ToolsContext) {\n  return ctx.db.collectionGroup('notes').get();\n}",
      // A destructured ref, renamed or not, and one read by its key.
      "async function f(snap: NoteSnap) {\n  const { ref: r } = snap;\n  await r.update({ body: 'x' });\n}",
      "async function f(snap: NoteSnap) {\n  const { ref } = snap;\n  await ref.update({ body: 'x' });\n}",
      'async function f(ctx: ToolsContext) {\n  for (const { ref } of await ctx.queryNotes()) await ref.delete();\n}',
      "async function f(snap: NoteSnap) {\n  await snap['ref'].update({ body: 'x' });\n}",
      // The context aliased, destructured, cast, indexed or renamed.
      'async function f(ctx: ToolsContext, id: string) {\n  const c = ctx;\n  await c.notes().doc(id).set({});\n}',
      'async function f(ctx: ToolsContext, id: string) {\n  const { notes } = ctx;\n  await notes().doc(id).set({});\n}',
      "async function f(ctx: ToolsContext, id: string) {\n  await ctx['notes']().doc(id).set({});\n}",
      'async function f(ctx: ToolsContext, id: string) {\n  const n = ctx.notes;\n  await n().doc(id).set({});\n}',
      'async function f(ctx: ToolsContext, id: string) {\n  await (ctx as any).notes().doc(id).set({});\n}',
      'async function f(self: ToolsContext, id: string) {\n  await self.notes().doc(id).set({});\n}',
      'async function f(ctx: ToolsContext) {\n  await g(1, ctx);\n}',
      // Climbing out of a document or collection reached here.
      "async function f(ctx: ToolsContext, id: string) {\n  await ctx.db.doc(paths.modules(ctx.uid)).parent.parent!.collection('notes').doc(id).set({});\n}",
      "async function f(ctx: ToolsContext) {\n  await ctx.db.doc(paths.modules(ctx.uid)).firestore.doc('users/u/notes/n').set({});\n}",
      "async function f(ctx: ToolsContext) {\n  await habits(ctx).firestore.doc('users/u/notes/n').set({});\n}\nfunction habits(ctx: ToolsContext) {\n  return ctx.db.collection(paths.habits(ctx.uid));\n}",
      "async function f(ctx: ToolsContext, id: string) {\n  const ref = ctx.reminders().doc(id);\n  await ref.parent.parent!.collection('notes').doc(id).set({});\n}",
      "async function f(ctx: ToolsContext, id: string) {\n  const items = habits(ctx);\n  await items.doc(id).collection('notes').doc(id).set({});\n}\nfunction habits(ctx: ToolsContext) {\n  return ctx.db.collection(paths.habits(ctx.uid));\n}",
      'async function f(ctx: ToolsContext, id: string) {\n  const items = habits(ctx);\n  return other(items);\n}\nfunction habits(ctx: ToolsContext) {\n  return ctx.db.collection(paths.habits(ctx.uid));\n}',
      "async function f(ctx: ToolsContext, id: string) {\n  const s = await habits(ctx).doc(id).get();\n  await s.ref.parent.doc('x').set({});\n}\nfunction habits(ctx: ToolsContext) {\n  return ctx.db.collection(paths.habits(ctx.uid));\n}",
      // A db taker by name only: not imported, imported from elsewhere or
      // under another name, or given the db in another place.
      'async function f(ctx: ToolsContext, q: string) {\n  return searchItems(ctx.db, ctx.uid, q);\n}',
      "import { searchItems } from './mine';\nasync function f(ctx: ToolsContext, q: string) {\n  return searchItems(ctx.db, ctx.uid, q);\n}",
      "import { other as searchItems } from '../../reader/firestore-store';\nasync function f(ctx: ToolsContext, q: string) {\n  return searchItems(ctx.db, ctx.uid, q);\n}",
      "import { searchItems } from '../../reader/firestore-store';\nasync function f(ctx: ToolsContext, q: string) {\n  return searchItems(q, ctx.db);\n}",
      'async function searchItems(db: unknown) {\n  return db;\n}\nasync function f(ctx: ToolsContext) {\n  return searchItems(ctx.db);\n}',
      // ctx handed to a function the guard does not read as a context.
      'async function f(ctx: ToolsContext) {\n  await helper(ctx);\n}\nasync function helper(c: any) {\n  await c.notes().doc(1).set({});\n}',
      "import { helper } from '../elsewhere';\nasync function f(ctx: ToolsContext) {\n  await helper(ctx);\n}",
      'async function f(ctx: ToolsContext) {\n  await obj.helper(ctx);\n}',
      // One returned from a function that is not a collection helper.
      'function g(ctx: ToolsContext) {\n  return habits(ctx);\n}\nfunction habits(ctx: ToolsContext) {\n  return ctx.db.collection(paths.habits(ctx.uid));\n}',
      'async function f(ctx: ToolsContext) {\n  const h = (c: any) => c.notes();\n  await h(ctx);\n}',
      // A checkParent that is not the exempt one: a lookalike, or imported.
      'async function checkParent(c: unknown) {\n  return c;\n}\nasync function f(ctx: ToolsContext) {\n  await checkParent(ctx.notes());\n}',
      "import { checkParent } from './elsewhere';\nasync function f(ctx: ToolsContext) {\n  await checkParent(ctx.notes());\n}",
    ];
    for (const text of caught) expect(planted(text), text).not.toEqual([]);
    // The real shapes still pass: Firestore in its enumerated uses, the
    // context handed on first, a destructured ref given to writeNote.
    const real = [
      "async function f(ctx: ToolsContext, id: string) {\n  await ctx.db.runTransaction(async (tx) => {\n    await ctx.writeNote(tx, 'update', ctx.notes().doc(id), {});\n  });\n  const batch = ctx.db.batch();\n  await batch.commit();\n  const doc = await ctx.db.doc(paths.modules(ctx.uid)).get();\n  await ctx.db\n    .doc(paths.modules(ctx.uid))\n    .update({ x: 1 });\n  return doc;\n}",
      'function habits(ctx: ToolsContext) {\n  return ctx.db.collection(paths.habits(ctx.uid));\n}\nasync function f(ctx: ToolsContext, ids: string[]) {\n  return ctx.db.getAll(...ids.map((id) => habits(ctx).doc(id)));\n}',
      "import { searchItems } from '../../reader/firestore-store';\nasync function f(ctx: ToolsContext, q: string) {\n  return searchItems(ctx.db, ctx.uid, q, { now: ctx.now() });\n}",
      "async function f(ctx: ToolsContext, snap: NoteSnap) {\n  const { ref } = snap;\n  await ctx.writeNote(null, 'update', ref, {});\n  return g(ctx, ref.id, ctx.agent, ctx.codec);\n}\nfunction g(ctx: ToolsContext, ...rest: unknown[]) {\n  return rest;\n}",
      // Review of #362 (re-review): what the real code does after a
      // collection or document, held or not; ctx to another module.
      "import { createReminder } from './reminders';\nasync function f(ctx: ToolsContext, id: string, tx: Transaction) {\n  const items = feeds(ctx);\n  const q = id ? items : items.where('read', '==', false);\n  const snap = await q.orderBy('published', 'desc').limit(5).get();\n  const ref = ctx.reminders().doc(id);\n  const doc = await tx.get(ref);\n  tx.update(ref, {});\n  await ctx.db.doc(paths.modules(ctx.uid)).update({ x: 1 });\n  await createReminder(ctx, { text: 'x' });\n  return [snap.docs.length, doc.exists, ref.id];\n}\nfunction feeds(ctx: ToolsContext) {\n  return ctx.db.collection(paths.feeds(ctx.uid));\n}",
      'async function f(ctx: ToolsContext, read = ctx.fetchRecipe) {\n  return read(ctx.uid);\n}',
    ];
    for (const text of real) expect(planted(text, ['reminders.ts']), text).toEqual([]);
    // Review of #363: a context handed to another module's export is held
    // to that export's own first parameter, read in its own source, and
    // nothing hands one back out.
    const pair = (a: string, b: string) =>
      noteRefProblems([
        { file: 'a.ts', source: a },
        { file: 'b.ts', source: b },
      ]);
    const caller =
      "import { wrap } from './b';\nasync function f(ctx: ToolsContext) {\n  const c = wrap(ctx);\n  return c;\n}";
    expect(pair(caller, 'export function wrap(x: any) {\n  return x;\n}')).not.toEqual([]);
    expect(pair(caller, 'function wrap(ctx: ToolsContext) {\n  return ctx.uid;\n}')).not.toEqual(
      [],
    );
    expect(pair(caller, 'export const wrap = (ctx: ToolsContext) => ctx.uid;')).not.toEqual([]);
    expect(
      pair(
        "import { wrap as w } from './b';\nasync function f(ctx: ToolsContext) {\n  return w(ctx);\n}",
        'export function wrap(ctx: ToolsContext) {\n  return ctx.uid;\n}',
      ),
    ).not.toEqual([]);
    expect(
      pair(
        "import { read } from './b';\nasync function f(ctx: ToolsContext, id: string) {\n  return read(ctx, id);\n}",
        'export async function read(ctx: ToolsContext, id: string) {\n  return ctx.readNote(id);\n}',
      ),
    ).toEqual([]);
    // Review of #365: an overloaded export is held to its body, not to a
    // signature that takes a context; and a signature alone is no body.
    const reader =
      "import { read } from './b';\nasync function f(ctx: ToolsContext) {\n  return read(ctx);\n}";
    expect(
      pair(
        reader,
        'export function read(ctx: ToolsContext): unknown;\nexport function read(x: any) {\n  return x.notes();\n}',
      ),
    ).not.toEqual([]);
    expect(pair(reader, 'export declare function read(ctx: ToolsContext): unknown;')).not.toEqual(
      [],
    );
    for (const leak of [
      'export function leak(ctx: ToolsContext) {\n  return ctx;\n}',
      'export function leak(ctx: ToolsContext) {\n  return ctx.db;\n}',
      'export function leak(ctx: ToolsContext) {\n  return ctx.notes();\n}',
      "export function leak(ctx: ToolsContext) {\n  return ctx.notes().where('kind', '==', 'x');\n}",
      'export function leak(ctx: ToolsContext) {\n  return () => ctx;\n}',
      'export function leak(ctx: any) {\n  return ctx.uid;\n}',
    ])
      expect(planted(leak), leak).not.toEqual([]);
    // And the regex checks read a *Ref receiver as a ref.
    expect(
      rawCalls(rulesFor('ctx'), [
        'const listRef = ctx.notes().doc(id);',
        "await listRef.set({ title: 'x' });",
      ]),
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

// Registered records (2026-12-05, #392): reached through `ctx.records`,
// whose seam (mcp/records.ts) writes only sealed merges.
describe('the records seam', () => {
  const collections = RECORDS.flatMap((d) => (isCollectionHome(d.home) ? [d.home.collection] : []));

  it('lets a module reach a registered record only through ctx.records', () => {
    // The helpers kept from before the registry are of registered records.
    for (const c of RECORD_HELPERS_BEFORE_REGISTRY) expect(collections).toContain(c);
    const others = collections.filter(
      (c) => !(RECORD_HELPERS_BEFORE_REGISTRY as readonly string[]).includes(c),
    );
    // No collection helper, and no path to the collection, for any other.
    for (const c of others) {
      expect(MODULE_COLLECTIONS as readonly string[]).not.toContain(c);
      for (const { file, lines } of checked()) {
        const named = lines.filter((l) => new RegExp(`paths\\.${c}\\(|['"\`/]${c}['"\`/]`).test(l));
        expect(named, `${file} names ${c}`).toEqual([]);
      }
    }
    // The context's member is the seam's, made only in tools.ts.
    const made = source.match(/recordsOf\(/g) ?? [];
    expect(made).toHaveLength(1);
    for (const m of modules)
      expect(m.source, m.name).not.toMatch(/recordsOf\(|import (?!type)[^;]*from '\.\.\/records'/);
  });

  it('writes records only as merges, in one transaction with one activity entry', () => {
    const seam = readFileSync(new URL('./records.ts', import.meta.url), 'utf8');
    const writes = [...seam.matchAll(/\b(\w+)\.(set|update|create|add|delete)\(/g)].map(
      (m) => m[0],
    );
    // The third (#392 stage 2c): the same merges inside a caller's
    // transaction, whose caller records the activity entry. A delete
    // (2026-12-07, merge_ingredients) only of a record a batch names in
    // `deletes`, in the same commit as its merges.
    expect(writes.filter((w) => w !== 'FieldValue.delete(')).toEqual([
      'tx.set(',
      'tx.delete(',
      'tx.set(',
      'tx.set(',
      'tx.delete(',
    ]);
    const merges =
      'for \\(const p of ready\\) tx\\.set\\(p\\.ref, p\\.write, \\{ merge: true \\}\\);';
    const deletes =
      'for \\(const d of deletes\\) tx\\.delete\\(collectionOf\\(d\\.def\\)\\.doc\\(d\\.id\\)\\);';
    expect(seam).toMatch(
      new RegExp(`commit: \\(\\) => \\{\\n\\s*${merges}\\n\\s*${deletes}\\n\\s*\\},`),
    );
    // A write or a batch of them (review of #395): each prepared merge,
    // then one activity entry, in the one transaction.
    expect(seam).toMatch(
      new RegExp(`${merges}\\n\\s*${deletes}\\n\\s*tx\\.set\\(\\.\\.\\.activity\\(`),
    );
    expect(seam).toMatch(/commit\(tx, ready, deletes, how\.tool, how\.summary\)/);
    // Sealed by the codec, and checked whole before it is sent.
    expect(seam).toMatch(/await codec\.sealRegistered\(def, id, plain\)/);
    expect(seam).toMatch(/def\.schema\.safeParse\(checked\)/);
  });
});
