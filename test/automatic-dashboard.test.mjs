import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderDashboard } from '../lib/review/dashboard.mjs';
import { shareReports } from '../lib/review/share.mjs';
import { makeTempDir } from './helpers/temp-dir.mjs';

const bin = fileURLToPath(new URL('../bin/honestweek.mjs', import.meta.url));
const HEX64 = /^[0-9a-f]{64}$/;
const DISPOSITIONS = new Set(['informational', 'needs-review', 'confirmed', 'expected', 'wrong']);
const CHECK_DISPOSITIONS = new Set(['recovered', 'confirmed', 'needs-review']);
const ADVICE = new Set(['inspect', 'expected', 'abstain']);

function run(cwd, ...args) {
  return execFileSync(process.execPath, [bin, ...args], {
    cwd, encoding: 'utf8', stdio: 'pipe', maxBuffer: 32 * 1024 * 1024,
  });
}

function readJson(folder, name) {
  return JSON.parse(readFileSync(join(folder, name), 'utf8'));
}

function dashboardData(html) {
  const text = html.match(/<script id="dashboard-data" type="application\/json">([\s\S]*?)<\/script>/)?.[1];
  assert.ok(text, 'the dashboard data contract is embedded');
  return JSON.parse(text);
}

function withoutAutomatic(report) {
  const copy = structuredClone(report);
  delete copy.automatic;
  return copy;
}

function automaticFor(report) {
  const dispositions = [...DISPOSITIONS];
  return {
    schema: 'honestweek.automatic/1',
    policy: 'signals/1',
    snapshot: 'a'.repeat(64),
    rows: report.findings.map((finding, index) => ({
      key: finding.key,
      session: finding.session,
      event: finding.event,
      version: finding.version,
      disposition: dispositions[index % dispositions.length],
      reason: `Synthetic reason ${index + 1}`,
      manual: index % 2 === 0,
      audit: index % 3 === 0,
      source: index % 2 === 0 ? 'rule' : 'human',
      fingerprint: String((index % 10)).repeat(64),
      ...(index % 2 === 0 ? { advice: ['inspect', 'expected', 'abstain'][index % 3] } : {}),
    })),
    checks: (report.followUp ?? []).slice(0, 3).map((_, index) => ({
      index,
      disposition: ['recovered', 'confirmed', 'needs-review'][index % 3],
      reason: `Synthetic check reason ${index + 1}`,
    })),
  };
}

test('automatic review has explicit CLI guards', () => {
  const cwd = makeTempDir('automatic-review-guards-');
  assert.throws(
    () => run(cwd, 'problems', '--demo', '--auto-review'),
    error => /--auto-review requires --review/i.test(error.stderr ?? ''),
  );
  assert.throws(
    () => run(cwd, 'problems', '--demo', '--review', '--auto-review'),
    error => /--auto-review requires --review-out/i.test(error.stderr ?? ''),
  );
});

test('the default private review remains the four-file workflow', () => {
  const cwd = makeTempDir('automatic-review-default-');
  const folder = join(cwd, 'review');
  run(cwd, 'problems', '--demo', '--review', '--review-out', folder);

  assert.deepEqual(readdirSync(folder).sort(), [
    'judgments.txt', 'review.html', 'review.json', 'review.md',
  ]);
  const report = readJson(folder, 'review.json');
  const sheet = readFileSync(join(folder, 'judgments.txt'), 'utf8');
  const html = readFileSync(join(folder, 'review.html'), 'utf8');
  assert.equal(report.automatic, undefined);
  assert.equal(html, renderDashboard(report, sheet));
  assert.doesNotMatch(html, /data-automatic-|automatic-disposition-filter|automatic-audit-filter/);
  for (const name of ['automatic.json', 'audit.json', 'advice.json']) {
    assert.equal(existsSync(join(folder, name)), false, `${name} stays opt-in`);
  }
});

test('the demo automatic review writes additive bound artifacts and preserves every finding key', () => {
  const cwd = makeTempDir('automatic-review-bundle-');
  const folder = join(cwd, 'review');
  run(cwd, 'problems', '--demo', '--review', '--auto-review', '--review-out', folder);

  assert.deepEqual(readdirSync(folder).sort(), [
    'advice.json', 'audit.json', 'automatic.json', 'judgments.txt',
    'review.html', 'review.json', 'review.md',
  ]);
  const report = readJson(folder, 'review.json');
  const automatic = readJson(folder, 'automatic.json');
  const audit = readJson(folder, 'audit.json');
  const advice = readJson(folder, 'advice.json');
  const sheet = readFileSync(join(folder, 'judgments.txt'), 'utf8');
  const markdown = readFileSync(join(folder, 'review.md'), 'utf8');
  const html = readFileSync(join(folder, 'review.html'), 'utf8');

  assert.deepEqual(report.automatic, automatic, 'review.json embeds the same additive automatic review');
  assert.equal(automatic.schema, 'honestweek.automatic/1');
  assert.equal(automatic.policy, 'signals/1');
  assert.match(automatic.snapshot, HEX64);
  assert.deepEqual(
    automatic.rows.map(row => row.key).sort(),
    report.findings.map(finding => finding.key).sort(),
    'automatic review neither drops nor invents finding keys',
  );
  assert.equal(new Set(automatic.rows.map(row => row.key)).size, automatic.rows.length);
  for (const row of automatic.rows) {
    const finding = report.findings.find(candidate => candidate.key === row.key);
    assert.ok(finding, row.key);
    assert.deepEqual([row.session, row.event, row.version], [finding.session, finding.event, finding.version]);
    assert.ok(DISPOSITIONS.has(row.disposition), row.disposition);
    assert.equal(typeof row.reason, 'string');
    assert.ok(row.reason.length > 0);
    assert.equal(typeof row.manual, 'boolean');
    assert.equal(typeof row.audit, 'boolean');
    assert.ok(row.source === 'rule' || row.source === 'human');
    assert.match(row.fingerprint, HEX64);
    if (row.advice !== undefined) assert.ok(ADVICE.has(row.advice), row.advice);
  }
  for (const check of automatic.checks) {
    assert.ok(Number.isSafeInteger(check.index) && check.index >= 0 && check.index < report.followUp.length);
    assert.ok(CHECK_DISPOSITIONS.has(check.disposition), check.disposition);
    assert.ok(typeof check.reason === 'string' && check.reason.length > 0);
  }

  assert.equal(audit.schema, 'honestweek.automatic-labels/1');
  assert.equal(audit.snapshot, automatic.snapshot);
  assert.equal(audit.reviewerRole, 'independent');
  assert.deepEqual(audit.rows.map(row => row.key).sort(), automatic.rows.map(row => row.key).sort());
  for (const row of audit.rows) {
    const source = automatic.rows.find(candidate => candidate.key === row.key);
    assert.deepEqual([row.session, row.event, row.fingerprint],
      [source.session, source.event, source.fingerprint]);
    assert.equal(row.judgment, 'unknown');
    assert.equal(row.consequence, 'unknown');
    assert.equal(row.reason, 'insufficient-evidence');
  }
  assert.doesNotMatch(JSON.stringify(audit), /"(?:disposition|source|advice|pattern|severity)"/,
    'the audit sheet is blind to automatic and detector labels');

  assert.equal(advice.schema, 'honestweek.automatic-advice/1');
  assert.equal(advice.snapshot, automatic.snapshot);
  assert.deepEqual(advice.rows.map(row => row.key).sort(), automatic.rows.map(row => row.key).sort());
  for (const row of advice.rows) {
    const source = automatic.rows.find(candidate => candidate.key === row.key);
    assert.deepEqual([row.session, row.event, row.fingerprint],
      [source.session, source.event, source.fingerprint]);
    assert.equal(row.recommendation, 'none');
  }
  assert.doesNotMatch(JSON.stringify(advice), /"(?:disposition|source|pattern|severity)"/,
    'the advice sheet starts blank and carries no hidden answer key');

  const embedded = dashboardData(html);
  assert.deepEqual(embedded.report, report);
  assert.equal(embedded.worksheetText, sheet);
  assert.deepEqual(embedded.shares, shareReports(withoutAutomatic(report)),
    'automatic signals do not alter recipient downloads');
  assert.match(markdown, /automatic review/i);
  assert.match(html, /data-automatic-overview/);
});

test('an automatic report adds overview and per-finding judgment filters without changing private decisions or shares', () => {
  const cwd = makeTempDir('automatic-review-dashboard-');
  const folder = join(cwd, 'review');
  run(cwd, 'problems', '--demo', '--review', '--attention', '--review-out', folder);
  const base = readJson(folder, 'review.json');
  const sheet = readFileSync(join(folder, 'judgments.txt'), 'utf8');
  const baselineShares = shareReports(base);
  const report = { ...base, automatic: automaticFor(base) };
  const html = renderDashboard(report, sheet, { attention: true });
  const embedded = dashboardData(html);

  assert.deepEqual(embedded.report.automatic, report.automatic);
  assert.equal(embedded.worksheetText, sheet, 'the private worksheet is not rewritten');
  assert.deepEqual(embedded.shares, baselineShares, 'recipient downloads ignore automatic review metadata');
  assert.match(html, /data-automatic-overview/);
  assert.match(html, /Automatic review/i);
  assert.match(html, /id="automatic-disposition-filter"/);
  assert.match(html, /id="automatic-audit-filter"/);
  assert.match(html, />All findings<\/span><strong>/);
  assert.match(html, />Set aside<\/span><strong>/);
  assert.match(html, />Priority decisions<\/span><strong>/);
  assert.match(html, />Note decisions<\/span><strong>/);
  assert.doesNotMatch(html, /Routine note/);
  assert.match(html, /--auto-review --demo --since review\.json --judgments judgments\.txt/);
  for (const disposition of DISPOSITIONS) {
    assert.match(html, new RegExp(`value="${disposition}"`));
    assert.match(html, new RegExp(`data-automatic-disposition="${disposition}"`));
  }
  for (const row of report.automatic.rows) {
    assert.match(html, new RegExp(`data-member-key="${row.key}"[^>]+data-automatic-key="${row.key}"`));
  }
  assert.match(html, /data-automatic-manual="(?:true|false)"/);
  assert.match(html, /data-automatic-audit="(?:true|false)"/);
  const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].at(-1)[1];
  for (const stale of [
    "by('#judgment-search').value = ''",
    "by('#judgment-project-filter').value = ''",
    "by('#automatic-disposition-filter').value = ''",
  ]) assert.ok(script.includes(stale), stale);
  for (const queue of ['set-aside', 'priority', 'notes', 'audit', 'all', 'reviewed']) {
    assert.ok(script.includes(`queue === '${queue}'`) || html.includes(`data-automatic-queue="${queue}"`), queue);
  }
  assert.match(script, /members\.filter\(row => !row\.hidden\)\.length \+ ' of ' \+ members\.length \+ ' matching/);

  const legacy = renderDashboard({ ...report, legacyPreview: true }, sheet, { attention: true });
  assert.match(legacy, /data-automatic-legacy/);
  assert.match(legacy, /Preview from saved event references\.\s*<\/strong> No fresh receipt verification\./);
});
