// Build the small, receipt-bound evidence path used by the automatic-review dashboard.
// This deliberately carries identifiers and normalized facts, not transcript text.

import { replayPage, pageLink, PAGE_IDS } from '../view/page-link.mjs';

function sourceCommand(report, finding) {
  if (!PAGE_IDS.event.test(finding.event)) return null;
  const page = replayPage({ session: finding.session, event: finding.event });
  if (!page || pageLink(page).page !== page) return null;
  const { from, to, timezone } = report.window ?? {};
  if (!report.demo && (![from, to].every(date => /^\d{4}-\d{2}-\d{2}$/.test(date)) ||
      typeof timezone !== 'string' || !/^[A-Za-z][A-Za-z0-9_+./-]*$/.test(timezone))) return null;
  const window = report.demo ? '--demo' : `--from ${from} --to ${to} --timezone ${timezone}`;
  return `honestweek view ${window} --page "${page}"`;
}

function safeDate(value) {
  return value && Number.isFinite(Date.parse(value)) ? value : null;
}

function countDetail(row) {
  const parts = [];
  if (Number.isSafeInteger(row?.passed)) parts.push(`${row.passed} passed`);
  if (Number.isSafeInteger(row?.failed)) parts.push(`${row.failed} failed`);
  if (Number.isSafeInteger(row?.suitesFailed)) parts.push(`${row.suitesFailed} suites failed`);
  return parts.join(' · ');
}

function scalar(value) {
  if (value == null) return null;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value !== 'object' || Array.isArray(value)) return null;
  return Object.entries(value).filter(([, item]) =>
    typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean')
    .map(([name, item]) => `${name}: ${item}`).join(', ') || null;
}

function replayCommand(report, finding) {
  const window = report.window ?? {};
  const range = report.demo
    ? '--demo'
    : `--from ${window.from ?? 'FROM'} --to ${window.to ?? 'TO'} --timezone ${window.timezone ?? 'TIMEZONE'}`;
  return finding.key
    ? `honestweek problems --finding ${finding.key} ${range}`
    : `honestweek replay ${finding.session ?? 'SESSION'} ${report.demo ? '--demo' :
      `--from ${window.from ?? 'FROM'} --to ${window.to ?? 'TO'}`}`;
}

function detailOf(row, fallback = null) {
  return [...new Set([row?.state, row?.result, countDetail(row), row?.reason, scalar(row?.coverage), scalar(row?.scope), fallback]
    .filter(Boolean))].join(' · ') || 'No explanatory text was recorded for this evidence.';
}

function projectFor(report, session) {
  return (report.projects ?? []).find((project) => (project.sessions ?? []).includes(session))?.label ??
    'Project unavailable';
}

function evidencePath(report, automatic, finding, events) {
  const followUps = (report.followUp ?? []).filter((row) => row?.key === finding.key);
  const matched = followUps.length ? followUps : (report.followUp ?? []).filter((row) =>
    row?.session === finding.session && row?.event === finding.event);
  const byEvent = events.get(finding.session) ?? new Map();
  const primary = byEvent.get(finding.event);
  const evidenceEvents = new Set(matched.flatMap((row) => [row.evidenceEvent, ...(row.attempts ?? []).map((a) => a?.event)]).filter(Boolean));
  if (finding.related) evidenceEvents.add(finding.related);
  if (primary?.backingStepId) evidenceEvents.add(primary.backingStepId);
  const laterEvents = new Set(matched.map((row) => row.laterEvent).filter(Boolean));
  const points = [];
  const seen = new Set();
  const add = (role, event, at, detail, receipt = null) => {
    if (!event || seen.has(`${role}\0${event}`)) return;
    seen.add(`${role}\0${event}`);
    points.push({ role, event, at: safeDate(at), detail, receipt });
  };

  add(primary?.kind === 'claim' ? 'claim' : 'observation', finding.event, primary?.at ?? finding.at,
    detailOf(primary, primary?.claimKind ?? primary?.kind), primary?.receipt ?? null);
  for (const event of evidenceEvents) {
    const row = byEvent.get(event) ?? {};
    const attempt = matched.flatMap((item) => item.attempts ?? []).find((item) => item?.event === event);
    if (laterEvents.has(event) || event === finding.event) continue;
    const role = row.kind === 'test-result' || countDetail(row) ? 'related check' :
      row.kind === 'action' ? 'related action' : 'related event';
    add(role, event, attempt?.at ?? row.at,
      detailOf({ ...row, ...attempt }, attempt?.relation ? `Attempt: ${attempt.relation}` : null), row.receipt ?? null);
  }
  for (const item of matched) {
    const check = (report.automatic?.checks ?? []).find((row) => row?.index === (report.followUp ?? []).indexOf(item));
    if (check && check.reason !== 'check-needs-review') {
      const event = item.laterEvent ?? item.evidenceEvent ?? item.event;
      const row = byEvent.get(event) ?? {};
      add('revision / recovery decision', event, row.at ?? item.at,
        [check.disposition, check.reason].filter(Boolean).join(' · '), row.receipt ?? null);
    }
  }
  for (const event of laterEvents) {
    if (event === finding.event) continue;
    const row = byEvent.get(event) ?? {};
    const attempt = matched.flatMap((item) => item.attempts ?? []).find((item) => item?.event === event);
    add('later evidence', event, attempt?.at ?? row.at,
      detailOf({ ...row, ...attempt }, attempt?.relation ? `Attempt: ${attempt.relation}` : null), row.receipt ?? null);
  }

  points.sort((a, b) => (a.at ?? '~').localeCompare(b.at ?? '~'));
  return {
    finding: {
      key: finding.key, session: finding.session, event: finding.event, at: safeDate(finding.at),
      note: finding.note ?? 'No explanatory text was recorded for this finding.',
    },
    context: {
      project: projectFor(report, finding.session), pattern: finding.pattern ?? 'Pattern unavailable',
      version: finding.version ?? 'Version unavailable', severity: finding.severity ?? 'Severity unavailable',
      decision: finding.decision ?? 'unjudged', disposition: automatic.disposition ?? 'needs-review',
      source: automatic.source ?? 'rule', reason: automatic.reason ?? 'No routing reason was recorded.',
    },
    timeline: points,
    command: replayCommand(report, finding),
    openSource: sourceCommand(report, finding),
  };
}

export function judgmentEvidencePaths(report) {
  if (report?.automatic?.schema !== 'honestweek.automatic/1') return null;
  const events = new Map();
  for (const row of [...(report.trace ?? []), ...(report.verification?.rows ?? [])]) {
    const session = row.sessionId ?? row.session;
    const id = row.stepId ?? row.event;
    if (!session || !id) continue;
    if (!events.has(session)) events.set(session, new Map());
    const map = events.get(session);
    map.set(id, { ...map.get(id), ...row });
  }
  const findings = new Map((report.findings ?? []).map((finding) => [finding.key, finding]));
  return Object.fromEntries((report.automatic.rows ?? []).flatMap((automatic) => {
    const finding = findings.get(automatic?.key);
    return finding ? [[automatic.key, evidencePath(report, automatic, finding, events)]] : [];
  }));
}
