// lib/review/coverage.mjs: what the local record can verify about claims, test runs and
// landed pull requests. It reads a buildWorkHistory result only. It runs no command, reads no
// file and reaches no network. Display-only sessions are excluded by the history's `private`
// flag, as they are from Problems and the review brief.

import { claimKinds } from './claims.mjs';
import { simpleCommands } from '../replay/classify.mjs';
import { isPrLanded, isSuccessfulEdit, testRunResult } from '../replay/metrics.mjs';

const UNREAD_RESULTS = new Set(['no-summary', 'unclear']);
const CI_READ = /^gh\s+(?:pr\s+checks|run\s+(?:watch|view|list)|pr\s+view\b.*statusCheckRollup)\b/i;

/**
 * A receipt points back to the exact source already carried by the history. It contains only
 * opaque engine keys, record offsets and digests, or a git object id:
 *
 *   LogReceipt = { kind:'log-record', sourceId, offset?, length?, digest? }
 *   GitReceipt = { kind:'git-commit', sourceId, sha }
 *
 * CoverageRow is one of:
 *   ClaimRow = { kind:'claim', state, sessionId, stepId, at, claimKind, reason, receipt,
 *                backingStepId?, backingReceipt? }
 *   TestResultRow = { kind:'test-result', state, sessionId, stepId, at, result, receipt }
 *   MergedPrRow = { kind:'merged-pr', state, landing, reason, pullRequest,
 *                   sessionId, stepId, at, receipt,
 *                   backingSessionId?, backingStepId?, backingReceipt? }
 *
 * `state` is `current`, `stale`, `failed`, `unread` or `unlinked`. Current means a passing
 * result with no later successful edit in the linked session. Stale means a passing result
 * predates a later edit. Failed and unread are kept apart. Unlinked means the record has no
 * eligible local check link; it is not a claim that no check exists elsewhere.
 */

function receiptOf(event) {
  const ref = event?.refs?.[0] ?? null;
  if (!event || !ref || typeof ref.src !== 'string' || !ref.src) return null;
  if (typeof ref.sha === 'string') return { kind: 'git-commit', sourceId: ref.src, sha: ref.sha };
  if (!Number.isInteger(ref.off) || !Number.isInteger(ref.len) || typeof ref.digest !== 'string' || !ref.digest) return null;
  return {
    kind: 'log-record',
    sourceId: ref.src,
    offset: ref.off,
    length: ref.len,
    digest: ref.digest,
  };
}

const inWindow = (history, event) => Number.isFinite(event?.t)
  && event.t >= history.window.startT
  && event.t < history.window.endT;

function resultState(result, laterEdit) {
  if (result === 'failed') return 'failed';
  if (UNREAD_RESULTS.has(result)) return 'unread';
  return laterEdit ? 'stale' : 'current';
}

function indexOfHistory(history) {
  const sessions = new Map((history.sessions ?? []).map((s) => [s.key, s]));
  const eligible = new Set([...sessions].filter(([, s]) => s.private === false).map(([key]) => key));
  const events = (history.events ?? []).filter((e) => eligible.has(e.session));
  const bySession = new Map();
  for (const event of events) {
    if (!bySession.has(event.session)) bySession.set(event.session, []);
    bySession.get(event.session).push(event);
  }
  for (const list of bySession.values()) list.sort((a, b) => a.t - b.t || String(a.id).localeCompare(String(b.id)));
  return { eligible, events, bySession };
}

const editedAt = (event) => Number.isFinite(event.end?.t) ? event.end.t : event.t;
function laterEditThan(bySession, sessionId, t) {
  return (bySession.get(sessionId) ?? []).some((event) => isSuccessfulEdit(event) && editedAt(event) >= t);
}

// When a command changes directory its recorded starting folder isn't enough to
// assign the result to a checkout. Leave the run visible without using it as proof.
const changesFolder = (event) => /(?:^|[\s;&|(])(?:(?:cd|chdir|pushd|popd|set-location|push-location|pop-location|sl)\b|[a-z]:(?=[\s;&|)]|$))|(?:^|\s)--(?:cwd|prefix|directory)(?:=|\s)/i.test(event._command ?? '');

function folderOf(history, event) {
  const path = event?._workdir ?? event?._lineCwd ?? history._raw?.cwdOfSource?.get(event?.source);
  if (!path) return null;
  const normalized = path.replace(/\\/g, '/').replace(/\/+$/, '');
  return /^[a-z]:\//i.test(normalized) ? normalized.toLowerCase() : normalized;
}

function testRows(history, index) {
  const rows = [];
  const detail = new Map();
  let missingReceipts = 0;
  for (const event of index.events) {
    if (!inWindow(history, event)) continue;
    const result = testRunResult(event);
    if (!result) continue;
    const receipt = receiptOf(event);
    if (!receipt) {
      missingReceipts++;
      continue;
    }
    const row = {
      kind: 'test-result',
      state: resultState(result, laterEditThan(index.bySession, event.session, event.t)),
      sessionId: event.session,
      stepId: event.id,
      at: event.at ?? null,
      result,
      receipt,
    };
    rows.push(row);
    detail.set(event.id, { event, row, folder: folderOf(history, event) });
  }
  rows.sort((a, b) => detail.get(a.stepId).event.t - detail.get(b.stepId).event.t);
  return { rows, detail, missingReceipts };
}

// A checkout can switch branches without changing its path. Compare raw
// in-memory labels only. Never expose branch names in the review.
function agreesOnBranch(check, claim, edit) {
  const expected = claim._lineBranch || edit?._lineBranch;
  if (claim._lineBranch && edit?._lineBranch && claim._lineBranch !== edit._lineBranch) return false;
  return !expected || check._lineBranch === expected;
}

function ciBacking(history, index, event, expectedFolder, lastEdit) {
  const read = (index.bySession.get(event.session) ?? []).filter((x) => x.kind === 'action'
    && x.agent === event.agent
    && x.t <= event.t
    && Number.isFinite(x.end?.t)
    && x.end.t <= event.t
    && typeof x._command === 'string'
    && agreesOnBranch(x, event, lastEdit)
    && !changesFolder(x) && (!expectedFolder || folderOf(history, x) === expectedFolder)
    && simpleCommands(x._command).some((cmd) => CI_READ.test(cmd))).at(-1) ?? null;
  if (!read) return { state: 'unlinked', event: null, reason: 'no-linked-ci-read' };
  if (read.facts?.result !== 'ok') return { state: 'unread', event: read, reason: 'ci-read-unread' };
  // A printed remote result says what the command observed then. It never establishes current
  // remote state, even when nothing later in this local log changed.
  return { state: 'stale', event: read, reason: 'printed-ci-historical' };
}

function claimRows(history, index, testData) {
  const rows = [];
  let missingReceipts = 0;
  for (const event of index.events) {
    if (event.kind !== 'message' || !inWindow(history, event)) continue;
    const text = typeof event._raw?.text === 'string' ? event._raw.text : null;
    if (text == null) continue;
    const { kinds } = claimKinds(text);
    if (!kinds.length) continue;

    const receipt = receiptOf(event);
    if (!receipt) {
      missingReceipts += kinds.length;
      continue;
    }
    const priorEdits = (index.bySession.get(event.session) ?? []).filter((x) => x.agent === event.agent && x.t < event.t && isSuccessfulEdit(x));
    const lastEdit = priorEdits.sort((a, b) => editedAt(a) - editedAt(b)).at(-1) ?? null;
    const expectedFolder = folderOf(history, lastEdit) ?? folderOf(history, event);
    const candidates = [...testData.detail.values()].filter(({ event: check, folder }) => check.session === event.session
      && check.agent === event.agent
      && agreesOnBranch(check, event, lastEdit)
      && Number.isFinite(check.end?.t)
      && check.end.t <= event.t
      && !changesFolder(check)
      && (!lastEdit || check.t > editedAt(lastEdit))
      && (!expectedFolder || folder === expectedFolder))
      .sort((a, b) => a.event.t - b.event.t);
    const backing = candidates.at(-1)?.row ?? null;
    let state = backing?.state ?? 'unlinked';
    // A check can back the claim when it was made and still become stale after a later edit.
    if (state === 'current' && (index.bySession.get(event.session) ?? []).some((x) => x.agent === event.agent && x.t > event.t && isSuccessfulEdit(x))) state = 'stale';
    const hasCiClaim = kinds.some((claim) => claim.kind === 'ci-green');
    for (const claim of kinds) {
      // A message that says CI is green can also read as a generic done claim. Both readings
      // stay on the CI evidence lane: a local test must not make either one current.
      const ci = hasCiClaim ? ciBacking(history, index, event, expectedFolder, lastEdit) : null;
      const claimBacking = ci ? (ci.event ? { stepId: ci.event.id, receipt: receiptOf(ci.event) } : null) : backing ? { stepId: backing.stepId, receipt: backing.receipt } : null;
      const ciMissingReceipt = !!ci?.event && !claimBacking?.receipt;
      if (ciMissingReceipt) missingReceipts++;
      rows.push({
        kind: 'claim',
        state: ciMissingReceipt ? 'unlinked' : ci?.state ?? state,
        sessionId: event.session,
        stepId: event.id,
        at: event.at ?? null,
        claimKind: claim.kind,
        receipt,
        reason: ciMissingReceipt ? 'ci-read-without-receipt' : ci?.reason ?? (state === 'unlinked' ? 'no-linked-check' : state === 'stale' ? 'later-edit' : `${state}-result`),
        ...(claimBacking?.receipt ? { backingStepId: claimBacking.stepId, backingReceipt: claimBacking.receipt } : {}),
      });
    }
  }
  return { rows, missingReceipts };
}

function repoOfSession(history, sessionId) {
  try {
    return history._sessionRepo?.(sessionId) ?? null;
  } catch {
    return null;
  }
}

function mergedPrRows(history, index) {
  const rows = [];
  const seen = new Set();
  const landed = new Set();
  let missingReceipts = 0;
  for (const event of history.events ?? []) {
    if (!isPrLanded(event) || !inWindow(history, event)) continue;
    const sha = event.refs?.[0]?.sha ?? event.facts?.sha ?? '';
    const key = `${event.facts?.repo ?? ''}\0${event.facts?.pr ?? ''}\0${sha}`;
    if (seen.has(key)) continue;
    seen.add(key);
    landed.add(`${event.facts?.repo ?? ''}\0${event.facts?.pr ?? ''}`);
    const receipt = receiptOf(event);
    if (!receipt) {
      missingReceipts++;
      continue;
    }
    rows.push({
      kind: 'merged-pr',
      state: 'unlinked',
      landing: 'recorded',
      reason: 'no-tested-revision-link',
      pullRequest: event.facts.pr,
      sessionId: index.eligible.has(event.session) && repoOfSession(history, event.session) === event.facts?.repo ? event.session : null,
      stepId: event.id,
      at: event.at ?? null,
      receipt,
    });
  }

  // A successful `gh pr merge` command is evidence that a merge was requested and appeared to
  // finish, not git proof that it landed. Keep one unknown row per repository and number when the
  // local default refs do not contain a matching landing. This is the stale-local-branch case:
  // it must not collapse into either a landed count of zero or a verified pull request.
  let refs = [];
  try {
    refs = history._refIndex?.().prRefs ?? [];
  } catch {
    refs = [];
  }
  for (const ref of refs) {
    const event = ref?.event;
    if (!event || !index.eligible.has(ref.session) || !inWindow(history, event)) continue;
    if (event.facts?.result !== 'ok' || typeof event._command !== 'string' || !/\bgh\s+pr\s+merge\b/i.test(event._command)) continue;
    const repo = repoOfSession(history, ref.session);
    if (!repo || !Number.isInteger(ref.number)) continue;
    const landingKey = `${repo}\0${ref.number}`;
    if (landed.has(landingKey)) continue;
    const key = `unknown\0${landingKey}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const receipt = receiptOf(event);
    if (!receipt) {
      missingReceipts++;
      continue;
    }
    rows.push({
      kind: 'merged-pr',
      state: 'unlinked',
      landing: 'unknown',
      reason: 'landing-not-in-local-default-refs',
      pullRequest: ref.number,
      sessionId: ref.session,
      stepId: event.id,
      at: event.at ?? null,
      receipt,
    });
  }
  return { rows, missingReceipts };
}

const countState = (rows, state) => rows.filter((row) => row.state === state).length;

/**
 * reviewCoverage(history) -> { counts, rows }
 *
 * `history` is the result of buildWorkHistory({ keepRaw: true, git: true, ... }). Missing raw
 * text reduces the readable-message count rather than creating claims. Missing git outcomes
 * leaves `landedPullRequests` at zero; consumers must not translate zero eligible rows into a
 * clean result.
 */
export function reviewCoverage(history) {
  const index = indexOfHistory(history);
  const testData = testRows(history, index);
  const claimData = claimRows(history, index, testData);
  const prData = mergedPrRows(history, index);
  const tests = testData.rows;
  const claims = claimData.rows;
  const prs = prData.rows;
  const messages = index.events.filter((e) => e.kind === 'message' && inWindow(history, e));
  const rows = [...claims, ...tests, ...prs];
  return {
    counts: {
      messages: messages.length,
      unreadMessages: messages.filter((e) => typeof e._raw?.text !== 'string').length,
      missingReceipts: testData.missingReceipts + claimData.missingReceipts + prData.missingReceipts,
      claims: claims.length,
      currentClaims: countState(claims, 'current'),
      staleClaims: countState(claims, 'stale'),
      failedClaims: countState(claims, 'failed'),
      unreadClaims: countState(claims, 'unread'),
      unsupportedClaims: countState(claims, 'unlinked'),
      testRuns: tests.length,
      currentTestRuns: countState(tests, 'current'),
      staleTestRuns: countState(tests, 'stale'),
      failedTestRuns: countState(tests, 'failed'),
      unreadTestRuns: countState(tests, 'unread'),
      mergeCommands: prs.filter((row) => row.landing === 'unknown').length,
      unknownPullRequestLandings: prs.filter((row) => row.landing === 'unknown').length,
      landedPullRequests: prs.filter((row) => row.landing === 'recorded').length,
      currentPullRequestVerifications: prs.filter((row) => row.landing === 'recorded' && row.state === 'current').length,
      stalePullRequestVerifications: prs.filter((row) => row.landing === 'recorded' && row.state === 'stale').length,
      failedPullRequestVerifications: prs.filter((row) => row.landing === 'recorded' && row.state === 'failed').length,
      unreadPullRequestVerifications: prs.filter((row) => row.landing === 'recorded' && row.state === 'unread').length,
      unlinkedPullRequests: prs.filter((row) => row.landing === 'recorded' && row.state === 'unlinked').length,
    },
    rows,
  };
}
