import test from 'node:test';
import assert from 'node:assert/strict';
import { Script } from 'node:vm';
import { renderDashboard } from '../lib/review/dashboard.mjs';

function automaticReport() {
  const session = 'ss-aaaaaaaaaaaa';
  const event = 'ev-aaaaaaaaaaaa';
  const check = 'ev-bbbbbbbbbbbb';
  const later = 'ev-cccccccccccc';
  const key = 'pf-aaaaaaaaaaaa';
  return {
    schema: 'honestweek.review/1',
    demo: true,
    window: { from: '2026-12-01', to: '2026-12-07', timezone: 'Etc/UTC' },
    sessions: 1,
    toolCalls: 3,
    limited: false,
    projects: [{ label: 'Example service', sessions: [session] }],
    git: { linked: 0, eligibleCommits: 0 },
    verification: { rows: [
      { kind: 'claim', claimKind: 'tests-pass', state: 'failed', sessionId: session,
        stepId: event, backingStepId: check, at: '2026-12-04T12:00:00.000Z',
        reason: 'The linked check failed.', change: 'changed' },
      { kind: 'test-result', state: 'current', sessionId: session, stepId: later,
        at: '2026-12-04T12:05:00.000Z', change: 'later revision' },
    ] },
    findings: [{ key, pattern: 'claim-after-check', version: 'a'.repeat(24), severity: 'look',
      decision: 'unjudged', session, event, at: '2026-12-04T12:00:00.000Z',
      note: 'A completion claim followed a failed check.' }],
    followUp: [{ kind: 'failed-claim', state: 'open', key, pattern: 'claim-after-check',
      session, event, evidenceEvent: check, laterEvent: later, at: '2026-12-04T12:00:00.000Z',
      note: 'Inspect the exact claim and check.', next: 'Settle this finding.', attempts: [
        { event: check, relation: 'initial check', result: 'failed', reason: 'recorded failure' },
        { event: later, relation: 'later run', result: 'passed', coverage: { selected: 'unit' } },
      ] }],
    trace: [
      { event: check, session, at: '2026-12-04T11:59:00.000Z', kind: 'test-result', result: 'failed', failed: 1 },
      { event: later, session, at: '2026-12-04T12:05:00.000Z', kind: 'test-result', result: 'passed', passed: 8 },
    ],
    rules: [], sample: [], outstanding: [], misses: [],
    automatic: { schema: 'honestweek.automatic/1', policy: 'signals/1', rows: [{
      key, session, event, version: 'a'.repeat(24), disposition: 'needs-review',
      reason: 'related-concern', manual: true, audit: false, source: 'rule', advice: 'inspect',
    }], checks: [{ index: 0, disposition: 'needs-review', reason: 'check-needs-review' }] },
  };
}

const dataOf = (html) => JSON.parse(html.match(/<script id="dashboard-data" type="application\/json">([\s\S]*?)<\/script>/)[1]);

test('automatic judgments expose a receipt-bound evidence action and compact exact timeline', () => {
  const report = automaticReport();
  const key = report.findings[0].key;
  const html = renderDashboard(report, `${key} unjudged ${'a'.repeat(24)}\n`, { attention: true });
  const data = dataOf(html);
  const path = data.judgmentEvidence[key];

  assert.match(html, new RegExp(`data-inspect-judgment-key="${key}"`));
  assert.match(html, /Inspect evidence/);
  assert.equal(path.finding.key, key);
  assert.deepEqual(path.context, {
    project: 'Example service', pattern: 'claim-after-check', version: 'a'.repeat(24),
    severity: 'look', decision: 'unjudged', disposition: 'needs-review',
    source: 'rule', reason: 'related-concern',
  });
  assert.ok(path.timeline.some((point) => point.role === 'claim' && point.event === 'ev-aaaaaaaaaaaa'));
  assert.ok(path.timeline.some((point) => point.role === 'related check' && point.event === 'ev-bbbbbbbbbbbb'));
  assert.ok(path.timeline.some((point) => point.role === 'later evidence' && point.event === 'ev-cccccccccccc'));
  assert.ok(path.timeline.some((point) => point.detail.includes('1 failed')));
  assert.equal(path.openSource, 'honestweek view --demo --page "replay.html?session=ss-aaaaaaaaaaaa#~ev-aaaaaaaaaaaa"');
  assert.match(html, /Copy source command/);
  assert.match(html, /Your judgment/);
  assert.match(html, /Download private checkpoint/);
  const checkpointButton = html.indexOf("evidenceNode('button', 'Download private checkpoint'");
  assert.ok(html.indexOf('honestweek-review-checkpoint.json') < checkpointButton);
  assert.ok(html.indexOf('Resume from checkpoint') < checkpointButton);
  assert.match(html, /confirm honestweek-review-checkpoint\.json/i);
  assert.match(html, /saveCheckpoint\.click\(\)/);
  assert.match(path.command, /^honestweek problems --finding pf-aaaaaaaaaaaa --demo$/);
  assert.doesNotMatch(JSON.stringify(path), /rawText|transcript|prompt/i);

  const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].at(-1)[1];
  assert.doesNotThrow(() => new Script(script));
  assert.match(script, /replaceChildren\(\)/, 'dialog evidence is assembled through textContent nodes');
  assert.match(script, /data-return-focus/);
  assert.match(script, /addEventListener\('cancel'/, 'Escape follows the native close path');
});

test('a related action without a test result is never described as a check', () => {
  const report = automaticReport();
  const finding = report.findings[0];
  finding.related = report.trace[0].event;
  report.trace[0] = { session: finding.session, event: finding.related, kind: 'action', result: null };
  report.verification.rows = [];
  report.followUp = [];
  const path = dataOf(renderDashboard(report, '', { attention: true })).judgmentEvidence[finding.key];
  const point = path.timeline.find(item => item.event === finding.related);
  assert.equal(point.role, 'related action');
  assert.doesNotMatch(point.detail, /passed|failed/);
  assert.ok(path.timeline.every(item => !item.event.includes('#route')));
});

test('automatic overview samples one initial card per pattern and labels safe context', () => {
  const report = automaticReport();
  const base = report.findings[0];
  for (let index = 1; index < 4; index += 1) {
    const key = `pf-${String.fromCharCode(97 + index).repeat(12)}`;
    report.findings.push({ ...base, key, event: `ev-${String.fromCharCode(97 + index).repeat(12)}`,
      note: `Repeated observation ${index}`, at: `2026-12-04T12:0${index}:00.000Z` });
    report.automatic.rows.push({ ...report.automatic.rows[0], key, event: report.findings.at(-1).event });
  }
  const html = renderDashboard(report, '', { attention: true });
  assert.equal((html.match(/class="automatic-route"/g) ?? []).length, 1);
  assert.match(html, /Example service · claim-after-check · 2026-12-04/);
  assert.match(html, /data-automatic-open-evidence-key=/);
  assert.match(html, /data-draft-overview/);
  assert.match(html, /Saved run counts stay unchanged until you rerun the review/);
  assert.match(html, new RegExp(`data-draft-shortlist-key="${base.key}"`));
  assert.match(html, /\.automatic-draft\[hidden\]\{display:none\}/);
  assert.match(html, /See all 4/);
});

test('linked manual rows share one initial card and a chronological timeline but keep distinct judgments', () => {
  const report = automaticReport();
  const first = report.findings[0];
  first.pattern = 'claim-contradicts-evidence';
  first.related = report.trace[0].event;
  const second = { ...first, key: 'pf-bbbbbbbbbbbb', event: 'ev-dddddddddddd', related: undefined,
    pattern: 'test-tampering', at: '2026-12-04T11:59:30.000Z', note: 'An assertion was removed.' };
  report.findings.push(second);
  report.trace.push({ event: second.event, session: second.session, at: second.at, kind: 'action' },
    { event: first.event, session: first.session, at: first.at, kind: 'message' });
  for (const [i, row] of report.trace.entries()) row.receipt = {
    kind: 'log-record', sourceId: first.session, offset: i * 16, length: 16, digest: 'a'.repeat(16),
  };
  const check = report.trace[0];
  check.endAt = '2026-12-04T11:59:01.000Z';
  report.verification.rows.push({ sessionId: first.session, stepId: check.event, kind: 'test-result',
    state: 'failed', result: 'failed', at: check.at, receipt: check.receipt });
  report.automatic.rows.push({ ...report.automatic.rows[0], key: second.key, event: second.event });
  const html = renderDashboard(report, '', { attention: true });
  const data = dataOf(html);
  assert.equal((html.match(/class="automatic-route"/g) ?? []).length, 1);
  assert.match(html, /2 linked findings/);
  assert.deepEqual(data.linkedGroups[0].keys.slice().sort(), [first.key, second.key]);
  const timeline = data.linkedGroups[0].timeline;
  assert.deepEqual(timeline.map(point => point.event), [first.related, second.event, first.event, report.trace[1].event]);
  assert.ok(timeline.some(point => point.detail.includes('1 failed')));
  assert.match(html, /An assertion was removed/);
  for (const { key } of report.findings) assert.ok(html.includes('data-judgment data-key="' + key + '"'));
  assert.equal(data.report.automatic.rows.filter(row => row.manual).length, 2);
  assert.deepEqual(data.report.findings.map(f => f.decision), ['unjudged', 'unjudged']);
  assert.doesNotThrow(() => new Script([...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].at(-1)[1]));
});

test('non-automatic rendering stays byte-identical and gains no evidence-path payload', () => {
  const report = automaticReport();
  delete report.automatic;
  const before = renderDashboard(report, '', { attention: true });
  const after = renderDashboard(report, '', { attention: true });
  assert.equal(after, before);
  assert.equal(dataOf(after).judgmentEvidence, undefined);
  assert.doesNotMatch(after, /data-inspect-judgment-key|data-automatic-open-evidence-key/);
});
