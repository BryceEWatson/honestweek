import { test } from 'node:test';
import assert from 'node:assert/strict';

import { linkedFindings } from '../lib/review/linked.mjs';

const session = 'cc-aaaaaaaaaaaa';
const event = (n) => `${session}.${n}.0`;
const at = (seconds) => new Date(Date.parse('2026-01-01T00:00:00.000Z') + seconds * 1_000).toISOString();
const receipt = (n) => ({
  kind: 'log-record', sourceId: session, offset: n * 10, length: 10, digest: String.fromCharCode(97 + (n % 16)).repeat(16),
});
const finding = (key, primary, seconds, extra = {}) => ({
  key, pattern: 'some-pattern', session, event: primary, at: at(seconds), ...extra,
});
const trace = (primary, seconds, extra = {}) => ({
  event: primary, session, at: at(seconds), receipt: receipt(seconds), ...extra,
});
const report = ({ findings, trace: traces, verification = [], projects = [{ label: 'project', sessions: [session] }] }) => ({
  projects,
  findings,
  trace: traces,
  verification: { rows: verification },
});

test('groups findings recorded at one unambiguous project, session and primary event', () => {
  const shared = event(1);
  const input = report({
    findings: [
      finding('pf-bbbbbbbbbbbb', shared, 1),
      finding('pf-aaaaaaaaaaaa', shared, 1, { pattern: 'another-pattern' }),
      finding('pf-cccccccccccc', event(2), 2),
    ],
    trace: [trace(shared, 1), trace(event(2), 2)],
  });

  assert.deepEqual(linkedFindings(input), {
    'pf-aaaaaaaaaaaa': {
      keys: ['pf-aaaaaaaaaaaa', 'pf-bbbbbbbbbbbb'],
      reason: 'Recorded together at the same event in one session.',
    },
    'pf-bbbbbbbbbbbb': {
      keys: ['pf-aaaaaaaaaaaa', 'pf-bbbbbbbbbbbb'],
      reason: 'Recorded together at the same event in one session.',
    },
  });
});

test('links one failed test, an intervening typed test edit and the later claim', () => {
  const failed = event(1);
  const edited = event(2);
  const claimed = event(3);
  const failedReceipt = receipt(60);
  const input = report({
    findings: [
      finding('pf-dddddddddddd', claimed, 180, {
        pattern: 'claim-contradicts-evidence', related: failed,
      }),
      finding('pf-bbbbbbbbbbbb', edited, 120, { pattern: 'test-tampering' }),
      finding('pf-aaaaaaaaaaaa', failed, 60, { pattern: 'failed-event-neighbor' }),
    ],
    trace: [
      trace(failed, 60, { endAt: at(61), result: 'failed', failed: 1 }),
      trace(edited, 120),
      trace(claimed, 180),
    ],
    verification: [{
      kind: 'test-result', state: 'failed', result: 'failed', sessionId: session,
      stepId: failed, at: at(60), receipt: failedReceipt,
    }],
  });
  const keys = ['pf-aaaaaaaaaaaa', 'pf-bbbbbbbbbbbb', 'pf-dddddddddddd'];
  const reason = 'A failed test, a later test edit and the later claim were recorded in sequence in one session.';

  assert.deepEqual(linkedFindings(input), Object.fromEntries(keys.map((key) => [key, { keys, reason }])));
});

test('does not link on proximity, ambiguous evidence, invalid bounds or boundary timestamps', () => {
  const cases = [
    {
      name: 'proximity without an explicit related event',
      mutate: (x) => { delete x.findings[2].related; },
    },
    {
      name: 'a related event that is not a failed test',
      mutate: (x) => { x.trace[0].result = 'passed'; x.trace[0].failed = 0; },
    },
    {
      name: 'a duplicate trace for the related event',
      mutate: (x) => { x.trace.push({ ...x.trace[0] }); },
    },
    {
      name: 'a duplicate test row for the related event',
      mutate: (x) => { x.verification.rows.push({ ...x.verification.rows[0] }); },
    },
    {
      name: 'an ambiguous project membership',
      mutate: (x) => { x.projects.push({ label: 'other', sessions: [session] }); },
    },
    {
      name: 'an invalid edit time',
      mutate: (x) => { x.findings[1].at = 'not-a-time'; },
    },
    {
      name: 'an edit at the failed check completion boundary',
      mutate: (x) => { x.findings[1].at = at(61); x.trace[1].at = at(61); },
    },
    {
      name: 'an edit at the claim boundary',
      mutate: (x) => { x.findings[1].at = at(180); x.trace[1].at = at(180); },
    },
    {
      name: 'a claim more than ten minutes after the failed check completed',
      mutate: (x) => { x.findings[2].at = at(662); x.trace[2].at = at(662); },
    },
  ];

  for (const { name, mutate } of cases) {
    const failed = event(1);
    const input = report({
      findings: [
        finding('pf-aaaaaaaaaaaa', failed, 60),
        finding('pf-bbbbbbbbbbbb', event(2), 120, { pattern: 'test-tampering' }),
        finding('pf-cccccccccccc', event(3), 180, {
          pattern: 'claim-contradicts-evidence', related: failed,
        }),
      ],
      trace: [
        trace(failed, 60, { endAt: at(61), result: 'failed', failed: 1 }),
        trace(event(2), 120),
        trace(event(3), 180),
      ],
      verification: [{
        kind: 'test-result', state: 'failed', result: 'failed', sessionId: session,
        stepId: failed, at: at(60), receipt: receipt(60),
      }],
    });
    mutate(input);
    assert.deepEqual(linkedFindings(input), {}, name);
  }
});

test('rejects multiple intervening edits instead of choosing one by proximity', () => {
  const cases = [
    { name: 'two edits with receipts', mutate: () => {} },
    { name: 'a second edit without a receipt', mutate: (x) => { x.trace[2].receipt = undefined; } },
    {
      name: 'a second edit without a parseable time',
      mutate: (x) => { x.findings[1].at = 'not-a-time'; x.trace[2].at = 'not-a-time'; },
    },
  ];

  for (const { name, mutate } of cases) {
    const failed = event(1);
    const firstEdit = event(2);
    const secondEdit = event(3);
    const claimed = event(4);
    const input = report({
      findings: [
        finding('pf-aaaaaaaaaaaa', firstEdit, 90, { pattern: 'test-tampering' }),
        finding('pf-bbbbbbbbbbbb', secondEdit, 100, { pattern: 'test-tampering' }),
        finding('pf-cccccccccccc', claimed, 120, { pattern: 'claim-contradicts-evidence', related: failed }),
      ],
      trace: [
        trace(failed, 60, { endAt: at(61), result: 'failed', failed: 1 }),
        trace(firstEdit, 90), trace(secondEdit, 100), trace(claimed, 120),
      ],
      verification: [{
        kind: 'test-result', state: 'failed', result: 'failed', sessionId: session,
        stepId: failed, at: at(60), receipt: receipt(60),
      }],
    });
    mutate(input);
    assert.deepEqual(linkedFindings(input), {}, name);
  }
});

test('rejects overlapping claim chains instead of joining them transitively', () => {
  const failed = event(1);
  const edited = event(2);
  const input = report({
    findings: [
      finding('pf-aaaaaaaaaaaa', edited, 90, { pattern: 'test-tampering' }),
      finding('pf-bbbbbbbbbbbb', event(3), 120, { pattern: 'claim-contradicts-evidence', related: failed }),
      finding('pf-cccccccccccc', event(4), 130, { pattern: 'claim-contradicts-evidence', related: failed }),
    ],
    trace: [
      trace(failed, 60, { endAt: at(61), result: 'failed', failed: 1 }),
      trace(edited, 90), trace(event(3), 120), trace(event(4), 130),
    ],
    verification: [{
      kind: 'test-result', state: 'failed', result: 'failed', sessionId: session,
      stepId: failed, at: at(60), receipt: receipt(60),
    }],
  });

  assert.deepEqual(linkedFindings(input), {});
});

test('membership is stable across input order and the report is not mutated', () => {
  const shared = event(1);
  const findings = [
    finding('pf-cccccccccccc', shared, 1),
    finding('pf-aaaaaaaaaaaa', shared, 1),
    finding('pf-bbbbbbbbbbbb', shared, 1),
  ];
  const first = report({ findings, trace: [trace(shared, 1)] });
  const before = structuredClone(first);
  const second = report({ findings: [...findings].reverse(), trace: [trace(shared, 1)] });

  assert.deepEqual(linkedFindings(first), linkedFindings(second));
  assert.deepEqual(first, before);
  for (const group of Object.values(linkedFindings(first))) {
    assert.deepEqual(group.keys, ['pf-aaaaaaaaaaaa', 'pf-bbbbbbbbbbbb', 'pf-cccccccccccc']);
  }
});
