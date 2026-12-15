// Deterministic routing over a private review snapshot. This module does not judge new findings,
// sample audits, accept model advice or mutate the report. It only identifies the few states the
// report's typed local evidence can settle without another reading.

import { PAGE_IDS } from '../view/page-link.mjs';

const REVIEW_SCHEMA = 'honestweek.review/1';
const FINDING_KEY = /^pf-[a-p]{12}$/;
const VERSION = /^[a-p]{24}$/;
const LOG_DIGEST = /^[a-p]{16}$/;
const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const EVIDENCE = new Set(['recorded', 'derived', 'inferred', 'missing']);
const SEVERITY = new Set(['look', 'note']);

const PERFORMANCE_SIGNALS = Object.freeze({
  'cache-miss': Object.freeze({
    evidence: 'derived',
    rule: 'usage.call; the cause is inferred from the pause',
  }),
  overthinking: Object.freeze({
    evidence: 'derived',
    rule: 'usage.call, problems.output-per-call',
  }),
  'oversized-tool-output': Object.freeze({
    evidence: 'inferred',
    rule: 'cost.step',
  }),
});

const HUMAN = Object.freeze({
  useful: Object.freeze({ disposition: 'confirmed', reason: 'human-useful', manual: false }),
  routine: Object.freeze({ disposition: 'expected', reason: 'human-routine', manual: false }),
  wrong: Object.freeze({ disposition: 'wrong', reason: 'human-wrong', manual: false }),
  unsure: Object.freeze({ disposition: 'needs-review', reason: 'human-unsure', manual: true }),
});

const iso = (value) => typeof value === 'string' && Number.isFinite(Date.parse(value))
  && new Date(value).toISOString() === value;

function validReceipt(receipt) {
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt) || !PAGE_IDS.session.test(receipt.sourceId ?? '')) return false;
  if (receipt.kind === 'git-commit') return SHA.test(receipt.sha ?? '');
  return receipt.kind === 'log-record'
    && Number.isSafeInteger(receipt.offset) && receipt.offset >= 0
    && Number.isSafeInteger(receipt.length) && receipt.length > 0
    && LOG_DIGEST.test(receipt.digest ?? '');
}

function sameReceipt(left, right) {
  if (!validReceipt(left) || !validReceipt(right) || left.kind !== right.kind || left.sourceId !== right.sourceId) return false;
  if (left.kind === 'git-commit') return left.sha === right.sha;
  return left.offset === right.offset && left.length === right.length && left.digest === right.digest;
}

function fullWindow(report) {
  if (report?.schema !== REVIEW_SCHEMA || report.limited === true || !report.window ||
      !DAY.test(report.window.from ?? '') || !DAY.test(report.window.to ?? '') ||
      report.window.from > report.window.to || typeof report.window.timezone !== 'string' || !report.window.timezone) return false;
  const skipped = report.skipped;
  if (skipped === 0) return true;
  if (!skipped || typeof skipped !== 'object' || Array.isArray(skipped)) return false;
  const allowed = new Set(['outsideConfiguredRepos', 'outsideWindow', 'notWrittenSinceBeforeWindow']);
  return Object.entries(skipped).every(([key, value]) => Number.isSafeInteger(value) && value >= 0
    && (value === 0 || allowed.has(key)));
}

function projectMembership(report) {
  const count = new Map();
  if (!Array.isArray(report?.projects)) return count;
  for (const project of report.projects) {
    if (!Array.isArray(project?.sessions)) continue;
    for (const session of new Set(project.sessions.filter((value) => typeof value === 'string'))) {
      count.set(session, (count.get(session) ?? 0) + 1);
    }
  }
  return count;
}

function traceIndex(report) {
  const index = new Map();
  for (const trace of Array.isArray(report?.trace) ? report.trace : []) {
    if (!trace || typeof trace.event !== 'string') continue;
    if (!index.has(trace.event)) index.set(trace.event, []);
    index.get(trace.event).push(trace);
  }
  return index;
}

function verificationIndex(report) {
  const index = new Map();
  for (const row of Array.isArray(report?.verification?.rows) ? report.verification.rows : []) {
    if (!row || typeof row.stepId !== 'string') continue;
    if (!index.has(row.stepId)) index.set(row.stepId, []);
    index.get(row.stepId).push(row);
  }
  return index;
}

function validTrace(trace, session, { legacy = false } = {}) {
  const sessionMatches = trace?.session === session || (legacy && trace?.session === undefined);
  if (!trace || !sessionMatches || !PAGE_IDS.event.test(trace.event ?? '') || !iso(trace.at)) return false;
  if (trace.endAt !== undefined && trace.endAt !== null && (!iso(trace.endAt) || Date.parse(trace.endAt) < Date.parse(trace.at))) return false;
  return legacy ? trace.receipt === undefined || validReceipt(trace.receipt) : validReceipt(trace.receipt);
}

function validFinding(finding) {
  return !!finding && typeof finding === 'object' && !Array.isArray(finding)
    && FINDING_KEY.test(finding.key ?? '') && PAGE_IDS.session.test(finding.session ?? '') && PAGE_IDS.event.test(finding.event ?? '')
    && VERSION.test(finding.version ?? '') && typeof finding.pattern === 'string' && finding.pattern.length > 0
    && typeof finding.rule === 'string' && finding.rule.length > 0 && SEVERITY.has(finding.severity)
    && EVIDENCE.has(finding.evidence) && iso(finding.at)
    && ['baseline', 'seen', 'new', 'changed'].includes(finding.change)
    && ['unjudged', 'useful', 'routine', 'wrong', 'unsure'].includes(finding.decision);
}

function concernEvents(report) {
  const keys = new Set();
  const add = (session, event) => {
    if (typeof session === 'string' && typeof event === 'string') keys.add(`${session}\0${event}`);
  };
  for (const item of Array.isArray(report?.followUp) ? report.followUp : []) {
    add(item?.session, item?.event);
    add(item?.session, item?.evidenceEvent);
    add(item?.session, item?.laterEvent);
    for (const attempt of Array.isArray(item?.attempts) ? item.attempts : []) add(item?.session, attempt?.event);
  }
  for (const miss of Array.isArray(report?.misses) ? report.misses : []) add(miss?.session, miss?.event);
  return keys;
}

function duplicateFindingEvents(report) {
  const counts = new Map();
  for (const finding of Array.isArray(report?.findings) ? report.findings : []) {
    const key = `${finding?.session ?? ''}\0${finding?.event ?? ''}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return new Set([...counts].filter(([, count]) => count > 1).map(([key]) => key));
}

function baseRow(finding, values) {
  return {
    key: finding?.key ?? null,
    session: finding?.session ?? null,
    event: finding?.event ?? null,
    version: finding?.version ?? null,
    ...values,
  };
}

function findingRows(report, complete) {
  const findings = Array.isArray(report?.findings) ? report.findings : [];
  const memberships = projectMembership(report);
  const traces = traceIndex(report);
  const concerns = concernEvents(report);
  const duplicates = duplicateFindingEvents(report);
  const misses = new Set((Array.isArray(report?.misses) ? report.misses : [])
    .map((item) => `${item?.session ?? ''}\0${item?.event ?? ''}`));
  const legacy = report?.legacyPreview === true;

  return findings.map((finding) => {
    const fail = (reason) => baseRow(finding, {
      disposition: 'needs-review', reason, manual: true, source: 'rule',
    });
    if (!complete) return fail('incomplete-window');
    if (!validFinding(finding)) return fail('invalid-finding');
    const key = `${finding.session}\0${finding.event}`;
    if (memberships.get(finding.session) !== 1) return fail('ambiguous-project-session');
    const trace = traces.get(finding.event) ?? [];
    if (trace.length !== 1 || !validTrace(trace[0], finding.session, { legacy })) return fail('missing-replay-evidence');
    if (HUMAN[finding.decision]) return baseRow(finding, { ...HUMAN[finding.decision], source: 'human' });
    const rules = (Array.isArray(report?.rules) ? report.rules : [])
      .filter((rule) => rule?.pattern === finding.pattern);
    if (rules.length !== 1 || rules[0].status !== 'found' || rules[0].version !== finding.version) {
      return fail('pattern-rule-mismatch');
    }
    if (duplicates.has(key) || concerns.has(key)) {
      return fail(misses.has(key) ? 'reported-miss' : 'related-concern');
    }
    if (finding.change === 'changed') return fail('changed-finding');
    const signal = PERFORMANCE_SIGNALS[finding.pattern];
    if (signal && finding.rule === signal.rule && finding.evidence === signal.evidence) {
      return baseRow(finding, {
        disposition: 'informational', reason: 'deterministic-performance-signal', manual: false, source: 'rule',
      });
    }
    return fail('non-automatic-signal');
  });
}

function unique(index, id) {
  const rows = index.get(id) ?? [];
  return rows.length === 1 ? rows[0] : null;
}

function validTestRow(row, item, state, result) {
  return !!row && row.kind === 'test-result' && row.sessionId === item.session && row.state === state
    && row.result === result && iso(row.at) && validReceipt(row.receipt)
    && row.scope && row.scope.components !== 'partial';
}

function validCheckTrace(trace, row, item) {
  return validTrace(trace, item.session) && trace.event === row.stepId && trace.at === row.at
    && trace.result === row.result && sameReceipt(trace.receipt, row.receipt);
}

function safeScope(item) {
  const scope = item?.scope;
  if (item?.coverage !== 'check-only' || !scope || typeof scope !== 'object' || Array.isArray(scope)) return false;
  if (Object.keys(scope).sort().join('|') !== 'check|components|environment|revision|workspace') return false;
  return scope.check === 'match' && scope.workspace === 'match'
    && ['match', 'unknown'].includes(scope.revision)
    && ['match', 'unknown'].includes(scope.environment)
    && ['known', 'unknown'].includes(scope.components);
}

function afterCompleted(source, later) {
  // A fresh producer uses null to say it could not establish completion. Older fixtures omitted
  // the field; preserve their prior start-time comparison without treating an explicit unknown as
  // evidence that two runs did not overlap.
  if (source.endAt === null || later.endAt === null) return false;
  const sourceEnd = source.endAt === undefined || source.endAt === null ? source.at : source.endAt;
  if (!iso(sourceEnd) || !iso(later.at) || Date.parse(later.at) <= Date.parse(sourceEnd)) return false;
  return later.endAt === undefined || later.endAt === null || (iso(later.endAt) && Date.parse(later.endAt) >= Date.parse(later.at));
}

function attemptPair(item) {
  if (!Array.isArray(item?.attempts) || item.attempts.length < 2) return null;
  const source = item.attempts.find((attempt) => attempt?.event === item.event && attempt.relation === 'source');
  const later = item.attempts.find((attempt) => attempt?.event === item.laterEvent);
  if (!source || !later || item.attempts.at(-1) !== later || !validReceipt(source.receipt) || !validReceipt(later.receipt)) return null;
  return { source, later };
}

function settledCheck(item, verification, traces) {
  if (!item || item.kind !== 'failed-recovery' || !PAGE_IDS.session.test(item.session ?? '') ||
      !PAGE_IDS.event.test(item.event ?? '') || !PAGE_IDS.event.test(item.laterEvent ?? '') || !safeScope(item)) return null;
  const attempts = attemptPair(item);
  if (!attempts || attempts.source.state !== 'failed' || attempts.source.result !== 'failed' || attempts.later.relation !== 'match') return null;
  const sourceRow = unique(verification, item.event);
  const laterRow = unique(verification, item.laterEvent);
  const sourceTrace = unique(traces, item.event);
  const laterTrace = unique(traces, item.laterEvent);
  if (!validTestRow(sourceRow, item, 'failed', 'failed') || !sourceTrace || !laterTrace ||
      !validCheckTrace(sourceTrace, sourceRow, item) || !sameReceipt(sourceRow.receipt, attempts.source.receipt) ||
      !afterCompleted(sourceTrace, laterTrace)) return null;

  if (item.state === 'recovered' && item.reason === 'later-pass-check-only'
      && attempts.later.state === 'current' && attempts.later.result === 'passed'
      && validTestRow(laterRow, item, 'current', 'passed')
      && validCheckTrace(laterTrace, laterRow, item) && sameReceipt(laterRow.receipt, attempts.later.receipt)) {
    return { disposition: 'recovered', reason: 'later-pass-check-only' };
  }
  if (item.state === 'open' && item.reason === 'latest-matching-failed'
      && attempts.later.state === 'failed' && attempts.later.result === 'failed'
      && validTestRow(laterRow, item, 'failed', 'failed')
      && validCheckTrace(laterTrace, laterRow, item) && sameReceipt(laterRow.receipt, attempts.later.receipt)) {
    return { disposition: 'confirmed', reason: 'latest-matching-failed' };
  }
  return null;
}

function checkRows(report, complete) {
  const followUp = Array.isArray(report?.followUp) ? report.followUp : [];
  const verification = verificationIndex(report);
  const traces = traceIndex(report);
  return followUp.map((item, index) => {
    if (!complete) return { index, disposition: 'needs-review', reason: 'incomplete-window' };
    // A legacy preview may route old findings descriptively, but bare event ids never settle a
    // check outcome. settledCheck requires receipt-bearing trace rows regardless of this flag.
    const settled = settledCheck(item, verification, traces);
    return settled ? { index, ...settled } : { index, disposition: 'needs-review', reason: 'check-needs-review' };
  });
}

/** Pure, fail-closed routing. The caller adds fingerprints, advice and deterministic audit sampling. */
export function routeSignals(report) {
  const complete = fullWindow(report);
  return {
    rows: findingRows(report, complete),
    checks: checkRows(report, complete),
  };
}
