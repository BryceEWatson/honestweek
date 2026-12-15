// Private routing is a reversible view. A route is never a worksheet label.
import { createHash } from 'node:crypto';
import { routeSignals } from './signals.mjs';

const policy = 'signals/1';
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const exact = (obj, fields) => obj && !Array.isArray(obj) && typeof obj === 'object' &&
  Object.keys(obj).sort().join('|') === fields.sort().join('|');
const invalid = () => { throw new Error('Use a complete, unchanged automatic review and its matching coded worksheet.'); };

function traceIndex(report) {
  const index = new Map();
  for (const t of report.trace ?? []) {
    if (!index.has(t.event)) index.set(t.event, []);
    index.get(t.event).push(t);
  }
  return index;
}

export function findingFingerprint(report, finding, index) {
  const { key, session, event, version, severity, pattern, rule, evidence, at, note, related } = finding;
  let trace = index ? index.get(event) ?? [] : report.trace?.filter(t => t.event === event);
  // Rebuilding the synthetic demo embeds a new temporary path in its log
  // records. Only the demo binds semantic events instead of those file bytes.
  if (report.demo === true && trace) trace = trace.map(t => ({ ...t, receipt: t.receipt
    ? { kind: t.receipt.kind, sourceId: t.receipt.sourceId } : null }));
  return digest({ key, session, event, version, severity, pattern, rule, evidence, at, note, related,
    scope: report.scope, trace });
}

export function blankAdvice(automatic) {
  return { schema: 'honestweek.automatic-advice/1', snapshot: automatic.basis,
    rows: automatic.rows.map(({ key, session, event, fingerprint }) =>
      ({ key, session, event, fingerprint, recommendation: 'none' })) };
}

function applyAdvice(auto, advice) {
  if (!exact(advice, ['schema', 'snapshot', 'rows']) || advice.schema !== 'honestweek.automatic-advice/1' ||
      advice.snapshot !== auto.basis || !Array.isArray(advice.rows) || advice.rows.length !== auto.rows.length) invalid();
  const pending = new Map(auto.rows.map(row => [row.key, row]));
  for (const entry of advice.rows) {
    const row = pending.get(entry?.key);
    if (!row || !exact(entry, ['key', 'session', 'event', 'fingerprint', 'recommendation']) ||
        entry.session !== row.session || entry.event !== row.event || entry.fingerprint !== row.fingerprint ||
        !['none', 'inspect', 'expected', 'abstain'].includes(entry.recommendation)) invalid();
    pending.delete(entry.key);
    if (entry.recommendation === 'none' || row.source === 'human') continue;
    row.advice = entry.recommendation;
    if (row.advice !== 'expected') {
      row.manual = true;
      row.disposition = 'needs-review';
      row.reason = row.advice === 'inspect' ? 'reviewer-escalation' : 'reviewer-abstained';
    }
  }
}

// A useful correction escalates its exact rule family in this review. A human
// dismissal never suppresses a sibling. Keep the sample stable across reruns.
export function deriveAutomatic(report, { advice } = {}) {
  const { rows, checks } = routeSignals(report);
  // Sample the fixed population, including already inspected members.
  // Otherwise marking one audit routine draws another on every rerun.
  const pool = rows.some(row => row.source === 'human') ? routeSignals({ ...report,
    findings: report.findings.map(f => ({ ...f, decision: 'unjudged', judgedAt: null })),
  }).rows : rows;
  const index = traceIndex(report);
  const groups = new Map();
  const family = f => JSON.stringify([f.pattern, f.version]);
  const challenged = new Set(report.findings.filter(f => f.decision === 'useful').map(family));
  const missed = new Set((report.misses ?? []).map(m => m.pattern));
  const seed = [policy, report.scope, report.window];
  for (const [i, row] of rows.entries()) {
    const finding = report.findings[i];
    if (!finding || finding.key !== row.key) invalid();
    row.audit = false;
    row.fingerprint = findingFingerprint(report, finding, index);
    if (pool[i].disposition !== 'informational') continue;
    if (challenged.has(family(finding)) || missed.has(finding.pattern)) {
      if (row.source === 'human') continue;
      row.disposition = 'needs-review';
      row.reason = 'prior-correction';
      row.manual = true;
      continue;
    }
    const bucket = JSON.stringify([finding.pattern, finding.version, finding.severity]);
    if (!groups.has(bucket)) groups.set(bucket, []);
    groups.get(bucket).push({ row, rank: digest([seed, bucket, row.fingerprint]) });
  }
  for (const group of groups.values()) {
    group.sort((a, b) => a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : 0);
    for (const { row } of group.slice(0, Math.ceil(group.length / 10))) {
      if (row.source === 'human') continue;
      row.audit = true;
      row.manual = true;
    }
  }
  const basis = digest([seed, report.demo, report.limited, report.skipped, report.outstanding,
    report.findings.map(f => f.decision), rows, checks]);
  const auto = { schema: 'honestweek.automatic/1', policy, basis, snapshot: basis, rows, checks };
  if (advice !== undefined) applyAdvice(auto, advice);
  if (rows.some(row => row.advice)) auto.snapshot = digest([basis, rows]);
  return auto;
}

// Never trust a saved manual flag when scoring. Rebuild all dispositions and
// verify the joins, including optional proposals. Digests are not signatures.
export function verifiedAutomatic(report) {
  if (report?.schema !== 'honestweek.review/1' || report.legacyPreview || !Array.isArray(report.automatic?.rows)) invalid();
  const saved = report.automatic;
  const advice = blankAdvice(saved);
  advice.rows.forEach((row, i) => { row.recommendation = saved.rows[i].advice ?? 'none'; });
  const fresh = deriveAutomatic(report, { advice });
  if (digest(fresh) !== digest(saved)) invalid();
  return fresh;
}

// Outstanding concerns can span more than one window. Carry only the last
// bound fingerprint. Legacy rows with no fingerprint must be inspected again.
export function reviewHistory(previous) {
  const prior = new Map();
  if (!previous?.automatic) return prior;
  const { rows } = verifiedAutomatic(previous);
  for (const row of [...rows, ...previous.outstanding]) {
    if (!row.fingerprint) continue;
    if (prior.has(row.key) || typeof row.fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(row.fingerprint)) invalid();
    prior.set(row.key, row.fingerprint);
  }
  return prior;
}

export function carryOutstanding(report, prior) {
  for (const item of report.outstanding) {
    if (prior.has(item.key)) item.fingerprint = prior.get(item.key);
  }
}

export function automaticSummary(report) {
  const { rows, checks } = report.automatic;
  const eligible = report.findings.filter(f => ['unjudged', 'unsure'].includes(f.decision)).length;
  const manual = rows.filter(row => row.manual).length;
  const audits = rows.filter(row => row.audit).length;
  const by = state => checks.filter(check => check.disposition === state).length;
  return [
    '## Automatic review', '',
    manual + ' findings in the manual queue, including ' + audits + ' spot checks. ' + eligible + ' findings lack a settled human judgment.',
    rows.filter(r => !r.manual && r.disposition === 'informational').length + ' resource signals set aside for information. Every key remains in the worksheet.',
    'Separate follow-ups: ' + by('confirmed') + ' recorded repeat failures, ' + by('recovered') + ' later passes of the same check, ' + by('needs-review') + ' requiring context.',
    'A later pass applies only to that recorded check. It cannot establish a complete fix or prove the earlier claim.',
    'The queue size does not measure time saved or missed problems.', '',
  ].join('\n');
}
