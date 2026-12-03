import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SEALED_FIELDS } from '@mossgoblin/schema';
import ts from 'typescript';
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
/** What the filter before #365 kept: it dropped a line that began with `/**`. */
const oldCodeLines = (text: string) =>
  text.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*\*)/.test(l));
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

/**
 * The Firestore SDK's writes in `text` not reached through the context:
 * a call of one of its write functions by name (`setDoc`, `updateDoc`,
 * `deleteDoc`, `addDoc`, `writeBatch`, `runTransaction`, the web SDK's
 * whole write surface outside the batch and transaction objects), and a
 * call of `.set(`, `.update(`, `.delete(` or `.commit(` (those objects'
 * write methods) on anything but a member of `ctx`. So a module over the
 * context makes no write but the context's; a local Map's `.set(` is
 * flagged too, and would be a deliberate edit here.
 */
function sdkWrites(text: string): string[] {
  const found: string[] = [];
  for (const m of text.matchAll(
    /\b(?:setDoc|updateDoc|deleteDoc|addDoc|writeBatch|runTransaction)\s*(?:\?\.\s*)?\(/g,
  )) {
    found.push(m[0]);
  }
  // `.set(`, and an optional call, `.set?.(` (review of #369).
  for (const m of text.matchAll(/\.\s*(?:set|update|delete|commit)\s*(?:\?\.\s*)?\(/g)) {
    const receiver = receiverAt(text, m.index);
    if (!/^ctx\b/.test(receiver)) found.push(`${receiver}${m[0]}`);
  }
  // Since the review of #369: one of those names by element access
  // (`db['set'](`), or taken out by destructuring (`const { set } = db`,
  // `({ commit }) =>`), on anything, the context included.
  for (const m of text.matchAll(
    new RegExp(String.raw`\[\s*(['"\`])(?:${WRITE_NAMES})\1\s*\]`, 'g'),
  )) {
    found.push(m[0]);
  }
  for (const m of text.matchAll(
    new RegExp(
      String.raw`\{[^{}]*\b(?:${WRITE_NAMES})\b[^{}]*\}\s*(?::[^=;]*)?=(?![=>])|\(\s*\{[^{}]*\b(?:${WRITE_NAMES})\b[^{}]*\}`,
      'g',
    ),
  )) {
    found.push(m[0]);
  }
  return found;
}
/** The SDK's write calls' names, and its batch and transaction write methods'. */
const WRITE_NAMES =
  'set|update|delete|commit|setDoc|updateDoc|deleteDoc|addDoc|writeBatch|runTransaction';

/**
 * A note's or a share's path, or the notes collection's: by name, called
 * or not, after `.` or `?.`, by element access (`paths['note']`), or
 * taken out by destructuring (`const { note } = paths`; review of
 * #369).
 */
const NOTE_OR_SHARE_PATH =
  /\bpaths\s*\??\.\s*(?:notes?|share)\b|\bpaths\s*(?:\?\.)?\s*\[\s*(['"`])(?:notes?|share)\1|\{[^{}]*\b(?:notes?|share)\b[^{}]*\}\s*=\s*paths\b/;
/**
 * The app's non-spec files that name a note's or a share's path
 * (review of #368): the service and its modules, and the share
 * controls, which watch a share read only. A new one is a deliberate
 * edit here.
 */
const NAMES_NOTE_OR_SHARE_PATH = [
  'app/notes/concept-writes.ts',
  'app/notes/note-shares.ts',
  'app/notes/notes.service.ts',
  'app/public-copy/share-controls.ts',
];

/**
 * The named parts of the context a module may take (review of #369):
 * the exported type aliases in `contextText` (notes-context.ts) that are
 * exactly `Pick<NotesContext, 'a' | 'b' | ...>`, string literals naming
 * members of the `NotesContext` interface declared there. Not `any`,
 * not a structural literal, not `Partial<...>`, `Pick<..., string>`,
 * an intersection or an unexported alias.
 */
function contextParts(contextText: string): Set<string> {
  const sf = ts.createSourceFile('notes-context.ts', contextText, ts.ScriptTarget.Latest, true);
  const iface = sf.statements.find(
    (st): st is ts.InterfaceDeclaration =>
      ts.isInterfaceDeclaration(st) && st.name.text === 'NotesContext',
  );
  const members = new Set(
    iface?.members.flatMap((m) => (m.name && ts.isIdentifier(m.name) ? [m.name.text] : [])),
  );
  const parts = new Set<string>();
  for (const st of sf.statements) {
    if (!ts.isTypeAliasDeclaration(st) || st.typeParameters) continue;
    if (!st.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) continue;
    const t = st.type;
    if (!ts.isTypeReferenceNode(t) || !ts.isIdentifier(t.typeName) || t.typeName.text !== 'Pick') {
      continue;
    }
    const [from, keys] = t.typeArguments ?? [];
    if (
      t.typeArguments?.length !== 2 ||
      !ts.isTypeReferenceNode(from) ||
      !ts.isIdentifier(from.typeName) ||
      from.typeName.text !== 'NotesContext' ||
      from.typeArguments
    ) {
      continue;
    }
    const literals = ts.isUnionTypeNode(keys) ? keys.types : [keys];
    const named = literals.every(
      (k) =>
        ts.isLiteralTypeNode(k) && ts.isStringLiteral(k.literal) && members.has(k.literal.text),
    );
    if (named) parts.add(st.name.text);
  }
  return parts;
}

/**
 * What is wrong with each place `service` (notes.service.ts's text)
 * hands over its context, and how many calls hand it over well (review
 * of #368, tightened in the review of #369). Every `.ctx` in it must
 * be `this.ctx` as the first argument of a call of a function imported
 * by name, not as a type, from a file beside it under app/notes/ (not
 * the service), and every declaration of that function there must be
 * an exported function declaration whose first parameter is `ctx`,
 * typed as one of `parts` (contextParts) imported under its own name
 * from './notes-context', and declared nowhere else in that file. So a
 * module typed `ctx: any`, the whole `NotesContext`, an inline `Pick`,
 * an arrow, a re-export from elsewhere or a local stand-in for the type
 * is not taken. Nor is `ctx` taken out by destructuring, nor
 * `this.context()` called anywhere but in the `ctx` field's
 * initialiser. `moduleText` reads a sibling by its import specifier.
 */
function contextCalls(
  service: string,
  moduleText: (spec: string) => string | undefined,
  parts: Set<string>,
): { calls: number; problems: string[] } {
  const parse = (name: string, text: string) =>
    ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
  const imported = (sf: ts.SourceFile) => {
    const out = new Map<string, { spec: string; name: string; typeOnly: boolean }>();
    for (const st of sf.statements) {
      if (!ts.isImportDeclaration(st) || !st.importClause) continue;
      const spec = (st.moduleSpecifier as ts.StringLiteral).text;
      const named = st.importClause.namedBindings;
      if (!named || !ts.isNamedImports(named)) continue;
      for (const el of named.elements) {
        out.set(el.name.text, {
          spec,
          name: (el.propertyName ?? el.name).text,
          typeOnly: st.importClause.isTypeOnly || el.isTypeOnly,
        });
      }
    }
    return out;
  };
  const sf = parse('notes.service.ts', service);
  const imports = imported(sf);
  const problems: string[] = [];
  let calls = 0;
  const takesContext = (spec: string, name: string): string | undefined => {
    if (!/^\.\/[\w-]+$/.test(spec) || spec === './notes.service') return `from ${spec}`;
    const text = moduleText(spec);
    if (text === undefined) return `no file ${spec}`;
    const mod = parse(`${spec}.ts`, text);
    const modImports = imported(mod);
    let declared = 0;
    for (const st of mod.statements) {
      const n = (st as { name?: ts.Node }).name;
      if (!n || !ts.isIdentifier(n) || n.text !== name) continue;
      if (!ts.isFunctionDeclaration(st)) return `${spec}: ${name} is not a function declaration`;
      declared++;
      const exported = st.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
      const first = st.parameters[0];
      const type = first?.type;
      const part =
        type &&
        ts.isTypeReferenceNode(type) &&
        ts.isIdentifier(type.typeName) &&
        !type.typeArguments
          ? type.typeName.text
          : undefined;
      if (
        !exported ||
        !first ||
        !ts.isIdentifier(first.name) ||
        first.name.text !== 'ctx' ||
        first.questionToken ||
        first.initializer ||
        !part ||
        !parts.has(part)
      ) {
        return `${spec}: ${name} does not take ctx as a named part of NotesContext first`;
      }
      const from = modImports.get(part);
      if (from?.spec !== './notes-context' || from.name !== part) {
        return `${spec}: ${part} not imported from ./notes-context`;
      }
      let own: string | undefined;
      const walk = (node: ts.Node) => {
        const named = (node as { name?: ts.Node }).name;
        if (named && ts.isIdentifier(named) && named.text === part && !ts.isImportSpecifier(node)) {
          own = `${spec}: declares its own ${part}`;
        }
        ts.forEachChild(node, walk);
      };
      walk(mod);
      if (own) return own;
    }
    return declared ? undefined : `${spec}: no function ${name}`;
  };
  const keyOf = (node: ts.Node | undefined) =>
    node && (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) ? node.text : undefined;
  const visit = (node: ts.Node) => {
    // `const { ctx } = this`, `const { context: c } = this` (review of #369).
    if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
      const key = keyOf(node.propertyName ?? node.name);
      if (key === 'ctx' || key === 'context') problems.push(`${node.getText(sf)} destructured`);
    }
    const access = ts.isPropertyAccessExpression(node)
      ? node.name.text
      : ts.isElementAccessExpression(node)
        ? keyOf(node.argumentExpression)
        : undefined;
    // `this.context()` only as the `ctx` field's initialiser.
    if (access === 'context' && ts.isPropertyAccessExpression(node)) {
      const call = node.parent;
      const field = call.parent;
      const ok =
        node.expression.kind === ts.SyntaxKind.ThisKeyword &&
        ts.isCallExpression(call) &&
        call.expression === node &&
        ts.isPropertyDeclaration(field) &&
        field.initializer === call &&
        keyOf(field.name) === 'ctx';
      if (!ok) problems.push(`${node.getText(sf)} outside the ctx field's initialiser`);
    } else if (access === 'context') {
      problems.push(`${node.getText(sf)} outside the ctx field's initialiser`);
    }
    if (access === 'ctx') {
      const target = node as ts.PropertyAccessExpression | ts.ElementAccessExpression;
      const call = node.parent;
      const at = node.getText(sf);
      if (
        target.expression.kind !== ts.SyntaxKind.ThisKeyword ||
        !ts.isPropertyAccessExpression(node) ||
        !ts.isCallExpression(call) ||
        call.arguments[0] !== node
      ) {
        problems.push(`${at} not the first argument of a call`);
      } else if (!ts.isIdentifier(call.expression)) {
        problems.push(`${call.expression.getText(sf)}(${at}): not a bare imported function`);
      } else {
        const imp = imports.get(call.expression.text);
        const why = !imp
          ? 'not imported'
          : imp.typeOnly
            ? 'imported as a type'
            : takesContext(imp.spec, imp.name);
        if (why) problems.push(`${call.expression.text}(${at}): ${why}`);
        else calls++;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { calls, problems };
}

/**
 * The keys each keyed store in `NotesService.context()` reaches
 * (#349 pass 4, 2026-12-02, review of #370), by member, each key
 * resolved to its string: the store is the second argument of a
 * `keyedStore(...)` call that is a property of the object `context()`
 * returns, and must be an array literal of identifiers, each a string
 * constant declared in the service or imported by name from a file
 * beside it (`moduleText` reads one by its specifier). A spread, a
 * variable in place of the array, a key not so resolved, or a
 * `keyedStore` call anywhere else in the service is a problem.
 * `context()` holds one return, of one object literal, every property
 * written out: no spread, and no shorthand of a value declared outside
 * `context()` (review of #371, 2026-12-02). In the service,
 * `keyedStore` is imported by name only from `./keyed-store`, never
 * whole, and named nowhere but as the callee of a call read here, so
 * an alias, a namespace import or another path to keyed-store is a
 * problem. And since the review of #372 (2026-12-02, #349) the service
 * hands the maker on to no one: it has no `export *` of any form, and
 * no export but a type-only one that is named `keyedStore` or comes
 * from keyed-store. Another file then reaches the maker only through
 * keyed-store itself, which `keyedStoreElsewhere` reads. A guard over
 * these files' text, not a proof.
 */
function contextStores(
  service: string,
  moduleText: (spec: string) => string | undefined,
): { stores: Record<string, string[]>; problems: string[] } {
  const parse = (name: string, text: string) =>
    ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
  const sf = parse('notes.service.ts', service);
  const problems: string[] = [];
  const stores: Record<string, string[]> = {};
  const constant = (file: ts.SourceFile, name: string): string | undefined => {
    for (const st of file.statements) {
      if (!ts.isVariableStatement(st)) continue;
      if (!(st.declarationList.flags & ts.NodeFlags.Const)) continue;
      for (const d of st.declarationList.declarations) {
        if (!ts.isIdentifier(d.name) || d.name.text !== name) continue;
        const init = d.initializer;
        return init && ts.isStringLiteralLike(init) ? init.text : undefined;
      }
    }
    return undefined;
  };
  const imports = new Map<string, { spec: string; name: string }>();
  // No way round the import statement (2026-12-03, #349, the last
  // carried guard item): keyed-store loaded by `require(...)` or a
  // dynamic `import(...)` would hand the maker over under any name.
  const loads = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const loader =
        callee.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(callee) && callee.text === 'require');
      const arg = node.arguments[0];
      if (loader && !(arg && ts.isStringLiteralLike(arg) && !/keyed-store/.test(arg.text))) {
        problems.push(`loads a module at run time: ${node.getText(sf)}`);
      }
    }
    ts.forEachChild(node, loads);
  };
  loads(sf);
  // What the service exports (review of #372): no `export *`, and no
  // value export named keyedStore or taken from keyed-store.
  for (const st of sf.statements) {
    if (ts.isExportDeclaration(st)) {
      const from = st.moduleSpecifier && (st.moduleSpecifier as ts.StringLiteral).text;
      const clause = st.exportClause;
      if (!clause || !ts.isNamedExports(clause)) {
        problems.push(`exports everything: ${st.getText(sf)}`);
        continue;
      }
      if (st.isTypeOnly) continue;
      for (const el of clause.elements) {
        if (el.isTypeOnly) continue;
        const names = [el.name.text, el.propertyName?.text];
        if (names.includes('keyedStore') || (from !== undefined && /keyed-store/.test(from))) {
          problems.push(`exports ${el.getText(sf)}${from ? ` from ${from}` : ''}`);
        }
      }
    } else if (
      ts.canHaveModifiers(st) &&
      ts.getModifiers(st)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) &&
      !ts.isInterfaceDeclaration(st) &&
      !ts.isTypeAliasDeclaration(st)
    ) {
      const named = ts.isVariableStatement(st)
        ? st.declarationList.declarations.map((d) => d.name.getText(sf))
        : [(st as { name?: ts.Node }).name?.getText(sf)];
      if (named.includes('keyedStore')) problems.push(`exports keyedStore: ${st.getText(sf)}`);
    }
  }
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !st.importClause) continue;
    const named = st.importClause.namedBindings;
    const from = (st.moduleSpecifier as ts.StringLiteral).text;
    if (
      /keyed-store/.test(from) &&
      (st.importClause.name || (named && !ts.isNamedImports(named)))
    ) {
      problems.push(`keyed-store imported whole: ${st.getText(sf)}`);
    }
    if (!named || !ts.isNamedImports(named)) continue;
    for (const el of named.elements) {
      const imp = {
        spec: (st.moduleSpecifier as ts.StringLiteral).text,
        name: (el.propertyName ?? el.name).text,
      };
      imports.set(el.name.text, imp);
      if (imp.name === 'keyedStore' && imp.spec !== './keyed-store') {
        problems.push(`keyedStore imported from ${imp.spec}`);
      }
    }
  }
  const resolve = (id: ts.Identifier): string | undefined => {
    const own = constant(sf, id.text);
    if (own !== undefined) return own;
    const imp = imports.get(id.text);
    if (!imp || !/^\.\/[\w-]+$/.test(imp.spec)) return undefined;
    const text = moduleText(imp.spec);
    return text === undefined ? undefined : constant(parse(`${imp.spec}.ts`, text), imp.name);
  };
  const isKeyedStore = (call: ts.CallExpression) =>
    ts.isIdentifier(call.expression) &&
    imports.get(call.expression.text)?.name === 'keyedStore' &&
    imports.get(call.expression.text)?.spec === './keyed-store';
  const read = new Set<ts.Node>();
  /** Every name declared anywhere inside `node`. */
  const declaredIn = (node: ts.Node) => {
    const names = new Set<string>();
    const walk = (n: ts.Node) => {
      if (
        (ts.isVariableDeclaration(n) || ts.isFunctionDeclaration(n)) &&
        n.name &&
        ts.isIdentifier(n.name)
      ) {
        names.add(n.name.text);
      }
      ts.forEachChild(n, walk);
    };
    walk(node);
    return names;
  };
  const visit = (node: ts.Node) => {
    if (ts.isMethodDeclaration(node) && node.name.getText(sf) === 'context' && node.body) {
      // Its own returns, not those of a function inside it (a getter's).
      const returns: ts.ReturnStatement[] = [];
      const own = (n: ts.Node) => {
        if (ts.isReturnStatement(n)) returns.push(n);
        if (!ts.isFunctionLike(n)) ts.forEachChild(n, own);
      };
      ts.forEachChild(node.body, own);
      const returned = returns.length === 1 ? returns[0].expression : undefined;
      if (!returned || !ts.isObjectLiteralExpression(returned)) {
        problems.push('context() returns no single object literal');
      } else {
        const local = declaredIn(node.body);
        for (const p of returned.properties) {
          if (ts.isSpreadAssignment(p)) {
            problems.push(`context() spreads ${p.expression.getText(sf)}`);
            continue;
          }
          if (ts.isShorthandPropertyAssignment(p) && !local.has(p.name.text)) {
            problems.push(`context() takes ${p.name.text} from outside it`);
            continue;
          }
          if (!ts.isPropertyAssignment(p) || !ts.isCallExpression(p.initializer)) continue;
          const call = p.initializer;
          if (!isKeyedStore(call)) continue;
          read.add(call);
          const member = p.name.getText(sf);
          const keys = call.arguments[1];
          if (!keys || !ts.isArrayLiteralExpression(keys)) {
            problems.push(`${member}: keys not an array literal`);
            continue;
          }
          stores[member] = [];
          for (const k of keys.elements) {
            const value = ts.isIdentifier(k) ? resolve(k) : undefined;
            if (value === undefined)
              problems.push(`${member}: ${k.getText(sf)} not a key constant`);
            else stores[member].push(value);
          }
        }
      }
    }
    if (ts.isCallExpression(node) && isKeyedStore(node) && !read.has(node)) {
      problems.push(`${node.getText(sf)} outside context()'s returned object`);
    }
    if (
      ts.isIdentifier(node) &&
      node.text === 'keyedStore' &&
      !ts.isImportSpecifier(node.parent) &&
      !(ts.isCallExpression(node.parent) && read.has(node.parent))
    ) {
      problems.push(`keyedStore named outside a store read: ${node.parent.getText(sf)}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { stores, problems };
}

/** Where the keyed store is made, and the only other file that may name it. */
const KEYED_STORE_HOME = 'app/notes/keyed-store.ts';
const KEYED_STORE_USER = 'app/notes/notes.service.ts';

/**
 * Why app file `file` (not a spec) may not hold `text` (review of #371,
 * 2026-12-02): outside the store's own file and NotesService, no code
 * line names `keyedStore`, and nothing imports from `keyed-store` but
 * its types, so a store made in another file, under any alias or
 * namespace, is seen. NotesService itself is read by `contextStores`.
 */
function keyedStoreElsewhere(file: string, text: string): string[] {
  if (file === KEYED_STORE_HOME || file === KEYED_STORE_USER) return [];
  const problems: string[] = [];
  const lines = codeLines(text);
  if (lines.some((l) => /\bkeyedStore\b/.test(l))) problems.push(`${file} names keyedStore`);
  const joined = lines.join('\n');
  for (const m of joined.matchAll(
    /\b(import|export)\b(\s+type\b)?[^;]*?\bfrom\s*['"][^'"]*keyed-store['"]/g,
  )) {
    if (!m[2]) problems.push(`${file} takes a value from keyed-store`);
  }
  if (/\b(?:import|require)\s*\(\s*['"][^'"]*keyed-store/.test(joined)) {
    problems.push(`${file} loads keyed-store`);
  }
  return problems;
}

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
    // Nothing in the app chooses a plain form, or reads or names a
    // sealing setting, the old switch's device flag included (its
    // clearing went on 2026-12-02, #349 pass 2).
    const decides = (l: string) =>
      /\bwrittenForms\(|\bPLAIN_FORMS\b|sealNotes|NOTE_SEALING/.test(l);
    expect(where(FRONTEND, decides)).toEqual([]);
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
    // Each is a form the filter before #365 dropped (review of #368).
    const hidden = [
      `/** x */ inject(NOTES_API);`,
      `  /** kept */ private readonly raw = inject(NOTES_API);`,
    ];
    for (const p of hidden) {
      expect(injectsNotesApi(codeLines(p).join('\n')), p).toBe(1);
      expect(injectsNotesApi(oldCodeLines(p).join('\n')), p).toBe(0);
    }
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
    // Named by the context's name, or importing from its file, as each
    // module does for its own part since the review of #369.
    const modules = sources(FRONTEND).filter(
      (f) =>
        f !== 'app/notes/notes.service.ts' &&
        /\bNotesContext\b|['"]\.\/notes-context['"]/.test(text(f)),
    );
    // Not vacuous: the context and the first module over it are read.
    expect(modules).toContain('app/notes/notes-context.ts');
    expect(modules).toContain('app/notes/note-shares.ts');
    expect(modules).toContain('app/notes/concept-writes.ts');
    const flagged = modules.filter((f) => importsFirestore(text(f)) || importsService(text(f)));
    expect(flagged).toEqual([]);
    // Nor a write by the SDK's names, nor a write method on anything but
    // the context (review of #368).
    expect(modules.flatMap((f) => sdkWrites(text(f)).map((w) => `${f}: ${w}`))).toEqual([]);
    const writing = [
      `await setDoc(doc(db, path), data);`,
      `updateDoc(ref, { body });`,
      `deleteDoc(ref).catch(report);`,
      `addDoc(col, data);`,
      `const b = writeBatch(db);`,
      `await runTransaction(db, async (tx) => tx.get(ref));`,
      `batch.set(ref, data, { merge: true });`,
      `tx.update(ref, { title });`,
      `b.delete(ref);`,
      `writeBatch(db).commit();`,
      `this.api.set(db, path, data, true);`,
      `api\n  .set(db, path, data, true);`,
      // Element access, optional calls, destructuring (review of #369).
      `db['set'](path, data);`,
      `ctx.api["commit"](writes);`,
      `batch[\`delete\`](ref);`,
      `db.set?.(path, data);`,
      `db?.update(ref, data);`,
      `setDoc?.(ref, data);`,
      `const { set } = db;`,
      `const { set: put, commit } = ctx.api;`,
      `const { setDoc } = sdk;`,
      `let { update }: Writer = tx;`,
      `const write = ({ commit }) => commit(writes);`,
      `function w({ set }: Api) {}`,
    ];
    for (const p of writing) expect(sdkWrites(p), p).not.toEqual([]);
    const through = [
      `ctx.api.set(path, { ...update, ...stamp }, true);`,
      `ctx.api\n  .createIfAbsent(paths.note(uid, id), stub)`,
      `ctx.api.commit(writes).then(() => undefined);`,
      `ctx.store.set(PENDING_CONCEPTS_KEY, rest);`,
      `ctx.making.delete(id);`,
      `ctx.copyWrites.set(next);`,
      `delete out[id];`,
      `const rest = pending.filter((n) => conceptId(n) !== id);`,
      `ctx.api?.set(path, data, true);`,
      `const { [shareId]: _done, ...rest } = all;`,
      `const { refused, written } = writeConcept(ctx, id, change);`,
      `writes.push({ path: paths.note(uid, id), data: { shareId }, merge: true });`,
      `if (a === b) return;`,
      `const upd = { settled: true };`,
    ];
    for (const p of through) expect(sdkWrites(p), p).toEqual([]);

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

  // Note and share paths are named only where the service and its
  // modules write and the share controls watch (review of #368).
  it('names a note or a share path only in the listed files', () => {
    expect(where(FRONTEND, (l) => NOTE_OR_SHARE_PATH.test(l))).toEqual(
      [...NAMES_NOTE_OR_SHARE_PATH].sort(),
    );
    const named = (text: string) => codeLines(text).some((l) => NOTE_OR_SHARE_PATH.test(l));
    const planted = [
      `const p = paths.note(uid, id);`,
      `this.db.listenDoc(paths.share(id), {}, next);`,
      `query(collection(db, paths.notes(uid)));`,
      `/** x */ paths.share(shareId)`,
      // Element access, optional chaining, uncalled, destructured (review
      // of #369).
      `paths['note'](uid, id);`,
      `paths["share"](id);`,
      `paths?.note(uid, id);`,
      `paths?.['notes'](uid);`,
      `const at = paths.note;`,
      `const { note } = paths;`,
      `const { share: s, notes } = paths;`,
    ];
    for (const p of planted) expect(named(p), p).toBe(true);
    const fine = [
      `// paths.note(uid, id)`,
      `/** paths.share(id) */`,
      `paths.reminder(uid, id)`,
      `paths.noteVersions(uid, id)`,
      `mypaths.note(uid, id)`,
      `paths.noteVersion(uid, id)`,
      `paths['reminder'](uid, id)`,
      `const { note } = other;`,
    ];
    for (const p of fine) expect(named(p), p).toBe(false);
  });

  // The NotesContext test above finds the modules by name, so it cannot
  // tell a module typed `ctx: any` from one over the context (review of
  // #368): this reads, by parsing, each call in notes.service.ts that
  // hands `this.ctx` over, and since the review of #369 holds each
  // module to a named Pick of NotesContext, and `ctx` to one field.
  it('hands its context only to functions over a named part of it beside it', () => {
    const read = (spec: string) => {
      const path = join(FRONTEND, 'app/notes', `${spec}.ts`);
      return existsSync(path) ? readFileSync(path, 'utf8') : undefined;
    };
    const service = readFileSync(join(FRONTEND, 'app/notes/notes.service.ts'), 'utf8');
    const parts = contextParts(read('./notes-context') ?? '');
    // The parts the modules take today, each a Pick of NotesContext.
    expect([...parts].sort()).toEqual(['ConceptsContext', 'SharesContext']);
    const real = contextCalls(service, read, parts);
    expect(real.problems).toEqual([]);
    // Not vacuous: the public copy's and the concepts' calls are read.
    expect(real.calls).toBeGreaterThanOrEqual(15);

    // What it is for: the parts. Only Good and One are Picks of named
    // members; the rest are looser, or not exported.
    const planted = contextParts(
      [
        `export interface NotesContext { uid: string; api: unknown; find(id: string): void; }`,
        `export type Good = Pick<NotesContext, 'uid' | 'api'>;`,
        `export type One = Pick<NotesContext, 'find'>;`,
        `export type Loose = Partial<NotesContext>;`,
        `export type Shape = { uid: string };`,
        `export type Wide = Pick<NotesContext, string>;`,
        `export type Every = Pick<NotesContext, keyof NotesContext>;`,
        `export type Unknown = Pick<NotesContext, 'uid' | 'nope'>;`,
        `export type AnyPick = Pick<any, 'uid'>;`,
        `export type Joined = Pick<NotesContext, 'uid'> & { x: 1 };`,
        `export type Generic<K extends keyof NotesContext> = Pick<NotesContext, K>;`,
        `export type Whole = NotesContext;`,
        `export type Anything = any;`,
        `type Hidden = Pick<NotesContext, 'uid'>;`,
      ].join('\n'),
    );
    expect([...planted].sort()).toEqual(['Good', 'One']);

    // And the modules and calls.
    const over = (type: string, more = '') =>
      `import type { ${type} } from './notes-context';\n${more}export function f(ctx: ${type}, id: string): void {}`;
    const modules: Record<string, string> = {
      './good': over('Good'),
      './one': over('One'),
      './any': `import type { Good } from './notes-context';\nexport function f(ctx: any, id: string): void {}`,
      './whole': over('NotesContext'),
      './loose': over('Loose'),
      './shape': over('Shape'),
      './hidden': over('Hidden'),
      './inline': `import type { NotesContext } from './notes-context';\nexport function f(ctx: Pick<NotesContext, 'uid'>): void {}`,
      './partial': `import type { NotesContext } from './notes-context';\nexport function f(ctx: Partial<NotesContext>): void {}`,
      './literal': `export function f(ctx: { uid: string }): void {}`,
      './second': `import type { Good } from './notes-context';\nexport function f(id: string, ctx: Good): void {}`,
      './arrow': `import type { Good } from './notes-context';\nexport const f = (ctx: Good) => undefined;`,
      './local': `type Good = any;\nexport function f(ctx: Good): void {}`,
      './aliased': `import type { Loose as Good } from './notes-context';\nexport function f(ctx: Good): void {}`,
      './elsewhere': `import type { Good } from './notes.service';\nexport function f(ctx: Good): void {}`,
      './shadow': `import type { Good } from './notes-context';\nnamespace N { export interface Good {} }\nexport function f(ctx: Good): void {}`,
      './overload': `import type { Good } from './notes-context';\nexport function f(ctx: Good): void;\nexport function f(ctx: unknown): void {}`,
      './unexported': `import type { Good } from './notes-context';\nfunction f(ctx: Good): void {}\nexport { f };`,
      './optional': `import type { Good } from './notes-context';\nexport function f(ctx?: Good): void {}`,
    };
    const run = (body: string, from = './good', field = '') =>
      contextCalls(
        `import { f } from '${from}';\nimport * as ns from './good';\nclass S {\n${field}  m() {\n    ${body}\n  }\n}`,
        (spec) => modules[spec],
        planted,
      );
    expect(run('f(this.ctx, id);')).toEqual({ calls: 1, problems: [] });
    expect(run('return f(this.ctx);', './one')).toEqual({ calls: 1, problems: [] });
    expect(
      run('f(this.ctx);', './good', '  private readonly ctx: NotesContext = this.context();\n'),
    ).toEqual({ calls: 1, problems: [] });
    const wrong: [string, string?, string?][] = [
      ['f(this.ctx, id);', './any'],
      ['f(this.ctx);', './whole'],
      ['f(this.ctx);', './loose'],
      ['f(this.ctx);', './shape'],
      ['f(this.ctx);', './hidden'],
      ['f(this.ctx);', './inline'],
      ['f(this.ctx);', './partial'],
      ['f(this.ctx);', './literal'],
      ['f(this.ctx, id);', './second'],
      ['f(this.ctx);', './arrow'],
      ['f(this.ctx);', './local'],
      ['f(this.ctx);', './aliased'],
      ['f(this.ctx);', './elsewhere'],
      ['f(this.ctx);', './shadow'],
      ['f(this.ctx);', './overload'],
      ['f(this.ctx);', './unexported'],
      ['f(this.ctx);', './optional'],
      ['f(this.ctx);', '../kitchen/good'],
      ['f(this.ctx);', './notes.service'],
      ['f(this.ctx);', './missing'],
      ['g(this.ctx);'],
      ['ns.f(this.ctx);'],
      ['f(id, this.ctx);'],
      ['const c = this.ctx;'],
      ["f(this['ctx']);"],
      ['f(self.ctx);'],
      ['((c) => f(c))(this.ctx);'],
      // Destructured, and the builder called again (review of #369).
      ['const { ctx } = this;\n    f(ctx);'],
      ['const { ctx: c } = this;\n    f(c);'],
      ["const { 'ctx': c } = this;"],
      ['f(this.context());'],
      ['const { context } = this;'],
      ["f(this['context']());"],
      ['f(this.ctx);', './good', '  private readonly other = this.context();\n'],
      ['f(this.ctx);', './good', '  private readonly ctx = [this.context()][0];\n'],
      ['f(this.ctx);', './good', '  private readonly ctx = this.context;\n'],
    ];
    for (const [body, from, field] of wrong) {
      expect(run(body, from, field).problems, `${body} from ${from ?? './good'}`).not.toEqual([]);
    }
    const typeOnly = contextCalls(
      `import type { f } from './good';\nclass S { m() { f(this.ctx); } }`,
      (spec) => modules[spec],
      planted,
    );
    expect(typeOnly.problems).not.toEqual([]);
  });

  // The keyed stores are the modules' reach into the device's storage
  // (review of #369); their key lists are what bounds it, so a key
  // added to either, the held saves' above all, must be seen here
  // (#349 pass 4, 2026-12-02, review of #370).
  it('gives each keyed store in its context exactly its own keys', () => {
    const read = (spec: string) => {
      const path = join(FRONTEND, 'app/notes', `${spec}.ts`);
      return existsSync(path) ? readFileSync(path, 'utf8') : undefined;
    };
    const service = readFileSync(join(FRONTEND, 'app/notes/notes.service.ts'), 'utf8');
    expect(contextStores(service, read)).toEqual({
      stores: {
        shareStore: ['goblin.publicCopyWrites'],
        conceptStore: ['goblin.pendingConcepts', 'goblin.pendingMoods', 'goblin.pendingItems'],
      },
      problems: [],
    });

    // Plants, each made on the real service, so each must change it.
    const share = '[PUBLIC_COPY_WRITES_KEY]';
    const concepts = '[PENDING_CONCEPTS_KEY, PENDING_MOODS_KEY, PENDING_ITEMS_KEY]';
    const planted = (from: string, to: string, more = '') => {
      expect(service).toContain(from);
      return contextStores(more + service.replace(from, to), read);
    };
    // A further key, resolved to its string: the held saves'.
    const widened = planted(share, '[PUBLIC_COPY_WRITES_KEY, PENDING_SAVES_KEY]');
    expect(widened.problems).toEqual([]);
    expect(widened.stores['shareStore']).toEqual([
      'goblin.publicCopyWrites',
      'goblin.pendingSaves',
    ]);
    const wrong = [
      planted(concepts, '[PENDING_CONCEPTS_KEY, PENDING_MOODS_KEY, ...more]'),
      planted(concepts, '[...[PENDING_CONCEPTS_KEY, PENDING_MOODS_KEY, PENDING_ITEMS_KEY]]'),
      planted(share, 'shareKeys', 'const shareKeys = [PUBLIC_COPY_WRITES_KEY];\n'),
      planted(share, "['goblin.publicCopyWrites']"),
      planted(share, '[PUBLIC_COPY_WRITES_KEY, NOT_DECLARED_KEY]'),
      planted(
        'private context(): NotesContext {',
        'private other = keyedStore(() => this.store, [PENDING_SAVES_KEY]);\n  private context(): NotesContext {',
      ),
      // Since the review of #371 (2026-12-02): a store built outside
      // the literal, or reached by another name or path.
      planted('      random: (bytes) =>', '      ...extra,\n      random: (bytes) =>'),
      planted(
        `shareStore: keyedStore(() => this.store, ${share}),`,
        'shareStore,',
        'const shareStore = makeShareStore();\n',
      ),
      planted("from './keyed-store';", "from '../notes/keyed-store';"),
      planted(
        `shareStore: keyedStore(() => this.store, ${share}),`,
        `shareStore: stores.keyedStore(() => this.store, ${share}),`,
        "import * as stores from './keyed-store';\n",
      ),
      planted(
        `shareStore: keyedStore(() => this.store, ${share}),`,
        `shareStore: stores['keyed' + 'Store'](() => this.store, ${share}),`,
        "import * as stores from './keyed-store';\n",
      ),
      planted(
        '    const self = this;\n',
        '    const self = this;\n    if (self.uid) return {} as NotesContext;\n',
      ),
    ];
    wrong.forEach((r, i) => expect(r.problems, `plant ${i}`).not.toEqual([]));
    // Since the review of #372 (2026-12-02): the maker handed on by an
    // export of the service, for another file to reach through a
    // namespace import of it (`n['keyed' + 'Store']`).
    const handedOn = [
      `export * from './keyed-store';`,
      `export * as ks from './keyed-store';`,
      `export * from './note-record';`,
      `export type * from './keyed-store';`,
      `export { keyedStore } from './keyed-store';`,
      `export { keyedStore as ks } from '../notes/keyed-store';`,
      `export { KeyedStore } from './keyed-store';`,
      `export { keyedStore };`,
      `export { keyedStore as makeStore };`,
      `export const ks = keyedStore;`,
      `export function keyedStore() {}`,
    ];
    for (const p of handedOn) {
      expect(contextStores(`${service}\n${p}\n`, read).problems, p).not.toEqual([]);
    }
    // Since 2026-12-03 (#349): keyed-store loaded at run time, or a
    // load whose module cannot be read off the page.
    const loaded = [
      `const k = require('./keyed-store');`,
      `const k = await import('./keyed-store');`,
      `void import('../notes/keyed-store').then((k) => k);`,
      `const k = require(where);`,
      `void import(\`./keyed-\${'store'}\`);`,
    ];
    for (const p of loaded) {
      expect(contextStores(`${service}\n${p}\n`, read).problems, p).not.toEqual([]);
    }
    // Another module loaded lazily by its plain name is not its business.
    expect(contextStores(`${service}\nvoid import('./note-record');\n`, read).problems).toEqual([]);
    // Its types may be handed on.
    const types = [
      `export type { KeyedStore } from './keyed-store';`,
      `export { type KeyedStore } from './keyed-store';`,
    ];
    for (const p of types) {
      expect(contextStores(`${service}\n${p}\n`, read).problems, p).toEqual([]);
    }
    // A shorthand of a value declared inside context() is allowed.
    expect(service).toContain('      now: () => this.now(),\n');
    const local = service
      .replace('      now: () => this.now(),\n', '      now,\n')
      .replace(
        '    const self = this;\n',
        '    const self = this;\n    const now = () => this.now();\n',
      );
    expect(contextStores(local, read).problems).toEqual([]);
  });

  it('makes no keyed store in the app outside NotesService.context()', () => {
    // Every app file but the store's own and NotesService: neither
    // names keyedStore nor takes a value from keyed-store (review of
    // #371, 2026-12-02). NotesService is read above.
    const flagged = sources(FRONTEND).flatMap((f) =>
      keyedStoreElsewhere(f, readFileSync(join(FRONTEND, f), 'utf8')),
    );
    expect(flagged).toEqual([]);
    const other = 'app/notes/note-shares.ts';
    const planted = [
      // A keyed store made in another service.
      `import { keyedStore } from './keyed-store';\nconst s = keyedStore(() => store, [KEY]);`,
      // Under an alias, a namespace, another path, a barrel, or loaded.
      `import { keyedStore as ks } from '../notes/keyed-store';\nconst s = ks(() => store, [KEY]);`,
      `import * as k from './keyed-store';\nconst s = k['keyed' + 'Store'](() => store, [KEY]);`,
      `export * from './keyed-store';`,
      `const k = await import('./keyed-store');`,
    ];
    for (const p of planted) expect(keyedStoreElsewhere(other, p), p).not.toEqual([]);
    // Its types may be named anywhere.
    const fine = [
      `import type { KeyedStore } from './keyed-store';\nlet s: KeyedStore;`,
      `// keyedStore(...) is made only in NotesService.context().`,
    ];
    for (const p of fine) expect(keyedStoreElsewhere(other, p), p).toEqual([]);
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
