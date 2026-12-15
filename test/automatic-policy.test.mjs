import assert from 'node:assert/strict';
import test from 'node:test';

import { blankAdvice, deriveAutomatic, verifiedAutomatic } from '../lib/review/automatic.mjs';

const START = Date.parse('2026-12-07T00:00:00.000Z');
const VERSION = 'a'.repeat(24);
const HEX_64 = /^[0-9a-f]{64}$/;

const at = (minute) => new Date(START + minute * 60_000).toISOString();
const letters = (number, width) => {
  let value = number;
  let out = '';
  do {
    out = String.fromCharCode(97 + (value % 16)) + out;
    value = Math.floor(value / 16);
  } while (value > 0);
  return out.padStart(width, 'a');
};
const findingKey = (number) => `pf-${letters(number, 12)}`;
const eventId = (number, session = 'cc-abcdefgh') => `${session}.${number}.0`;
const logReceipt = (number, sourceId = 'cc-abcdefgh') => ({
  kind: 'log-record',
  sourceId,
  offset: number * 100,
  length: 40,
  digest: letters(number, 16),
});

const SIGNALS = Object.freeze({
  'cache-miss': {
    evidence: 'derived',
    rule: 'usage.call; the cause is inferred from the pause',
  },
  overthinking: {
    evidence: 'derived',
    rule: 'usage.call, problems.output-per-call',
  },
  'oversized-tool-output': {
    evidence: 'inferred',
    rule: 'cost.step',
  },
});

function finding(number, pattern, overrides = {}) {
  const signal = SIGNALS[pattern] ?? {};
  const session = overrides.session ?? 'cc-abcdefgh';
  const event = overrides.event ?? eventId(number, session);
  return {
    key: findingKey(number),
    pattern,
    rule: signal.rule ?? 'problems.risky-command',
    version: VERSION,
    severity: 'look',
    evidence: signal.evidence ?? 'recorded',
    session,
    event,
    at: at(number),
    note: `Synthetic finding ${number}`,
    change: 'baseline',
    decision: 'unjudged',
    judgedAt: null,
    ...overrides,
  };
}

function traceFor(findings) {
  return [...new Map(findings.map((item) => [item.event, {
    event: item.event,
    session: item.session,
    at: item.at,
    kind: 'action',
    result: null,
    passed: null,
    failed: null,
    suitesFailed: null,
    reason: null,
    scope: null,
    receipt: logReceipt(Number(item.event.split('.').at(-2)) || 1, item.session),
  }])).values()];
}

function ruleFor(pattern) {
  return { pattern, status: 'found', version: VERSION, fixVersion: null, rechecks: [] };
}

function reportFor(findings, extra = {}) {
  const patterns = [...new Set(findings.map((item) => item.pattern))];
  return {
    schema: 'honestweek.review/1',
    scope: 'a'.repeat(24),
    demo: false,
    createdAt: at(1_000),
    window: { from: '2026-12-07', to: '2026-12-13', timezone: 'America/Los_Angeles' },
    limited: false,
    skipped: 0,
    projects: [{ label: 'Project one', sessions: ['cc-abcdefgh'] }],
    trace: traceFor(findings),
    followUp: [],
    findings,
    rules: patterns.map(ruleFor),
    misses: [],
    outstanding: [],
    verification: { counts: {}, rows: [] },
    ...extra,
  };
}

function rowFor(output, key) {
  return output.rows.find((row) => row.key === key);
}

test('automatic policy is deterministic, immutable and emits only canonical public states', () => {
  const input = reportFor([
    finding(1, 'cache-miss'),
    finding(2, 'destructive-command'),
    finding(3, 'overthinking', { decision: 'useful', judgedAt: at(900) }),
  ]);
  const before = structuredClone(input);
  const first = deriveAutomatic(input);
  const second = deriveAutomatic(input);

  assert.deepEqual(first, second);
  assert.deepEqual(input, before, 'derivation must not annotate or reorder the private report');
  assert.equal(first.schema, 'honestweek.automatic/1');
  assert.equal(first.policy, 'signals/1');
  assert.match(first.snapshot, HEX_64);
  assert.equal(first.rows.length, input.findings.length);
  assert.equal(first.checks.length, input.followUp.length);
  for (const row of first.rows) {
    assert.deepEqual(Object.keys(row).sort(), [
      'audit', 'disposition', 'event', 'fingerprint', 'key', 'manual', 'reason', 'session', 'source', 'version',
    ]);
    assert.ok(['informational', 'needs-review', 'confirmed', 'expected', 'wrong'].includes(row.disposition));
    assert.ok(['rule', 'human'].includes(row.source));
    assert.equal(typeof row.manual, 'boolean');
    assert.equal(typeof row.audit, 'boolean');
    assert.match(row.fingerprint, HEX_64);
    assert.ok(row.reason);
  }
});

test('only the three exact performance measurements are informational', () => {
  const cases = [
    finding(10, 'cache-miss'),
    finding(11, 'overthinking'),
    finding(12, 'oversized-tool-output'),
    finding(13, 'cache-miss', { rule: 'usage.call' }),
    finding(14, 'overthinking', { evidence: 'inferred' }),
    finding(15, 'oversized-tool-output', { evidence: 'derived' }),
    finding(16, 'busy-polling', { evidence: 'inferred' }),
    finding(17, 'destructive-command', { severity: 'note' }),
  ];
  const output = deriveAutomatic(reportFor(cases));

  for (const item of cases.slice(0, 3)) {
    const row = rowFor(output, item.key);
    assert.equal(row.disposition, 'informational', item.pattern);
    assert.equal(row.source, 'rule');
    assert.equal(row.reason, 'deterministic-performance-signal');
  }
  for (const item of cases.slice(3)) {
    const row = rowFor(output, item.key);
    assert.equal(row.disposition, 'needs-review', `${item.pattern} must fail closed`);
    assert.equal(row.manual, true);
  }
});

test('human decisions map exactly and take precedence over automatic signals', () => {
  const decisions = [
    ['useful', 'confirmed', 'human-useful'],
    ['routine', 'expected', 'human-routine'],
    ['wrong', 'wrong', 'human-wrong'],
    ['unsure', 'needs-review', 'human-unsure'],
  ];
  const findings = decisions.map(([decision], index) => finding(30 + index, 'cache-miss', {
    decision,
    judgedAt: at(900 + index),
  }));
  const output = deriveAutomatic(reportFor(findings));

  decisions.forEach(([, disposition, reason], index) => {
    const row = rowFor(output, findings[index].key);
    assert.equal(row.disposition, disposition);
    assert.equal(row.reason, reason);
    assert.equal(row.source, 'human');
    assert.equal(row.manual, disposition === 'needs-review');
    assert.equal(row.audit, false);
  });
});

test('a receipt-bound human decision wins before duplicate, concern, change and rule routing', () => {
  const decided = finding(40, 'cache-miss', {
    decision: 'useful',
    judgedAt: at(900),
    change: 'changed',
  });
  const sibling = finding(41, 'destructive-command', { event: decided.event, at: decided.at });
  const report = reportFor([decided, sibling], {
    followUp: [{
      kind: 'scope', session: decided.session, event: decided.event, at: decided.at,
      state: 'uncertain', evidenceEvent: null, laterEvent: null,
    }],
  });
  report.rules.find((rule) => rule.pattern === decided.pattern).status = 'unchecked';

  const output = deriveAutomatic(report);
  assert.deepEqual(
    [rowFor(output, decided.key).disposition, rowFor(output, decided.key).source, rowFor(output, decided.key).manual],
    ['confirmed', 'human', false],
  );
  assert.equal(rowFor(output, sibling.key).disposition, 'needs-review');
});

test('session and event identities use the page ID contract, not an open-ended token shape', () => {
  const invalid = finding(45, 'cache-miss', {
    session: 'cc-qrst',
    event: 'cc-qrst.45.0',
  });
  const output = deriveAutomatic(reportFor([invalid], {
    projects: [{ label: 'Project one', sessions: [invalid.session] }],
  }));
  assert.equal(rowFor(output, invalid.key).disposition, 'needs-review');
  assert.equal(rowFor(output, invalid.key).reason, 'invalid-finding');
});

test('a legacy preview may describe a finding without an augmented trace but cannot create fresh evidence', () => {
  const item = finding(47, 'cache-miss');
  const legacy = reportFor([item], { legacyPreview: true });
  delete legacy.trace[0].session;
  delete legacy.trace[0].receipt;
  assert.equal(deriveAutomatic(legacy).rows[0].disposition, 'informational');

  const fresh = structuredClone(legacy);
  delete fresh.legacyPreview;
  assert.equal(deriveAutomatic(fresh).rows[0].disposition, 'needs-review');
  assert.equal(deriveAutomatic(fresh).rows[0].reason, 'missing-replay-evidence');
});

test('missing lineage, conflicts and changed evidence always need review', () => {
  const missingTrace = finding(50, 'cache-miss');
  const duplicateProject = finding(51, 'cache-miss', { session: 'cc-duplicates', event: eventId(51, 'cc-duplicates') });
  const sharedA = finding(52, 'cache-miss');
  const sharedB = finding(53, 'overthinking', { event: sharedA.event, at: sharedA.at });
  const followUp = finding(54, 'cache-miss');
  const changed = finding(55, 'cache-miss', { change: 'changed' });
  const reportedMiss = finding(56, 'cache-miss');
  const malformed = finding(57, 'cache-miss', { key: 'not-a-finding-key' });
  const findings = [missingTrace, duplicateProject, sharedA, sharedB, followUp, changed, reportedMiss, malformed];
  const report = reportFor(findings, {
    projects: [
      { label: 'Project one', sessions: ['cc-abcdefgh', 'cc-duplicates'] },
      { label: 'Project two', sessions: ['cc-duplicates'] },
    ],
    trace: traceFor(findings).filter((row) => row.event !== missingTrace.event),
    followUp: [{
      kind: 'scope', session: followUp.session, event: followUp.event, at: followUp.at,
      state: 'uncertain', evidenceEvent: null, laterEvent: null,
    }],
    misses: [{ pattern: reportedMiss.pattern, session: reportedMiss.session, event: reportedMiss.event, at: reportedMiss.at }],
  });
  const output = deriveAutomatic(report);

  for (const item of findings) {
    const row = rowFor(output, item.key);
    assert.ok(row, `malformed rows remain visible under their original key: ${item.key}`);
    assert.equal(row.disposition, 'needs-review', item.key);
    assert.equal(row.manual, true);
    assert.equal(row.source, 'rule');
  }
});

test('a limited or structurally incomplete window fails closed', () => {
  const item = finding(70, 'cache-miss');
  for (const mutate of [
    (report) => { report.limited = true; },
    (report) => { delete report.window.from; },
    (report) => { report.skipped = 1; },
    (report) => { report.rules[0].status = 'unchecked'; },
    (report) => { report.rules[0].version = 'b'.repeat(24); },
  ]) {
    const report = reportFor([item]);
    mutate(report);
    const row = deriveAutomatic(report).rows[0];
    assert.equal(row.disposition, 'needs-review');
    assert.equal(row.manual, true);
  }
});

test('ten percent of each pattern and severity group is retained for manual audit', () => {
  const cache = Array.from({ length: 11 }, (_, index) => finding(100 + index, 'cache-miss'));
  const output = deriveAutomatic(reportFor(cache));
  const rows = cache.map((item) => rowFor(output, item.key));

  assert.equal(rows.filter((row) => row.disposition === 'informational').length, 11);
  assert.equal(rows.filter((row) => row.audit).length, 2, 'ceil(10% of 11)');
  assert.ok(rows.filter((row) => row.audit).every((row) => row.manual));
  assert.ok(rows.filter((row) => !row.audit).every((row) => !row.manual));
  assert.deepEqual(
    deriveAutomatic(reportFor([...cache].reverse())).rows.filter((row) => row.audit).map((row) => row.key).sort(),
    rows.filter((row) => row.audit).map((row) => row.key).sort(),
    'audit membership must not depend on input ordering',
  );
});

function testRow(id, minute, state, result) {
  return {
    kind: 'test-result',
    state,
    sessionId: 'cc-abcdefgh',
    stepId: id,
    at: at(minute),
    result,
    reason: result === 'failed' ? 'failed-result' : 'passed-current',
    scope: { components: 'unknown' },
    receipt: logReceipt(minute),
  };
}

function checkReport(followUp, rows, trace) {
  return reportFor([], {
    followUp,
    verification: { counts: {}, rows },
    trace,
  });
}

test('check-only recovery requires an exact current pass after the completed failure', () => {
  const failed = testRow('cc-abcdefgh.200.0', 200, 'failed', 'failed');
  const passed = testRow('cc-abcdefgh.201.0', 201, 'current', 'passed');
  const followUp = [{
    kind: 'failed-recovery',
    session: failed.sessionId,
    event: failed.stepId,
    at: failed.at,
    state: 'recovered',
    reason: 'later-pass-check-only',
    coverage: 'check-only',
    scope: { check: 'match', workspace: 'match', revision: 'unknown', environment: 'unknown', components: 'unknown' },
    attempts: [
      { event: failed.stepId, relation: 'source', state: 'failed', result: 'failed', receipt: failed.receipt },
      { event: passed.stepId, relation: 'match', state: 'current', result: 'passed', receipt: passed.receipt },
    ],
    evidenceEvent: failed.stepId,
    laterEvent: passed.stepId,
  }];
  const trace = [
    { event: failed.stepId, session: failed.sessionId, at: failed.at, endAt: failed.at, kind: 'action', result: 'failed', reason: 'failed-result', scope: failed.scope, receipt: failed.receipt },
    { event: passed.stepId, session: passed.sessionId, at: passed.at, endAt: passed.at, kind: 'action', result: 'passed', reason: 'passed-current', scope: passed.scope, receipt: passed.receipt },
  ];
  const report = checkReport(followUp, [failed, passed], trace);
  const output = deriveAutomatic(report);

  assert.deepEqual(output.checks, [{ index: 0, disposition: 'recovered', reason: 'later-pass-check-only' }]);

  for (const relation of ['overlap', 'conflict', 'match']) {
    const extra = structuredClone(report);
    extra.followUp[0].attempts.splice(1, 0, {
      event: eventId(202), relation, state: 'unread', result: 'unread', receipt: logReceipt(202),
    });
    assert.equal(deriveAutomatic(extra).checks[0].disposition, 'needs-review',
      'a chain with a conflicting or unverified middle attempt requires inspection');
  }

  const noEnd = structuredClone(report);
  delete noEnd.trace[0].endAt;
  assert.equal(deriveAutomatic(noEnd).checks[0].disposition, 'needs-review');
  const explicitUnknown = structuredClone(report);
  explicitUnknown.trace[0].endAt = null;
  assert.equal(deriveAutomatic(explicitUnknown).checks[0].disposition, 'needs-review',
    'an explicit unknown completion time cannot prove the retry started later');

  const bounded = structuredClone(report);
  bounded.trace[0].endAt = at(200.5);
  bounded.trace[1].endAt = at(201.5);
  assert.equal(deriveAutomatic(bounded).checks[0].disposition, 'recovered');

  const overlaps = structuredClone(report);
  overlaps.trace[0].endAt = at(202);
  overlaps.trace[1].endAt = at(201.5);
  assert.equal(deriveAutomatic(overlaps).checks[0].disposition, 'needs-review');

  const legacy = structuredClone(report);
  legacy.legacyPreview = true;
  legacy.trace.forEach((row) => { delete row.session; delete row.receipt; });
  assert.equal(deriveAutomatic(legacy).checks[0].disposition, 'needs-review',
    'legacy descriptive traces never bind a check outcome');
});

test('a latest exact failed retry is a confirmed fact, not a recovery', () => {
  const first = testRow('cc-abcdefgh.220.0', 220, 'failed', 'failed');
  const latest = testRow('cc-abcdefgh.221.0', 221, 'failed', 'failed');
  const followUp = [{
    kind: 'failed-recovery', session: first.sessionId, event: first.stepId, at: first.at,
    state: 'open', reason: 'latest-matching-failed', coverage: 'check-only',
    scope: { check: 'match', workspace: 'match', revision: 'unknown', environment: 'unknown', components: 'unknown' },
    attempts: [
      { event: first.stepId, relation: 'source', state: 'failed', result: 'failed', receipt: first.receipt },
      { event: latest.stepId, relation: 'match', state: 'failed', result: 'failed', receipt: latest.receipt },
    ],
    evidenceEvent: first.stepId, laterEvent: latest.stepId,
  }];
  const trace = [first, latest].map((row) => ({
    event: row.stepId, session: row.sessionId, at: row.at, endAt: row.at, kind: 'action', result: 'failed', reason: 'failed-result', scope: row.scope, receipt: row.receipt,
  }));

  assert.deepEqual(deriveAutomatic(checkReport(followUp, [first, latest], trace)).checks,
    [{ index: 0, disposition: 'confirmed', reason: 'latest-matching-failed' }]);
});

test('partial, changed, overlapping, unreadable and unreceipted checks all stay open', () => {
  const baseFailed = testRow('cc-abcdefgh.240.0', 240, 'failed', 'failed');
  const basePassed = testRow('cc-abcdefgh.241.0', 241, 'current', 'passed');
  const variants = [
    { reason: 'later-pass-partial', scope: { check: 'match', workspace: 'match', revision: 'unknown', environment: 'unknown', components: 'partial' } },
    { reason: 'later-pass-revision-changed', scope: { check: 'match', workspace: 'match', revision: 'conflict', environment: 'unknown', components: 'unknown' } },
    { reason: 'latest-matching-overlap', state: 'open' },
    { reason: 'latest-matching-unread', state: 'open' },
    { reason: 'later-pass-check-only', removeReceipt: true },
    { reason: 'later-pass-check-only', scope: { check: 'match', workspace: 'match', revision: 'unknown', components: 'unknown' } },
    { reason: 'later-pass-check-only', scope: { check: 'unknown', workspace: 'match', revision: 'unknown', environment: 'unknown', components: 'unknown' } },
    { reason: 'later-pass-check-only', scope: { check: 'match', workspace: 'match', revision: 'invented', environment: 'unknown', components: 'unknown' } },
  ];
  const followUp = [];
  const rows = [];
  const trace = [];
  variants.forEach((variant, index) => {
    const failed = structuredClone(baseFailed);
    const passed = structuredClone(basePassed);
    failed.stepId = `cc-abcdefgh.${240 + index * 2}.0`;
    failed.at = at(240 + index * 2);
    passed.stepId = `cc-abcdefgh.${241 + index * 2}.0`;
    passed.at = at(241 + index * 2);
    if (variant.removeReceipt) delete passed.receipt;
    rows.push(failed, passed);
    trace.push(
      { event: failed.stepId, session: failed.sessionId, at: failed.at, endAt: failed.at, kind: 'action', result: 'failed', reason: 'failed-result', scope: failed.scope, receipt: failed.receipt },
      { event: passed.stepId, session: passed.sessionId, at: passed.at, endAt: passed.at, kind: 'action', result: 'passed', reason: 'passed-current', scope: passed.scope, ...(passed.receipt ? { receipt: passed.receipt } : {}) },
    );
    followUp.push({
      kind: 'failed-recovery', session: failed.sessionId, event: failed.stepId, at: failed.at,
      state: variant.state ?? 'recovered', reason: variant.reason, coverage: 'check-only',
      scope: variant.scope ?? { check: 'match', workspace: 'match', revision: 'unknown', environment: 'unknown', components: 'unknown' },
      attempts: [
        { event: failed.stepId, relation: 'source', state: 'failed', result: 'failed', receipt: failed.receipt },
        { event: passed.stepId, relation: 'match', state: passed.state, result: passed.result, ...(passed.receipt ? { receipt: passed.receipt } : {}) },
      ],
      evidenceEvent: failed.stepId, laterEvent: passed.stepId,
    });
  });

  const checks = deriveAutomatic(checkReport(followUp, rows, trace)).checks;
  assert.equal(checks.length, variants.length);
  assert.ok(checks.every((item, index) => item.index === index && item.disposition === 'needs-review'));
});

test('automatic reduction never removes an independently marked actionable item', () => {
  const safe = Array.from({ length: 11 }, (_, index) => finding(300 + index, 'cache-miss'));
  const actionable = [
    finding(320, 'destructive-command'),
    finding(321, 'busy-polling', { evidence: 'inferred' }),
    finding(322, 'overthinking', { decision: 'unsure', judgedAt: at(900) }),
  ];
  const output = deriveAutomatic(reportFor([...safe, ...actionable]));
  const actionableKeys = new Set(actionable.map((item) => item.key));

  assert.ok(output.rows.length < safe.length + actionable.length + 1, 'the result is a disposition map, not a duplicated queue');
  assert.deepEqual(
    output.rows.filter((row) => actionableKeys.has(row.key)).map((row) => [row.key, row.disposition, row.manual]),
    actionable.map((item) => [item.key, 'needs-review', true]),
  );
  assert.ok(output.rows.some((row) => row.disposition === 'informational' && !row.manual),
    'the narrow policy still yields a real manual-review reduction');
});

test('source receipts invalidate real decisions while synthetic demo rebuilds vary only in generated locations', () => {
  const a = reportFor([finding(120, 'cache-miss')]);
  const b = structuredClone(a);
  b.trace[0].receipt.digest = 'c'.repeat(16);
  assert.notEqual(deriveAutomatic(a).snapshot, deriveAutomatic(b).snapshot);
  a.demo = b.demo = true;
  assert.equal(deriveAutomatic(a).snapshot, deriveAutomatic(b).snapshot);
  b.trace[0].kind = 'message';
  assert.notEqual(deriveAutomatic(a).snapshot, deriveAutomatic(b).snapshot);
});

test('audit and escalation cannot be overridden by an expected suggestion, or an altered queue', () => {
  const r = reportFor(Array.from({ length: 12 }, (_, i) => finding(i + 30, 'cache-miss')));
  r.findings.push(finding(53, 'destructive-command', { severity: 'note' }));
  r.trace = traceFor(r.findings);
  const base = deriveAutomatic(r);
  const advice = blankAdvice(base);
  for (const row of advice.rows) row.recommendation = 'expected';
  const proposed = deriveAutomatic(r, { advice });
  assert.deepEqual(proposed.rows.map(row => row.manual), base.rows.map(row => row.manual));
  assert.ok(proposed.rows.at(-1).manual);
  assert.ok(proposed.rows.some(row => row.audit && row.manual));
  const atRisk = proposed.rows.findIndex(row => !row.manual);
  advice.rows[atRisk].recommendation = 'abstain';
  const escalated = deriveAutomatic(r, { advice });
  assert.ok(escalated.rows[atRisk].manual);
  assert.deepEqual(verifiedAutomatic({ ...r, automatic: escalated }), escalated);
  escalated.rows[atRisk].manual = false;
  assert.throws(() => verifiedAutomatic({ ...r, automatic: escalated }));
  advice.rows[atRisk].event = 'cc-aaaaaaaa.991.0';
  assert.throws(() => deriveAutomatic(r, { advice }));
  r.findings[atRisk].decision = 'useful';
  r.findings[atRisk].judgedAt = at(950);
  assert.ok(deriveAutomatic(r).rows.every(row => row.manual || row.source === 'human'));
});

test('settling every spot check on the same population does not request replacement audits', () => {
  const report = reportFor(Array.from({ length: 25 }, (_, i) => finding(i + 80, 'overthinking')));
  const before = deriveAutomatic(report);
  assert.equal(before.rows.filter(r => r.audit).length, 3);
  for (const [i, row] of before.rows.entries()) {
    if (row.audit) Object.assign(report.findings[i], { decision: 'routine', judgedAt: at(901) });
  }
  const after = deriveAutomatic(report);
  assert.equal(after.rows.filter(row => row.audit || row.manual).length, 0);
  assert.equal(after.rows.filter(row => row.source === 'human').length, 3);
});

test('a useful human decision survives a gap only when the same evidence returns', async () => {
  const { compareReview } = await import('../lib/review/progress.mjs');
  const { reviewHistory, carryOutstanding } = await import('../lib/review/automatic.mjs');
  const original = finding(301, 'cache-miss', { decision: 'useful', judgedAt: at(910) });
  const first = reportFor([original]);
  first.automatic = deriveAutomatic(first);
  const absent = reportFor([], { rules: [ruleFor(original.pattern)], createdAt: at(1100) });
  const past = reviewHistory(first);
  compareReview(absent, first, '', new Map());
  carryOutstanding(absent, past);
  absent.automatic = deriveAutomatic(absent);
  const prior = reviewHistory(absent);
  assert.equal(prior.get(original.key), first.automatic.rows[0].fingerprint);
  for (const modified of [false, true]) {
    const current = reportFor([finding(301, 'cache-miss')], { createdAt: at(1200) });
    if (modified) current.trace[0].receipt.digest = 'f'.repeat(16);
    const hash = deriveAutomatic(current).rows[0].fingerprint;
    compareReview(current, absent, '', new Map(), new Set(prior.get(original.key) === hash ? [] : [original.key]));
    assert.equal(current.findings[0].decision, modified ? 'unjudged' : 'useful');
    assert.equal(current.findings[0].judgedAt, modified ? null : original.judgedAt);
  }
  absent.outstanding[0].decision = 'routine';
  assert.throws(() => reviewHistory(absent));
});

test('changing a recorded result invalidates an unchanged invocation even when the counts and times match', async () => {
  const { automaticTraceEvidence } = await import('../lib/review/report.mjs');
  const sample = reportFor([finding(54, 'oversized-tool-output')]);
  const reference = digest => ({ src: 'cc-abcdefgh', off: 900, len: 40, digest });
  const original = reference('a'.repeat(16));
  const result = reference('b'.repeat(16));
  const event = { session: 'cc-abcdefgh', refs: [original, result], end: { t: START + 55 * 60_000, ref: result } };
  const route = () => {
    Object.assign(sample.trace[0], automaticTraceEvidence(event));
    return deriveAutomatic(sample).rows[0].fingerprint;
  };
  const before = route();
  assert.equal(sample.trace[0].receipt.digest, original.digest);
  event.end.ref = reference('c'.repeat(16));
  assert.notEqual(route(), before, 'a separate result receipt must count');
  event.end.ref = result;
  event.refs[1] = reference('d'.repeat(16));
  assert.notEqual(route(), before, 'all contributing records must count');
  assert.equal(sample.trace[0].receipt.digest, original.digest);
});
