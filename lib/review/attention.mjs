// A display-only derivation over a redacted private review. It does not alter findings,
// judgments or recipient reports. Unknown joins stay visible in the complete lists.

import { reviewDisposition } from './disposition.mjs';

const REPEAT_PATTERNS = new Set(['oversized-tool-output', 'overthinking', 'cache-miss']);
const VERSION = /^[a-p]{24}$/;

function projectIndex(report) {
  const bySession = new Map();
  (report.projects ?? []).forEach((project, index) => {
    for (const session of project.sessions ?? []) {
      if (!bySession.has(session)) bySession.set(session, {
        id: `project-${index + 1}`,
        label: project.label ?? 'Project unavailable',
      });
    }
  });
  return bySession;
}

function rowsFor(rows, item, kind = null) {
  return rows.filter((row) => row?.sessionId === item.session && row?.stepId === item.laterEvent &&
    (kind === null || row.kind === kind));
}

function claimState(rows, item) {
  const states = [...new Set(rows.filter((row) => row?.kind === 'claim' && row.sessionId === item.session &&
    row.stepId === item.event).map((row) => row.state))];
  return states.length === 1 ? states[0] : null;
}

function caseAttention(report) {
  const rows = report.verification?.rows ?? [];
  const failedAgain = [];
  const claims = [];
  const unknown = [];
  const filters = { stale: [], missing: [], unreadable: [], recovered: [] };
  let missing = 0;
  let unreadable = 0;
  for (const [index, item] of (report.followUp ?? []).entries()) {
    if (item.kind === 'failed-recovery' && item.state === 'open' && item.laterEvent) {
      const matches = rowsFor(rows, item, 'test-result');
      if (matches.length === 1 && matches[0].state === 'failed') {
        failedAgain.push({ index, session: item.session, event: item.event, laterEvent: item.laterEvent,
          laterState: 'failed' });
      } else if (matches.length !== 1) {
        unknown.push({ index, reason: matches.length > 1 ? 'ambiguous-later-result' : 'missing-later-result' });
      }
    }
    if (item.kind === 'review-claim' || item.kind === 'failed-claim') {
      const matches = item.laterEvent ? rowsFor(rows, item) : [];
      claims.push({ index, kind: item.kind, state: item.state, session: item.session, event: item.event,
        laterEvent: item.laterEvent ?? null, laterState: matches.length === 1 ? matches[0].state : null });
    }
    if (item.kind === 'unchecked') {
      const state = claimState(rows, item);
      if (state === 'unlinked') { missing += 1; filters.missing.push(index); }
      else if (state === 'unread') { unreadable += 1; filters.unreadable.push(index); }
      else unknown.push({ index, reason: state === null ? 'ambiguous-claim-evidence' : 'unknown-claim-evidence' });
    }
    if (item.kind === 'stale') filters.stale.push(index);
    if (item.state === 'recovered') filters.recovered.push(index);
  }
  return {
    failedAgain,
    claims,
    counts: {
      stale: (report.followUp ?? []).filter((item) => item.kind === 'stale').length,
      missing,
      unreadable,
      recovered: (report.followUp ?? []).filter((item) => item.state === 'recovered').length,
      earlier: (report.outstanding ?? []).length,
      unknown: unknown.length,
    },
    unknown,
    filters,
  };
}

function findingMember(finding, index, projects) {
  const project = projects.get(finding.session) ?? { id: 'project-unavailable', label: 'Project unavailable' };
  return {
    index,
    key: finding.key ?? null,
    event: finding.event ?? null,
    at: finding.at ?? null,
    session: finding.session ?? null,
    pattern: finding.pattern ?? null,
    version: finding.version ?? null,
    severity: finding.severity ?? null,
    decision: finding.decision ?? null,
    note: finding.note ?? finding.pattern ?? 'Finding',
    projectId: project.id,
    projectLabel: project.label,
  };
}

function judgmentAttention(report) {
  const projects = projectIndex(report);
  const singles = [];
  const buckets = new Map();
  for (const [index, finding] of (report.findings ?? []).entries()) {
    const member = findingMember(finding, index, projects);
    if (!REPEAT_PATTERNS.has(finding.pattern) || !VERSION.test(finding.version ?? '') ||
        typeof finding.session !== 'string' || typeof finding.severity !== 'string' ||
        typeof finding.decision !== 'string') {
      singles.push(member);
      continue;
    }
    const key = JSON.stringify([finding.session, finding.pattern, finding.version, finding.severity, finding.decision]);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(member);
  }
  const groups = [];
  for (const members of buckets.values()) {
    members.sort((a, b) => String(a.at ?? '').localeCompare(String(b.at ?? '')) || a.index - b.index);
    if (members.length < 2) {
      singles.push(...members);
      continue;
    }
    const first = members[0];
    groups.push({
      id: `repeat-${first.index}`,
      session: first.session,
      pattern: first.pattern,
      version: first.version,
      severity: first.severity,
      decision: first.decision,
      projectId: first.projectId,
      projectLabel: first.projectLabel,
      count: members.length,
      earliest: first.at,
      latest: members.at(-1).at,
      search: members.flatMap((member) => [member.key, member.note, member.pattern, member.projectLabel])
        .filter(Boolean).join(' ').toLowerCase(),
      members,
    });
  }
  groups.sort((a, b) => a.members[0].index - b.members[0].index);
  singles.sort((a, b) => a.index - b.index);
  return { groups, singles };
}

export function deriveAttention(report) {
  return {
    enabled: true,
    cases: caseAttention({ ...report, followUp: report.followUp?.map(reviewDisposition) }),
    judgments: judgmentAttention(report),
  };
}
