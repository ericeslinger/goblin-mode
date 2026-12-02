// npm run unused: a report, not a gate (2026-12-01, #349). Lists the
// source files nothing reaches from an entry point, and the exports no
// other file imports, across the workspaces. It reads imports with the
// TypeScript compiler's parser, so it sees only what an import says:
// a name used from an Angular template still needs a TS import, but a
// file named in a config string or loaded by a path built at run time
// does not, and needs an entry below. `--all` lists every export no
// other file imports, `--json` prints that as JSON.
//
// Entry points, production side: the frontend's main.ts (routes reach
// the screens by dynamic import), the functions' index.ts (its exports
// are the deployed functions), the Worker's index.ts (wrangler.toml
// main), every script in scripts/, and the files scripts hand esbuild by
// path. The builds' swaps count as imports: a functions module
// `x/stand-in.ts` brings in `x/stand-in.emulator.ts`
// (MOSSGOBLIN_EMULATOR_BUILD), and the frontend's emulator-ports.ts
// brings in emulator-ports.e2e.ts (angular.json fileReplacements).
// Test side: every spec, the Playwright and vitest configs.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import ts from 'typescript';

const root = resolve(import.meta.dirname, '..');
const asJson = process.argv.includes('--json');
const all_ = process.argv.includes('--all');

const sourceDirs = /^(packages\/[^/]+\/(src|tests)\/|infra\/worker\/src\/|scripts\/)/;
const all = execFileSync('git', ['ls-files', '-co', '--exclude-standard'], {
  cwd: root,
  encoding: 'utf8',
})
  .split('\n')
  .filter(
    (f) =>
      /\.(ts|mts|mjs)$/.test(f) &&
      !f.endsWith('.d.ts') &&
      (sourceDirs.test(f) ||
        /^packages\/[^/]+\/[^/]+\.config\.ts$/.test(f) ||
        f === 'vitest.config.mts') &&
      existsSync(join(root, f)),
  );
const files = new Set(all);

const prodEntries = [
  'packages/frontend/src/main.ts',
  'packages/functions/src/index.ts',
  'infra/worker/src/index.ts',
  'packages/schema/src/rules/index.ts', // scripts/rules-gen.mjs bundles it by path
  'packages/schema/src/plain-census.ts', // scripts/count-plain.mjs bundles it by path
  ...all.filter((f) => f.startsWith('scripts/')),
];
const isSpec = (f) => /\.spec\.ts$/.test(f);
const isToolConfig = (f) =>
  f === 'vitest.config.mts' || /^packages\/[^/]+\/[^/]+\.config\.ts$/.test(f);
const isTestSide = (f) =>
  isSpec(f) ||
  /(^|\/)testing\//.test(f) ||
  /^packages\/(e2e|rules-tests)\//.test(f) ||
  isToolConfig(f);
const testEntries = all.filter((f) => isSpec(f) || isToolConfig(f));

const aliases = {
  '@mossgoblin/schema': 'packages/schema/src/index.ts',
  '@mossgoblin/editor': 'packages/editor/src/index.ts',
  '@mossgoblin/editor/grammar': 'packages/editor/src/grammar/index.ts',
};
const resolveSpec = (from, spec) => {
  if (aliases[spec]) return aliases[spec];
  if (!spec.startsWith('.')) return undefined;
  const base = relative(root, resolve(root, dirname(from), spec));
  const tries = [
    base,
    base.replace(/\.js$/, '.ts'),
    `${base}.ts`,
    `${base}.mts`,
    `${base}.mjs`,
    `${base}/index.ts`,
  ];
  return tries.find((t) => files.has(t));
};

// Per file: what it imports (target, names; '*' for all), what it
// exports itself, and what it re-exports.
const info = new Map();
for (const file of all) {
  const text = readFileSync(join(root, file), 'utf8');
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const imports = []; // { target, names: string[] | '*' }
  const exports = new Map(); // name -> kind
  const reexports = []; // { target, names: Map<exported, original> | '*' }
  const add = (spec, names) => {
    const target = resolveSpec(file, spec);
    if (target) imports.push({ target, names });
    return target;
  };
  const hasExport = (n) =>
    ts.canHaveModifiers(n) &&
    ts.getModifiers(n)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
  const isDefault = (n) =>
    ts.canHaveModifiers(n) &&
    ts.getModifiers(n)?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);
  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier)) {
      const c = st.importClause;
      const names = [];
      let star = !c; // a bare `import './x'` runs it all
      if (c?.name) names.push('default');
      if (c?.namedBindings) {
        if (ts.isNamespaceImport(c.namedBindings)) star = true;
        else
          for (const el of c.namedBindings.elements) names.push((el.propertyName ?? el.name).text);
      }
      add(st.moduleSpecifier.text, star ? '*' : names);
    } else if (ts.isExportDeclaration(st)) {
      if (st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier)) {
        const target = add(st.moduleSpecifier.text, []);
        if (!target) continue;
        if (!st.exportClause) reexports.push({ target, names: '*' });
        else if (ts.isNamespaceExport(st.exportClause)) {
          exports.set(st.exportClause.name.text, 'namespace');
          imports.at(-1).names = '*';
        } else {
          const m = new Map();
          for (const el of st.exportClause.elements)
            m.set(el.name.text, (el.propertyName ?? el.name).text);
          reexports.push({ target, names: m });
        }
      } else if (st.exportClause && ts.isNamedExports(st.exportClause)) {
        for (const el of st.exportClause.elements) exports.set(el.name.text, 'local');
      }
    } else if (ts.isExportAssignment(st)) {
      exports.set('default', 'default');
    } else if (hasExport(st)) {
      const kind = ts.SyntaxKind[st.kind].replace(/(Declaration|Statement)$/, '').toLowerCase();
      if (isDefault(st)) exports.set('default', kind);
      else if (ts.isVariableStatement(st))
        for (const d of st.declarationList.declarations) {
          if (ts.isIdentifier(d.name)) exports.set(d.name.text, 'const');
        }
      else if (st.name && ts.isIdentifier(st.name)) exports.set(st.name.text, kind);
    }
  }
  // Dynamic imports (the routes' loadComponent) count as using every export.
  const visit = (n) => {
    if (
      ts.isCallExpression(n) &&
      n.expression.kind === ts.SyntaxKind.ImportKeyword &&
      n.arguments[0] &&
      ts.isStringLiteral(n.arguments[0])
    )
      add(n.arguments[0].text, '*');
    // `new Worker(new URL('./pdf.worker', import.meta.url))`
    if (
      ts.isNewExpression(n) &&
      ts.isIdentifier(n.expression) &&
      n.expression.text === 'URL' &&
      n.arguments?.[0] &&
      ts.isStringLiteral(n.arguments[0]) &&
      n.arguments[1]?.getText(sf) === 'import.meta.url'
    )
      add(n.arguments[0].text, '*');
    ts.forEachChild(n, visit);
  };
  visit(sf);
  // Identifier counts, to tell an export used in its own file from a dead
  // one; a property or member that shares the name is not a use.
  const idCount = new Map();
  const count = (n) => {
    const p = n.parent;
    const member =
      p &&
      p.name === n &&
      (ts.isPropertyAccessExpression(p) ||
        ts.isPropertyAssignment(p) ||
        ts.isPropertyDeclaration(p) ||
        ts.isPropertySignature(p) ||
        ts.isMethodDeclaration(p) ||
        ts.isMethodSignature(p) ||
        ts.isGetAccessor(p) ||
        ts.isSetAccessor(p));
    if (ts.isIdentifier(n) && !member) idCount.set(n.text, (idCount.get(n.text) ?? 0) + 1);
    ts.forEachChild(n, count);
  };
  count(sf);
  info.set(file, { imports, exports, reexports, idCount, lines: text.split('\n').length });
}

// The builds' swaps.
for (const file of all) {
  const swap = file.endsWith('/stand-in.ts')
    ? file.replace(/\.ts$/, '.emulator.ts')
    : file === 'packages/frontend/src/environments/emulator-ports.ts'
      ? 'packages/frontend/src/environments/emulator-ports.e2e.ts'
      : undefined;
  if (swap && files.has(swap))
    info.get(file).imports.push({ target: swap, names: '*', swap: true });
}

const importers = new Map(all.map((f) => [f, new Set()]));
for (const [file, i] of info) for (const { target } of i.imports) importers.get(target).add(file);

const reach = (entries) => {
  const seen = new Set();
  const stack = [...entries];
  while (stack.length) {
    const f = stack.pop();
    if (seen.has(f) || !info.has(f)) continue;
    seen.add(f);
    for (const { target } of info.get(f).imports) stack.push(target);
  }
  return seen;
};
const prodReach = reach(prodEntries);
const testReach = reach(testEntries);

// Files.
const ownSpec = (f, by) =>
  by === f.replace(/\.(m?ts)$/, '.spec.ts') || by.startsWith(f.replace(/\.m?ts$/, '.'));
const unusedFiles = [];
for (const f of all) {
  if (isSpec(f) || isToolConfig(f) || prodEntries.includes(f)) continue;
  const by = [...importers.get(f)];
  if (isTestSide(f)) {
    if (!testReach.has(f)) unusedFiles.push({ file: f, side: 'test', why: 'no spec reaches it' });
    continue;
  }
  if (prodReach.has(f)) continue;
  let why;
  if (by.length === 0) why = 'nothing imports it';
  else if (by.every((b) => isSpec(b) && ownSpec(f, b))) why = 'used only by its own spec';
  else if (by.every(isTestSide)) why = `used only by tests (${by.length})`;
  else
    why = `imported only by files no entry reaches: ${by.filter((b) => !isTestSide(b)).join(', ')}`;
  unusedFiles.push({ file: f, side: 'production', why, lines: info.get(f).lines });
}

// Exports: follow each imported name to the file that declares it.
const used = new Map(all.map((f) => [f, new Map()])); // file -> name -> Set(importer)
const markAll = (file, by, seen = new Set()) => {
  if (seen.has(file)) return;
  seen.add(file);
  const i = info.get(file);
  for (const n of i.exports.keys()) mark(file, n, by);
  for (const r of i.reexports) {
    if (r.names === '*') markAll(r.target, by, seen);
    else for (const exp of r.names.keys()) mark(file, exp, by);
  }
};
const mark = (file, name, by, seen = new Set()) => {
  if (seen.has(file)) return false;
  seen.add(file);
  const i = info.get(file);
  const record = () => {
    const m = used.get(file);
    if (!m.has(name)) m.set(name, new Set());
    m.get(name).add(by);
  };
  if (i.exports.has(name)) return (record(), true);
  for (const r of i.reexports) {
    if (r.names !== '*' && r.names.has(name)) {
      record();
      return mark(r.target, r.names.get(name), by, seen);
    }
  }
  for (const r of i.reexports) if (r.names === '*' && mark(r.target, name, by, seen)) return true;
  return false;
};
// An entry's exports are its API: the deployed functions, the Worker's
// handler, what rules-gen reads from the bundle.
for (const e of prodEntries) if (info.has(e)) markAll(e, e);
for (const [file, i] of info)
  for (const im of i.imports) {
    if (im.names === '*') markAll(im.target, file);
    else for (const n of im.names) mark(im.target, n, file);
  }

const unusedExports = [];
for (const [file, i] of info) {
  if (isSpec(file) || prodEntries.includes(file) || isToolConfig(file)) continue;
  if (unusedFiles.some((u) => u.file === file)) continue; // the whole file is listed already
  for (const [name, kind] of i.exports) {
    const by = [...(used.get(file).get(name) ?? [])].filter((b) => b !== file);
    const prodUsers = by.filter((b) => !isTestSide(b));
    if (prodUsers.length > 0 || (isTestSide(file) && by.length > 0)) continue;
    const local = name !== 'default' && (i.idCount.get(name) ?? 0) > 1;
    unusedExports.push({
      file,
      name,
      kind,
      side: isTestSide(file) ? 'test' : 'production',
      usedBy: by.length
        ? by.every((b) => ownSpec(file, b))
          ? 'its own spec'
          : 'tests only'
        : 'nothing',
      usedInOwnFile: local,
    });
  }
}

const pkgOf = (f) =>
  f.startsWith('infra/worker/') ? 'worker' : f.startsWith('scripts/') ? 'scripts' : f.split('/')[1];
if (asJson) {
  console.log(JSON.stringify({ files: unusedFiles, exports: unusedExports }, null, 2));
} else {
  const out = [];
  const byPkg = (rows) => {
    const g = new Map();
    for (const r of rows) {
      const p = pkgOf(r.file);
      if (!g.has(p)) g.set(p, []);
      g.get(p).push(r);
    }
    return [...g].sort(([a], [b]) => a.localeCompare(b));
  };
  out.push(`Files no entry point reaches (${unusedFiles.length})`);
  for (const [p, rows] of byPkg(unusedFiles)) {
    out.push(`\n  ${p}`);
    for (const r of rows) out.push(`    ${r.file}  [${r.side}] ${r.why}`);
  }
  // Dead: nothing outside tests imports it and its own file never uses it.
  const dead = unusedExports.filter((r) => !r.usedInOwnFile);
  const seams = unusedExports.filter((r) => r.usedInOwnFile && r.usedBy !== 'nothing');
  const needless = unusedExports.filter((r) => r.usedInOwnFile && r.usedBy === 'nothing');
  const list = (title, rows) => {
    out.push(`\n${title} (${rows.length})`);
    for (const [p, group] of byPkg(rows)) {
      out.push(`\n  ${p}`);
      for (const r of group)
        out.push(
          `    ${r.file}: ${r.name} (${r.kind}${r.side === 'test' ? ', test helper' : ''}), used by ${r.usedBy}`,
        );
    }
  };
  list('Exports nothing in production uses, not even their own file', dead);
  if (all_) {
    list('Exports used in their own file and by specs only (test seams)', seams);
    list('Exports used only in their own file (the export is needless)', needless);
  } else
    out.push(
      `\nAlso ${seams.length} exports used in their own file and otherwise only by specs (test`,
      `seams), and ${needless.length} used only in their own file; --all lists them.`,
    );
  out.push(
    `\n${all.length} files read; production entries reach ${prodReach.size}, specs reach ${testReach.size}.`,
  );
  console.log(out.join('\n'));
}
