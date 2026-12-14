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
  };
}

function sameTarget(a, b) {
  if (!a || !b || !a.check || a.check !== b.check || a.session !== b.session || a.agent !== b.agent) return false;
  if (a.branch && b.branch && a.branch !== b.branch) return false;
  if (a.folder && b.folder && a.folder !== b.folder) return false;
  // A matching branch or worktree is required. A command alone is not enough to say two runs
  // checked the same revision when the record cannot place either one.
  return !!((a.branch && b.branch) || (a.folder && b.folder));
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

function hasReceipt(event) {
  const ref = event?.refs?.[0];
  if (!ref || typeof ref.src !== 'string' || !ref.src) return false;
  if (typeof ref.sha === 'string' && ref.sha) return true;
  return Number.isInteger(ref.off) && ref.off >= 0 && Number.isInteger(ref.len) && ref.len > 0
    && typeof ref.digest === 'string' && !!ref.digest;
}

function eventIndex(history) {
  const sessions = new Map((history?.sessions ?? []).map((session) => [session.key, session]));
  const start = history?.window?.startT;
  const end = history?.window?.endT;
  const eligible = (event) => {
    const session = sessions.get(event?.session);
    return session?.private === false && Number.isFinite(event?.t)
      && (!Number.isFinite(start) || event.t >= start)
      && (!Number.isFinite(end) || event.t < end)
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
  const lastEdit = new Map();
  for (const event of history.events) {
    if (isSuccessfulEdit(event)) lastEdit.set(event.session,
      Math.max(lastEdit.get(event.session) ?? -Infinity, completedTime(event)));
  }
  const auxiliary = [];
  for (const event of byId.values()) {
    if (testIds.has(event.id)) continue;
    const result = auxiliaryCheckResult(event);
    if (!result) continue;
    const state = result === 'failed' ? 'failed' : lastEdit.get(event.session) >= event.t ? 'stale' : 'current';
    auxiliary.push({ event, target: target(history, event), row: { kind: 'auxiliary-check', state,
      result, sessionId: event.session, stepId: event.id, at: event.at ?? null } });
  }
  return [...testRuns, ...auxiliary].sort((a, b) => completedTime(a.event, a.row.at) - completedTime(b.event, b.row.at));
}

function isRecovered(latest, prior) {
  if (!latest || !PASS.has(latest.row.result) || latest.row.state !== 'current') return false;
  const failures = prior.filter((candidate) => candidate?.row.state === 'failed');
  if (!failures.length) return true;
  const lastFailureEnd = Math.max(...failures.map((candidate) => completedTime(candidate.event, candidate.row.at)));
  return eventTime(latest.event, latest.row.at) > lastFailureEnd;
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
  const recovered = isRecovered(latest, [evidence, ...matches.filter((candidate) => candidate !== latest)]) ? latest : null;
  return { recovered, latest };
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
    return {
      kind, session: row.sessionId, event: row.stepId, at: row.at ?? null,
      state: recovered ? 'recovered' : 'open',
      note: recovered
        ? 'A success claim was linked to a recorded failed check; the same check passed later on the same recorded branch or worktree.'
        : 'A success claim was linked to a recorded failed check.',
      evidenceEvent: evidence?.id ?? null,
      laterEvent: recovered?.row.stepId ?? later.latest?.row.stepId ?? null,
      next: recovered
        ? 'Confirm no later edit made the passing run stale.'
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
    const recovered = isRecovered(latest, [first, ...after.filter((candidate) => candidate !== latest)]) ? latest : null;
    out.push({
      kind: 'failed-recovery', session: first.row.sessionId, event: first.row.stepId, at: first.row.at ?? null,
      state: recovered ? 'recovered' : 'open',
      note: recovered
        ? 'A recorded check failed, then the same check passed on the same recorded branch or worktree.'
        : !latest ? 'A recorded check failed. No matching later run was found in this session and window.'
          : latest.row.state === 'stale' ? 'A matching retry passed, then another edit made that result stale.'
          : latest.row.state === 'failed' ? 'The first check and the latest matching retry both failed.'
          : 'A recorded check failed. The result of the latest matching retry was unreadable.',
      evidenceEvent: first.row.stepId,
      laterEvent: latest?.row.stepId ?? null,
      next: recovered
        ? 'Confirm no later edit made the passing run stale.'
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
  const byId = eventIndex(history);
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
