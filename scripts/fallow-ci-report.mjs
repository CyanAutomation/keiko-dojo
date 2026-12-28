import { execFileSync } from 'node:child_process';
import console from 'node:console';
import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

const count = value => Number.isSafeInteger(value) && value >= 0;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const list = value => Array.isArray(value) ? value : [];
const sha = /^[0-9a-f]{40}$/;
const supportedVersions = new Set(['3.59.1', '4.0.1']);
const v4ComplexityRules = new Set([
  'high-cyclomatic-complexity', 'high-cognitive-complexity', 'high-crap-score', 'long-file',
]);
const v4StylingRules = new Set([
  'css-token-drift', 'css-duplicate-block', 'css-selector-complexity', 'css-dead-surface', 'css-broken-reference',
]);
const attributionCounts = [
  'dead_code_introduced', 'dead_code_inherited',
  'complexity_introduced', 'complexity_inherited', 'complexity_worsened',
  'duplication_introduced', 'duplication_inherited', 'duplication_demoted',
  'styling_introduced', 'styling_inherited', 'diff_risk_introduced',
  'invalid_suppression_marker_introduced', 'invalid_suppression_marker_inherited',
  'invalid_threshold_override_introduced', 'invalid_threshold_override_inherited',
];
const maxExamples = 10;
const maxArtifactFindings = 200;

function matchesHead(value, head) {
  return typeof value === 'string' && /^[0-9a-f]{7,40}$/.test(value) && head.startsWith(value);
}

function isV3DeadCode(section) {
  return record(section) && section.schema_version === 13 && count(section.total_issues)
    && record(section.summary) && Array.isArray(section.workspace_diagnostics)
    && section.workspace_diagnostics.every(record);
}

function isV3Complexity(section) {
  return record(section) && section.schema_version === 14 && Array.isArray(section.findings)
    && section.findings.every(record) && record(section.summary) && record(section.vital_signs);
}

function isV3Duplication(section) {
  return record(section) && section.schema_version === 10 && Array.isArray(section.clone_groups)
    && section.clone_groups.every(record) && record(section.stats);
}

function isV3Report(report) {
  return report.version === '3.59.1' && report.protocol_version === undefined
    && report.schema_version === 15 && record(report.summary)
    && isV3DeadCode(report.dead_code) && isV3Complexity(report.complexity)
    && isV3Duplication(report.duplication);
}

function isV4Section(section) {
  return record(section) && section.schema_version === 1
    && Array.isArray(section.findings) && section.findings.every(record) && record(section.summary)
    && count(section.summary.total_findings);
}

function isV4Report(report) {
  const health = report.health;
  const typeAware = report.type_aware;
  return [
    report.version === '4.0.1',
    report.protocol_version === 1,
    report.schema_version === 1,
    count(report.exit_code) && report.exit_code <= 1,
    record(report.summary) && count(report.summary.total_findings),
    isV4Section(report.dead_code),
    isV4Section(report.duplication),
    isV4Section(report.architecture),
    isV4Section(health) && Array.isArray(health.sections)
      && health.sections.every(section => typeof section === 'string'),
    record(typeAware) && typeof typeAware.enabled === 'boolean'
      && (typeAware.version === null || typeof typeAware.version === 'string'),
    Array.isArray(report.workspace_diagnostics) && report.workspace_diagnostics.every(record),
  ].every(Boolean);
}

function isAudit(report, base, head, version) {
  if (!record(report)) return false;
  const validVersion = version === '3.59.1' ? isV3Report(report)
    : version === '4.0.1' && isV4Report(report);
  return [
    report.kind === 'audit',
    report.command === 'audit',
    validVersion,
    ['pass', 'warn', 'fail'].includes(report.verdict),
    count(report.changed_files_count),
    report.base_ref === base,
    matchesHead(report.head_sha, head),
    report.attribution?.gate === 'new-only',
  ].every(Boolean);
}

function hasValidAttribution(attribution, version) {
  if (!record(attribution)) return false;
  const coreCounts = ['dead_code', 'complexity', 'duplication'].every(key =>
    ['introduced', 'inherited'].every(suffix => count(attribution[key + '_' + suffix])));
  if (!coreCounts) return false;
  if (version === '3.59.1') {
    return ['complexity_worsened', 'duplication_demoted', 'diff_risk_introduced']
      .every(key => attribution[key] === undefined || count(attribution[key]));
  }
  return [
    'styling_introduced', 'styling_inherited', 'complexity_worsened',
    'duplication_demoted', 'diff_risk_introduced',
    'invalid_suppression_marker_introduced', 'invalid_suppression_marker_inherited',
    'invalid_threshold_override_introduced', 'invalid_threshold_override_inherited',
  ].every(key => count(attribution[key]));
}

function isGateOutcome(outcome) {
  return record(outcome) && ['pass', 'warn', 'fail', 'skipped'].includes(outcome.status)
    && typeof outcome.enforced === 'boolean';
}

function hasConsistentGates(report, status, version) {
  const gates = report.gate_outcomes;
  if (!record(gates) || !Object.values(gates).every(isGateOutcome)) return false;
  const verdictGate = gates['audit-verdict'];
  const additionalFailure = Object.entries(gates).some(([key, outcome]) =>
    key !== 'audit-verdict' && ['fail', 'skipped'].includes(outcome.status) && outcome.enforced);
  return [
    status === (report.verdict === 'fail' ? 1 : 0),
    verdictGate?.status === report.verdict,
    verdictGate?.enforced === true,
    !additionalFailure,
    version !== '4.0.1' || report.exit_code === status,
  ].every(Boolean);
}

function diagnosticsFor(report, version) {
  return version === '4.0.1' ? report.workspace_diagnostics : report.dead_code?.workspace_diagnostics;
}

function hasDegradedAnalysis(report, version) {
  const diagnostics = diagnosticsFor(report, version);
  return Array.isArray(diagnostics) && diagnostics.some(diagnostic => diagnostic?.degrades_analysis === true);
}

export function classifyAudit(report, status, base, head, expectedVersion = '3.59.1') {
  const error = reason => ({ label: 'Audit execution error', reason, exit: 2 });
  if (status !== 0 && status !== 1) return error('Fallow exited with status ' + (Number.isSafeInteger(status) ? status : 'unknown') + '.');
  if (!sha.test(base) || !sha.test(head)) return error('Invalid comparison SHA.');
  if (!supportedVersions.has(expectedVersion) || !isAudit(report, base, head, expectedVersion)) {
    return error('Invalid or incomplete changed-code audit JSON or unexpected Fallow version.');
  }
  if (!hasValidAttribution(report.attribution, expectedVersion)) return error('Missing or invalid finding attribution.');
  if (hasDegradedAnalysis(report, expectedVersion)) return error('Fallow reported degraded analysis; the audit is unverified.');
  if (!hasConsistentGates(report, status, expectedVersion)) return error('Fallow exit status or analysis gates disagree with the audit verdict.');
  return {
    label: { pass: 'Clean', warn: 'Warnings', fail: 'Introduced findings' }[report.verdict],
    reason: { pass: 'No counted findings in the audited scope.', warn: 'Advisory warnings require review.', fail: 'Introduced findings require review (advisory, not a merge gate).' }[report.verdict],
    exit: 0,
    report,
  };
}

// Encode punctuation/control characters rather than letting PR-controlled
// identifiers inject Markdown or workflow commands.
function displayIdentifier(value) {
  if (typeof value !== 'string' || !value) return 'unknown';
  return value.slice(0, 160).replace(/[^A-Za-z0-9_./ -]/gu,
    character => '\\u{' + character.codePointAt(0).toString(16) + '}');
}

function location(file, line) {
  return { path: displayIdentifier(file), line: count(line) ? line : null };
}

function formatLocation({ path, line }) {
  return '`' + path + (line === null ? '' : ':' + line) + '`';
}

function* v3ComplexityIdentities(report) {
  for (const finding of list(report.complexity?.findings)) {
    if (finding?.introduced === true || finding?.attribution === 'worsened') {
      yield {
        kind: 'complexity', attribution: finding.attribution === 'worsened' ? 'worsened' : 'introduced',
        name: displayIdentifier(finding.name), ...location(finding.path, finding.line),
      };
    }
  }
}

function* v3DuplicationIdentities(report) {
  for (const group of list(report.duplication?.clone_groups)) {
    if (group?.introduced !== true) continue;
    const locations = list(group.instances).filter(instance => typeof instance?.file === 'string').slice(0, 2);
    if (locations.length) {
      yield { kind: 'duplication', attribution: 'introduced', locations: locations.map(instance =>
        location(instance.file, instance.start_line)) };
    }
  }
}

function* v3DeadCodeIdentities(report) {
  const deadCode = record(report.dead_code) ? report.dead_code : {};
  for (const [rule, issues] of Object.entries(deadCode)) {
    for (const issue of list(issues)) {
      if (issue?.introduced !== true || typeof (issue.path ?? issue.file) !== 'string') continue;
      yield {
        kind: 'dead_code', attribution: 'introduced', rule: displayIdentifier(rule),
        ...location(issue.path ?? issue.file, issue.line),
      };
    }
  }
}

function v4Severity(finding, details) {
  if (typeof finding.severity === 'string') return displayIdentifier(finding.severity);
  if (typeof details.effective_severity === 'string') return displayIdentifier(details.effective_severity);
  return null;
}

function v4Location(finding, details) {
  const locationInfo = record(finding.location) ? finding.location : {};
  const file = locationInfo.path ?? details.path;
  return typeof file === 'string' ? location(file, locationInfo.line ?? details.line) : null;
}

function v4HealthKind(rule) {
  if (v4ComplexityRules.has(rule)) return 'complexity';
  if (v4StylingRules.has(rule)) return 'styling';
  return 'health';
}

function v4HealthAttribution(finding, details) {
  if (details.attribution === 'worsened') return 'worsened';
  if (details.introduced === true || finding.introduced === true) return 'introduced';
  return null;
}

function v4HealthIdentity(finding) {
  if (!record(finding) || typeof finding.rule !== 'string') return null;
  const details = record(finding.details) ? finding.details : {};
  const attribution = v4HealthAttribution(finding, details);
  const findingLocation = v4Location(finding, details);
  if (!attribution || findingLocation === null) return null;
  return {
    kind: v4HealthKind(finding.rule), attribution, rule: displayIdentifier(finding.rule),
    name: displayIdentifier(details.name ?? finding.rule), ...findingLocation,
    severity: v4Severity(finding, details),
  };
}

function* v4HealthIdentities(report) {
  for (const finding of list(report.health?.findings)) {
    const identity = v4HealthIdentity(finding);
    if (identity) yield identity;
  }
}

function* v4CodeIdentities(section, kind) {
  for (const finding of list(section?.findings)) {
    if (!record(finding) || typeof finding.rule !== 'string') continue;
    const details = record(finding.details) ? finding.details : {};
    const findingLocation = v4Location(finding, details);
    if (!(finding.introduced === true || details.introduced === true) || findingLocation === null) continue;
    yield {
      kind, attribution: 'introduced', rule: displayIdentifier(finding.rule),
      ...findingLocation, severity: v4Severity(finding, details),
    };
  }
}

function v4DuplicationIdentity(finding) {
  if (!record(finding) || finding.rule !== 'code-duplication') return null;
  const details = record(finding.details) ? finding.details : {};
  if (!(finding.introduced === true || details.introduced === true)) return null;
  const instances = list(details.instances ?? finding.instances)
    .filter(instance => record(instance) && typeof instance.file === 'string').slice(0, 2);
  if (!instances.length) return null;
  return {
    kind: 'duplication', attribution: 'introduced', severity: v4Severity(finding, details),
    locations: instances.map(instance => location(instance.file, instance.start_line)),
  };
}

function* v4DuplicationIdentities(report) {
  for (const finding of list(report.duplication?.findings)) {
    const identity = v4DuplicationIdentity(finding);
    if (identity) yield identity;
  }
}

function* findingIdentities(report) {
  if (report.version === '3.59.1') {
    yield* v3ComplexityIdentities(report);
    yield* v3DuplicationIdentities(report);
    yield* v3DeadCodeIdentities(report);
    return;
  }
  yield* v4HealthIdentities(report);
  yield* v4DuplicationIdentities(report);
  yield* v4CodeIdentities(report.dead_code, 'dead_code');
  yield* v4CodeIdentities(report.architecture, 'architecture');
}

function v4ArchitectureCounts(report) {
  const findings = list(report.architecture.findings);
  let introduced = 0;
  let inherited = 0;
  for (const finding of findings) {
    const details = record(finding?.details) ? finding.details : {};
    const value = finding?.introduced ?? details.introduced;
    if (value === true) introduced++;
    else if (value === false) inherited++;
    else return { introduced: null, inherited: null };
  }
  return { introduced, inherited };
}

function unmeasuredChecks(report) {
  const diagnostics = diagnosticsFor(report, report.version);
  return [...new Set(list(diagnostics)
    .filter(diagnostic => record(diagnostic) && typeof diagnostic.kind === 'string'
      && /(?:not-configured|not-measured|skipped|disabled)/i.test(diagnostic.kind))
    .map(diagnostic => displayIdentifier(diagnostic.kind)))];
}

// Retain a bounded structured projection rather than copying source fragments,
// arbitrary diagnostics or suggested commands into a downloadable artifact.
export function artifactReport(result, base, head) {
  const { report } = result;
  if (!report) throw new Error('Cannot retain an invalid audit.');
  const findings = [];
  let truncated = false;
  for (const finding of findingIdentities(report)) {
    if (findings.length === maxArtifactFindings) {
      truncated = true;
      break;
    }
    findings.push(finding);
  }
  const attribution = Object.fromEntries(attributionCounts.filter(key => count(report.attribution[key]))
    .map(key => [key, report.attribution[key]]));
  if (report.version === '4.0.1') attribution.architecture = v4ArchitectureCounts(report);
  return {
    kind: 'fallow-ci-audit-summary', schema_version: 2,
    adapter: report.version === '3.59.1' ? 'fallow-3.59.1-schema-15' : 'fallow-4.0.1-protocol-1-schema-1',
    source_protocol_version: report.protocol_version ?? null,
    source_schema_version: report.schema_version,
    fallow_version: report.version,
    verdict: report.verdict, base_ref: base, head_sha: head,
    changed_files_count: report.changed_files_count,
    attribution, unmeasured_checks: unmeasuredChecks(report),
    findings, findings_truncated: truncated,
  };
}

function formatHealthFinding(finding) {
  const rule = typeof finding.rule === 'string' ? ' (`' + finding.rule + '`)' : '';
  const severity = typeof finding.severity === 'string' ? ' [' + finding.severity + ']' : '';
  const label = finding.kind === 'styling' ? 'styling' : finding.kind;
  return (finding.attribution === 'worsened' ? 'Worsened' : 'Introduced')
    + ' ' + label + rule + severity + ': ' + formatLocation(finding)
    + ' — `' + String(finding.name ?? finding.rule ?? 'finding') + '`';
}

function formatRuleFinding(kind, finding) {
  return 'Introduced ' + kind + ' (`' + String(finding.rule) + '`): ' + formatLocation(finding);
}

function formatFinding(finding) {
  if (['complexity', 'health', 'styling'].includes(finding.kind)) return formatHealthFinding(finding);
  if (finding.kind === 'duplication') {
    return 'Introduced duplication: ' + list(finding.locations).map(formatLocation).join(' and ');
  }
  if (finding.kind === 'dead_code') return formatRuleFinding('dead code', finding);
  if (finding.kind === 'architecture') return formatRuleFinding('architecture', finding);
  return 'Introduced finding: ' + formatLocation(finding);
}

export function summarize(result) {
  const lines = ['## Fallow: ' + result.label, '', result.reason];
  if (!result.report) return lines.join('\n') + '\n';
  const { report } = result;
  const attribution = report.attribution;
  lines.push('', 'Changed files: ' + report.changed_files_count, '',
    '| Analysis | Introduced | Inherited |', '| --- | ---: | ---: |');
  const categories = [['dead_code', 'Dead code'], ['complexity', 'Complexity'], ['duplication', 'Duplication']];
  if (report.version === '4.0.1') categories.push(['architecture', 'Architecture']);
  categories.push(['styling', 'Styling']);
  const architecture = report.version === '4.0.1' ? v4ArchitectureCounts(report) : null;
  const measured = (key, suffix) => {
    const value = key === 'architecture' ? architecture?.[suffix] : attribution[key + '_' + suffix];
    return count(value) ? value : 'Not reported';
  };
  for (const [key, label] of categories) {
    lines.push('| ' + label + ' | ' + measured(key, 'introduced') + ' | ' + measured(key, 'inherited') + ' |');
  }
  if (report.version === '4.0.1' && architecture?.introduced === null) {
    lines.push('', 'Architecture attribution is not reported for one or more findings.');
  }
  if (count(attribution.complexity_worsened)) lines.push('', 'Worsened complexity: ' + attribution.complexity_worsened);
  if (count(attribution.diff_risk_introduced)) lines.push('', 'Introduced diff risks: ' + attribution.diff_risk_introduced);
  const unmeasured = unmeasuredChecks(report);
  if (unmeasured.length) lines.push('', 'Unmeasured checks: ' + unmeasured.join(', '));
  const examples = [];
  for (const finding of findingIdentities(report)) {
    if (examples.length === maxExamples) break;
    examples.push('- ' + formatFinding(finding));
  }
  if (examples.length) lines.push('', 'Examples of introduced or worsened findings (up to 10):', '', ...examples);
  lines.push('', 'See the audit log for all findings and the seven-day validated artifact for bounded structured finding identities; inherited debt remains advisory.');
  return lines.join('\n') + '\n';
}

function hasUniqueHead(prefix, expected) {
  try {
    // Fallow emits an abbreviated SHA. It must resolve to exactly the checked-out commit.
    const matches = execFileSync('git', ['rev-parse', '--disambiguate=' + prefix],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return matches === expected;
  } catch {
    return false;
  }
}

function logSummary(summary) {
  console.log(summary);
  if (!process.env.GITHUB_STEP_SUMMARY) return;
  try {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  } catch {
    console.log('::warning::Could not write Fallow job summary; verdict preserved in the audit log.');
  }
}

function logProtected(value) {
  // Disable workflow commands for PR-controlled paths/messages in raw output.
  const token = randomUUID();
  console.log('::stop-commands::' + token);
  try {
    console.log(value);
  } finally {
    console.log('::' + token + '::');
  }
}

function validatedResult(file, statusText, base, head, expectedVersion) {
  let report;
  try { report = JSON.parse(readFileSync(file, 'utf8')); } catch { /* classify incomplete output */ }
  const status = /^\d+$/.test(statusText ?? '') ? Number(statusText) : 2;
  const result = classifyAudit(report, status, base, head, expectedVersion);
  if (result.report && !hasUniqueHead(result.report.head_sha, head)) {
    return { label: 'Audit execution error', reason: 'Reported head SHA does not uniquely resolve to the expected commit.', exit: 2 };
  }
  return result;
}

function retainArtifact(result, artifact, base, head) {
  if (!result.report || !artifact) return result;
  try {
    // Only validated, exact-head reports are retained. An existing path is
    // not overwritten, since it might contain stale or untrusted content.
    writeFileSync(artifact, JSON.stringify(artifactReport(result, base, head), null, 2) + '\n', {
      mode: 0o600, flag: 'wx',
    });
    return result;
  } catch {
    return { label: 'Audit execution error', reason: 'Cannot retain validated audit report.', exit: 2 };
  }
}

function logDiagnostics(file) {
  if (!file) return true;
  try {
    const diagnostics = readFileSync(file, 'utf8');
    if (diagnostics) logProtected(diagnostics);
    return true;
  } catch {
    return false;
  }
}

function main() {
  const [file, status, base, head, artifact, diagnostics, expectedVersion = '3.59.1'] = process.argv.slice(2);
  const result = logDiagnostics(diagnostics)
    ? retainArtifact(validatedResult(file, status, base, head, expectedVersion), artifact, base, head)
    : { label: 'Audit execution error', reason: 'Cannot read audit diagnostics.', exit: 2 };
  logSummary(summarize(result));
  if (result.report) logProtected(JSON.stringify(result.report, null, 2));
  if (result.exit) console.log('::error::' + result.reason);
  else if (result.label !== 'Clean') console.log('::warning::Fallow ' + result.label + '. Review the audit report.');
  process.exitCode = result.exit;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
