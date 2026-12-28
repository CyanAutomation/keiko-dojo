import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { artifactReport, classifyAudit, summarize } from './fallow-ci-report.mjs';

const base = 'a'.repeat(40);
const head = 'b'.repeat(40);
const sample = verdict => ({
  kind: 'audit', command: 'audit', version: '3.59.1', schema_version: 15, verdict,
  changed_files_count: 2, base_ref: base, head_sha: head.slice(0, 7),
  summary: { dead_code_issues: 0, complexity_findings: 0, duplication_clone_groups: 0 },
  dead_code: { schema_version: 13, total_issues: 0, summary: {}, workspace_diagnostics: [] },
  complexity: { schema_version: 14, findings: [], summary: {}, vital_signs: {} },
  duplication: { schema_version: 10, clone_groups: [], stats: {} },
  attribution: {
    gate: 'new-only',
    dead_code_introduced: 0, dead_code_inherited: 12,
    complexity_introduced: 0, complexity_inherited: 3,
    duplication_introduced: 0, duplication_inherited: 5,
    complexity_worsened: 1, diff_risk_introduced: 0,
  },
  gate_outcomes: { 'audit-verdict': { status: verdict, enforced: true } },
});

const realFixture = name => JSON.parse(readFileSync(new URL('./fixtures/' + name, import.meta.url), 'utf8'));

test('captured Fallow v3 and v4 reports validate only against their exact versions and schemas', () => {
  for (const name of ['fallow-v3-audit.json', 'fallow-v4-audit.json']) {
    const fixture = realFixture(name);
    const result = classifyAudit(fixture.report, fixture.process_status, fixture.expected_base_sha,
      fixture.expected_head_sha, fixture.expected_version, 'enabled');
    assert.equal(result.label, 'Clean', name);
    assert.equal(result.exit, 0, name);
    assert.equal(result.report.version, fixture.expected_version, name);
  }
});

test('v4 keeps measured zero counts distinct from unmeasured architecture checks', () => {
  const fixture = realFixture('fallow-v4-audit.json');
  const result = classifyAudit(fixture.report, fixture.process_status, fixture.expected_base_sha,
    fixture.expected_head_sha, '4.0.1', 'enabled');
  assert.equal(result.exit, 0);
  assert.match(summarize(result), /Dead code \| 0 \| 0/);
  assert.match(summarize(result), /Complexity \| 0 \| 0/);
  assert.match(summarize(result), /Architecture \| 0 \| 0/);
  assert.match(summarize(result), /Styling \| 0 \| 0/);
  assert.match(summarize(result), /Unmeasured checks: boundaries-not-configured, rule-packs-not-configured/);
  const artifact = artifactReport(result, fixture.expected_base_sha, fixture.expected_head_sha);
  assert.equal(artifact.fallow_version, '4.0.1');
  assert.equal(artifact.source_protocol_version, 1);
  assert.equal(artifact.source_schema_version, 1);
  assert.equal(artifact.attribution.dead_code_introduced, 0);
  assert.equal(artifact.attribution.styling_inherited, 0);
});

test('v4 projects introduced health, duplication, dead-code and architecture findings safely', () => {
  const fixture = realFixture('fallow-v4-audit.json');
  const report = structuredClone(fixture.report);
  report.verdict = 'fail';
  report.exit_code = 1;
  report.gate_outcomes['audit-verdict'].status = 'fail';
  report.summary.total_findings = 4;
  report.attribution.dead_code_introduced = 1;
  report.attribution.complexity_introduced = 1;
  report.attribution.duplication_introduced = 1;
  report.health.summary.total_findings = 1;
  report.health.findings = [{
    rule: 'high-cognitive-complexity', severity: 'error',
    location: { path: 'src/health.js', line: 4 },
    details: { introduced: true, name: 'calculate', effective_severity: 'error' },
  }];
  report.dead_code.summary.total_findings = 1;
  report.dead_code.findings = [{ rule: 'unused-file', details: { introduced: true, path: 'src/unused.js' } }];
  report.duplication.summary.total_findings = 1;
  report.duplication.findings = [{
    rule: 'code-duplication', details: { introduced: true,
      instances: [{ file: 'src/a.js', start_line: 2 }, { file: 'src/b.js', start_line: 5 }] },
  }];
  report.architecture.summary.total_findings = 1;
  report.architecture.findings = [{
    rule: 'circular-dependency', introduced: true, location: { path: 'src/graph.js', line: 1 },
  }];
  const result = classifyAudit(report, 1, fixture.expected_base_sha, fixture.expected_head_sha, '4.0.1');
  assert.equal(result.label, 'Introduced findings');
  const artifact = artifactReport(result, fixture.expected_base_sha, fixture.expected_head_sha);
  assert.equal(artifact.attribution.architecture.introduced, 1);
  assert.equal(artifact.attribution.architecture.inherited, 0);
  assert.deepEqual(new Set(artifact.findings.map(finding => finding.kind)),
    new Set(['complexity', 'dead_code', 'duplication', 'architecture']));
  assert.match(summarize(result), /Introduced complexity/);
  assert.match(summarize(result), /Introduced dead code/);
  assert.match(summarize(result), /Introduced duplication/);
  assert.match(summarize(result), /Introduced architecture/);
});

test('v4 rejects version, protocol, schema, detail, diagnostics and exit-code mismatches', () => {
  const fixture = realFixture('fallow-v4-audit.json');
  const mutations = [
    report => { report.version = '4.0.2'; },
    report => { report.protocol_version = 2; },
    report => { report.schema_version = 15; },
    report => { report.exit_code = 1; },
    report => { delete report.dead_code; },
    report => { delete report.health; },
    report => { delete report.architecture; },
    report => { delete report.workspace_diagnostics; },
    report => { report.workspace_diagnostics = null; },
    report => { report.workspace_diagnostics = [null]; },
    report => { report.health.findings = [null]; },
    report => { report.architecture.findings = [null]; },
    report => { delete report.attribution.dead_code_introduced; },
    report => { delete report.gate_outcomes; },
    report => { report.base_ref = 'c'.repeat(40); },
  ];
  for (const mutate of mutations) {
    const report = structuredClone(fixture.report);
    mutate(report);
    assert.doesNotThrow(() => classifyAudit(report, fixture.process_status, fixture.expected_base_sha,
      fixture.expected_head_sha, '4.0.1', 'enabled'));
    const result = classifyAudit(report, fixture.process_status, fixture.expected_base_sha,
      fixture.expected_head_sha, '4.0.1', 'enabled');
    assert.equal(result.label, 'Audit execution error');
    assert.equal(result.exit, 2);
  }
  const exitMismatch = classifyAudit(fixture.report, 1, fixture.expected_base_sha,
    fixture.expected_head_sha, '4.0.1', 'enabled');
  assert.equal(exitMismatch.exit, 2);
});

test('clean, warnings and introduced findings are distinct advisory outcomes', () => {
  for (const [verdict, status, label] of [['pass', 0, 'Clean'], ['warn', 0, 'Warnings'], ['fail', 1, 'Introduced findings']]) {
    const result = classifyAudit(sample(verdict), status, base, head);
    assert.equal(result.label, label);
    assert.equal(result.exit, 0);
    assert.match(summarize(result), /Dead code \| 0 \| 12/);
  }
});

test('runner errors, malformed/missing reports and mismatched verdicts fail visibly', () => {
  for (const [report, status, actualBase, actualHead] of [
    [sample('pass'), 2, base, head],
    [sample('pass'), 127, base, head],
    [undefined, 0, base, head],
    [{ verdict: 'pass' }, 0, base, head],
    [{ ...sample('pass'), schema_version: 16 }, 0, base, head],
    [sample('pass'), 1, base, head],
    [sample('fail'), 0, base, head],
    [sample('pass'), 0, 'c'.repeat(40), head],
    [sample('pass'), 0, base, 'c'.repeat(40)],
    [{ ...sample('pass'), attribution: { gate: 'all' } }, 0, base, head],
    [{ ...sample('pass'), attribution: { gate: 'new-only' } }, 0, base, head],
    [{ ...sample('pass'), attribution: undefined }, 0, base, head],
    [{ ...sample('pass'), attribution: null }, 0, base, head],
    [{ ...sample('pass'), attribution: [] }, 0, base, head],
    [{ ...sample('pass'), gate_outcomes: [] }, 0, base, head],
    [{ ...sample('pass'), gate_outcomes: null }, 0, base, head],
    [{ ...sample('pass'), gate_outcomes: { 'audit-verdict': { status: 'pass', enforced: true }, extra: null } }, 0, base, head],
    [{ ...sample('pass'), gate_outcomes: { 'audit-verdict': { status: 'pass', enforced: true }, extra: {} } }, 0, base, head],
    [{ ...sample('pass'), gate_outcomes: { 'audit-verdict': { status: 'pass', enforced: true }, extra: { status: 'mystery', enforced: true } } }, 0, base, head],
    [{ ...sample('pass'), gate_outcomes: { 'audit-verdict': { status: 'pass', enforced: true }, extra: { status: 'pass', enforced: 'false' } } }, 0, base, head],
    [{ ...sample('pass'), gate_outcomes: { 'audit-verdict': { status: 'pass', enforced: true }, parse: { status: 'fail', enforced: true } } }, 0, base, head],
    [{ ...sample('pass'), gate_outcomes: { 'audit-verdict': { status: 'pass', enforced: true }, parse: { status: 'skipped', enforced: true } } }, 0, base, head],
  ]) {
    const result = classifyAudit(report, status, actualBase, actualHead);
    assert.equal(result.exit, 2);
    assert.equal(result.label, 'Audit execution error');
  }
});

test('optional styling is shown as not reported, independently of a measured zero', () => {
  const report = sample('pass');
  assert.match(summarize(classifyAudit(report, 0, base, head)), /Styling \| Not reported \| Not reported/);
  report.attribution.styling_introduced = 0;
  assert.match(summarize(classifyAudit(report, 0, base, head)), /Styling \| 0 \| Not reported/);
});

test('known optional gate statuses permit explicitly unenforced or skipped outcomes', () => {
  const report = sample('pass');
  report.gate_outcomes.extra = { status: 'fail', enforced: false };
  report.gate_outcomes.skipped = { status: 'skipped', enforced: false };
  assert.equal(classifyAudit(report, 0, base, head).label, 'Clean');
});

test('degrading analysis diagnostics fail closed without blocking informational diagnostics', () => {
  const report = sample('pass');
  report.dead_code.workspace_diagnostics = [{ kind: 'boundaries-not-configured' }];
  assert.equal(classifyAudit(report, 0, base, head).exit, 0);
  report.dead_code.workspace_diagnostics.push({ kind: 'source-parse-degraded', degrades_analysis: true });
  assert.equal(classifyAudit(report, 0, base, head).exit, 2);
});

test('missing or malformed diagnostic arrays fail closed without throwing', () => {
  const v3 = sample('pass');
  delete v3.dead_code.workspace_diagnostics;
  assert.doesNotThrow(() => classifyAudit(v3, 0, base, head));
  assert.equal(classifyAudit(v3, 0, base, head).exit, 2);

  const malformedV3 = sample('pass');
  malformedV3.dead_code.workspace_diagnostics = [null];
  assert.doesNotThrow(() => classifyAudit(malformedV3, 0, base, head));
  assert.equal(classifyAudit(malformedV3, 0, base, head).exit, 2);

  const v4 = structuredClone(realFixture('fallow-v4-audit.json'));
  delete v4.report.workspace_diagnostics;
  assert.doesNotThrow(() => classifyAudit(v4.report, v4.process_status, v4.expected_base_sha,
    v4.expected_head_sha, '4.0.1', 'enabled'));
  assert.equal(classifyAudit(v4.report, v4.process_status, v4.expected_base_sha,
    v4.expected_head_sha, '4.0.1', 'enabled').exit, 2);

  const degraded = structuredClone(realFixture('fallow-v4-audit.json'));
  degraded.report.workspace_diagnostics.push({ kind: 'partial-parse', degrades_analysis: true });
  assert.equal(classifyAudit(degraded.report, degraded.process_status, degraded.expected_base_sha,
    degraded.expected_head_sha, '4.0.1', 'enabled').exit, 2);
});

test('CLI keeps verdict on summary write failure and isolates raw JSON from workflow commands', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fallow-ci-report-'));
  const script = fileURLToPath(new URL('./fallow-ci-report.mjs', import.meta.url));
  try {
    // Real checkout, so the abbreviated SHA must uniquely resolve.
    const currentHead = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const path = join(dir, 'audit.json');
    const report = { ...sample('pass'), base_ref: currentHead, head_sha: currentHead.slice(0, 7),
      details: '##[error]untrusted diagnostic\n::error::untrusted diagnostic' };
    writeFileSync(path, JSON.stringify(report));
    // A directory cannot be appended to as a file, reliably including as root.
    const run = spawnSync(process.execPath, [script, path, '0', currentHead, currentHead], {
      encoding: 'utf8', env: { ...process.env, GITHUB_STEP_SUMMARY: dir },
    });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /## Fallow: Clean/);
    assert.match(run.stdout, /::warning::Could not write Fallow job summary/);
    const stop = run.stdout.match(/::stop-commands::([0-9a-f-]+)\n/);
    assert.ok(stop);
    const jsonStart = stop.index + stop[0].length;
    const resume = run.stdout.indexOf('\n::' + stop[1] + '::', jsonStart);
    assert.ok(resume > jsonStart);
    assert.match(run.stdout.slice(jsonStart, resume), /untrusted diagnostic/);

    const error = spawnSync(process.execPath, [script, path, '2', currentHead, currentHead], {
      encoding: 'utf8', env: { ...process.env, GITHUB_STEP_SUMMARY: dir },
    });
    assert.equal(error.status, 2, error.stderr);
    assert.match(error.stdout, /## Fallow: Audit execution error/);
    assert.match(error.stdout, /::error::Fallow exited with status 2/);

    // A matching prefix for a fictitious commit must not be considered valid.
    report.base_ref = base;
    report.head_sha = head.slice(0, 7);
    writeFileSync(path, JSON.stringify(report));
    const unresolved = spawnSync(process.execPath, [script, path, '0', base, head], { encoding: 'utf8', env: { ...process.env, GITHUB_STEP_SUMMARY: dir } });
    assert.equal(unresolved.status, 2);
    assert.match(unresolved.stdout, /does not uniquely resolve/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


test('CLI logs captured tool diagnostics with workflow commands disabled', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fallow-ci-diag-'));
  const script = fileURLToPath(new URL('./fallow-ci-report.mjs', import.meta.url));
  const currentHead = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const input = join(dir, 'audit.json');
  const output = join(dir, 'artifact.json');
  const diagnostics = join(dir, 'stderr.txt');
  const env = { ...process.env, GITHUB_STEP_SUMMARY: join(dir, 'test-summary.md') };
  try {
    writeFileSync(input, JSON.stringify({ ...sample('pass'), base_ref: currentHead, head_sha: currentHead.slice(0, 7) }));
    writeFileSync(diagnostics, 'some message\n::error::untrusted diagnostic\n');
    const run = spawnSync(process.execPath, [script, input, '0', currentHead, currentHead, output, diagnostics], { encoding: 'utf8', env });
    assert.equal(run.status, 0);
    const stop = run.stdout.match(/::stop-commands::([0-9a-f-]+)\n/);
    assert.ok(stop);
    const diagStart = stop.index + stop[0].length;
    const resume = run.stdout.indexOf('\n::' + stop[1] + '::', diagStart);
    assert.ok(resume > diagStart);
    assert.match(run.stdout.slice(diagStart, resume), /::error::untrusted diagnostic/);
    assert.doesNotMatch(run.stdout.slice(0, stop.index), /::error::untrusted diagnostic/);
    assert.doesNotMatch(run.stdout.slice(resume), /::error::untrusted diagnostic/);
    const missing = spawnSync(process.execPath, [script, input, '0', currentHead, currentHead, join(dir, 'missing-output.json'), join(dir, 'missing-stderr')], { encoding: 'utf8', env });
    assert.equal(missing.status, 2);
    assert.equal(existsSync(join(dir, 'missing-output.json')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('structured artifact and examples are bounded, attributed, and command-safe', () => {
  const report = sample('warn');
  report.version = '3.59.1';
  report.complexity = { ...report.complexity, findings: [
    { introduced: false, attribution: 'inherited', path: 'src/inherited.js', name: 'inherited' },
    { introduced: false, attribution: 'worsened', path: 'src/a.js', line: 4, name: 'f\n::error::bad`', raw: 'SECRET_FRAGMENT' },
    ...Array.from({ length: 210 }, (_, i) => ({ introduced: true, path: 'src/b.js', line: i + 1, name: 'newFn' + i })),
  ] };
  report.duplication = { ...report.duplication, clone_groups: [{ introduced: true, instances: [{ file: 'src/c.js', start_line: 3, fragment: 'SECRET_FRAGMENT' }] }] };
  report.dead_code = { ...report.dead_code, unused_files: [{ introduced: true, path: 'src/unused.js', actions: ['SECRET_FRAGMENT'] }] };
  const result = classifyAudit(report, 0, base, head);
  const artifact = artifactReport(result, base, head);
  assert.equal(artifact.head_sha, head);
  assert.equal(artifact.fallow_version, '3.59.1');
  assert.equal(artifact.verdict, 'warn');
  assert.equal(artifact.findings.length, 200);
  assert.equal(artifact.findings_truncated, true);
  assert.equal(artifact.findings[0].attribution, 'worsened');
  assert.equal(artifact.findings[0].path, 'src/a.js');
  assert.doesNotMatch(JSON.stringify(artifact), /SECRET_FRAGMENT|::error::|src\/inherited/);
  const summary = summarize(result);
  assert.equal(summary.match(/^- (?:Worsened|Introduced) complexity:/gm).length, 10);
  assert.doesNotMatch(summary, /SECRET_FRAGMENT|::error::|src\/inherited/);
});

test('real locked Fallow audits verify clean, warnings, findings and execution errors in a disposable Git fixture', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fallow-ci-real-'));
  const script = fileURLToPath(new URL('./fallow-ci-report.mjs', import.meta.url));
  const fallow = fileURLToPath(new URL('../node_modules/fallow/bin/fallow', import.meta.url));
  const expectedVersion = JSON.parse(readFileSync(new URL('../node_modules/fallow/package.json', import.meta.url), 'utf8')).version;
  const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const path = name => join(dir, name);
  const env = { ...process.env, GITHUB_STEP_SUMMARY: path('summary.md') };
  const existing = [
    "import { linked } from './linked.js';",
    'function choose(x) {',
    ...Array.from({ length: 4 }, (_, i) => '  if (x === ' + i + ') return ' + i + ';'),
    '  return -1;',
    '}',
    'console.log(choose(Number(process.argv[2])), linked);',
    '',
  ].join('\n');
  const commit = (name, source, linkedSource) => {
    writeFileSync(path('src/index.js'), source);
    if (linkedSource !== undefined) writeFileSync(path('src/linked.js'), linkedSource);
    git('add', 'src');
    git('commit', '-m', name);
    return git('rev-parse', 'HEAD');
  };
  const audit = ref => spawnSync(process.execPath,
    [fallow, 'audit', '--base', ref, '--gate', 'new-only', '--format', 'json'], { cwd: dir, encoding: 'utf8', env });
  const runReporter = (input, status, baseRef, headRef, artifact) =>
    spawnSync(process.execPath, [script, input, String(status), baseRef, headRef, artifact, '', expectedVersion], { cwd: dir, encoding: 'utf8', env });
  try {
    assert.equal(expectedVersion, '4.0.1');
    assert.equal(lock.packages['node_modules/fallow']?.version, '4.0.1');
    const versionRun = spawnSync(process.execPath, [fallow, '--version'], { encoding: 'utf8' });
    assert.equal(versionRun.status, 0, versionRun.stderr);
    assert.match(versionRun.stdout, /^fallow 4\.0\.1\n/);
    git('init', '-q');
    git('config', 'user.email', 'test@example.test');
    git('config', 'user.name', 'Fallow fixture');
    mkdirSync(path('src'));
    mkdirSync(path('node_modules')); // no fixture dependencies
    writeFileSync(path('package.json'), JSON.stringify({ name: 'audit-fixture', private: true, type: 'module', main: 'src/index.js' }));
    writeFileSync(path('.fallowrc.json'), JSON.stringify({
      entry: ['src/index.js'],
      health: { maxCognitive: 3, maxCyclomatic: 3 },
      rules: { 'circular-dependency': 'error' },
    }));
    writeFileSync(path('src/linked.js'), 'export const linked = 0;\n');
    git('add', 'package.json', '.fallowrc.json');
    const baseRef = commit('base', existing);

    const cases = [
      { label: 'clean', expected: 'pass', status: 0, source: existing.replace('console.log', 'console.info') },
      { label: 'warn', expected: 'warn', status: 0, source: existing.replace('  return -1;', '  if (x === 4) return 4;\n  return -1;') },
      { label: 'fail', expected: 'fail', status: 1, source: existing, orphan: true },
    ];
    for (const fixture of cases) {
      git('checkout', '--detach', baseRef);
      if (fixture.orphan) writeFileSync(path('src/unused.js'), 'export const unused = 1;\n');
      const headRef = commit(fixture.label, fixture.source);
      const run = audit(baseRef);
      assert.equal(run.status, fixture.status, run.stderr);
      const report = JSON.parse(run.stdout);
      assert.equal(report.verdict, fixture.expected);
      assert.equal(report.version, expectedVersion);
      const input = path(fixture.label + '.json');
      const output = path(fixture.label + '-artifact.json');
      writeFileSync(input, run.stdout);
      const classified = runReporter(input, run.status, baseRef, headRef, output);
      assert.equal(classified.status, 0, classified.stderr);
      const retained = JSON.parse(readFileSync(output, 'utf8'));
      assert.equal(retained.verdict, fixture.expected);
      assert.equal(retained.base_ref, baseRef);
      assert.equal(retained.head_sha, headRef);
      if (fixture.expected === 'warn') assert.ok(retained.findings.some(finding => finding.attribution === 'worsened' && finding.name === 'choose'));
      if (fixture.expected === 'fail') assert.ok(retained.findings.some(finding => finding.kind === 'dead_code' && finding.path === 'src/unused.js'));
      // Retention errors fail even when the underlying audit is valid.
      assert.equal(runReporter(input, run.status, baseRef, headRef, output).status, 2);
    }
    git('checkout', '--detach', baseRef);
    const cycleSource = [
      "import { linked } from './linked.js';",
      'export function choose(x) { return x + linked; }',
      'console.log(choose(Number(process.argv[2])));',
      '',
    ].join('\n');
    const cycleHead = commit('architecture cycle', cycleSource,
      "import { choose } from './index.js';\nexport const linked = choose(0);\n");
    const cycle = audit(baseRef);
    assert.equal(cycle.status, 1, cycle.stderr);
    const cycleReport = JSON.parse(cycle.stdout);
    assert.equal(cycleReport.version, '4.0.1');
    assert.ok(cycleReport.architecture.findings.some(finding =>
      finding.rule === 'circular-dependency' && finding.details?.introduced === true));
    const cycleInput = path('cycle.json');
    const cycleArtifact = path('cycle-artifact.json');
    writeFileSync(cycleInput, cycle.stdout);
    const classifiedCycle = runReporter(cycleInput, cycle.status, baseRef, cycleHead, cycleArtifact);
    assert.equal(classifiedCycle.status, 0, classifiedCycle.stderr);
    const retainedCycle = JSON.parse(readFileSync(cycleArtifact, 'utf8'));
    assert.ok(retainedCycle.findings.some(finding =>
      finding.kind === 'architecture' && finding.rule === 'circular-dependency'));
    const invalid = audit('not-a-valid-ref');
    assert.equal(invalid.status, 2);
    const malformed = path('malformed.json');
    const invalidArtifact = path('invalid-artifact.json');
    writeFileSync(malformed, '{broken');
    assert.equal(runReporter(malformed, 0, baseRef, git('rev-parse', 'HEAD'), invalidArtifact).status, 2);
    assert.equal(runReporter(malformed, invalid.status, baseRef, git('rev-parse', 'HEAD'), invalidArtifact).status, 2);
    assert.equal(existsSync(invalidArtifact), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
