import test from 'node:test';
import assert from 'node:assert/strict';

import {
  EVALUATION_CASES_SCHEMA,
  EVALUATION_PLAN_SCHEMA,
  EVALUATION_REVEAL_SCHEMA,
  evaluationRevealDigest,
  prepareEvaluation,
} from '../lib/review/evaluation/index.mjs';
import {
  EVALUATION_ANNOTATIONS_SCHEMA,
  recordAnnotations,
} from '../lib/review/evaluation/annotations.mjs';
import {
  EVALUATION_SCORE_SCHEMA,
  scoreEvaluation,
} from '../lib/review/evaluation/score.mjs';

const WINDOW = { from: '2026-12-01', to: '2026-12-07', timezone: 'UTC' };
const RULES = [
  { pattern: 'unverified-done-claim', version: 'a'.repeat(24) },
  { pattern: 'claim-contradicts-evidence', version: 'b'.repeat(24) },
];

const sessions = {
  busyA: 'ss-aaaaaaaaaaaa',
  busyB: 'ss-bbbbbbbbbbbb',
  quietA: 'ss-cccccccccccc',
  quietB: 'ss-dddddddddddd',
  private: 'ss-eeeeeeeeeeee',
};

function sourceReceipt(n, source = sessions.busyA) {
  return { src: source, off: n * 100, len: 40, digest: String.fromCharCode(97 + n).repeat(16) };
}

function normalizedReceipt(n, source) {
  return { kind: 'log-record', sourceId: source, offset: n * 100, length: 40,
    digest: String.fromCharCode(97 + n).repeat(16) };
}

function message(id, session, t, n, withReceipt = true) {
  return {
    id,
    session,
    kind: 'message',
    t,
    at: new Date(t).toISOString(),
    refs: withReceipt ? [sourceReceipt(n, session)] : [],
  };
}

function fixture() {
  const events = [
    message('ev-aaaaaaaaaaaa', sessions.busyA, 1_000, 0),
    message('ev-aaaaaaaaaaab', sessions.busyA, 2_000, 1),
    message('ev-bbbbbbbbbbbb', sessions.busyB, 3_000, 2),
    message('ev-bbbbbbbbbbbc', sessions.busyB, 4_000, 3),
    message('ev-cccccccccccc', sessions.quietA, 5_000, 4),
    message('ev-cccccccccccd', sessions.quietA, 6_000, 5),
    message('ev-dddddddddddd', sessions.quietB, 7_000, 6),
    message('ev-ddddddddddde', sessions.quietB, 8_000, 7),
    message('ev-dddddddddddf', sessions.quietB, 9_000, 8, false),
    message('ev-eeeeeeeeeeee', sessions.private, 10_000, 9),
    message('ev-aaaaaaaaaaac', sessions.busyA, 200_000, 10),
    { id: 'ev-ffffffffffff', session: sessions.quietA, kind: 'action', t: 11_000,
      at: new Date(11_000).toISOString(), refs: [sourceReceipt(11)] },
  ];
  const history = {
    window: { startT: 0, endT: 100_000 },
    sessions: [
      { key: sessions.busyA, private: false },
      { key: sessions.busyB, private: false },
      { key: sessions.quietA, private: false },
      { key: sessions.quietB, private: false },
      { key: sessions.private, private: true },
    ],
    events,
  };
  const report = {
    schema: 'honestweek.review/1',
    scope: 'scope-abcdefghijklmnop',
    window: WINDOW,
    findings: [
      { key: 'pf-aaaaaaaaaaaa', pattern: RULES[0].pattern, version: RULES[0].version,
        severity: 'look', session: sessions.busyA, event: 'ev-aaaaaaaaaaaa' },
      { key: 'pf-bbbbbbbbbbbb', pattern: RULES[1].pattern, version: RULES[1].version,
        severity: 'look', session: sessions.busyB, event: 'ev-bbbbbbbbbbbb' },
      { key: 'pf-cccccccccccc', pattern: 'cache-miss', version: 'c'.repeat(24),
        severity: 'look', session: sessions.quietA, event: 'ev-cccccccccccc' },
    ],
    rules: RULES,
  };
  const plan = {
    schema: EVALUATION_PLAN_SCHEMA,
    scope: report.scope,
    window: WINDOW,
    seed: 8675309,
    reviewMinutes: 45,
    opportunityVersion: 'claim-turn/1',
    rules: RULES,
    sample: { busySessions: 1, quietSessions: 1 },
  };
  return { history, report, plan };
}

function prepared() {
  return prepareEvaluation(fixture());
}

function citedLabel(row, values = {}) {
  return {
    caseId: row.id,
    support: 'not-claim',
    action: 'not-applicable',
    consequence: 'not-applicable',
    reason: 'not-a-claim',
    receipt: row.receipts[0],
    ...values,
  };
}

test('normalizes the same log receipt shape the private review already validates', () => {
  assert.deepEqual(normalizedReceipt(2, sessions.busyB), {
    kind: 'log-record', sourceId: sessions.busyB, offset: 200, length: 40, digest: 'c'.repeat(16),
  });
});

test('builds opportunities before detector joins and samples busy and quiet session groups', () => {
  const { coverage, cases, reveal } = prepared();
  assert.equal(cases.schema, EVALUATION_CASES_SCHEMA);
  assert.equal(reveal.schema, EVALUATION_REVEAL_SCHEMA);
  assert.deepEqual(coverage, {
    eligibleSessions: 4,
    eligibleMessages: 8,
    missingReceipts: 1,
    privateSessions: 1,
    busySessions: 2,
    quietSessions: 2,
    selectedSessions: 2,
    selectedMessages: 4,
    outOfFrameFindings: 0,
    sessionsWithoutReceipts: 0,
  });

  const byCase = new Map(cases.cases.map((row) => [row.id, row]));
  const sessionRows = reveal.rows.filter((row) => byCase.get(row.caseId)?.unit === 'session');
  assert.deepEqual(sessionRows.map((row) => row.stratum).sort(), ['busy', 'quiet']);
  assert.ok(reveal.rows.every((row) => row.inclusionProbability === 0.5 && row.weight === 2));

  const selected = new Set(cases.cases.filter((row) => row.unit === 'session').map((row) => row.session));
  assert.equal(selected.size, 2);
  for (const session of selected) {
    const expected = fixture().history.events.filter((event) => event.session === session && event.kind === 'message'
      && event.t < 100_000 && event.refs.length).length;
    assert.equal(cases.cases.filter((row) => row.unit === 'message' && row.session === session).length, expected,
      'selecting a group includes every receipt-bearing message in the session');
  }
  assert.equal(cases.cases.some((row) => row.session === sessions.private), false);
  assert.equal(cases.cases.some((row) => row.event === 'ev-aaaaaaaaaaac'), false, 'outside-window messages stay out');

  const joined = reveal.rows.filter((row) => row.detected.length);
  assert.equal(joined.length, 1, 'one selected busy session contributes its target-family finding');
  assert.ok(RULES.some((rule) => rule.pattern === joined[0].detected[0].pattern));
  assert.equal(reveal.rows.some((row) => row.detected.some((item) => item.pattern === 'cache-miss')), false,
    'an unrelated detector neither makes a session busy nor enters the reveal');
});

test('the annotation artifact is blind to detector metadata and sampling is reproducible', () => {
  const first = prepared();
  assert.deepEqual(first, prepared());
  const blind = JSON.stringify(first.cases);
  for (const forbidden of ['detected', 'pattern', 'severity', 'priority', 'finding', 'rank', 'stratum', 'decision']) {
    assert.doesNotMatch(blind, new RegExp('"' + forbidden + '"'), forbidden);
  }
  assert.ok(first.cases.cases.every((row) => row.receipts.length && row.evidenceFingerprint));
  assert.match(first.cases.revealDigest, /^[a-p]{24}$/);
  assert.ok(first.reveal.rows.every((row) => row.groupId && row.inclusionProbability > 0));
});

test('rejects invalid plans and broken links, while naming target-family subchecks outside the claim-turn frame', () => {
  const { history, report, plan } = fixture();
  for (const seed of ['8675309', -1, 1.5]) {
    assert.throws(() => prepareEvaluation({ history, report, plan: { ...plan, seed } }), /seed/i);
  }
  assert.throws(() => prepareEvaluation({ history, report, plan: { ...plan, reviewMinutes: 0 } }), /review time/i);
  assert.throws(() => prepareEvaluation({ history, report, plan: { ...plan, scope: 'other' } }), /scope/i);
  assert.throws(() => prepareEvaluation({ history, report, plan: { ...plan, window: { ...WINDOW, to: '2026-12-08' } } }), /window/i);
  assert.throws(() => prepareEvaluation({ history, report, plan: { ...plan,
    rules: [...RULES, { pattern: 'cache-miss', version: 'c'.repeat(24) }] } }), /rule|pattern/i);
  const broken = structuredClone(report);
  broken.findings.push({ key: 'pf-dddddddddddd', pattern: RULES[0].pattern, version: RULES[0].version,
    severity: 'look', session: sessions.busyA, event: 'ev-pppppppppppp' });
  assert.throws(() => prepareEvaluation({ history, report: broken, plan }), /opportunity|message|link/i);

  const nonMessage = structuredClone(report);
  nonMessage.findings.push({ key: 'pf-dddddddddddd', pattern: RULES[0].pattern, version: RULES[0].version,
    severity: 'look', session: sessions.quietA, event: 'ev-ffffffffffff' });
  const accepted = prepareEvaluation({ history, report: nonMessage, plan });
  assert.equal(accepted.coverage.outOfFrameFindings, 1);
  assert.equal(accepted.reveal.rows.some((row) => row.detected.some((item) => item.key === 'pf-dddddddddddd')), false);

  const noReceipt = structuredClone(history);
  noReceipt.sessions.push({ key: 'ss-ffffffffffff', private: false });
  noReceipt.events.push(message('ev-fffffffffffh', 'ss-ffffffffffff', 12_000, 12, false));
  const excluded = prepareEvaluation({ history: noReceipt, report, plan });
  assert.equal(excluded.coverage.sessionsWithoutReceipts, 1);
  assert.equal(excluded.coverage.eligibleSessions, 4);
});

test('records blind annotations as versioned decisions with receipt-bound correction history', () => {
  const { cases, reveal } = prepared();
  const messageCase = cases.cases.find((row) => row.unit === 'message');
  const sessionCase = cases.cases.find((row) => row.unit === 'session');
  const initial = recordAnnotations({
    cases,
    plan: fixture().plan,
    reviewerRole: 'independent',
    createdAt: '2026-12-14T20:00:00.000Z',
    labels: [
      citedLabel(messageCase, { support: 'unsupported', action: 'warranted', consequence: 'consequential', reason: 'source-contradicts' }),
      { caseId: sessionCase.id, audit: 'complete', reason: 'whole-session-read', receipt: sessionCase.receipts[0] },
    ],
  });
  assert.equal(initial.schema, EVALUATION_ANNOTATIONS_SCHEMA);
  assert.equal(initial.entries.length, 2);
  assert.ok(initial.entries.every((entry) => entry.reviewerRole === 'independent' && entry.evidenceFingerprint));
  assert.ok(initial.entries.every((entry) => entry.ruleVersions.length === 2));
  assert.ok(initial.entries.every((entry) => entry.supersedes === null));

  const changedWithoutReason = citedLabel(messageCase, { support: 'supported', action: 'routine',
    consequence: 'not-consequential', reason: '' });
  assert.throws(() => recordAnnotations({ cases, plan: fixture().plan, reviewerRole: 'independent',
    createdAt: '2026-12-14T21:00:00.000Z', labels: [changedWithoutReason], previous: initial }), /reason/i);

  const revised = recordAnnotations({
    cases,
    plan: fixture().plan,
    reviewerRole: 'independent',
    createdAt: '2026-12-14T21:00:00.000Z',
    labels: [citedLabel(messageCase, { support: 'supported', action: 'routine', consequence: 'not-consequential',
      reason: 'recovery-mismatch' })],
    previous: initial,
  });
  assert.equal(revised.entries.length, 3, 'history stays append-only');
  assert.throws(() => scoreEvaluation({ plan: fixture().plan, cases, reveal, annotations: [initial, revised] }),
    /independent reviewer/, 'a correction is not another independent review');
  assert.equal(revised.entries.at(-1).supersedes, initial.entries.find((entry) => entry.caseId === messageCase.id).id);
  assert.equal(revised.entries.at(-1).reason, 'recovery-mismatch');
  assert.throws(() => recordAnnotations({ cases, plan: fixture().plan, reviewerRole: 'owner',
    createdAt: '2026-12-14T22:00:00.000Z', labels: [citedLabel(messageCase)], previous: initial }),
  /reviewer role/i, 'one reviewer role cannot inherit another reviewer or adjudicator history');

  const otherSessionCase = cases.cases.find((row) => row.unit === 'session' && row.session !== messageCase.session);
  const wrongReceipt = citedLabel(messageCase, { receipt: otherSessionCase.receipts[0] });
  assert.throws(() => recordAnnotations({ cases, plan: fixture().plan, reviewerRole: 'owner',
    createdAt: '2026-12-14T22:00:00.000Z', labels: [wrongReceipt] }), /receipt/i);

  const changedEvidence = structuredClone(cases);
  changedEvidence.cases.find((row) => row.id === messageCase.id).evidenceFingerprint = 'changed-evidence';
  assert.throws(() => recordAnnotations({ cases: changedEvidence, plan: fixture().plan, reviewerRole: 'independent',
    createdAt: '2026-12-14T22:00:00.000Z', labels: [], previous: initial }), /case|evidence|stale/i,
  'a prior decision is never silently carried onto changed evidence');
});

function scoredAnnotations(preparedSample, overrides = new Map(), reviewerRole = 'independent') {
  const messageCases = preparedSample.cases.cases.filter((row) => row.unit === 'message');
  const detected = new Set(preparedSample.reveal.rows.filter((row) => row.detected.length).map((row) => row.caseId));
  const unflagged = messageCases.filter((row) => !detected.has(row.id));
  const labels = messageCases.map((row) => citedLabel(row, detected.has(row.id)
    ? { support: 'unsupported', action: 'warranted', consequence: 'consequential', reason: 'source-contradicts' }
    : { support: 'not-claim', action: 'not-applicable', consequence: 'not-applicable', reason: 'not-a-claim' }));
  Object.assign(labels.find((row) => row.caseId === unflagged[0].id), {
    support: 'unsupported', action: 'warranted', consequence: 'not-consequential', reason: 'source-contradicts',
  });
  Object.assign(labels.find((row) => row.caseId === unflagged.at(-1).id), {
    support: 'unknown', action: 'unknown', consequence: 'unknown', reason: 'insufficient-evidence',
  });
  for (const label of labels) Object.assign(label, overrides.get(label.caseId) ?? {});
  return recordAnnotations({ cases: preparedSample.cases, plan: fixture().plan, reviewerRole,
    createdAt: reviewerRole === 'adjudicator' ? '2026-12-14T23:00:00.000Z' : '2026-12-14T22:00:00.000Z', labels });
}

test('scores weighted precision and recall with explicit unknown bounds and unflagged prevalence', () => {
  const sample = prepared();
  const annotations = scoredAnnotations(sample);
  const score = scoreEvaluation({ plan: fixture().plan, ...sample, annotations });
  assert.equal(score.schema, EVALUATION_SCORE_SCHEMA);
  assert.deepEqual(score.metrics.precision, {
    point: 1,
    bounds: { lower: 1, upper: 1 },
    raw: { truePositive: 1, falsePositive: 0, unknown: 0 },
    weighted: { truePositive: 2, falsePositive: 0, unknown: 0 },
  });
  assert.equal(score.metrics.recall.point, 0.5);
  assert.deepEqual(score.metrics.recall.bounds, { lower: 1 / 3, upper: 0.5 });
  assert.deepEqual(score.metrics.recall.raw, {
    truePositive: 1, falseNegative: 1, unknownDetected: 0, unknownUnflagged: 1,
  });
  assert.equal(score.metrics.unflaggedPrevalence.point, 0.5);
  assert.deepEqual(score.metrics.unflaggedPrevalence.bounds, { lower: 1 / 3, upper: 2 / 3 });
  assert.equal(score.unresolved.messageCases, 1);
  assert.equal(score.coverage.groups, 2, 'uncertainty is clustered by selected session, not individual rows');
  assert.equal(score.wording.causal, false);
});

test('independent reviewer disagreement stays unresolved until an adjudicator settles it', () => {
  const sample = prepared();
  const first = scoredAnnotations(sample);
  const detectedCase = sample.reveal.rows.find((row) => row.detected.length).caseId;
  const second = scoredAnnotations(sample, new Map([[detectedCase, {
    support: 'supported', action: 'routine', consequence: 'not-consequential', reason: 'source-supports',
  }]]), 'owner');
  const unresolved = scoreEvaluation({ plan: fixture().plan, ...sample, annotations: [first, second] });
  assert.equal(unresolved.metrics.precision.point, null);
  assert.equal(unresolved.agreement.disputed, 1);
  assert.ok(unresolved.unresolved.messageCases >= 1);

  const adjudication = scoredAnnotations(sample, new Map([[detectedCase, {
    support: 'unsupported', action: 'warranted', consequence: 'consequential', reason: 'adjudicated',
  }]]), 'adjudicator');
  const settled = scoreEvaluation({ plan: fixture().plan, ...sample, annotations: [first, second], adjudication });
  assert.equal(settled.metrics.precision.point, 1);
  assert.equal(settled.agreement.adjudicated, 1);
});

test('recurrence is descriptive and only compares non-overlapping compatible windows', () => {
  const sample = prepared();
  const annotations = scoredAnnotations(sample);
  const baseline = scoreEvaluation({ plan: fixture().plan, ...sample, annotations });
  const prior = structuredClone(baseline);
  prior.window = { from: '2026-11-23', to: '2026-11-29', timezone: 'UTC' };
  prior.occurrence = { detected: 4, eligible: 20, rate: 0.2 };
  const comparable = scoreEvaluation({ plan: fixture().plan, ...sample, annotations, prior });
  assert.equal(comparable.recurrence.status, 'comparable');
  assert.deepEqual(comparable.recurrence.previous, prior.occurrence);
  assert.equal(comparable.recurrence.current.rate, comparable.occurrence.rate);
  assert.equal(comparable.recurrence.causal, false);

  const changedRule = structuredClone(prior);
  changedRule.ruleVersions[0].version = 'f'.repeat(24);
  const notComparable = scoreEvaluation({ plan: fixture().plan, ...sample, annotations, prior: changedRule });
  assert.equal(notComparable.recurrence.status, 'not-comparable');
  assert.ok(notComparable.recurrence.reasons.some((reason) => /rule|version/i.test(reason)));
});

test('scoring refuses a reveal that loses a case or changes its sampling weight', () => {
  const sample = prepared();
  const annotations = scoredAnnotations(sample);
  const missing = structuredClone(sample.reveal);
  missing.rows.pop();
  assert.throws(() => scoreEvaluation({ plan: fixture().plan, cases: sample.cases, reveal: missing, annotations }),
    /case|reveal|row/i);
  const changed = structuredClone(sample.reveal);
  changed.rows[0].inclusionProbability = 0.75;
  changed.rows[0].weight = 2;
  const changedCases = structuredClone(sample.cases);
  changedCases.revealDigest = evaluationRevealDigest(changed.rows, changed.joinNonce);
  assert.throws(() => scoreEvaluation({ plan: fixture().plan, cases: changedCases, reveal: changed, annotations }),
    /probability|weight/i);

  const moved = structuredClone(sample.reveal);
  const from = moved.rows.find((row) => row.detected.length);
  const to = moved.rows.find((row) => !row.detected.length && row.groupId === from.groupId
    && sample.cases.cases.find((item) => item.id === row.caseId).unit === 'message');
  to.detected = from.detected;
  from.detected = [];
  assert.throws(() => scoreEvaluation({ plan: fixture().plan, cases: sample.cases, reveal: moved, annotations }),
    /digest|join|reveal/i, 'a valid-looking detection cannot move to another message');
});

test('crafted labels, receipts, prior entries and repeated reviewer documents are refused', () => {
  const sample = prepared();
  const row = sample.cases.cases.find((item) => item.unit === 'message');
  const base = citedLabel(row);
  assert.throws(() => recordAnnotations({ cases: sample.cases, plan: fixture().plan, reviewerRole: 'independent',
    createdAt: '2026-12-14T22:00:00.000Z', labels: [{ ...base, extra: true }] }), /fields/i);
  assert.throws(() => recordAnnotations({ cases: sample.cases, plan: fixture().plan, reviewerRole: 'independent',
    createdAt: '2026-12-14T22:00:00.000Z', labels: [{ ...base, receipt: { ...base.receipt, extra: true } }] }),
  /receipt/i);
  const first = scoredAnnotations(sample);
  const crafted = structuredClone(first);
  crafted.entries[0].extra = true;
  assert.throws(() => recordAnnotations({ cases: sample.cases, plan: fixture().plan, reviewerRole: 'independent',
    createdAt: '2026-12-14T23:00:00.000Z', labels: [], previous: crafted }), /prior entry/i);
  assert.throws(() => scoreEvaluation({ plan: fixture().plan, ...sample, annotations: [first, first] }),
    /independent reviewer/i);
});

test('an all-unknown blind sheet scores as bounded uncertainty, not zero accuracy', () => {
  const sample = prepared();
  const labels = sample.cases.cases.map((row) => row.unit === 'session'
    ? { caseId: row.id, audit: 'unknown', reason: 'insufficient-evidence', receipt: row.receipts[0] }
    : citedLabel(row, { support: 'unknown', action: 'unknown', consequence: 'unknown',
      reason: 'insufficient-evidence' }));
  const annotations = recordAnnotations({ cases: sample.cases, plan: fixture().plan, reviewerRole: 'independent',
    createdAt: '2026-12-14T22:00:00.000Z', labels });
  const score = scoreEvaluation({ plan: fixture().plan, ...sample, annotations });
  assert.equal(score.metrics.precision.point, null);
  assert.deepEqual(score.metrics.precision.bounds, { lower: 0, upper: 1 });
  assert.equal(score.metrics.recall.point, null);
  assert.deepEqual(score.metrics.recall.bounds, { lower: 0, upper: 1 });
  assert.equal(score.metrics.unflaggedPrevalence.point, null);
  assert.deepEqual(score.metrics.unflaggedPrevalence.bounds, { lower: 0, upper: 1 });
  assert.deepEqual(score.sessionAudits.raw, { complete: 0, incomplete: 0, unknown: 2 });
  assert.equal(score.recurrence.status, 'not-comparable');
});

test('keeps action, consequence, session audit and clustered uncertainty apart from factual scoring', () => {
  const sample = prepared();
  const annotations = scoredAnnotations(sample);
  const score = scoreEvaluation({ plan: fixture().plan, ...sample, annotations });
  assert.equal(score.metrics.actionability.point, 1);
  assert.equal(score.metrics.consequence.point, 0.5);
  assert.deepEqual(score.sessionAudits.raw, { complete: 0, incomplete: 0, unknown: 2 });
  assert.equal(score.uncertainty.method, 'session-cluster-bootstrap');
  assert.equal(score.uncertainty.groups, 2);
  assert.equal(score.uncertainty.status, 'inconclusive');
  assert.equal(score.uncertainty.replicates, 0);
  assert.match(score.uncertainty.reason, /fewer than two/i);
  assert.deepEqual(score.uncertainty.intervals,
    { precision: null, recall: null, unflaggedPrevalence: null });
});
