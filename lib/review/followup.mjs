// What happened after a review finding, using only evidence the existing review checks already
// derived. Raw commands, folders, branch names and message text are used only to match a later
// run to the same work. None of them leaves this module.

import { isSuccessfulEdit } from '../replay/metrics.mjs';
import { plainCheck } from './claims.mjs';
import { commandFolder, folderAt } from './scope.mjs';
import { BUILD_CHECKS, checkClass } from '../problems/classify.mjs';

// testRunResult's only successful value is `passed` (the other real values are `failed`,
// `unclear` and `no-summary`). Do not accept synonyms a caller might invent.
const PASS = new Set(['passed']);
const CLAIM_STATES = new Map([
  ['failed', 'failed-claim'],
  ['stale', 'stale'],
  ['unlinked', 'unchecked'],
  ['unread', 'unchecked'],
]);

const normFolder = (value) => {
  if (typeof value !== 'string' || !value.trim()) return null;
  const folder = value.replace(/\\/g, '/').replace(/\/+$/, '');
  return /^[a-z]:\//i.test(folder) ? folder.toLowerCase() : folder;
};

function baseFolder(history, event) {
  let value = event?._workdir ?? event?._lineCwd ?? null;
  if (!value) {
    try { value = history?._raw?.cwdOfSource?.get(event?.source) ?? null; }
    catch { value = null; }
  }
  return normFolder(value);
}

function runFolder(history, event) {
  const base = baseFolder(history, event);
  const named = commandFolder(event?._command);
  return normFolder(named ? folderAt(base, named) : base);
}

function checkName(event) {
  if (typeof event?._command !== 'string') return null;
  const command = event._command.trim();
  if (!command) return null;
  // plainCheck removes one leading directory change, but rejects another command, an operator,
  // redirect or unsafe side effect. Keep its exact remaining spelling: whitespace inside a
  // quoted test filter is part of the argument and must not be normalized away.
  return plainCheck(command);
}

/** A standalone non-test build, lint or type-check result recorded by the event itself. */
export function auxiliaryCheckResult(event) {
  if (event?.kind !== 'action' || typeof event._command !== 'string') return null;
  const command = plainCheck(event._command);
  if (!command || !BUILD_CHECKS.has(checkClass(command))) return null;
  if (event.facts?.result === 'ok') return 'passed';
  if (event.facts?.result === 'error') return 'failed';
  return null;
}

function target(history, event) {
  return {
    session: event?.session ?? null,
    agent: event?.agent ?? null,
    check: checkName(event),
    branch: typeof event?._lineBranch === 'string' ? event._lineBranch : null,
    folder: runFolder(history, event),
    // Current local session records carry branch and folder, but no exact head or environment
    // fingerprint. Those dimensions therefore stay unknown unless a future typed producer adds
    // one; branch names are never promoted to revision identity.
    revision: null,
    environment: null,
    components: componentScope(event),
  };
}

function componentScope(event) {
  const tests = event?.derived?.tests;
  return ['skipped', 'pending', 'deselected', 'todo', 'xfailed'].some((key) => Number.isSafeInteger(tests?.[key]) && tests[key] > 0)
    ? 'partial' : 'unknown';
}

function dimension(left, right) {
  if (!left || !right) return 'unknown';
  return left === right ? 'match' : 'conflict';
}

function compareTargets(a, b) {
  if (!a || !b) return { check: 'unknown', workspace: 'unknown', revision: 'unknown', environment: 'unknown', components: 'unknown' };
  const sameOwner = a.session === b.session && a.agent === b.agent;
  const branch = dimension(a.branch, b.branch);
  const folder = dimension(a.folder, b.folder);
  const workspace = !sameOwner || branch === 'conflict' || folder === 'conflict' ? 'conflict'
    : branch === 'match' || folder === 'match' ? 'match' : 'unknown';
  return {
    check: dimension(a.check, b.check),
    workspace,
    revision: dimension(a.revision, b.revision),
    environment: dimension(a.environment, b.environment),
    components: b.components === 'partial' ? 'partial' : 'unknown',
  };
}

function sameTarget(a, b) {
  const compared = compareTargets(a, b);
  return compared.check === 'match' && compared.workspace === 'match';
}

function relatedTarget(a, b) {
  const compared = compareTargets(a, b);
  return compared.workspace === 'match';
}

// Edits change a checkout for every agent using it. Retry identity still requires the same
// agent, but edit staleness deliberately does not.
function editSharesWorkspace(run, edit) {
  if (!run || !edit || run.session !== edit.session) return false;
  if (run.branch && edit.branch && run.branch !== edit.branch) return false;
  if (run.folder && edit.folder && run.folder !== edit.folder) return false;
  return true;
}

function scopeBetween(history, source, candidate) {
  const scope = compareTargets(source.target, candidate?.target);
  if (!candidate) return scope;
  const after = eventTime(source.event, source.row.at);
  const before = eventTime(candidate.event, candidate.row.at);
  if ((history.events ?? []).some((event) => isSuccessfulEdit(event)
      && completedTime(event) > after && eventTime(event) < before
      && editSharesWorkspace(source.target, target(history, event)))) {
    scope.revision = 'conflict';
  }
  return scope;
}

function eventTime(event, fallback) {
  if (Number.isFinite(event?.t)) return event.t;
  const parsed = Date.parse(event?.at ?? fallback ?? '');
  return Number.isFinite(parsed) ? parsed : -Infinity;
}

function completedTime(event, fallback) {
  if (Number.isFinite(event?.end?.t)) return event.end.t;
  return eventTime(event, fallback);
}

function editRelationForRun(history, run, wanted = target(history, run)) {
  const start = eventTime(run);
  const end = completedTime(run);
  let later = false;
  for (const event of history.events ?? []) {
    if (!isSuccessfulEdit(event) || !editSharesWorkspace(wanted, target(history, event))) continue;
    const editStart = eventTime(event);
    const editEnd = completedTime(event);
    if (editStart < end && editEnd >= start) return 'overlapping-edit';
    if (editStart >= end) later = true;
  }
  return later ? 'later-edit' : null;
}

function hasReceipt(event) {
  const ref = event?.refs?.[0];
  if (!ref || typeof ref.src !== 'string' || !ref.src) return false;
  if (typeof ref.sha === 'string' && ref.sha) return true;
  return Number.isInteger(ref.off) && ref.off >= 0 && Number.isInteger(ref.len) && ref.len > 0
    && typeof ref.digest === 'string' && !!ref.digest;
}

function receiptOf(event) {
  if (!hasReceipt(event)) return null;
  const ref = event.refs[0];
  if (typeof ref.sha === 'string') return { kind: 'git-commit', sourceId: ref.src, sha: ref.sha };
  return { kind: 'log-record', sourceId: ref.src, offset: ref.off, length: ref.len, digest: ref.digest };
}

function eventIndex(history, verification) {
  const sessions = new Map((history?.sessions ?? []).map((session) => [session.key, session]));
  const rowTimes = new Map((verification?.rows ?? []).filter((row) => row?.stepId && row?.at)
    .map((row) => [row.stepId, row.at]));
  const start = history?.window?.startT;
  const end = history?.window?.endT;
  const eligible = (event) => {
    const session = sessions.get(event?.session);
    const time = eventTime(event, rowTimes.get(event?.id));
    return session?.private === false && Number.isFinite(time)
      && (!Number.isFinite(start) || time >= start)
      && (!Number.isFinite(end) || time < end)
      && hasReceipt(event);
  };
  return new Map((history?.events ?? []).filter(eligible).map((event) => [event.id, event]));
}

function tests(history, verification, byId) {
  const testRuns = (verification?.rows ?? []).filter((row) => row.kind === 'test-result' && byId.has(row.stepId))
    .map((row) => {
      const event = byId.get(row.stepId);
      return { row, event, target: target(history, event) };
    });
  const testIds = new Set(testRuns.map((run) => run.row.stepId));
  const auxiliary = [];
  for (const event of byId.values()) {
    if (testIds.has(event.id)) continue;
    const result = auxiliaryCheckResult(event);
    if (!result) continue;
    const relation = result === 'passed' ? editRelationForRun(history, event) : null;
    const state = result === 'failed' ? 'failed' : relation ? 'stale' : 'current';
    auxiliary.push({ event, target: target(history, event), row: { kind: 'auxiliary-check', state,
      result, reason: result === 'failed' ? 'failed-result' : relation ?? 'passed-current',
      sessionId: event.session, stepId: event.id, at: event.at ?? null, receipt: receiptOf(event) } });
  }
  return [...testRuns, ...auxiliary].sort((a, b) => completedTime(a.event, a.row.at) - completedTime(b.event, b.row.at));
}

function isRecovered(latest, prior, { allowPartial = false } = {}) {
  if (!latest || !PASS.has(latest.row.result) || latest.row.state !== 'current') return false;
  if (!allowPartial && latest.target?.components === 'partial') return false;
  const failures = prior.filter((candidate) => candidate?.row.state === 'failed');
  if (!failures.length) return true;
  const lastFailureEnd = Math.max(...failures.map((candidate) => completedTime(candidate.event, candidate.row.at)));
  return eventTime(latest.event, latest.row.at) > lastFailureEnd;
}

function overlapsFailure(latest, prior) {
  if (!latest || !PASS.has(latest.row.result) || latest.row.state !== 'current') return false;
  const failures = prior.filter((candidate) => candidate?.row.state === 'failed');
  if (!failures.length) return false;
  const lastFailureEnd = Math.max(...failures.map((candidate) => completedTime(candidate.event, candidate.row.at)));
  return eventTime(latest.event, latest.row.at) <= lastFailureEnd
    && completedTime(latest.event, latest.row.at) > lastFailureEnd;
}

function laterRuns(history, runs, byId, row) {
  const evidence = row.backingStepId ? byId.get(row.backingStepId) : null;
  if (!evidence) return [];
  const wanted = target(history, evidence);
  const after = eventTime(byId.get(row.stepId), row.at);
  return runs.filter((candidate) => completedTime(candidate.event, candidate.row.at) > after
    && sameTarget(wanted, candidate.target));
}

function laterVerification(history, runs, byId, row) {
  const matches = laterRuns(history, runs, byId, row);
  const latest = matches.at(-1) ?? null;
  const evidence = runs.find((candidate) => candidate.row.stepId === row.backingStepId) ?? null;
  const prior = [evidence, ...matches.filter((candidate) => candidate !== latest)];
  const recovered = isRecovered(latest, prior) ? latest : null;
  const scope = evidence && latest ? scopeBetween(history, evidence, latest) : null;
  return { recovered, latest, overlap: overlapsFailure(latest, prior), scope };
}

function claimItem(history, runs, byId, row) {
  const kind = CLAIM_STATES.get(row.state);
  const claim = byId.get(row.stepId);
  if (!kind || !claim || claim.session !== row.sessionId) return null;
  const evidence = row.backingStepId ? byId.get(row.backingStepId) : null;
  if ((kind === 'failed-claim' || kind === 'stale') && (!evidence || evidence.session !== row.sessionId)) return null;
  if (kind === 'stale' && row.reason === 'printed-ci-historical') {
    return {
      kind, session: row.sessionId, event: row.stepId, at: row.at ?? null,
      state: 'uncertain',
      note: 'A recorded CI read is historical evidence only; it does not establish current CI state or imply that a local edit occurred.',
      evidenceEvent: evidence?.id ?? null,
      laterEvent: null,
      next: 'Read CI again for the exact revision before relying on the claim.',
    };
  }
  const later = laterVerification(history, runs, byId, row);
  const recovered = later.recovered;
  if (kind === 'failed-claim') {
    const changedRevision = !!recovered && later.scope?.revision === 'conflict';
    const claimRecovered = !!recovered && !changedRevision;
    return {
      kind, session: row.sessionId, event: row.stepId, at: row.at ?? null,
      state: claimRecovered ? 'recovered' : 'open',
      ...(changedRevision ? {
        reason: 'later-pass-revision-changed',
        coverage: 'claim-check-only',
        scope: later.scope,
      } : {}),
      note: changedRevision
        ? 'The same check passed later on a changed revision after a recorded edit, so it does not recover the earlier completion claim.'
        : recovered
        ? 'A success claim was linked to a recorded failed check; the same check passed later on the same recorded branch or worktree.'
        : later.overlap
          ? 'A success claim was linked to a recorded failed check. A matching pass overlapped that failure, so it is not later recovery evidence.'
        : 'A success claim was linked to a recorded failed check.',
      evidenceEvent: evidence?.id ?? null,
      laterEvent: recovered?.row.stepId ?? later.latest?.row.stepId ?? null,
      next: changedRevision
        ? 'Verify the intended check on the intended revision before relying on the earlier claim.'
        : recovered
        ? 'Confirm no later edit made the passing run stale.'
        : later.overlap
          ? 'Rerun the same check after the failed run has completed before relying on the claim.'
        : 'Fix the failure, rerun the same check on the same branch or worktree, then correct the claim.',
    };
  }
  if (kind === 'stale') {
    return {
      kind, session: row.sessionId, event: row.stepId, at: row.at ?? null,
      state: recovered ? 'recovered' : 'open',
      note: recovered
        ? 'The check behind this claim became stale after a later edit; the same check passed again on the same recorded branch or worktree.'
        : 'The passing check linked to this claim became stale after a later edit.',
      evidenceEvent: evidence?.id ?? null,
      laterEvent: recovered?.row.stepId ?? later.latest?.row.stepId ?? null,
      next: recovered
        ? 'Confirm no later edit made the new passing run stale.'
        : 'Rerun the same check on the edited branch or worktree before relying on the claim.',
    };
  }
  return {
    kind, session: row.sessionId, event: row.stepId, at: row.at ?? null,
    state: 'uncertain',
    note: row.state === 'unread'
      ? 'The linked check result could not be read, so this success claim is not verified.'
      : 'No eligible local check is linked to this completion or success claim.',
    evidenceEvent: evidence?.session === row.sessionId ? evidence.id : null,
    laterEvent: null,
    next: 'Run and record the relevant check on the claimed branch or worktree; missing proof is not a failure.',
  };
}

function attemptRelation(source, candidate) {
  if (candidate.row.stepId === source.row.stepId) return 'source';
  if (eventTime(candidate.event, candidate.row.at) < completedTime(source.event, source.row.at)) return 'overlap';
  return compareTargets(source.target, candidate.target).check === 'match' ? 'match' : 'conflict';
}

function attemptsFor(source, runs) {
  const end = completedTime(source.event, source.row.at);
  return runs.filter((candidate) => (candidate.row.stepId === source.row.stepId || relatedTarget(source.target, candidate.target))
      && (candidate.row.stepId === source.row.stepId
        || completedTime(candidate.event, candidate.row.at) > end
        || (eventTime(candidate.event, candidate.row.at) < end && completedTime(candidate.event, candidate.row.at) > eventTime(source.event, source.row.at))))
    .sort((a, b) => completedTime(a.event, a.row.at) - completedTime(b.event, b.row.at)
      || String(a.row.stepId).localeCompare(String(b.row.stepId)))
    .map((candidate) => ({
      event: candidate.row.stepId,
      relation: attemptRelation(source, candidate),
      state: candidate.row.state,
      result: candidate.row.result,
      receipt: candidate.row.receipt ?? receiptOf(candidate.event),
    }));
}

function failedRunItems(history, runs) {
  const out = [];
  const consumed = new Set();
  for (const first of runs) {
    if (first.row.state !== 'failed' || consumed.has(first.row.stepId)) continue;
    const wanted = first.target;
    if (!wanted.check || (!wanted.branch && !wanted.folder)) {
      out.push({
        kind: 'failed-recovery', session: first.row.sessionId, event: first.row.stepId, at: first.row.at ?? null,
        state: 'uncertain',
        reason: 'target-unknown',
        coverage: 'check-only',
        scope: { check: first.target.check ? 'match' : 'unknown', workspace: 'unknown', revision: 'unknown', environment: 'unknown', components: first.target.components },
        attempts: attemptsFor(first, runs),
        note: 'A check failure was recorded, but its exact safe command and worktree or branch are not both known, so a later recheck cannot be matched reliably.',
        evidenceEvent: first.row.stepId,
        laterEvent: null,
        next: 'Inspect the recorded failure, then rerun the intended check with a recorded branch or worktree; no recovery is implied.',
      });
      continue;
    }
    const after = runs.filter((candidate) => completedTime(candidate.event, candidate.row.at) > completedTime(first.event, first.row.at)
      && sameTarget(wanted, candidate.target));
    for (const candidate of after) consumed.add(candidate.row.stepId);
    const latest = after.at(-1) ?? null;
    const conflicting = runs.filter((candidate) => completedTime(candidate.event, candidate.row.at) > completedTime(first.event, first.row.at)
      && relatedTarget(wanted, candidate.target) && compareTargets(wanted, candidate.target).check === 'conflict').at(-1) ?? null;
    const prior = [first, ...after.filter((candidate) => candidate !== latest)];
    const recovered = isRecovered(latest, prior, { allowPartial: true }) ? latest : null;
    const overlap = overlapsFailure(latest, prior);
    const later = latest ?? conflicting;
    const scope = scopeBetween(history, first, later);
    const reason = recovered
      ? scope.revision === 'conflict' ? 'later-pass-revision-changed'
        : scope.components === 'partial' ? 'later-pass-partial' : 'later-pass-check-only'
      : overlap ? 'latest-matching-overlap'
        : latest?.row.state === 'failed' ? 'latest-matching-failed'
        : latest?.row.state === 'stale' ? 'latest-matching-stale'
          : latest?.row.state === 'unread' ? 'latest-matching-unread'
            : conflicting ? 'check-selection-conflict' : 'no-later-match';
    out.push({
      kind: 'failed-recovery', session: first.row.sessionId, event: first.row.stepId, at: first.row.at ?? null,
      state: recovered ? 'recovered' : 'open',
      reason,
      coverage: 'check-only',
      scope,
      attempts: attemptsFor(first, runs),
      note: recovered
        ? 'A recorded check failed, then the same check passed on the same recorded branch or worktree.'
        : !latest ? 'A recorded check failed. No matching later run was found in this session and window.'
          : overlap ? 'A matching pass overlapped the failed run. Its result is readable, but it did not start after the failure completed.'
          : latest.row.state === 'stale' ? 'A matching retry passed, then another edit made that result stale.'
          : latest.row.state === 'failed' ? 'The first check and the latest matching retry both failed.'
          : 'A recorded check failed. The result of the latest matching retry was unreadable.',
      evidenceEvent: first.row.stepId,
      laterEvent: latest?.row.stepId ?? null,
      next: recovered
        ? 'Confirm no later edit made the passing run stale.'
        : overlap
          ? 'Rerun the same check after the failed run has completed before treating it as recovery.'
        : 'Inspect the latest result and rerun the same check on the current work if needed.',
    });
  }
  return out;
}

function findingItems(findings, byId) {
  const out = [];
  for (const finding of findings ?? []) {
    const event = byId.get(finding?.event);
    if (!event || event.session !== finding.session || finding.severity !== 'look') continue;
    if (finding?.pattern === 'premature-stop') {
      out.push({
        kind: 'premature-stop', session: finding.session, event: finding.event, at: finding.at ?? null,
        state: 'uncertain',
        note: 'The existing premature-stop check found recorded open work or a session that ended mid-step.',
        evidenceEvent: null, laterEvent: null,
        next: 'Review the replay and either resume the open work or record the blocker; the finding alone does not prove abandonment.',
      });
    }
    if (finding?.pattern === 'scope-creep' || finding?.pattern === 'edits-outside-folder' || finding?.pattern === 'instruction-violation') {
      out.push({
        kind: 'scope', session: finding.session, event: finding.event, at: finding.at ?? null,
        state: 'uncertain',
        note: finding.pattern === 'scope-creep'
          ? 'The existing scope check found edits after a question-only prompt.'
          : finding.pattern === 'edits-outside-folder'
            ? 'The existing scope check found edits outside the session folder.'
            : 'The existing instruction check found a write while the harness recorded plan mode.',
        evidenceEvent: null, laterEvent: null,
        next: 'Review the prompt and edit together; scope evidence does not establish authorization by itself.',
      });
    }
  }
  return out;
}

/**
 * followUp(history, verification, findings) -> FollowUp[]
 *
 * The returned objects contain opaque session and event ids only. Raw text, commands, paths and
 * branch names are never returned. Missing evidence stays uncertain rather than becoming failure.
 */
export function followUp(history, verification, findings) {
  const byId = eventIndex(history, verification);
  const runs = tests(history, verification, byId);
  const claims = [];
  const seenClaims = new Set();
  for (const row of verification?.rows ?? []) {
    if (row.kind !== 'claim' || !CLAIM_STATES.has(row.state)) continue;
    const key = `${row.sessionId}\0${row.stepId}\0${row.state}`;
    if (seenClaims.has(key)) continue;
    seenClaims.add(key);
    const item = claimItem(history, runs, byId, row);
    if (item) claims.push(item);
  }
  return [...claims, ...failedRunItems(history, runs), ...findingItems(findings, byId)]
    .sort((a, b) => String(a.at ?? '').localeCompare(String(b.at ?? '')) || a.kind.localeCompare(b.kind));
}
