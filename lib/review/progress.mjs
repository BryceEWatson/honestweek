// A checkpoint is about what the reviewer saw. It grants no authority and never closes
// a finding on silence. Keep only typed references when carrying a past decision forward.
import { letterHash } from '../replay/ids.mjs';
import { PAGE_IDS } from '../view/page-link.mjs';

export const schema = 'honestweek.review/1';
const decisions = ['unjudged', 'useful', 'routine', 'wrong', 'unsure'];
const keyShape = /^pf-[a-p]{12}$/;
const validDate = (s) => typeof s === 'string' && Number.isFinite(Date.parse(s)) && new Date(s).toISOString() === s;
const ref = (value, shape) => typeof value === 'string' && value.length <= 300 && shape.test(value);
const requireThat = (ok) => {
  if (!ok) throw new Error('Invalid or incompatible review. Check the dates, scope, receipts and judgments.');
};
export function reviewId(row) {
  return letterHash(JSON.stringify([row.kind, row.claimKind, row.sessionId, row.stepId, row.at, row.pullRequest]), 24);
}

function receiptFields(r) {
  requireThat(ref(r?.sourceId, PAGE_IDS.session));
  if (r.kind === 'git-commit') {
    requireThat(ref(r.sha, /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/));
    return [r.kind, r.sourceId, r.sha];
  }
  requireThat(r.kind === 'log-record' && ref(r.digest, /^[a-p]{16}$/) &&
    Number.isSafeInteger(r.offset) && r.offset >= 0 && Number.isSafeInteger(r.length) && r.length > 0);
  return [r.kind, r.sourceId, r.offset, r.length, r.digest];
}

function typedReason(row) {
  requireThat(row.reason === undefined || (typeof row.reason === 'string' && /^[a-z][a-z0-9-]*$/.test(row.reason)));
  return row.reason ?? null;
}

function scopeFields(row) {
  if (row.scope === undefined) return null;
  requireThat(row.scope && typeof row.scope === 'object' && !Array.isArray(row.scope));
  const allowed = new Set(['match', 'conflict', 'unknown', 'partial', 'known']);
  const entries = Object.entries(row.scope).sort(([a], [b]) => a.localeCompare(b));
  requireThat(entries.every(([key, value]) => ['check', 'workspace', 'revision', 'environment', 'components'].includes(key)
    && allowed.has(value)));
  return entries;
}

function evidenceOf(row) {
  requireThat(['claim','test-result','merged-pr'].includes(row.kind) &&
    ['current','failed','unlinked','stale','unread'].includes(row.state) &&
    (ref(row.sessionId, PAGE_IDS.session) || (row.kind === 'merged-pr' && row.sessionId === null)) &&
    ref(row.stepId, PAGE_IDS.event) && typeof row.at === 'string' && Number.isFinite(Date.parse(row.at)) &&
    (row.kind !== 'claim' || ['tests-pass','done','ci-green'].includes(row.claimKind)) &&
    (row.backingStepId === undefined ? row.backingReceipt === undefined : ref(row.backingStepId, PAGE_IDS.event)));
  return JSON.stringify([row.state, typedReason(row), scopeFields(row), receiptFields(row.receipt), row.backingStepId,
    row.backingStepId ? receiptFields(row.backingReceipt) : null]);
}

export function compareReview(report, previous, text, events, changedEvidence = new Set()) {
  const patterns = new Map(report.rules.map((r) => [r.pattern, r]));
  const past = new Map();
  const before = new Map();
  const misses = new Map();
  function remember(pattern, session, event, at) {
    requireThat(patterns.has(pattern) && ref(session, PAGE_IDS.session) && ref(event, PAGE_IDS.event) && validDate(at));
    const id = [pattern, session, event].join(' ');
    misses.set(id, { pattern, session, event, at });
  }
  if (previous) {
    requireThat(previous.schema === schema && previous.scope === report.scope && previous.demo === report.demo &&
      previous.window.timezone === report.window.timezone && previous.window.to <= report.window.to &&
      validDate(previous.createdAt) && previous.createdAt <= report.createdAt);
    for (const f of [...previous.findings, ...previous.outstanding]) {
      requireThat(ref(f.key, keyShape) && !past.has(f.key) && patterns.has(f.pattern) &&
        typeof f.session === 'string' && PAGE_IDS.session.test(f.session) &&
        typeof f.event === 'string' && PAGE_IDS.event.test(f.event) && validDate(f.at) &&
        decisions.includes(f.decision) && ['look', 'note'].includes(f.severity) &&
        ref(f.version, /^[a-p]{24}$/) && (f.judgedAt === null || validDate(f.judgedAt)));
      past.set(f.key, { key: f.key, pattern: f.pattern, session: f.session, event: f.event, at: f.at,
        severity: f.severity, decision: f.decision, judgedAt: f.judgedAt, version: f.version });
    }
    for (const row of previous.verification.rows) before.set(reviewId(row), { state: row.state, evidence: evidenceOf(row) });
    for (const m of previous.misses) remember(m.pattern, m.session, m.event, m.at);
  }
  const current = new Map();
  for (const f of report.findings) {
    const prior = past.get(f.key);
    const same = prior && !changedEvidence.has(f.key) && prior.version === f.version && prior.pattern === f.pattern && prior.session === f.session &&
      prior.event === f.event && prior.at === f.at && prior.severity === f.severity;
    f.change = !previous ? 'baseline' : same ? 'seen' : prior ? 'changed' : 'new';
    f.decision = same ? prior.decision : 'unjudged';
    f.judgedAt = same ? prior.judgedAt : null;
    past.delete(f.key);
    current.set(f.key, f);
  }
  const edited = new Set();
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.startsWith('#')) continue;
    const parts = line.trim().split(/\s+/);
    if (parts[0] === 'miss') {
      const [, pattern, session, event] = parts;
      const e = events.get(event);
      requireThat(parts.length === 4 && e && e.session === session);
      remember(pattern, session, event, new Date(e.t).toISOString());
      continue;
    }
    const [key, decision, version] = parts;
    const f = current.get(key);
    requireThat(!changedEvidence.has(key) && parts.length === 3 && f && f.version === version && decisions.includes(decision) && !edited.has(key));
    edited.add(key);
    if (f.decision !== decision) {
      f.decision = decision;
      f.judgedAt = decision === 'unjudged' ? null : report.createdAt;
    }
  }
  report.misses = [...misses.values()];
  report.outstanding = [...past.values()].filter((f) => f.decision === 'useful' || f.decision === 'unsure' ||
    (f.decision === 'unjudged' && f.severity === 'look'));
  for (const row of report.verification.rows) {
    const id = reviewId(row);
    const evidence = evidenceOf(row);
    const earlier = before.get(id);
    row.change = !previous ? 'baseline' : !earlier ? 'new' : earlier.evidence === evidence ? 'seen' : 'changed';
    if (row.change === 'changed') row.was = earlier.state;
  }
  for (const r of report.rules) {
    const rows = report.findings.filter((f) => f.pattern === r.pattern);
    r.priority = Object.fromEntries(decisions.map((d) => [d, rows.filter((f) => f.severity === 'look' && f.decision === d).length]));
    r.judged = r.priority.useful + r.priority.routine + r.priority.wrong;
    r.reportedMisses = report.misses.filter((m) => m.pattern === r.pattern).length;
    r.sessionsWithFindings = new Set(rows.map((f) => f.session)).size;
    const prior = previous?.rules.find((x) => x.pattern === r.pattern);
    const runs = (rule) => ['found', 'clear'].includes(rule?.status);
    if (previous) {
      const comparable = prior?.version === r.version && runs(prior) && runs(r) &&
        !previous.limited && !report.limited && previous.window.to < report.window.from &&
        Number.isSafeInteger(previous.sessions) && previous.sessions > 0 && report.sessions > 0;
      r.comparison = comparable ? {
        previousSessions: previous.sessions,
        previousAffected: new Set(previous.findings.filter((x) => x.pattern === r.pattern).map((x) => x.session)).size,
        sessions: report.sessions, affected: r.sessionsWithFindings,
      } : null;
    }
    const last = r.rechecks.filter((t) => t.version === r.fixVersion).sort((a,b) => b.at.localeCompare(a.at))[0];
    // A later occurrence of the same pattern is a reason to look again. It needn't
    // involve the same cause or mean that a particular remedy failed.
    const earlierTest = prior && prior.version === r.version && prior.fixVersion === r.fixVersion &&
      prior.rechecks.some((t) => t.version === r.fixVersion && t.fired === 'fired' && validDate(t.at) &&
        rows.some((f) => Date.parse(f.at) > Date.parse(t.at)));
    r.followUp = !last ? (earlierTest ? 'seen-again' : 'untested') : last.problem === 'seen' || rows.some((f) => Date.parse(f.at) > Date.parse(last.at)) ? 'seen-again'
      : last.problem === 'not-seen' && last.fired === 'fired' ? 'not-seen-in-test' : 'unknown';
  }
  return report;
}

export function worksheet(report) {
  return ['# Edit the middle word only. Keep the key and version.',
    '# useful = real and worth attention, routine = real but ordinary, wrong = misread, unsure = cannot tell',
    '# To record an overlooked event, append: miss PATTERN SESSION EVENT',
    ...report.findings.flatMap((f) => ['# ' + f.pattern + ' ' + f.severity + ' ' + f.at, [f.key, f.decision, f.version].join(' ')])
  ].join('\n') + '\n';
}
