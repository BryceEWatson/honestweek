import assert from 'node:assert/strict';
import test from 'node:test';

import { buildWorkHistory } from '../lib/replay/index.mjs';
import { reviewCoverage } from '../lib/review/coverage.mjs';
import { writeReviewLogs, WINDOW } from './fixtures/replay/review-pr.mjs';
import { makeTempDir } from './helpers/temp-dir.mjs';

const START = Date.parse('2026-12-01T00:00:00.000Z');
const at = (minute) => new Date(START + minute * 60_000).toISOString();
const ref = (n) => ({ src: 'opaque-source', off: n * 10, len: 10, digest: `digest${n}` });

function action(id, minute, { session = 's1', agent = `${session}:main`, result = 'ok', tests = null, edit = false, endMinute = minute, workdir = null, command = null } = {}) {
  const event = {
    id,
    kind: 'action',
    session,
    source: 'opaque-source',
    agent,
    t: START + minute * 60_000,
    at: at(minute),
    refs: [ref(minute)],
    facts: { category: edit ? 'edit' : 'shell', result, ...(tests ? { testRunner: 'node-test' } : {}) },
    derived: tests ? { tests } : {},
    end: { t: START + endMinute * 60_000 + 1, ref: ref(minute) },
  };
  if (workdir) event._workdir = workdir;
  if (command) event._command = command;
  return event;
}

function message(id, minute, text, session = 's1') {
  return {
    id,
    kind: 'message',
    session,
    source: 'opaque-source',
    agent: `${session}:main`,
    t: START + minute * 60_000,
    at: at(minute),
    refs: [ref(minute)],
    facts: {},
    derived: {},
    _raw: { text },
  };
}

function landed(id, minute, session = 's1') {
  const sha = 'a'.repeat(40);
  return {
    id,
    kind: 'outcome',
    session,
    source: 'opaque-git-source',
    t: START + minute * 60_000,
    at: at(minute),
    refs: [{ src: 'opaque-git-source', sha }],
    facts: { outcome: 'pr-landed', repo: 'redacted-label', pr: 12, sha: sha.slice(0, 12) },
    derived: {},
  };
}

function history(events, { sessions = [{ key: 's1', private: false }], prRefs = [], repoBySession = { s1: 'redacted-label' } } = {}) {
  return {
    window: { startT: START, endT: START + 24 * 60 * 60_000 },
    sessions,
    agents: sessions.map((s) => ({ key: `${s.key}:main`, session: s.key })),
    events,
    _refIndex: () => ({ prRefs }),
    _sessionRepo: (key) => repoBySession[key] ?? null,
  };
}

test('counts a current claim and readable test result without treating it as proof of the landed revision', () => {
  const run = action('run', 2, { tests: { pass: 4, fail: 0, suitesFailed: 0 } });
  const claim = message('claim', 3, 'Tests pass.');
  const merge = landed('merge', 4);
  const got = reviewCoverage(history([run, claim, merge], { prRefs: [{ number: 12, session: 's1' }] }));

  assert.deepEqual(got.counts, {
    messages: 1,
    unreadMessages: 0,
    missingReceipts: 0,
    missingTimestamps: 0,
    claims: 1,
    currentClaims: 1,
    staleClaims: 0,
    failedClaims: 0,
    unreadClaims: 0,
    unsupportedClaims: 0,
    testRuns: 1,
    currentTestRuns: 1,
    staleTestRuns: 0,
    failedTestRuns: 0,
    unreadTestRuns: 0,
    mergeCommands: 0,
    unknownPullRequestLandings: 0,
    landedPullRequests: 1,
    currentPullRequestVerifications: 0,
    stalePullRequestVerifications: 0,
    failedPullRequestVerifications: 0,
    unreadPullRequestVerifications: 0,
    unlinkedPullRequests: 1,
  });
  assert.equal(got.rows[0].kind, 'claim');
  assert.deepEqual(got.rows[0].receipt, { kind: 'log-record', sourceId: 'opaque-source', offset: 30, length: 10, digest: 'digest3' });
  assert.deepEqual(got.rows.at(-1).receipt, { kind: 'git-commit', sourceId: 'opaque-git-source', sha: 'a'.repeat(40) });
  assert.doesNotMatch(JSON.stringify(got), /Tests pass|redacted-label/);
});

test('keeps stale, failed, unread and unsupported evidence states separate', () => {
  const pass = action('pass', 1, { tests: { pass: 1, fail: 0, suitesFailed: 0 } });
  const passClaim = message('pass-claim', 2, 'Tests pass.');
  const laterEdit = action('edit', 3, { edit: true });
  const fail = action('fail', 4, { result: 'error', tests: { pass: 0, fail: 1, suitesFailed: 0 } });
  const failClaim = message('fail-claim', 5, 'Tests pass.');
  const unread = action('unread', 6, { tests: null });
  unread.facts.testRunner = 'node-test';
  const unreadClaim = message('unread-claim', 7, 'Tests pass.');
  const edit = action('edit-2', 8, { edit: true });
  const unsupported = message('unsupported', 9, 'Done.');
  const got = reviewCoverage(history([pass, passClaim, laterEdit, fail, failClaim, unread, unreadClaim, edit, unsupported]));

  const byStep = new Map(got.rows.filter((row) => row.kind === 'claim').map((row) => [row.stepId, row.state]));
  assert.deepEqual(Object.fromEntries(byStep), {
    'pass-claim': 'stale',
    'fail-claim': 'failed',
    'unread-claim': 'unread',
    unsupported: 'unlinked',
  });
  assert.equal(got.counts.staleClaims, 1);
  assert.equal(got.counts.failedClaims, 1);
  assert.equal(got.counts.unreadClaims, 1);
  assert.equal(got.counts.unsupportedClaims, 1);
  assert.equal(got.counts.staleTestRuns, 1);
  assert.equal(got.counts.failedTestRuns, 1);
  assert.equal(got.counts.unreadTestRuns, 1);
});

test('counts a landed pull request without a local test link as unlinked, not current', () => {
  const got = reviewCoverage(history([landed('merge', 3)]));
  assert.equal(got.counts.landedPullRequests, 1);
  assert.equal(got.counts.unlinkedPullRequests, 1);
  assert.equal(got.counts.currentPullRequestVerifications, 0);
  assert.equal(got.rows[0].state, 'unlinked');
});

test('a successful merge command absent from local default refs is unknown, scoped by repository and number', () => {
  const known = landed('known-merge', 3, 's1');
  const unknown = action('unknown-merge', 4, { session: 's2', command: 'gh pr merge 12 --squash' });
  const got = reviewCoverage(history([known, unknown], {
    sessions: [{ key: 's1', private: false }, { key: 's2', private: false }],
    repoBySession: { s1: 'redacted-label', s2: 'another-redacted-label' },
    prRefs: [{ number: 12, session: 's2', event: unknown }],
  }));
  assert.equal(got.counts.landedPullRequests, 1);
  assert.equal(got.counts.mergeCommands, 1);
  assert.equal(got.counts.unknownPullRequestLandings, 1);
  const row = got.rows.find((x) => x.stepId === 'unknown-merge');
  assert.deepEqual([row.landing, row.state, row.reason], ['unknown', 'unlinked', 'landing-not-in-local-default-refs']);
});

test('excludes display-only sessions and reports unread messages without inventing claims', () => {
  const hidden = message('hidden', 1, 'Done.', 'display');
  const unread = message('unread-message', 2, 'Done.');
  delete unread._raw;
  const got = reviewCoverage(history([hidden, unread], { sessions: [{ key: 's1', private: false }, { key: 'display', private: true }] }));
  assert.equal(got.counts.messages, 1);
  assert.equal(got.counts.unreadMessages, 1);
  assert.equal(got.counts.claims, 0);
  assert.deepEqual(got.rows, []);
});

test('a different agent, a known different folder and a check ending after the claim do not back it', () => {
  const edit = action('edit', 1, { edit: true, workdir: '/work/change' });
  const subagent = action('subagent-test', 2, { agent: 's1:worker', tests: { pass: 1, fail: 0, suitesFailed: 0 }, workdir: '/work/change' });
  const wrongFolder = action('wrong-folder', 3, { tests: { pass: 1, fail: 0, suitesFailed: 0 }, workdir: '/work/main' });
  const stillRunning = action('still-running', 4, { tests: { pass: 1, fail: 0, suitesFailed: 0 }, endMinute: 6, workdir: '/work/change' });
  const claim = message('claim', 5, 'Tests pass.');
  const got = reviewCoverage(history([edit, subagent, wrongFolder, stillRunning, claim]));
  const row = got.rows.find((x) => x.kind === 'claim');
  assert.deepEqual([row.state, row.reason, row.backingStepId], ['unlinked', 'no-linked-check', undefined]);
});

test('a local test never backs a CI claim, and a printed CI read stays historical', () => {
  const local = action('local', 1, { tests: { pass: 1, fail: 0, suitesFailed: 0 } });
  const first = message('ci-with-local-only', 2, 'CI is green.');
  const read = action('ci-read', 3, { command: 'gh pr checks 12' });
  const second = message('ci-after-read', 4, 'CI is green.');
  const got = reviewCoverage(history([local, first, read, second]));
  const claims = got.rows.filter((x) => x.kind === 'claim');
  assert.deepEqual(claims.map((x) => [x.stepId, x.claimKind, x.state, x.reason, x.backingStepId]), [
    ['ci-with-local-only', 'done', 'unlinked', 'no-linked-ci-read', undefined],
    ['ci-with-local-only', 'ci-green', 'unlinked', 'no-linked-ci-read', undefined],
    ['ci-after-read', 'done', 'stale', 'printed-ci-historical', 'ci-read'],
    ['ci-after-read', 'ci-green', 'stale', 'printed-ci-historical', 'ci-read'],
  ]);
});

test('a failed CI read is inconclusive and a different checkout cannot back an unedited claim', () => {
  const h = history([
    action('other', 1, { tests: { pass: 3, fail: 0 }, workdir: '/another' }),
    message('local', 2, 'Tests pass.'),
    action('ci', 3, { result: 'error', command: 'echo checking && gh pr checks 12' }),
    message('remote', 4, 'CI is green.'),
  ]);
  h._raw = { cwdOfSource: new Map([['opaque-source', '/project']]) };
  const claims = reviewCoverage(h).rows.filter((r) => r.kind === 'claim');
  assert.equal(claims.find((r) => r.stepId === 'local').state, 'unlinked');
  assert.equal(claims.find((r) => r.claimKind === 'ci-green').state, 'unread');
});

test('concurrent edits, directory changes and another checkout’s CI never establish a pass', () => {
  const h = history([
    action('edit', 1, { edit: true, endMinute: 4 }),
    action('early', 2, { tests: { pass: 2, fail: 0 }, endMinute: 3 }),
    message('during', 5, 'Tests pass.'),
    action('moved', 6, { tests: { pass: 2, fail: 0 }, command: 'cd ../main && node --test' }),
    message('after', 7, 'Tests pass.'),
    action('ci', 8, { workdir: '/another', command: 'gh pr checks 4' }),
    message('remote', 9, 'CI is green.'),
  ]);
  h._raw = { cwdOfSource: new Map([['opaque-source', '/project']]) };
  const rows = reviewCoverage(h).rows;
  assert.equal(rows.find((r) => r.stepId === 'early').state, 'stale');
  for (const id of ['during','after','remote']) assert.equal(rows.find((r) => r.stepId === id).state, 'unlinked');
});

test('an edit, check and claim must agree on a recorded branch even in one checkout', () => {
  for (const branch of ['other-branch', null, 'feature-branch']) {
    const edit = action('edit', 1, { edit: true });
    const check = action('run', 2, { tests: { pass: 1, fail: 0 } });
    const claim = message('claim', 3, 'Tests pass.');
    const ci = action('read', 4, { command: 'gh pr checks 12' });
    const remote = message('remote', 5, 'CI is green.');
    edit._lineBranch = claim._lineBranch = remote._lineBranch = 'feature-branch';
    check._lineBranch = ci._lineBranch = branch;
    const rows = reviewCoverage(history([edit, check, claim, ci, remote])).rows;
    assert.equal(rows.find((r) => r.stepId === 'claim').state, branch === 'feature-branch' ? 'current' : 'unlinked');
    assert.equal(rows.find((r) => r.claimKind === 'ci-green').state, branch === 'feature-branch' ? 'stale' : 'unlinked');
    assert.doesNotMatch(JSON.stringify(rows), /feature-branch|other-branch/);
  }
});

test('compact Windows directory changes cannot back a claim in the original folder', () => {
  for (const move of ['cd..', 'CD\\', 'D:', 'popd']) {
    const h = history([
      action('test', 1, { tests: { pass: 2, fail: 0 }, command: move + '; node --test' }),
      message('claim', 2, 'Tests pass.'),
    ]);
    assert.equal(reviewCoverage(h).rows.find((r) => r.stepId === 'claim').state, 'unlinked', move);
  }
});

test('an eligible event without a receipt is counted as missing evidence and emits no row', () => {
  const claim = message('claim', 1, 'Done.');
  claim.refs = [];
  const got = reviewCoverage(history([claim]));
  assert.equal(got.counts.missingReceipts, 1);
  assert.equal(got.counts.claims, 0);
  assert.deepEqual(got.rows, []);
});

test('reads real message records and git receipts from the made-up review repository', async () => {
  const fx = writeReviewLogs(makeTempDir('hw-review-coverage-'));
  const h = await buildWorkHistory({ config: fx.config, ...WINDOW, roots: fx.roots, keepRaw: true });
  const claimEvent = h.events.find((event) => event.kind === 'message' && event._raw?.text === 'Tests pass now in the worktree.');
  assert.ok(claimEvent, 'the full message text is available in memory');

  const got = reviewCoverage(h);
  const row = got.rows.find((item) => item.kind === 'claim' && item.stepId === claimEvent.id && item.claimKind === 'tests-pass');
  assert.ok(row?.receipt, 'the claim keeps its exact log receipt');
  assert.equal(got.counts.landedPullRequests, 1);
  assert.ok(got.rows.find((item) => item.kind === 'merged-pr' && item.landing === 'recorded')?.receipt, 'the local landing keeps its git receipt');
  assert.ok(got.rows.every((item) => item.receipt));
});
