import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeTempDir } from './helpers/temp-dir.mjs';
import * as sharing from '../lib/review/share.mjs';
import { renderDashboard } from '../lib/review/dashboard.mjs';

const bin = fileURLToPath(new URL('../bin/honestweek.mjs', import.meta.url));
const run = (...args) => execFileSync(process.execPath, [bin, ...args], {
  encoding: 'utf8', cwd: makeTempDir('review-journey-'), stdio: 'pipe', maxBuffer: 16 * 1024 * 1024,
});
const dataOf = html => JSON.parse(html.match(/id="dashboard-data" type="application\/json">([^<]+)/)[1]);

test('a newcomer can reconstruct the example from real lookup and replay receipts', () => {
  const result = JSON.parse(run('find', '--demo', '--walkthrough', '--json'));
  assert.equal(result.demo, true);
  assert.equal(result.reference.kind, 'pr');
  const guide = result.walkthrough;
  assert.ok(result.reference.sessions.some(s => s.session === guide.session));
  const replay = JSON.parse(run('replay', guide.session, '--demo', '--json'));
  for (const [name, check] of Object.entries({
    request: s => s.kind === 'prompt',
    edit: s => s.kind === 'action' && s.result === 'ok' && /\(edit\)/.test(s.text.quoted),
    check: s => s.tests && Number.isInteger(s.tests.pass),
    outcome: s => s.kind === 'outcome' && s.outcome,
  })) {
    const step = replay.steps.find(s => s.id === guide[name].id && s.session === guide.session);
    assert.ok(step && check(step), name);
    assert.equal(guide[name].page, step.page);
    assert.equal(guide[name].evidence, step.evidence);
  }
  assert.match(guide.limit, /inferred/i);
  assert.match(guide.next, /replay .*--demo/);
  assert.match(guide.brief, / brief "#12" --demo$/);
  const intro = run('find', '--demo');
  assert.ok(intro.includes(guide.brief) && intro.indexOf(guide.brief) < intro.indexOf(guide.next));
  const summary = run('brief', '#12', '--demo');
  assert.match(summary, /inferred/i);
  assert.match(summary, /stale/i);
  assert.throws(() => run('find', '--walkthrough'), e => /--demo/.test(e.stderr));
  assert.throws(() => run('find', '--demo', '--walkthrough', 'another'), e => e.status === 1);
});

test('the optional dashboard preserves evidence, worksheet and recipient payloads', () => {
  const folder = join(makeTempDir('review-offline-'), 'bundle');
  run('problems', '--demo', '--review', '--attention', '--review-out', folder);
  const read = name => readFileSync(join(folder, name), 'utf8');
  const html = read('review.html');
  const embedded = dataOf(html);
  assert.deepEqual(embedded.report, JSON.parse(read('review.json')));
  assert.equal(embedded.worksheetText, read('judgments.txt'));
  assert.deepEqual(embedded.shares, sharing.shareReports(embedded.report));
  assert.match(html, /Failed again/i);
  assert.match(html, /Preview Markdown/i);
  assert.match(html, /Private receipt map/i);
  assert.doesNotMatch(html, /<script[^>]+src=|<link[^>]+href=/i);
  assert.throws(() => run('problems', '--demo', '--attention'), e => /--review/.test(e.stderr));
});

test('private accounting reconciles omitted rows and never joins a different session', () => {
  const receipt = { kind: 'log-record', sourceId: 'cc-abcdefgh', offset: 0, length: 11, digest: 'a'.repeat(16) };
  const row = { kind: 'test-result', state: 'failed', receipt, sessionId: receipt.sourceId, stepId: 'cc-abcdefgh.2.0' };
  const report = { window: {}, verification: { rows: [row, { ...row, receipt: null }, { ...row, kind: 'unknown' }] },
    followUp: [{ session: 'cc-ijklmnop', event: row.stepId, kind: 'failed-recovery', state: 'open' }],
    findings: [], projects: [], note: 'PRIVATE-MARKER</script>' };
  const map = sharing.recipientAccounting(report);
  assert.deepEqual([map.total, map.included, map.omitted], [3, 1, 2]);
  assert.deepEqual(map.groups.map(g => [g.team, g.leadership, g.rows]), [['E1', 'L1', [1]]]);
  const html = renderDashboard(report, '', { attention: true });
  for (const item of dataOf(html).shares) {
    assert.match(item.markdown, /0 of 1 linked/);
    assert.doesNotMatch(item.html + item.markdown, /PRIVATE-MARKER|cc-abcdefgh|<script|https?:\/\//);
  }
});

test('a frozen demo evaluation creates a blind worksheet separately from the answer key', () => {
  const root = makeTempDir('review-evaluation-');
  const plan = join(root, 'plan');
  const sample = join(root, 'sample');
  const args = ['evaluate', 'plan', '--demo', '--seed', '731', '--sample-size', '4', '--review-minutes', '15', '--out', plan];
  run(...args);
  assert.throws(() => run(...args), e => e.status !== 0);
  const sampleArgs = ['evaluate', 'sample', '--plan', join(plan, 'plan.json'), '--out', sample];
  run(...sampleArgs);
  const cases = readFileSync(join(sample, 'cases.json'), 'utf8');
  assert.doesNotMatch(cases, /"(?:priority|pattern|flagged|decision|severity|stratum|findingKey)"|pf-[a-p]{12}/);
  assert.ok(JSON.parse(cases).cases.length);
  assert.ok(readFileSync(join(sample, 'reveal.json'), 'utf8').length);
  assert.ok(readFileSync(join(sample, 'annotations.json'), 'utf8').length);
  const common = ['--plan', join(plan, 'plan.json'), '--cases', join(sample, 'cases.json')];
  const labeled = join(root, 'labeled');
  run('evaluate', 'annotate', ...common, '--worksheet', join(sample, 'annotations.json'),
    '--reviewer-role', 'independent', '--out', labeled);
  const score = join(root, 'scored');
  run('evaluate', 'score', ...common, '--annotations', join(labeled, 'annotations.json'),
    '--reveal', join(sample, 'reveal.json'), '--out', score);
  const stats = JSON.parse(readFileSync(join(score, 'score.json'), 'utf8'));
  assert.equal(stats.schema, 'honestweek.evaluation-score/1');
  assert.throws(() => run(...sampleArgs), e => e.status !== 0);
  assert.throws(() => run('evaluate', 'score', '--reveal', join(sample, 'reveal.json'), '--out', join(root, 'score')), e => e.status !== 0);
});

test('a search keeps both local dates across midnight and omits only a repeated date', async () => {
  const { sessionLine } = await import('../lib/ask.mjs');
  const item = { session: 'cc-abcdefgh', evidence: 'recorded', firstAt: '2025-01-02T07:50:00Z', lastAt: '2025-01-02T08:10:00Z' };
  assert.match(sessionLine(item, 'America/Los_Angeles'), /2025-01-01 23:50 to 2025-01-02 00:10/);
  assert.match(sessionLine(item, 'UTC'), /2025-01-02 07:50 to 08:10/);
});
