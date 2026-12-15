// Conservative navigation links between findings in one private review snapshot.
// A link reports recorded co-occurrence or sequence only. It is never a shared judgment.

const MAX_SEQUENCE_MS = 10 * 60 * 1_000;
const SAME_EVENT_REASON = 'Recorded together at the same event in one session.';
const SEQUENCE_REASON = 'A failed test, a later test edit and the later claim were recorded in sequence in one session.';
const LOG_DIGEST = /^[a-p]{16}$/;

const iso = (value) => typeof value === 'string' && Number.isFinite(Date.parse(value))
  && new Date(value).toISOString() === value;

function recordedReceipt(receipt, session) {
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt) || receipt.kind !== 'log-record'
      || receipt.sourceId !== session) return false;
  return Number.isSafeInteger(receipt.offset) && receipt.offset >= 0
    && Number.isSafeInteger(receipt.length) && receipt.length > 0
    && LOG_DIGEST.test(receipt.digest ?? '');
}

function sameReceipt(left, right) {
  return recordedReceipt(left, left?.sourceId) && recordedReceipt(right, right?.sourceId)
    && left.sourceId === right.sourceId && left.offset === right.offset
    && left.length === right.length && left.digest === right.digest;
}

function indexBy(rows, field) {
  const out = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const value = row?.[field];
    if (typeof value !== 'string' || !value) continue;
    if (!out.has(value)) out.set(value, []);
    out.get(value).push(row);
  }
  return out;
}

function projectMembership(report) {
  const memberships = new Map();
  for (const [index, project] of (Array.isArray(report?.projects) ? report.projects : []).entries()) {
    if (!Array.isArray(project?.sessions)) continue;
    for (const session of new Set(project.sessions.filter((value) => typeof value === 'string' && value))) {
      if (!memberships.has(session)) memberships.set(session, new Set());
      memberships.get(session).add(index);
    }
  }
  return memberships;
}

function primaryEvent(finding, memberships, traces, keyCounts) {
  if (!finding || typeof finding !== 'object' || Array.isArray(finding)
      || typeof finding.key !== 'string' || !finding.key || keyCounts.get(finding.key) !== 1
      || typeof finding.session !== 'string' || !finding.session
      || typeof finding.event !== 'string' || !finding.event || !iso(finding.at)
      || memberships.get(finding.session)?.size !== 1) return null;
  const rows = traces.get(finding.event) ?? [];
  if (rows.length !== 1) return null;
  const trace = rows[0];
  if (trace.session !== finding.session || trace.at !== finding.at
      || !recordedReceipt(trace.receipt, finding.session)) return null;
  return trace;
}

function failedTest(finding, traces, verification) {
  if (typeof finding.related !== 'string' || !finding.related) return null;
  const traceRows = traces.get(finding.related) ?? [];
  const checkRows = verification.get(finding.related) ?? [];
  if (traceRows.length !== 1 || checkRows.length !== 1) return null;
  const trace = traceRows[0];
  const check = checkRows[0];
  if (trace.event !== finding.related || trace.session !== finding.session
      || trace.result !== 'failed' || !iso(trace.at) || !iso(trace.endAt)
      || Date.parse(trace.endAt) < Date.parse(trace.at)
      || !recordedReceipt(trace.receipt, finding.session)
      || check.kind !== 'test-result' || check.state !== 'failed' || check.result !== 'failed'
      || check.sessionId !== finding.session || check.stepId !== finding.related
      || check.at !== trace.at || !sameReceipt(check.receipt, trace.receipt)) return null;
  return trace;
}

function eventKey(finding) {
  return `${finding.session}\0${finding.event}`;
}

function makeGroup(keys, reason) {
  return { keys: [...keys].sort(), reason };
}

function firstIndex(rows, test) {
  let low = 0;
  let high = rows.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (test(rows[middle].time)) high = middle;
    else low = middle + 1;
  }
  return low;
}

function soleInterveningEdit(rows, after, before) {
  const first = firstIndex(rows, (time) => time > after);
  const end = firstIndex(rows, (time) => time >= before);
  return end - first === 1 ? rows[first].finding : null;
}

/**
 * linkedFindings(report) -> Record<string, { keys: string[], reason: string }>
 *
 * Returns navigation groups only for findings with direct recorded evidence. The input is not
 * changed. Proximity by itself, ambiguous joins and overlapping sequence candidates link nothing.
 */
export function linkedFindings(report) {
  const findings = Array.isArray(report?.findings) ? report.findings : [];
  const traces = indexBy(report?.trace, 'event');
  const verification = indexBy(report?.verification?.rows, 'stepId');
  const memberships = projectMembership(report);
  const keyCounts = new Map();
  for (const finding of findings) {
    if (typeof finding?.key === 'string' && finding.key) keyCounts.set(finding.key, (keyCounts.get(finding.key) ?? 0) + 1);
  }

  const valid = findings.filter((finding) => primaryEvent(finding, memberships, traces, keyCounts));
  const validSet = new Set(valid);
  const byEvent = new Map();
  for (const finding of valid) {
    const key = eventKey(finding);
    if (!byEvent.has(key)) byEvent.set(key, []);
    byEvent.get(key).push(finding);
  }
  for (const rows of byEvent.values()) rows.sort((a, b) => a.key.localeCompare(b.key));

  const editsBySession = new Map();
  const uncertainEditSessions = new Set();
  for (const finding of findings) {
    if (finding?.pattern !== 'test-tampering' || typeof finding.session !== 'string'
        || !finding.session) continue;
    if (!iso(finding.at)) {
      uncertainEditSessions.add(finding.session);
      continue;
    }
    if (!editsBySession.has(finding.session)) editsBySession.set(finding.session, []);
    editsBySession.get(finding.session).push({ finding, time: Date.parse(finding.at) });
  }
  for (const rows of editsBySession.values()) rows.sort((a, b) => a.time - b.time);

  const candidates = new Map();
  for (const claim of valid) {
    if (claim.pattern !== 'claim-contradicts-evidence') continue;
    const failed = failedTest(claim, traces, verification);
    if (!failed) continue;
    const failedAt = Date.parse(failed.endAt);
    const claimAt = Date.parse(claim.at);
    if (!(claimAt > failedAt) || claimAt - failedAt > MAX_SEQUENCE_MS) continue;
    if (uncertainEditSessions.has(claim.session)) continue;
    const edit = soleInterveningEdit(editsBySession.get(claim.session) ?? [], failedAt, claimAt);
    if (!edit || !validSet.has(edit)) continue;

    const directEvents = [
      `${claim.session}\0${claim.related}`,
      eventKey(edit),
      eventKey(claim),
    ];
    const keys = [...new Set(directEvents.flatMap((key) => (byEvent.get(key) ?? []).map((finding) => finding.key)))].sort();
    if (keys.length < 2) continue;
    const signature = keys.join('\0');
    candidates.set(signature, makeGroup(keys, SEQUENCE_REASON));
  }

  const sequenceGroups = [...candidates.values()];
  const rejected = new Set();
  for (let i = 0; i < sequenceGroups.length; i += 1) {
    for (let j = i + 1; j < sequenceGroups.length; j += 1) {
      if (sequenceGroups[i].keys.some((key) => sequenceGroups[j].keys.includes(key))) {
        rejected.add(i);
        rejected.add(j);
      }
    }
  }

  const groups = sequenceGroups.filter((_, index) => !rejected.has(index));
  const claimed = new Set(groups.flatMap((group) => group.keys));
  for (const rows of byEvent.values()) {
    const keys = rows.map((finding) => finding.key);
    if (keys.length < 2 || keys.some((key) => claimed.has(key))) continue;
    groups.push(makeGroup(keys, SAME_EVENT_REASON));
  }
  groups.sort((a, b) => a.keys.join('\0').localeCompare(b.keys.join('\0')) || a.reason.localeCompare(b.reason));

  const out = {};
  for (const group of groups) {
    for (const key of group.keys) out[key] = { keys: [...group.keys], reason: group.reason };
  }
  return out;
}
