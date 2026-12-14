import test from 'node:test';
import assert from 'node:assert/strict';
import { shareReports } from '../lib/review/share.mjs';

const session = 'cc-abcdabcd';
const event = session + '.42.0';
const later = session + '.43.0';
const at = '2025-03-14T10:00:00.000Z';
const receipt = (digest = 'a'.repeat(16)) => ({ kind: 'log-record', sourceId: session, offset: 7, length: 12, digest });

function report() {
  return {
    demo: true,
    window: { from: '2025-03-10', to: '2025-03-16', timezone: 'Private/Office' },
    createdAt: at,
    sessions: 3,
    toolCalls: 18,
    limited: false,
    statusCounts: { unchecked: 2, undetectable: 1 },
    skipped: { outsideConfiguredRepos: 1 },
    verification: {
      counts: { unreadMessages: 1, missingReceipts: 1 },
      rows: [
        { kind: 'claim', state: 'failed', stepId: event, at, receipt: receipt() },
        { kind: 'test-result', state: 'current', stepId: later, at: '2025-03-14T10:05:00.000Z', receipt: receipt('b'.repeat(16)) },
        { kind: 'claim', state: 'stale', stepId: 'private-event', at, receipt: receipt('c'.repeat(16)), note: 'SECRET NOTE' },
        { kind: 'claim', state: 'current', stepId: 'bad-receipt', at, receipt: { kind: 'log-record', sourceId: session } },
      ],
    },
    git: { unreadable: 1, pullRequests: [{ repository: 'PRIVATE REPOSITORY', sha: 'd'.repeat(40) }] },
    findings: [
      { pattern: 'PRIVATE RULE', decision: 'useful', severity: 'look', note: 'CLIENT SECRET' },
      { pattern: 'PRIVATE RULE', decision: 'routine', severity: 'look' },
      { pattern: 'PRIVATE RULE', decision: 'wrong', severity: 'look' },
      { pattern: 'PRIVATE RULE', decision: 'unsure', severity: 'look' },
    ],
    followUp: [
      { kind: 'failed-claim', session, event, at, state: 'open', note: 'PRIVATE PERSON at C:\\private\\repo', evidenceEvent: event, laterEvent: null, next: 'CONTACT CLIENT' },
      { kind: 'stale', session, event: 'private-event', at, state: 'recovered', note: 'TRANSCRIPT QUOTE', evidenceEvent: 'private-event', laterEvent: later, next: 'PRIVATE NEXT' },
      { kind: 'unchecked', session, event: 'unknown-event', at, state: 'uncertain', note: 'SECRET', evidenceEvent: null, laterEvent: null, next: 'SECRET' },
    ],
  };
}

test('share reports rebuild team and leadership exports from an allowlist', () => {
  const reports = shareReports(report());
  assert.deepEqual(reports.map(({ id, label }) => ({ id, label })), [
    { id: 'team', label: 'Engineering team' },
    { id: 'leadership', label: 'Leadership' },
  ]);
  for (const item of reports) {
    assert.match(item.html, /^<!doctype html>/);
    assert.match(item.html, /Content-Security-Policy/);
    assert.doesNotMatch(item.html, /<script|https?:\/\//i);
    assert.match(item.markdown, /2025-03-10 to 2025-03-16/);
    assert.match(item.markdown, /Made-up example/);
    assert.match(item.html, /Made-up example/);
    assert.match(item.markdown, /Missing, unreadable, stale, or unlinked proof is not evidence that work failed/);
    assert.doesNotMatch(item.html, /recipient-safe|source-copy/i);
    for (const secret of ['Private/Office', 'PRIVATE REPOSITORY', 'PRIVATE RULE', 'SECRET NOTE', 'CLIENT SECRET',
      'PRIVATE PERSON', 'C:\\private\\repo', 'CONTACT CLIENT', 'TRANSCRIPT QUOTE', session, event, later, 'd'.repeat(40)]) {
      assert.doesNotMatch(item.html, new RegExp(secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'));
      assert.doesNotMatch(item.markdown, new RegExp(secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'));
    }
  }
});

test('team report keeps local aggregate evidence references and separates accuracy from actionability', () => {
  const team = shareReports(report()).find((item) => item.id === 'team');
  assert.match(team.markdown, /## Factual accuracy and actionability/);
  assert.match(team.markdown, /\| Reviewer labeled useful \| 1 \|/);
  assert.match(team.markdown, /\| Reviewer labeled routine \| 1 \|/);
  assert.match(team.markdown, /\| Reviewer labeled wrong \| 1 \|/);
  assert.match(team.markdown, /\| E1 \| Completion claims \| Historical or stale support \| 1 \| 1 \|/);
  assert.match(team.markdown, /\| E2 \| Completion claims \| Failed check \| 1 \| 1 \|/);
  assert.match(team.markdown, /\| E3 \| Local check runs \| Current local support \| 1 \| 1 \|/);
  assert.match(team.markdown, /Claim followed a failed check.*E2.*1 of 1 linked to verification rows/);
  assert.match(team.markdown, /Claim lacks a readable local result.*None.*0 of 1 linked to verification rows/);
  assert.match(team.html, /@media print/);
  assert.match(team.html, /@media\(max-width:760px\)/);
});

test('verification linkage counts cases rather than aggregate receipt groups', () => {
  const input = report();
  input.followUp = [
    { kind: 'failed-claim', state: 'open', event, evidenceEvent: event, laterEvent: null },
    { kind: 'failed-claim', state: 'open', event: 'event-only', evidenceEvent: null, laterEvent: null },
  ];
  const team = shareReports(input)[0];
  assert.match(team.markdown, /Claim followed a failed check.*1 of 2 linked to verification rows/);
  assert.match(team.markdown, /event-only traces in the private review/);
});

test('invalid or absent data remains absence rather than a clean verdict', () => {
  const reports = shareReports({ verification: { rows: [{ kind: 'claim', state: 'current', receipt: {} }] },
    followUp: [{ kind: 'invented', state: 'open', note: 'do not copy me' }] });
  const team = reports[0];
  const leadership = reports[1];
  assert.match(team.markdown, /Sessions checked \| Unavailable/);
  assert.match(team.markdown, /Tool calls checked \| Unavailable/);
  assert.match(team.markdown, /No allowlisted follow-up observations were present\. This does not establish a clean run\./);
  assert.match(team.markdown, /No receipt-bearing event rows were available/);
  assert.match(leadership.markdown, /does not establish that the reviewed work is complete/);
  assert.doesNotMatch(team.markdown + leadership.markdown, /do not copy me|invented/);
});

test('a claim linked to failure is separate from the count of failed runs', () => {
  const [team, leadership] = shareReports(report());
  for (const item of [team, leadership]) {
    assert.match(item.markdown, /Failed test runs \| 0/);
    assert.doesNotMatch(item.html + item.markdown, /T\d\d:\d\d:\d\d/);
  }
});

test('recipient reports separate a failed retry, an unread retry and a later edit', () => {
  const input = report();
  const retryStates = ['failed', 'stale', 'unread'];
  input.verification.rows = retryStates.map((state) => ({
    ...report().verification.rows[0], kind: 'test-result', stepId: 'retry-' + state, state,
  }));
  input.followUp = retryStates.map((state) => ({ kind: 'failed-recovery', state: 'open', laterEvent: 'retry-' + state }));
  for (const item of shareReports(input)) for (const body of [item.html, item.markdown]) {
    assert.match(body, /latest matching retry also failed/);
    assert.match(body, /matching retry passed before a later edit/);
    assert.match(body, /retry had no readable result/);
    assert.doesNotMatch(body, /retry-stale|retry-failed/);
  }
});

test('partial and revision-changed passes keep a visible next action in both recipients and the private view', async () => {
  const { renderDashboard } = await import('../lib/review/dashboard.mjs');
  for (const [scope, expected] of [[{ components: 'partial' }, /partial pass/i], [{ revision: 'conflict' }, /changed revision/i]]) {
    const input = report();
    input.followUp = [{ kind: 'failed-recovery', state: 'recovered', coverage: 'check-only',
      scope, session, event, laterEvent: later, note: 'PRIVATE', next: 'PRIVATE' }];
    const html = renderDashboard(input, '', { attention: true });
    const data = JSON.parse(html.match(/id="dashboard-data" type="application\/json">([^<]+)/)[1]);
    assert.equal(data.report.followUp[0].state, 'recovered');
    assert.equal(data.cases[0].state, 'open');
    assert.match(data.cases[0].note, expected);
    assert.equal(data.attention.cases.counts.recovered, 0);
    for (const item of data.shares) for (const body of [item.markdown, item.html]) {
      assert.match(body, expected);
      assert.doesNotMatch(body, /PRIVATE\b|No allowlisted follow-up action/);
    }
  }
});
