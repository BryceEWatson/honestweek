import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeTempDir } from './helpers/temp-dir.mjs';
import { runAsk } from '../lib/ask.mjs';
import { compareReview, schema, worksheet } from '../lib/review/progress.mjs';
import { reviewScope, saveReview } from '../lib/review/report.mjs';
import { landingCoverage } from '../lib/review/landings.mjs';

const at = '2025-03-14T10:00:00.000Z';
const session = 'cc-abcdabcd';
const event = session + '.42.0';
const events = new Map([[event, { session, t: Date.parse(at) }]]);
const key = 'pf-abcdefghijkl';
const version = 'a'.repeat(24);
const sample = () => ({
  schema, scope: 'demo', demo: true, window: { timezone: 'UTC', to: '2025-03-16' }, createdAt: at,
  findings: [{ key, session, event, version, at, pattern: 'example', severity: 'look' }],
  rules: [{ pattern: 'example', fixVersion: 'abcd', rechecks: [] }],
  verification: { rows: [{ kind: 'claim', claimKind: 'done', sessionId: session, stepId: event, at, state: 'current',
    receipt: { kind: 'log-record', sourceId: session, offset: 1, length: 10, digest: 'a'.repeat(16) } }] },
});
const judge = (word) => key + ' ' + word + ' ' + version;

test('author filters bind a comparison without exposing any email', () => {
  const scope = (...authorEmails) => reviewScope({ config: { repos: [], identity: { authorEmails } } });
  const initial = scope('you@example.com');
  assert.match(initial, /^[a-p]{24}$/);
  assert.equal(initial, scope('YOU@example.com'));
  assert.notEqual(initial, scope('you@example.com', 'second@example.com'));
});

test('a changed receipt warrants review even if the state is unchanged', () => {
  const first = compareReview(sample(), null, '', events);
  first.verification.rows[0].receipt.digest = 'b'.repeat(16);
  assert.equal(compareReview(sample(), first, '', events).verification.rows[0].change, 'changed');
  first.verification.rows[0].receipt = {};
  assert.throws(() => compareReview(sample(), first, '', events));
});

test('typed evidence changes do not invalidate an existing finding judgment', () => {
  const first = compareReview(sample(), null, judge('useful'), events);
  const next = sample();
  next.verification.rows[0].reason = 'later-edit';
  next.verification.rows[0].scope = { revision: 'unknown', components: 'partial' };
  compareReview(next, first, '', events);
  assert.equal(next.findings[0].decision, 'useful', 'the finding receipt and version still bind its judgment');
  assert.equal(next.verification.rows[0].change, 'changed', 'the evidence row still exposes its new limitation');
});

test('an unknown-time evidence row survives checkpoint comparison by its receipt and recorded date', () => {
  const current = sample();
  Object.assign(current.verification.rows[0], { state: 'unread', reason: 'missing-timestamp', scope: { components: 'unknown' } });
  const first = compareReview(current, null, '', events);
  const next = sample();
  Object.assign(next.verification.rows[0], { state: 'unread', reason: 'missing-timestamp', scope: { components: 'unknown' } });
  compareReview(next, structuredClone(first), '', events);
  assert.equal(next.verification.rows[0].change, 'seen');
});

test('local landing census cannot mix repositories, claim excluded commits or read display repositories', () => {
  const repos = ['one', 'two', 'three', 'hidden'].map((label, i) => ({ label, path: label, role: i === 3 ? 'display' : 'featured' }));
  const history = { window: { startT: 0, endT: 1000 }, _sessionRepo: () => 'one' };
  const rows = [{ kind: 'merged-pr', sessionId: session, stepId: event, pullRequest: 7 }];
  const result = landingCoverage({ repos, identity: { authorEmails: [] } }, history, { rows }, (path, emails, start, end, opts) => {
    assert.notEqual(path, 'hidden');
    assert.equal(Date.parse(end), 999);
    assert.equal(opts.includeCoverage, true);
    if (path === 'three') return null;
    return { commits: [{ pr: 7, sha: 'a'.repeat(40), landedISO: at }, { pr: 9, isMerge: true }], excludedByAuthor: 2 };
  });
  assert.equal(result.linked, 1);
  assert.equal(result.eligibleCommits, 2);
  assert.equal(result.excludedMerges, 2);
  assert.equal(result.unreadable, 1);
  assert.equal(result.excludedByAuthor, 4);
  assert.equal(result.pullRequests.length, 2);
  assert.equal(result.pullRequests[1].session, null);
});

test('only non-overlapping complete windows with the same active rule get denominators', () => {
  const a = sample();
  a.sessions = 10;
  a.rules[0].status = 'found';
  const b = structuredClone(a);
  b.window.from = '2025-03-17';
  b.window.to = '2025-03-23';
  b.sessions = 3;
  b.findings = [];
  b.rules[0].status = 'clear';
  compareReview(a, null, '', events);
  compareReview(b, a, '', events);
  assert.deepEqual(b.rules[0].comparison, { previousSessions: 10, previousAffected: 1, sessions: 3, affected: 0 });
  a.limited = true;
  compareReview(b, a, '', events);
  assert.equal(b.rules[0].comparison, null);
});

test('an unreadable follow-up never closes a finding or silently erases a judgment', () => {
  const first = compareReview(sample(), null, judge('useful'), events);
  const second = sample();
  second.findings = [];
  second.verification.rows[0].state = 'unread';
  compareReview(second, first, '', events);
  assert.equal(second.outstanding[0].decision, 'useful');
  assert.equal(second.verification.rows[0].was, 'current');
  const third = compareReview(sample(), second, '', events);
  assert.equal(third.rules[0].priority.useful, 1);
  assert.equal(third.outstanding.length, 0);
  const changed = sample();
  changed.findings[0].version = 'b'.repeat(24);
  compareReview(changed, third, '', events);
  assert.equal(changed.findings[0].decision, 'unjudged');
  assert.equal(changed.findings[0].change, 'changed');
  assert.throws(() => compareReview(changed, third, worksheet(first), events));
});

test('count accuracy separately from value and keep reviewer misses tied to actual events', () => {
  for (const decision of ['useful', 'routine', 'wrong', 'unsure', 'unjudged']) {
    const r = compareReview(sample(), null, judge(decision) + '\nmiss example ' + session + ' ' + event, events);
    assert.equal(r.rules[0].reportedMisses, 1);
    assert.equal(r.rules[0].priority[decision], 1);
    assert.equal(r.rules[0].judged, ['unsure', 'unjudged'].includes(decision) ? 0 : 1);
  }
  for (const bad of ['miss example ' + session + ' missing', judge('free-text'), judge('useful') + '\n' + judge('wrong')]) {
    assert.throws(() => compareReview(sample(), null, bad, events));
  }
  const old = compareReview(sample(), null, '', events);
  assert.throws(() => compareReview(sample(), { ...old, scope: 'elsewhere' }, '', events));
  old.findings[0].session = 'a private title';
  assert.throws(() => compareReview(sample(), old, '', events));
});

test('only a matching tagged recheck can report a non-recurrence and later findings reopen it', () => {
  for (const [v, fired, problem, expected] of [
    ['old', 'fired', 'not-seen', 'untested'], ['abcd', 'unknown', 'not-seen', 'unknown'],
    ['abcd', 'fired', 'unknown', 'unknown'], ['abcd', 'fired', 'seen', 'seen-again'],
    ['abcd', 'fired', 'not-seen', 'not-seen-in-test'],
  ]) {
    const r = sample();
    r.rules[0].rechecks = [{ version: v, fired, problem, at }];
    compareReview(r, null, '', events);
    assert.equal(r.rules[0].followUp, expected);
    if (expected === 'not-seen-in-test') {
      r.findings[0].at = '2025-03-15T00:00:00.000Z';
      compareReview(r, null, '', events);
      assert.equal(r.rules[0].followUp, 'seen-again');
    }
  }
});

test('private bundle refuses a checkout, existing destination or incomplete write', () => {
  const root = makeTempDir('review-output-');
  const folder = join(root, 'bundle');
  assert.throws(() => saveReview(folder, { 'review.json': '{}' }));
  assert.deepEqual(readdirSync(root), []);
  mkdirSync(folder);
  assert.throws(() => saveReview(folder, {}), /new folder/);
  writeFileSync(join(root, '.git'), 'gitdir: somewhere');
  assert.throws(() => saveReview(join(folder, 'private'), {}), /outside Git/);
  assert.equal(existsSync(join(folder, 'private')), false);
});

test('demo CLI emits a review a person can edit and compare without publishing', async () => {
  const cwd = makeTempDir('review-demo-');
  let out = '', err = '';
  const run = async (...args) => {
    out = ''; err = '';
    return runAsk({ command: 'problems', cwd, argv: ['--demo', ...args], io: { out: (x) => { out += x; }, err: (x) => { err += x; } } });
  };
  assert.equal(await run('--review', '--review-out', 'first'), 0, err);
  assert.match(out, /Made-up example/);
  assert.doesNotMatch(out, /\[object Object\]|undefined/);
  const dir = join(cwd, 'first');
  const first = JSON.parse(readFileSync(join(dir, 'review.json'), 'utf8'));
  assert.equal(first.schema, schema);
  const html = readFileSync(join(dir, 'review.html'), 'utf8');
  assert.match(html, /<!doctype html>/i);
  assert.match(html, /Review/i);
  assert.ok(first.projects.some((p) => p.sessions.length));
  assert.ok(Array.isArray(first.followUp));
  assert.ok(first.trace.length);
  assert.ok(first.followUp.every((c) => [c.event, c.evidenceEvent, c.laterEvent, ...(c.attempts ?? []).map((attempt) => attempt.event)].filter(Boolean)
    .every((id) => first.trace.some((row) => row.event === id))));
  assert.ok(first.trace.every((row) => row.at && row.kind && !('text' in row) && !('command' in row)));
  assert.ok(first.followUp.every((c) => first.projects.some((p) => p.sessions.includes(c.session)) && c.event));
  assert.ok(first.verification.rows.length && first.findings.length);
  assert.ok(first.verification.rows.every((x) => x.receipt));
  assert.ok(first.findings.every((x) => x.session && x.event && x.at));
  for (const f of first.findings.filter((x) => x.severity === 'look' &&
    ['unverified-done-claim', 'claim-contradicts-evidence'].includes(x.pattern))) {
    assert.ok(first.followUp.some((c) => c.event === f.event && c.session === f.session));
  }
  const file = join(dir, 'judgments.txt');
  writeFileSync(file, readFileSync(file, 'utf8').replace(/^(pf-\w+) unjudged /m, '$1 useful '));
  assert.equal(await run('--review', '--since', 'first/review.json', '--judgments', file, '--json'), 0, err);
  const next = JSON.parse(out);
  assert.equal(next.findings.filter((f) => f.decision === 'useful').length, 1);
  assert.equal(next.findings.some((f) => f.change === 'new'), false);
  assert.equal(next.outstanding.length, 0);
  assert.equal(await run('--review', '--session', session), 1);
  assert.equal(await run('--since', file), 1);
});
