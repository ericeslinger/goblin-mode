// npm run coverage: a report, not a gate (2026-12-01, #349). Runs the
// unit suites the gate runs (vitest's schema, editor, functions, worker
// and, since 2026-12-02, scripts projects, then the frontend's `ng
// test`) with v8 coverage, and writes to coverage/ (git-ignored):
//   coverage/units/     vitest's json and json-summary
//   coverage/frontend/  ng test's json and json-summary
//   coverage/summary.json  both, by package and by file
//   coverage/summary.txt   by package, then the files under 40 lines
//                          left out, lowest line coverage first
// The two runs cover disjoint files (the frontend run counts only
// packages/frontend/src), so their counts add up exactly by package.
// Instrumented code runs slower: a test with a time limit (the reader's
// hostile-page test, 2 s) can fail here and not in the gate. Whether the
// tests pass is the gate's question, so a failure here is reported, the
// report is still written, and the script exits 0.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { relative, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
process.chdir(root);
const out = 'coverage';
const ngOut = 'packages/frontend/coverage';
rmSync(out, { recursive: true, force: true });
rmSync(ngOut, { recursive: true, force: true });
mkdirSync(out);

const run = (cmd, args, cwd = root) => {
  const started = Date.now();
  const r = spawnSync(cmd, args, { cwd, stdio: 'inherit' });
  console.log(`\n${cmd} ${args[0]}: ${((Date.now() - started) / 1000).toFixed(0)} s`);
  return r.status === 0;
};

const exclude = ['**/*.spec.ts', '**/testing/**', '**/*.d.ts'];
const unitsOk = run('npx', [
  'vitest',
  'run',
  ...['schema', 'editor', 'functions', 'worker', 'scripts'].flatMap((p) => ['--project', p]),
  '--testTimeout=30000',
  '--coverage.enabled',
  '--coverage.provider=v8',
  '--coverage.reportOnFailure',
  '--coverage.reporter=json',
  '--coverage.reporter=json-summary',
  `--coverage.reportsDirectory=${out}/units`,
  '--coverage.include=packages/{schema,editor,functions}/src/**/*.ts',
  '--coverage.include=infra/worker/src/**/*.ts',
  ...exclude.map((e) => `--coverage.exclude=${e}`),
]);

const frontendOk = run(
  'npx',
  [
    'ng',
    'test',
    '--watch=false',
    '--coverage',
    '--coverage-reporters=json',
    '--coverage-reporters=json-summary',
    '--coverage-include=src/**/*.ts',
    ...exclude.map((e) => `--coverage-exclude=${e}`),
  ],
  'packages/frontend',
);
if (existsSync(`${ngOut}/frontend`)) renameSync(`${ngOut}/frontend`, `${out}/frontend`);
rmSync(ngOut, { recursive: true, force: true });

const metrics = ['lines', 'branches', 'functions', 'statements'];
const files = {};
for (const dir of ['units', 'frontend']) {
  const path = `${out}/${dir}/coverage-summary.json`;
  if (!existsSync(path)) continue;
  for (const [file, m] of Object.entries(JSON.parse(readFileSync(path, 'utf8')))) {
    if (file === 'total') continue;
    const rel = relative(root, file);
    files[rel] = {
      package: rel.startsWith('infra/worker/') ? 'worker' : rel.split('/')[1],
      sourceLines: readFileSync(file, 'utf8').split('\n').length,
      ...Object.fromEntries(metrics.map((k) => [k, { total: m[k].total, covered: m[k].covered }])),
    };
  }
}
const pct = ({ total, covered }) => (total === 0 ? 100 : (100 * covered) / total);
const packages = {};
for (const f of Object.values(files)) {
  const p = (packages[f.package] ??= Object.fromEntries(
    metrics.map((k) => [k, { total: 0, covered: 0 }]),
  ));
  for (const k of metrics) {
    p[k].total += f[k].total;
    p[k].covered += f[k].covered;
  }
}
writeFileSync(
  `${out}/summary.json`,
  JSON.stringify(
    { suitesPassed: { units: unitsOk, frontend: frontendOk }, packages, files },
    null,
    2,
  ),
);

const cell = (m) => `${pct(m).toFixed(1).padStart(6)}%`;
const failed = [!unitsOk && 'the vitest suites', !frontendOk && 'ng test'].filter(Boolean);
const lines = [
  // Said in the report itself, not only on the terminal (review of
  // #350): a failed suite leaves numbers that read as whole.
  ...(failed.length
    ? [`INCOMPLETE: ${failed.join(' and ')} failed under coverage; these numbers are short.`, '']
    : []),
  'Unit tests only. A Firestore adapter, trigger or stand-in whose specs run',
  'in npm run e2e shows low here: check its emulator spec before adding tests.',
  '',
  'package      lines   branches  functions  files',
  ...Object.entries(packages)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(
      ([name, p]) =>
        `${name.padEnd(10)}${cell(p.lines)}  ${cell(p.branches)}  ${cell(p.functions)}  ${String(
          Object.values(files).filter((f) => f.package === name).length,
        ).padStart(5)}`,
    ),
  '',
  'lowest line coverage, files of 40 lines or more',
  '  lines%  branch%  srclines  file',
  ...Object.entries(files)
    .filter(([, f]) => f.sourceLines >= 40)
    .sort(([, a], [, b]) => pct(a.lines) - pct(b.lines))
    .slice(0, 40)
    .map(
      ([file, f]) =>
        `${cell(f.lines)}  ${cell(f.branches)}  ${String(f.sourceLines).padStart(8)}  ${file}`,
    ),
];
writeFileSync(`${out}/summary.txt`, `${lines.join('\n')}\n`);
console.log(`\n${lines.join('\n')}\n\nwritten to ${out}/`);
if (!unitsOk || !frontendOk) {
  console.error('\na suite failed under coverage (see above); the numbers are still written');
}
