import assert from 'node:assert/strict';
import test from 'node:test';

import { testRunResult } from '../lib/replay/metrics.mjs';
import { auxiliaryCheckResult, followUp } from '../lib/review/followup.mjs';

const START = Date.parse('2026-12-01T00:00:00.000Z');
const at = (minute) => new Date(START + minute * 60_000).toISOString();

function event(id, minute, { kind = 'action', session = 's', agent = 's:main', command = null,
  folder = '/work/change', branch = 'feature/change', source = 'source', endMinute = minute } = {}) {
  const value = { id, kind, session, agent, source, t: START + minute * 60_000, at: at(minute), facts: {},
    refs: [{ src: source, off: minute * 10, len: 10, digest: `digest-${id}` }] };
  if (kind === 'action') value.end = { t: START + endMinute * 60_000 + 1 };
  if (command) value._command = command;
  if (folder) value._workdir = folder;
  if (branch) value._lineBranch = branch;
  return value;
}

const claim = (stepId, minute, state, backingStepId) => ({
  kind: 'claim', state, sessionId: 's', stepId, at: at(minute), claimKind: 'tests-pass',
  ...(backingStepId ? { backingStepId } : {}),
});
const run = (stepId, minute, state, result = state === 'failed' ? 'failed' : 'passed') => ({
  kind: 'test-result', state, sessionId: 's', stepId, at: at(minute), result,
});
const history = (events) => ({
  events,
  sessions: [...new Set(events.map((x) => x.session))].map((key) => ({ key, private: false })),
  window: { startT: START, endT: START + 24 * 60 * 60_000 },
});

test('links a failed claim to a later current pass of the exact check and worktree', () => {
  const events = [
    event('failed', 1, { command: 'node --test' }),
    event('claim', 2, { kind: 'message', command: null }),
    event('passed', 3, { command: 'node --test' }),
  ];
  const got = followUp(history(events), { rows: [claim('claim', 2, 'failed', 'failed'), run('failed', 1, 'failed'), run('passed', 3, 'current')] }, []);
  assert.deepEqual(got.filter((x) => x.kind === 'failed-claim')[0], {
    kind: 'failed-claim', session: 's', event: 'claim', at: at(2), state: 'recovered',
    note: 'A success claim was linked to a recorded failed check; the same check passed later on the same recorded branch or worktree.',
    evidenceEvent: 'failed', laterEvent: 'passed', next: 'Confirm no later edit made the passing run stale.',
  });
  assert.equal(got.find((x) => x.kind === 'failed-recovery').state, 'recovered');
});

test('uses testRunResult real values and accepts only passed as recovery', () => {
  const testEvent = (result, tests) => ({ kind: 'action', facts: { testRunner: 'node-test', result }, derived: { tests }, end: { t: 1 } });
  assert.deepEqual([
    testRunResult(testEvent('ok', { pass: 1, fail: 0, suitesFailed: 0 })),
    testRunResult(testEvent('error', { pass: 0, fail: 1, suitesFailed: 0 })),
    testRunResult(testEvent('error', { pass: 1, fail: 0, suitesFailed: 0 })),
    testRunResult(testEvent('ok', null)),
  ], ['passed', 'failed', 'unclear', 'no-summary']);
  const failed = event('failed', 1, { command: 'node --test' });
  const unclear = event('unclear', 2, { command: 'node --test' });
  const got = followUp(history([failed, unclear]), { rows: [run('failed', 1, 'failed'), run('unclear', 2, 'unread', 'unclear')] }, []);
  assert.equal(got[0].state, 'open');
});

test('reads standalone build, lint and type-check results without treating tests or compounds as auxiliary checks', () => {
  const check = (id, command, result) => {
    const value = event(id, 1, { command });
    value.facts.result = result;
    return value;
  };
  assert.deepEqual([
    auxiliaryCheckResult(check('build', 'npm run build', 'ok')),
    auxiliaryCheckResult(check('lint', 'eslint .', 'error')),
    auxiliaryCheckResult(check('type', 'tsc --noEmit', 'ok')),
    auxiliaryCheckResult(check('test', 'node --test', 'error')),
    auxiliaryCheckResult(check('compound', 'npm run build && echo done', 'error')),
    auxiliaryCheckResult(check('unknown', 'npm run build', 'interrupted')),
  ], ['passed', 'failed', 'passed', null, null, null]);

  const failed = check('lint-failed', 'eslint .', 'error');
  const passed = check('lint-passed', 'eslint .', 'ok');
  passed.t = START + 3 * 60_000;
  passed.at = at(3);
  passed.end.t = START + 3 * 60_000 + 1;
  const verification = { rows: [] };
  const got = followUp(history([failed, passed]), verification, []);
  assert.deepEqual([got[0].kind, got[0].state, got[0].event, got[0].laterEvent], ['failed-recovery', 'recovered', 'lint-failed', 'lint-passed']);
  assert.deepEqual(verification.rows, [], 'auxiliary evidence does not change test denominators');
});

test('does not call a different check, branch or worktree a recovery', () => {
  for (const changed of [
    { command: 'npm test' },
    { branch: 'feature/other', folder: '/work/change' },
    { branch: null, folder: '/work/other' },
  ]) {
    const failed = event('failed', 1, { command: 'node --test' });
    const claimed = event('claim', 2, { kind: 'message', command: null });
    const passed = event('passed', 3, { command: 'node --test', ...changed });
    const got = followUp(history([failed, claimed, passed]), { rows: [claim('claim', 2, 'failed', 'failed'), run('failed', 1, 'failed'), run('passed', 3, 'current')] }, []);
    assert.equal(got.find((x) => x.kind === 'failed-claim').state, 'open', JSON.stringify(changed));
    assert.equal(got.find((x) => x.kind === 'failed-recovery').state, 'open', JSON.stringify(changed));
  }
});

test('matches the check inside a leading cd while keeping the effective worktree', () => {
  const failed = event('failed', 1, { command: 'cd ../change && node --test', folder: '/work/main', branch: null });
  const passed = event('passed', 2, { command: 'node --test', folder: '/work/change', branch: null });
  const got = followUp(history([failed, passed]), { rows: [run('failed', 1, 'failed'), run('passed', 2, 'current')] }, []);
  assert.equal(got[0].state, 'recovered');
  assert.equal(got[0].laterEvent, 'passed');
});

test('preserves quoted arguments and rejects compound checks as recovery evidence', () => {
  const failed = event('failed', 1, { command: 'node --test --test-name-pattern "a  b"' });
  const changedQuote = event('changed-quote', 2, { command: 'node --test --test-name-pattern "a b"' });
  const compoundFailure = event('compound-failure', 3, { command: 'cd ../change && node --test --test-name-pattern "a  b" && echo done', folder: '/work/main', branch: null });
  const compoundPass = event('compound-pass', 4, { command: 'cd ../change && node --test --test-name-pattern "a  b" && echo done', folder: '/work/main', branch: null });
  const got = followUp(history([failed, changedQuote, compoundFailure, compoundPass]), { rows: [
    run('failed', 1, 'failed'), run('changed-quote', 2, 'current'), run('compound-failure', 3, 'failed'), run('compound-pass', 4, 'current'),
  ] }, []);
  assert.deepEqual(got.map((x) => [x.event, x.state, x.laterEvent]), [
    ['failed', 'open', null],
    ['compound-failure', 'uncertain', null],
  ]);
  assert.equal(got[0].reason, 'check-selection-conflict');
  assert.match(got[1].note, /cannot be matched reliably/);
});

test('keeps unlinked and unread claims uncertain because missing proof is not failure', () => {
  const rows = [claim('unlinked', 1, 'unlinked'), claim('unread', 2, 'unread', 'opaque-read')];
  const got = followUp(history([
    event('unlinked', 1, { kind: 'message', command: null }),
    event('opaque-read', 1.5, { command: 'node --test' }),
    event('unread', 2, { kind: 'message', command: null }),
  ]), { rows }, []);
  assert.deepEqual(got.map((x) => [x.kind, x.state, x.evidenceEvent, x.laterEvent]), [
    ['unchecked', 'uncertain', null, null],
    ['unchecked', 'uncertain', 'opaque-read', null],
  ]);
  assert.ok(got.every((x) => x.next.includes('missing proof is not a failure')));
});

test('excludes private, out-of-window and receiptless source events', () => {
  const visible = event('visible', 1, { kind: 'message', command: null });
  const privateEvent = event('private', 2, { kind: 'message', command: null, session: 'hidden', agent: 'hidden:main' });
  const outside = event('outside-window', 3, { kind: 'message', command: null });
  outside.t = START + 2 * 24 * 60 * 60_000;
  const receiptless = event('receiptless', 4, { kind: 'message', command: null });
  receiptless.refs = [];
  const h = history([visible, privateEvent, outside, receiptless]);
  h.sessions.find((x) => x.key === 'hidden').private = true;
  const rows = [
    claim('visible', 1, 'unlinked'),
    { ...claim('private', 2, 'unlinked'), sessionId: 'hidden' },
    claim('outside-window', 3, 'unlinked'),
    claim('receiptless', 4, 'unlinked'),
  ];
  assert.deepEqual(followUp(h, { rows }, []).map((x) => x.event), ['visible']);
});

test('reports a stale pass as open until the same current check is rerun', () => {
  const events = [
    event('old-pass', 1, { command: 'node --test' }),
    event('stale-claim', 2, { kind: 'message', command: null }),
    event('new-pass', 3, { command: 'node --test' }),
  ];
  const open = followUp(history(events.slice(0, 2)), { rows: [claim('stale-claim', 2, 'stale', 'old-pass'), run('old-pass', 1, 'stale')] }, []);
  assert.deepEqual([open[0].kind, open[0].state, open[0].evidenceEvent], ['stale', 'open', 'old-pass']);
  const recovered = followUp(history(events), { rows: [claim('stale-claim', 2, 'stale', 'old-pass'), run('old-pass', 1, 'stale'), run('new-pass', 3, 'current')] }, []);
  assert.deepEqual([recovered.find((x) => x.kind === 'stale').state, recovered.find((x) => x.kind === 'stale').laterEvent], ['recovered', 'new-pass']);
});

test('keeps a printed CI read explicitly historical and uncertain', () => {
  const read = event('ci-read', 1, { command: 'gh pr checks 12' });
  const claimed = event('ci-claim', 2, { kind: 'message', command: null });
  const local = event('local-pass', 3, { command: 'node --test' });
  const row = { ...claim('ci-claim', 2, 'stale', 'ci-read'), claimKind: 'ci-green', reason: 'printed-ci-historical' };
  const got = followUp(history([read, claimed, local]), { rows: [row, run('local-pass', 3, 'current')] }, []);
  assert.deepEqual([got[0].kind, got[0].state, got[0].evidenceEvent, got[0].laterEvent], ['stale', 'uncertain', 'ci-read', null]);
  assert.match(got[0].note, /historical evidence only/);
  assert.doesNotMatch(got[0].note, /became stale after a later edit/);
});

test('uses the latest completed matching evidence and handles overlapping runs', () => {
  const first = event('first', 1, { command: 'node --test', endMinute: 2 });
  const pass = event('pass', 3, { command: 'node --test', endMinute: 4 });
  const laterFailure = event('later-failure', 5, { command: 'node --test', endMinute: 6 });
  const got = followUp(history([first, pass, laterFailure]), { rows: [
    run('first', 1, 'failed'), run('pass', 3, 'current'), run('later-failure', 5, 'failed'),
  ] }, []);
  assert.deepEqual([got[0].state, got[0].laterEvent], ['open', 'later-failure']);

  const unread = event('later-unread', 7, { command: 'node --test', endMinute: 8 });
  const unreadLast = followUp(history([first, pass, unread]), { rows: [
    run('first', 1, 'failed'), run('pass', 3, 'current'), run('later-unread', 7, 'unread', 'unclear'),
  ] }, []);
  assert.match(unreadLast[0].note, /unreadable/);
  assert.deepEqual([unreadLast[0].state, unreadLast[0].laterEvent], ['open', 'later-unread']);

  // This pass started after the failure started, but completed before it. It is not later
  // evidence, so the still-later completed failure remains open.
  const overlapFailure = event('overlap-failure', 10, { command: 'npm test', endMinute: 14 });
  const overlapPass = event('overlap-pass', 11, { command: 'npm test', endMinute: 12 });
  const overlap = followUp(history([overlapFailure, overlapPass]), { rows: [
    run('overlap-failure', 10, 'failed'), run('overlap-pass', 11, 'current'),
  ] }, []);
  assert.deepEqual([overlap[0].state, overlap[0].laterEvent], ['open', null]);

  const claimDuringFailure = event('claim-during-failure', 31, { kind: 'message', command: null });
  const claimFailure = event('claim-failure', 30, { command: 'node --test', endMinute: 34 });
  const overlappingPass = event('overlapping-pass', 32, { command: 'node --test', endMinute: 36 });
  const claimOverlap = followUp(history([claimFailure, claimDuringFailure, overlappingPass]), { rows: [
    claim('claim-during-failure', 31, 'failed', 'claim-failure'), run('claim-failure', 30, 'failed'), run('overlapping-pass', 32, 'current'),
  ] }, []);
  assert.equal(claimOverlap.find((x) => x.kind === 'failed-claim').state, 'open');

  // Three overlapping attempts form one chain in completion order, not start order. The pass
  // completed in the middle; the last completed evidence is still the long-running failure.
  const longFailure = event('long-failure', 20, { command: 'node --test', endMinute: 29 });
  const quickFailure = event('quick-failure', 21, { command: 'node --test', endMinute: 24 });
  const middlePass = event('middle-pass', 22, { command: 'node --test', endMinute: 26 });
  const three = followUp(history([longFailure, quickFailure, middlePass]), { rows: [
    run('long-failure', 20, 'failed'), run('quick-failure', 21, 'failed'), run('middle-pass', 22, 'current'),
  ] }, []);
  assert.equal(three.length, 1);
  assert.match(three[0].note, /both failed/);
  assert.deepEqual([three[0].event, three[0].state, three[0].laterEvent], ['quick-failure', 'open', 'long-failure']);
});

test('keeps a failed check open when the retry failed or its later pass is stale', () => {
  const events = [
    event('first', 1, { command: 'node --test' }),
    event('retry', 2, { command: 'node --test' }),
    event('stale-pass', 3, { command: 'node --test' }),
  ];
  const got = followUp(history(events), { rows: [run('first', 1, 'failed'), run('retry', 2, 'failed'), run('stale-pass', 3, 'stale')] }, []);
  assert.equal(got.length, 1, 'one recovery chain, not one item per failed retry');
  assert.deepEqual([got[0].kind, got[0].state, got[0].evidenceEvent, got[0].laterEvent], ['failed-recovery', 'open', 'first', 'stale-pass']);
});

test('uses existing premature-stop and scope findings without exposing their notes', () => {
  const findings = [
    { pattern: 'premature-stop', severity: 'look', session: 's', event: 'stop', at: at(1), note: 'private text and a path /secret' },
    { pattern: 'scope-creep', severity: 'look', session: 's', event: 'scope', at: at(2), note: 'private question' },
    { pattern: 'edits-outside-folder', severity: 'look', session: 's', event: 'outside', at: at(3), note: 'C:\\private\\file' },
    { pattern: 'instruction-violation', severity: 'look', session: 's', event: 'plan-write', at: at(4), note: 'private plan contents' },
    { pattern: 'premature-stop', severity: 'note', session: 's', event: 'routine-stop', at: at(4.5), note: 'routine' },
    { pattern: 'claim-contradicts-evidence', session: 's', event: 'other', at: at(5), note: 'not this lane' },
  ];
  const got = followUp(history([
    event('stop', 1, { kind: 'message', command: null }),
    event('scope', 2),
    event('outside', 3),
    event('plan-write', 4),
    event('routine-stop', 4.5, { kind: 'message', command: null }),
  ]), { rows: [] }, findings);
  assert.deepEqual(got.map((x) => [x.kind, x.event, x.state]), [
    ['premature-stop', 'stop', 'uncertain'],
    ['scope', 'scope', 'uncertain'],
    ['scope', 'outside', 'uncertain'],
    ['scope', 'plan-write', 'uncertain'],
  ]);
  assert.match(got.at(-1).note, /plan mode/);
  assert.doesNotMatch(JSON.stringify(got), /private|secret/);
  assert.ok(got.every((x) => Object.keys(x).sort().join(',') === 'at,event,evidenceEvent,kind,laterEvent,next,note,session,state'));
});

test('deduplicates two readings of one claim event and returns no raw fields', () => {
  const failed = event('failed', 1, { command: 'node --test' });
  const claimed = event('claim', 2, { kind: 'message', command: null });
  claimed._raw = { text: 'private completion text' };
  const rows = [claim('claim', 2, 'failed', 'failed'), { ...claim('claim', 2, 'failed', 'failed'), claimKind: 'done' }, run('failed', 1, 'failed')];
  const got = followUp(history([failed, claimed]), { rows }, []);
  assert.equal(got.filter((x) => x.kind === 'failed-claim').length, 1);
  assert.doesNotMatch(JSON.stringify(got), /private completion|_raw|node --test|feature\/change|work\/change/);
});

test('a later successful edit makes a passing lint retry stale', () => {
  const fail = event('lint-fail', 1, { command: 'eslint .' });
  const pass = event('lint-pass', 2, { command: 'eslint .' });
  const edit = event('edit', 3);
  fail.facts.result = 'error';
  pass.facts.result = 'ok';
  edit.facts = { category: 'edit', result: 'ok' };
  assert.equal(followUp(history([fail, pass]), { rows: [] }, [])[0].state, 'recovered');
  const [item] = followUp(history([fail, pass, edit]), { rows: [] }, []);
  assert.equal(item.state, 'open');
  assert.match(item.note, /stale/);
});
