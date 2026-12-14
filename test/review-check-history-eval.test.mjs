// Evaluation gate for docs/review-decisions.md, "Check history". These tests intentionally
// describe the required evidence contract before production code implements it. Commands are
// inert transcript strings. Nothing in this file executes one.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { parseTestSummary } from '../lib/replay/classify.mjs';
import { reviewCoverage } from '../lib/review/coverage.mjs';
import { followUp } from '../lib/review/followup.mjs';

const START = Date.parse('2026-12-01T00:00:00.000Z');
const at = (minute) => new Date(START + minute * 60_000).toISOString();
const ref = (id, minute) => ({ src: 'source', off: minute * 100, len: 10, digest: `digest-${id}` });

function action(id, minute, {
  agent = 'session:main', branch = 'feature/change', command = 'node --test',
  edit = false, endMinute = minute, folder = '/work/change',
  result = 'ok', tests = null,
} = {}) {
  const event = {
    id,
    kind: 'action',
    session: 'session',
    agent,
    source: 'source',
    t: START + minute * 60_000,
    at: at(minute),
    refs: [ref(id, minute)],
    facts: { category: edit ? 'edit' : 'shell', result, ...(tests ? { testRunner: 'node-test' } : {}) },
    derived: tests ? { tests } : {},
    end: { t: START + endMinute * 60_000 + 1 },
    _command: command,
    _workdir: folder,
    _lineBranch: branch,
  };
  return event;
}

function message(id, minute, text = 'Tests pass.') {
  return {
    id,
    kind: 'message',
    session: 'session',
    agent: 'session:main',
    source: 'source',
    t: START + minute * 60_000,
    at: at(minute),
    refs: [ref(id, minute)],
    facts: {},
    derived: {},
    _raw: { text },
    _workdir: '/work/change',
    _lineBranch: 'feature/change',
  };
}

function history(events) {
  return {
    window: { startT: START, endT: START + 24 * 60 * 60_000 },
    sessions: [{ key: 'session', private: false }],
    agents: [{ key: 'session:main', session: 'session' }],
    events,
    _raw: { cwdOfSource: new Map([['source', '/work/change']]) },
    _refIndex: () => ({ prRefs: [] }),
    _sessionRepo: () => 'project',
  };
}

const rowFor = (verification, stepId) => verification.rows.find((row) => row.kind === 'test-result' && row.stepId === stepId);
const failedCase = (report, event) => report.find((item) => item.kind === 'failed-recovery' && item.event === event);

test('coverage scopes edits to the same work and gives overlap a typed reason', () => {
  const pass = action('pass', 1, { endMinute: 4, tests: { pass: 4, fail: 0, suitesFailed: 0 } });
  const unrelated = action('unrelated', 5, {
    agent: 'session:worker', branch: 'feature/other', edit: true, folder: '/work/other', command: 'apply patch',
  });
  const unrelatedCoverage = reviewCoverage(history([pass, unrelated]));
  assert.deepEqual(
    [rowFor(unrelatedCoverage, 'pass')?.state, rowFor(unrelatedCoverage, 'pass')?.reason],
    ['current', 'passed-current'],
    'an edit in another agent, branch and checkout must not stale this check',
  );

  const overlap = action('overlap', 2, { edit: true, endMinute: 3, command: 'apply patch' });
  const overlapCoverage = reviewCoverage(history([pass, overlap]));
  assert.deepEqual(
    [rowFor(overlapCoverage, 'pass')?.state, rowFor(overlapCoverage, 'pass')?.reason],
    ['stale', 'overlapping-edit'],
    'a readable pass remains visible, but overlap prevents a current-coverage claim',
  );
  assert.ok(rowFor(overlapCoverage, 'pass')?.receipt, 'the typed limitation keeps the source receipt');

  const otherAgentSameCheckout = action('other-agent-edit', 5, {
    agent: 'session:worker', edit: true, command: 'apply patch',
  });
  const sharedCoverage = reviewCoverage(history([pass, otherAgentSameCheckout]));
  assert.deepEqual(
    [rowFor(sharedCoverage, 'pass')?.state, rowFor(sharedCoverage, 'pass')?.reason],
    ['stale', 'later-edit'],
    'another agent changes the contents of the same recorded checkout',
  );
});

test('a retry chain retains every attempt in completion order and explains the final failure', () => {
  const failure = action('failure', 1, { endMinute: 6, result: 'error', tests: { pass: 1, fail: 1, suitesFailed: 0 } });
  const overlappingPass = action('overlapping-pass', 2, { endMinute: 3, tests: { pass: 2, fail: 0, suitesFailed: 0 } });
  const laterPass = action('later-pass', 7, { endMinute: 8, tests: { pass: 3, fail: 0, suitesFailed: 0 } });
  const laterFailure = action('later-failure', 9, { endMinute: 10, result: 'error', tests: { pass: 2, fail: 1, suitesFailed: 0 } });
  const verification = reviewCoverage(history([failure, overlappingPass, laterPass, laterFailure]));
  const item = failedCase(followUp(history([failure, overlappingPass, laterPass, laterFailure]), verification, []), 'failure');

  assert.equal(item?.state, 'open');
  assert.equal(item?.reason, 'latest-matching-failed');
  assert.equal(item?.coverage, 'check-only');
  assert.deepEqual(item?.attempts?.map(({ event, relation }) => [event, relation]), [
    ['overlapping-pass', 'overlap'],
    ['failure', 'source'],
    ['later-pass', 'match'],
    ['later-failure', 'match'],
  ]);
});

test('an overlapping readable pass stays open with an overlap reason', () => {
  const failure = action('failure', 1, { endMinute: 6, result: 'error', tests: { pass: 0, fail: 1, suitesFailed: 0 } });
  const pass = action('overlapping-pass', 2, { endMinute: 7, tests: { pass: 2, fail: 0, suitesFailed: 0 } });
  const h = history([failure, pass]);
  const item = failedCase(followUp(h, reviewCoverage(h), []), 'failure');

  assert.deepEqual([item?.state, item?.reason, item?.laterEvent], ['open', 'latest-matching-overlap', 'overlapping-pass']);
  assert.match(item?.note ?? '', /overlapped.*readable/i);
  assert.doesNotMatch(item?.note ?? '', /unreadable/i);
});

test('a changed filter is a visible check-selection conflict, not an absent retry', () => {
  const failure = action('failure', 1, { result: 'error', tests: { pass: 0, fail: 1, suitesFailed: 0 } });
  const narrower = action('narrower', 2, {
    command: 'node --test --test-name-pattern smoke',
    tests: { pass: 1, fail: 0, suitesFailed: 0 },
  });
  const verification = reviewCoverage(history([failure, narrower]));
  const item = failedCase(followUp(history([failure, narrower]), verification, []), 'failure');

  assert.equal(item?.state, 'open');
  assert.equal(item?.laterEvent, null, 'a different filter is not the latest matching retry');
  assert.equal(item?.reason, 'check-selection-conflict');
  assert.deepEqual(item?.scope, {
    check: 'conflict', workspace: 'match', revision: 'unknown', environment: 'unknown', components: 'unknown',
  });
  assert.deepEqual(item?.attempts?.map(({ event }) => event), ['failure', 'narrower']);
});

test('a passing run with skipped components settles only its recorded check', () => {
  const failure = action('failure', 1, { result: 'error', tests: { pass: 0, fail: 1, suitesFailed: 0 } });
  const partialPass = action('partial-pass', 2, {
    tests: parseTestSummary('# tests 10\n# pass 8\n# fail 0\n# skipped 2\n# todo 0\n'),
  });
  const h = history([failure, partialPass]);
  const verification = reviewCoverage(h);
  const passRow = rowFor(verification, 'partial-pass');
  const item = failedCase(followUp(h, verification, []), 'failure');

  assert.deepEqual([passRow?.state, passRow?.reason, passRow?.scope?.components], ['current', 'passed-partial', 'partial']);
  assert.deepEqual([item?.state, item?.coverage, item?.reason], ['recovered', 'check-only', 'later-pass-partial']);
  assert.equal(item?.scope?.components, 'partial');
});

test('Jest and Vitest omissions cannot establish full recovery or back a success claim', () => {
  const summaries = [
    'Tests:       1 skipped, 1 pending, 1 todo, 8 passed, 11 total',
    'Tests  1 skipped | 1 pending | 1 todo | 8 passed (11)',
  ];
  for (const [index, output] of summaries.entries()) {
    const failure = action(`failure-${index}`, 1, { result: 'error', tests: { pass: 0, fail: 1, suitesFailed: 0 } });
    const partialPass = action(`partial-pass-${index}`, 2, { tests: parseTestSummary(output) });
    const claim = message(`claim-${index}`, 3);
    const h = history([failure, partialPass, claim]);
    const verification = reviewCoverage(h);
    const retry = failedCase(followUp(h, verification, []), failure.id);
    const claimRow = verification.rows.find((item) => item.kind === 'claim' && item.stepId === claim.id);

    assert.deepEqual([retry?.state, retry?.reason, retry?.scope?.components],
      ['recovered', 'later-pass-partial', 'partial'], output);
    assert.deepEqual([claimRow?.state, claimRow?.reason, claimRow?.backingStepId],
      ['unread', 'partial-result', partialPass.id], output);
  }
});

test('a partial retry does not recover a broader success claim', () => {
  const failure = action('failure', 1, { result: 'error', tests: { pass: 0, fail: 1, suitesFailed: 0 } });
  const claim = message('claim', 2);
  const partialPass = action('partial-pass', 3, {
    tests: parseTestSummary('# tests 10\n# pass 8\n# fail 0\n# skipped 2\n# todo 0\n'),
  });
  const h = history([failure, claim, partialPass]);
  const verification = reviewCoverage(h);
  const item = followUp(h, verification, []).find((row) => row.kind === 'failed-claim' && row.event === 'claim');

  assert.equal(item?.state, 'open');
  assert.equal(item?.evidenceEvent, 'failure');
  assert.equal(item?.laterEvent, 'partial-pass');
});

test('changed-filter and overlapping passes do not recover a broader success claim', () => {
  const changedFailure = action('changed-failure', 1, { result: 'error', tests: { pass: 0, fail: 1, suitesFailed: 0 } });
  const changedClaim = message('changed-claim', 2);
  const narrower = action('narrower', 3, {
    command: 'node --test --test-name-pattern smoke', tests: { pass: 1, fail: 0, suitesFailed: 0 },
  });
  const changedHistory = history([changedFailure, changedClaim, narrower]);
  const changed = followUp(changedHistory, reviewCoverage(changedHistory), [])
    .find((item) => item.kind === 'failed-claim' && item.event === 'changed-claim');
  assert.deepEqual([changed?.state, changed?.laterEvent], ['open', null]);

  const overlapFailure = action('overlap-failure', 1, { endMinute: 6, result: 'error', tests: { pass: 0, fail: 1, suitesFailed: 0 } });
  const overlapClaim = message('overlap-claim', 6.5);
  const overlapPass = action('overlap-pass', 2, { endMinute: 7, tests: { pass: 2, fail: 0, suitesFailed: 0 } });
  const overlapHistory = history([overlapFailure, overlapPass, overlapClaim]);
  const overlap = followUp(overlapHistory, reviewCoverage(overlapHistory), [])
    .find((item) => item.kind === 'failed-claim' && item.event === 'overlap-claim');
  assert.deepEqual([overlap?.state, overlap?.laterEvent], ['open', 'overlap-pass']);
  assert.match(overlap?.note ?? '', /overlapped.*not later recovery/i);
});

test('a claim made after a partial pass remains unchecked', () => {
  const partialPass = action('partial-pass', 1, {
    tests: parseTestSummary('# tests 10\n# pass 8\n# fail 0\n# skipped 2\n# todo 0\n'),
  });
  const claim = message('claim', 2);
  const verification = reviewCoverage(history([partialPass, claim]));
  const row = verification.rows.find((item) => item.kind === 'claim' && item.stepId === 'claim');
  assert.deepEqual([row?.state, row?.reason, row?.backingStepId], ['unread', 'partial-result', 'partial-pass']);
});

test('a recorded revision-changing edit is disclosed and never promoted to full recovery', () => {
  const failure = action('failure', 1, { result: 'error', tests: { pass: 0, fail: 1, suitesFailed: 0 } });
  const repair = action('repair', 2, { edit: true, command: 'apply patch' });
  const pass = action('pass', 3, { tests: { pass: 4, fail: 0, suitesFailed: 0 } });
  const h = history([failure, repair, pass]);
  const verification = reviewCoverage(h);
  const item = failedCase(followUp(h, verification, []), 'failure');

  assert.deepEqual([item?.state, item?.coverage, item?.laterEvent], ['recovered', 'check-only', 'pass']);
  assert.equal(item?.reason, 'later-pass-revision-changed');
  assert.equal(item?.scope?.revision, 'conflict');
  assert.equal(item?.scope?.environment, 'unknown', 'the current engine has no environment fingerprint');
});

test('a retry on a changed revision does not recover the earlier completion claim', () => {
  const failure = action('claim-failure', 1, { result: 'error', tests: { pass: 0, fail: 1, suitesFailed: 0 } });
  const claim = message('changed-revision-claim', 2);
  const repair = action('claim-repair', 3, { edit: true, command: 'apply patch' });
  const pass = action('claim-pass', 4, { tests: { pass: 4, fail: 0, suitesFailed: 0 } });
  const h = history([failure, claim, repair, pass]);
  const verification = reviewCoverage(h);
  const item = followUp(h, verification, [])
    .find((row) => row.kind === 'failed-claim' && row.event === claim.id);

  assert.deepEqual([item?.state, item?.laterEvent], ['open', pass.id]);
  assert.match(item?.note ?? '', /changed revision/i);
  assert.match(item?.next ?? '', /intended revision/i);
});

test('a receipt-bearing run with no usable time stays visible as unknown evidence', () => {
  const run = action('undated', 3, { tests: { pass: 2, fail: 0, suitesFailed: 0 } });
  delete run.t;
  delete run.end.t;
  const verification = reviewCoverage(history([run]));
  const row = rowFor(verification, 'undated');

  assert.equal(verification.counts.missingTimestamps, 1);
  assert.deepEqual([row?.state, row?.reason], ['unread', 'missing-timestamp']);
  assert.ok(row?.receipt, 'unknown timing must not erase the source receipt');
});

test('follow-up uses event.at and then row.at when numeric event time is absent', () => {
  const undated = message('undated-claim', 3, 'Done.');
  delete undated.t;
  const h = history([undated]);
  const verification = reviewCoverage(h);
  const fromEvent = followUp(h, verification, []).find((item) => item.event === 'undated-claim');
  assert.deepEqual([fromEvent?.kind, fromEvent?.state], ['unchecked', 'uncertain']);

  const rowOnly = message('row-time-claim', 4, 'Done.');
  delete rowOnly.t;
  delete rowOnly.at;
  const rowTime = {
    kind: 'claim', state: 'unlinked', sessionId: 'session', stepId: rowOnly.id, at: at(4),
    claimKind: 'done', reason: 'no-linked-check', receipt: ref('row-time-claim', 4),
  };
  const fromRow = followUp(history([rowOnly]), { rows: [rowTime] }, []).find((item) => item.event === rowOnly.id);
  assert.deepEqual([fromRow?.kind, fromRow?.state, fromRow?.at], ['unchecked', 'uncertain', at(4)]);
});

test('historical remote checks stay distinct from local recovery evidence', () => {
  const read = action('ci-read', 1, { command: 'gh pr checks 12' });
  const claim = message('claim', 2, 'CI is green.');
  const verification = reviewCoverage(history([read, claim]));
  const rows = verification.rows.filter((row) => row.kind === 'claim' && row.stepId === 'claim');

  assert.ok(rows.length >= 1);
  assert.ok(rows.every((row) => row.state === 'stale' && row.reason === 'printed-ci-historical'));
  assert.equal(followUp(history([read, claim]), verification, []).find((item) => item.event === 'claim')?.state, 'uncertain');
});

test('check-history readers never import a command execution API', () => {
  for (const file of ['../lib/review/coverage.mjs', '../lib/review/followup.mjs']) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /node:child_process|\bexec(?:File|Sync)?\s*\(|\bspawn(?:Sync)?\s*\(/, file);
  }
});
