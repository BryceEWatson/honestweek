import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { defaultBranchRefs, lookupCommit, commitsInWindow, landedCommitsInWindow, verifyItems, emailInList } from '../lib/git.mjs';
import { makeTempDir, removeTempDir } from './helpers/temp-dir.mjs';

const ME = 'me@example.com';
const OTHER = 'someone@else.test';

function git(dir, args, env) {
  return execFileSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    env: env ?? process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function initRepo() {
  const dir = makeTempDir('hw-git-');
  git(dir, ['init', '-q']);
  git(dir, ['config', 'user.name', 'Test']);
  git(dir, ['config', 'user.email', ME]);
  git(dir, ['config', 'commit.gpgsign', 'false']);
  return dir;
}

let counter = 0;
test('an excluded author changes the optional count without exposing their commit', () => {
  const dir = initRepo();
  git(dir, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  commit(dir, { email: OTHER, message: 'excluded subject (#1)', dateISO: '2025-03-12T10:00:00Z' });
  const args = [dir, [ME], '2025-03-12T00:00:00Z', '2025-03-13T00:00:00Z'];
  const plain = landedCommitsInWindow(...args);
  assert.deepEqual(plain.commits, []);
  assert.equal(Object.hasOwn(plain, 'excludedByAuthor'), false);
  assert.deepEqual(landedCommitsInWindow(...args, { includeCoverage: true }), { ...plain, excludedByAuthor: 1 });
});
function commit(dir, { email, message, dateISO }) {
  counter += 1;
  writeFileSync(join(dir, `f${counter}.txt`), `${message} ${counter}`);
  git(dir, ['add', '-A']);
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Dev',
    GIT_AUTHOR_EMAIL: email,
    GIT_COMMITTER_NAME: 'Dev',
    GIT_COMMITTER_EMAIL: email,
    GIT_AUTHOR_DATE: dateISO,
    GIT_COMMITTER_DATE: dateISO,
  };
  git(dir, ['commit', '-q', '-m', message], env);
  return git(dir, ['rev-parse', 'HEAD']).trim();
}

function cleanup(dir) {
  removeTempDir(dir);
}

function featuredConfig(dir, label = 'r') {
  return {
    identity: { authorEmails: [ME] },
    repos: [{ label, path: dir, resolvedPath: dir, role: 'featured' }],
  };
}

test('emailInList is case-insensitive', () => {
  assert.ok(emailInList('Me@Example.com', [ME]));
  assert.ok(!emailInList('x@y.z', [ME]));
});

test('lookupCommit returns derived metadata for a real commit; byAuthor honors the allowlist', () => {
  const dir = initRepo();
  try {
    const sha = commit(dir, { email: ME, message: 'add login', dateISO: '2024-06-12T10:00:00Z' });
    const res = lookupCommit(dir, sha, [ME]);
    assert.equal(res.resolved, true);
    assert.equal(res.authorEmail, ME);
    assert.equal(res.byAuthor, true);
    assert.equal(res.subject, 'add login');
    assert.ok(/^[0-9a-f]+$/.test(res.shortSha), 'shortSha is lowercase hex');
    assert.ok(!Number.isNaN(new Date(res.dateISO).getTime()), 'dateISO is a valid ISO date');
    // byAuthor is false when the email is not in the list (or list omitted)
    assert.equal(lookupCommit(dir, sha, [OTHER]).byAuthor, false);
    assert.equal(lookupCommit(dir, sha).byAuthor, false);
  } finally {
    cleanup(dir);
  }
});

test('lookupCommit reports a non-authored commit as byAuthor=false', () => {
  const dir = initRepo();
  try {
    const sha = commit(dir, { email: OTHER, message: 'third-party fix', dateISO: '2024-06-12T10:00:00Z' });
    const res = lookupCommit(dir, sha, [ME]);
    assert.equal(res.resolved, true);
    assert.equal(res.authorEmail, OTHER);
    assert.equal(res.byAuthor, false);
  } finally {
    cleanup(dir);
  }
});

test('lookupCommit returns a detectable not-found result for an unresolved sha (no throw)', () => {
  const dir = initRepo();
  try {
    commit(dir, { email: ME, message: 'init', dateISO: '2024-06-12T10:00:00Z' });
    const res = lookupCommit(dir, '0000000000000000000000000000000000000000', [ME]);
    assert.equal(res.resolved, false);
    assert.equal(res.byAuthor, false);
  } finally {
    cleanup(dir);
  }
});

test('lookupCommit throws when the path is not a git repository', () => {
  const dir = makeTempDir('hw-notrepo-');
  try {
    assert.throws(() => lookupCommit(dir, 'abcdef0', [ME]), /not a git repository/);
  } finally {
    cleanup(dir);
  }
});

test('commitsInWindow returns only in-window commits authored by the allowlist', () => {
  const dir = initRepo();
  try {
    const inMe = commit(dir, { email: ME, message: 'in window mine', dateISO: '2024-06-12T10:00:00Z' });
    commit(dir, { email: OTHER, message: 'in window theirs', dateISO: '2024-06-13T10:00:00Z' });
    commit(dir, { email: ME, message: 'out of window mine', dateISO: '2024-06-20T10:00:00Z' });

    const got = commitsInWindow(dir, [ME], '2024-06-10T00:00:00Z', '2024-06-16T23:59:59Z');
    assert.equal(got.length, 1);
    assert.equal(got[0].sha, inMe);
    assert.equal(got[0].authorEmail, ME);
  } finally {
    cleanup(dir);
  }
});

test('commitsInWindow returns [] when there are none in range', () => {
  const dir = initRepo();
  try {
    commit(dir, { email: ME, message: 'recent', dateISO: '2024-06-12T10:00:00Z' });
    assert.deepEqual(commitsInWindow(dir, [ME], '2020-01-01T00:00:00Z', '2020-01-07T23:59:59Z'), []);
  } finally {
    cleanup(dir);
  }
});

test('verifyItems — happy path: resolving, authored commits verify with no problems', () => {
  const dir = initRepo();
  try {
    const sha = commit(dir, { email: ME, message: 'ship feature', dateISO: '2024-06-12T10:00:00Z' });
    const config = featuredConfig(dir);
    const items = [{ id: 'i1', repo: 'r', primaryCommit: sha }];
    const { ok, problems, verified } = verifyItems(items, config);
    assert.equal(ok, true);
    assert.equal(problems.length, 0);
    assert.equal(verified.length, 1);
    assert.equal(verified[0].sha, sha);
    assert.equal(verified[0].subject, 'ship feature');
  } finally {
    cleanup(dir);
  }
});

test('verifyItems — a non-authored cited commit is a problem (author gate)', () => {
  const dir = initRepo();
  try {
    const sha = commit(dir, { email: OTHER, message: 'not mine', dateISO: '2024-06-12T10:00:00Z' });
    const { ok, problems } = verifyItems([{ id: 'i1', repo: 'r', commits: [sha] }], featuredConfig(dir));
    assert.equal(ok, false);
    assert.equal(problems.length, 1);
    assert.match(problems[0].reason, /not authored/);
    assert.equal(problems[0].sha, sha);
  } finally {
    cleanup(dir);
  }
});

test('verifyItems — an unresolved cited commit is a problem', () => {
  const dir = initRepo();
  try {
    commit(dir, { email: ME, message: 'init', dateISO: '2024-06-12T10:00:00Z' });
    const fakeSha = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
    const { ok, problems } = verifyItems([{ id: 'i1', repo: 'r', primaryCommit: fakeSha }], featuredConfig(dir));
    assert.equal(ok, false);
    assert.match(problems[0].reason, /does not resolve/);
  } finally {
    cleanup(dir);
  }
});

test('verifyItems — a display-role citation is a problem and NO git read is attempted', () => {
  // The display repo path is NOT a git repo: if verifyItems shelled out to git
  // against it, the recorded reason would be "not a git repository". Because it
  // is guarded BEFORE any git call, the reason names the display violation.
  const nonRepo = makeTempDir('hw-display-');
  try {
    const config = {
      identity: { authorEmails: [ME] },
      repos: [{ label: 'priv', path: nonRepo, resolvedPath: nonRepo, role: 'display' }],
    };
    const { ok, problems } = verifyItems(
      [{ id: 'i1', repo: 'priv', primaryCommit: 'abcdef0' }],
      config
    );
    assert.equal(ok, false);
    assert.match(problems[0].reason, /display/);
    assert.doesNotMatch(problems[0].reason, /not a git repository/);
  } finally {
    cleanup(nonRepo);
  }
});

test('verifyItems — a citation against an unknown repo is a problem', () => {
  const dir = initRepo();
  try {
    const { ok, problems } = verifyItems(
      [{ id: 'i1', repo: 'no-such-repo', primaryCommit: 'abcdef0' }],
      featuredConfig(dir)
    );
    assert.equal(ok, false);
    assert.match(problems[0].reason, /not in config\.repos/);
  } finally {
    cleanup(dir);
  }
});

test('verifyItems — items with no cited commits are skipped, not flagged', () => {
  const dir = initRepo();
  try {
    const { ok, problems, verified } = verifyItems(
      [{ id: 'generic', repo: 'r' }],
      featuredConfig(dir)
    );
    assert.equal(ok, true);
    assert.equal(problems.length, 0);
    assert.equal(verified.length, 0);
  } finally {
    cleanup(dir);
  }
});

test('verifyItems never calls process.exit (returns a verdict object)', () => {
  const dir = initRepo();
  try {
    const result = verifyItems([{ id: 'i1', repo: 'r', primaryCommit: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef' }], featuredConfig(dir));
    assert.equal(typeof result.ok, 'boolean');
    assert.ok(Array.isArray(result.problems));
    assert.ok(Array.isArray(result.verified));
  } finally {
    cleanup(dir);
  }
});

// --- the landed gate: offline default-branch reachability --------------------

/** Rename the current branch to `name` (deterministic across machines whose
 *  `git init` default branch differs). */
function normalizeBranch(dir, name) {
  const current = git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
  if (current !== name) git(dir, ['branch', '-m', name]);
}

test('defaultBranchRefs — a conventional local main is the default branch', () => {
  const dir = initRepo();
  try {
    commit(dir, { email: ME, message: 'first', dateISO: '2024-06-12T10:00:00Z' });
    normalizeBranch(dir, 'main');
    assert.deepEqual(defaultBranchRefs(dir), ['refs/heads/main']);
  } finally {
    cleanup(dir);
  }
});

test('defaultBranchRefs — a single local branch of ANY name is the default branch', () => {
  const dir = initRepo();
  try {
    commit(dir, { email: ME, message: 'first', dateISO: '2024-06-12T10:00:00Z' });
    normalizeBranch(dir, 'trunk');
    assert.deepEqual(defaultBranchRefs(dir), ['refs/heads/trunk']);
  } finally {
    cleanup(dir);
  }
});

test('defaultBranchRefs — multiple non-conventional branches with no origin -> [] (undeterminable)', () => {
  const dir = initRepo();
  try {
    commit(dir, { email: ME, message: 'first', dateISO: '2024-06-12T10:00:00Z' });
    normalizeBranch(dir, 'trunk');
    git(dir, ['branch', 'scratch']);
    assert.deepEqual(defaultBranchRefs(dir), []);
  } finally {
    cleanup(dir);
  }
});

test('defaultBranchRefs — origin/HEAD recorded at clone wins, remote-tracking + local refs both returned', () => {
  const src = initRepo();
  const dst = makeTempDir('hw-git-clone-');
  try {
    commit(src, { email: ME, message: 'first', dateISO: '2024-06-12T10:00:00Z' });
    normalizeBranch(src, 'trunk');
    git(src, ['clone', '-q', src, join(dst, 'clone')]);
    const clone = join(dst, 'clone');
    // A second local branch, so neither the main/master fallback nor the
    // single-branch fallback could explain the result — only origin/HEAD can.
    git(clone, ['branch', 'scratch']);
    assert.deepEqual(defaultBranchRefs(clone), ['refs/remotes/origin/trunk', 'refs/heads/trunk']);
  } finally {
    cleanup(src, dst);
  }
});

test('defaultBranchRefs — a DANGLING origin/HEAD falls through to the main fallback', () => {
  // After a remote default-branch rename plus a pruning fetch, refs/remotes/origin/HEAD
  // can still name the old branch: `git symbolic-ref` reports that target happily even
  // though nothing resolves it. Trusting the name would skip the main/master fallback
  // and strand a repo whose main is present, aborting an honest shipped build.
  const dir = initRepo();
  try {
    commit(dir, { email: ME, message: 'first', dateISO: '2024-06-12T10:00:00Z' });
    normalizeBranch(dir, 'main');
    git(dir, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
    git(dir, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/master']);
    assert.equal(
      git(dir, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']).trim(),
      'refs/remotes/origin/master',
      'precondition: the dangling symbolic ref still reports its missing target'
    );
    assert.deepEqual(defaultBranchRefs(dir), ['refs/remotes/origin/main', 'refs/heads/main']);
  } finally {
    cleanup(dir);
  }
});

test('verifyItems — a default-branch commit verifies landed: true', () => {
  const dir = initRepo();
  try {
    const sha = commit(dir, { email: ME, message: 'landed work', dateISO: '2024-06-12T10:00:00Z' });
    normalizeBranch(dir, 'main');
    const { ok, verified } = verifyItems([{ id: 'i1', repo: 'r', primaryCommit: sha }], featuredConfig(dir));
    assert.equal(ok, true);
    assert.equal(verified[0].landed, true);
  } finally {
    cleanup(dir);
  }
});

test('verifyItems — an authored commit only on an unmerged branch is landed: false but still a verified receipt', () => {
  const dir = initRepo();
  try {
    commit(dir, { email: ME, message: 'base', dateISO: '2024-06-12T10:00:00Z' });
    normalizeBranch(dir, 'main');
    git(dir, ['checkout', '-q', '-b', 'feat']);
    const stranded = commit(dir, { email: ME, message: 'real, unmerged', dateISO: '2024-06-12T11:00:00Z' });
    git(dir, ['checkout', '-q', 'main']);
    const { ok, problems, verified } = verifyItems([{ id: 'i1', repo: 'r', primaryCommit: stranded }], featuredConfig(dir));
    // NOT a problem (the commit is real and yours) — the honest state is
    // landed: false, and the receipt survives for the downgraded item.
    assert.equal(ok, true);
    assert.equal(problems.length, 0);
    assert.equal(verified[0].landed, false);
    assert.equal(verified[0].sha, stranded);
    assert.ok(verified[0].shortSha, 'receipt metadata survives the unlanded verdict');
  } finally {
    cleanup(dir);
  }
});

test('verifyItems — a commit on the remote-tracking default branch is landed even when the local head is behind', () => {
  // The everyday PR state: merged remotely, fetched, local default branch not
  // yet fast-forwarded. Reachability from EITHER ref of the default branch counts.
  const src = initRepo();
  const dst = makeTempDir('hw-git-behind-');
  try {
    commit(src, { email: ME, message: 'base', dateISO: '2024-06-12T10:00:00Z' });
    normalizeBranch(src, 'main');
    git(src, ['clone', '-q', src, join(dst, 'clone')]);
    const clone = join(dst, 'clone');
    const merged = commit(src, { email: ME, message: 'merged upstream', dateISO: '2024-06-12T11:00:00Z' });
    git(clone, ['fetch', '-q', 'origin']); // local file fetch — no network
    const { ok, verified } = verifyItems([{ id: 'i1', repo: 'r', primaryCommit: merged }], featuredConfig(clone));
    assert.equal(ok, true);
    assert.equal(verified[0].landed, true);
  } finally {
    cleanup(src, dst);
  }
});

test('verifyItems — landed is null (unverifiable) when no default branch is determinable', () => {
  const dir = initRepo();
  try {
    const sha = commit(dir, { email: ME, message: 'work', dateISO: '2024-06-12T10:00:00Z' });
    normalizeBranch(dir, 'trunk');
    git(dir, ['branch', 'scratch']);
    const { ok, verified } = verifyItems([{ id: 'i1', repo: 'r', primaryCommit: sha }], featuredConfig(dir));
    assert.equal(ok, true, 'verifyItems reports the fact; the caller owns any abort');
    assert.equal(verified[0].landed, null);
  } finally {
    cleanup(dir);
  }
});
