// A held-out workload comparison for the automatic review policy. It only emits
// aggregate counts. Finding text, rule reasons, receipts and local identifiers stay
// in the private inputs.
import { findingFingerprint } from '../automatic.mjs';
import { PAGE_IDS } from '../../view/page-link.mjs';

export const AUTOMATIC_LABELS_SCHEMA = 'honestweek.automatic-labels/1';
export const AUTOMATIC_EFFORT_SCHEMA = 'honestweek.automatic-effort/1';
export const AUTOMATIC_COMPARISON_SCHEMA = 'honestweek.automatic-comparison/1';

const AUTOMATIC_SCHEMA = 'honestweek.automatic/1';
const POLICY = 'signals/1';
const HASH = /^[a-f0-9]{64}$/;
const FINDING_KEY = /^pf-[a-p]{12}$/;
const VERSION = /^[a-p]{24}$/;
const DECISIONS = new Set(['unjudged', 'useful', 'routine', 'wrong', 'unsure']);
const SEVERITIES = new Set(['look', 'note']);
const DISPOSITIONS = new Set(['informational', 'needs-review', 'confirmed', 'expected', 'wrong']);
const SOURCES = new Set(['rule', 'human']);
const JUDGMENTS = new Set(['useful', 'routine', 'wrong', 'unknown']);
const CONSEQUENCES = new Set(['consequential', 'not-consequential', 'not-applicable', 'unknown']);
const REASONS = new Set([
  'source-supports-action',
  'source-supports-routine',
  'source-contradicts',
  'insufficient-evidence',
]);

const exactKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join('\0') === [...keys].sort().join('\0');
const requireThat = (condition, message) => {
  if (!condition) throw new Error('Invalid automatic evaluation ' + message + '.');
};

function validateFindings(report) {
  requireThat(report && typeof report === 'object' && !Array.isArray(report)
    && Array.isArray(report.findings)
    && (report.trace === undefined || Array.isArray(report.trace)), 'report findings');
  const findings = new Map();
  for (const finding of report.findings) {
    requireThat(finding && typeof finding === 'object' && !Array.isArray(finding)
      && FINDING_KEY.test(finding.key ?? '') && PAGE_IDS.session.test(finding.session ?? '')
      && PAGE_IDS.event.test(finding.event ?? '') && VERSION.test(finding.version ?? '')
      && DECISIONS.has(finding.decision) && SEVERITIES.has(finding.severity), 'report finding');
    requireThat(!findings.has(finding.key), 'duplicate report finding');
    findings.set(finding.key, finding);
  }
  return findings;
}

function traceIndex(report) {
  if (!Array.isArray(report.trace)) return undefined;
  const index = new Map();
  for (const row of report.trace) {
    if (!index.has(row?.event)) index.set(row?.event, []);
    index.get(row?.event).push(row);
  }
  return index;
}

function validateAutomatic(report, automatic) {
  const findings = validateFindings(report);
  const traces = traceIndex(report);
  const topKeys = automatic && typeof automatic === 'object' && !Array.isArray(automatic)
    ? Object.keys(automatic) : [];
  requireThat(['schema', 'policy', 'snapshot', 'rows'].every((key) => topKeys.includes(key))
    && topKeys.every((key) => ['schema', 'policy', 'snapshot', 'rows', 'basis', 'checks'].includes(key))
    && automatic.schema === AUTOMATIC_SCHEMA && automatic.policy === POLICY
    && HASH.test(automatic.snapshot ?? '') && Array.isArray(automatic.rows), 'automatic snapshot');
  if (Object.hasOwn(automatic, 'basis')) requireThat(HASH.test(automatic.basis ?? ''), 'automatic basis');
  if (Object.hasOwn(automatic, 'checks')) requireThat(Array.isArray(automatic.checks), 'automatic checks');
  requireThat(automatic.rows.length === findings.size, 'automatic rows must cover every finding');
  const rows = new Map();
  for (const row of automatic.rows) {
    const rowKeys = row && typeof row === 'object' && !Array.isArray(row) ? Object.keys(row) : [];
    const required = ['key', 'session', 'event', 'version', 'disposition', 'reason', 'manual',
      'audit', 'source', 'fingerprint'];
    requireThat(required.every((key) => rowKeys.includes(key))
      && rowKeys.every((key) => [...required, 'advice'].includes(key)), 'automatic row fields');
    const finding = findings.get(row.key);
    requireThat(finding && !rows.has(row.key), 'duplicate or unknown automatic row');
    requireThat(row.session === finding.session && row.event === finding.event && row.version === finding.version,
      'automatic row finding join');
    requireThat(DISPOSITIONS.has(row.disposition) && typeof row.reason === 'string'
      && row.reason.length > 0 && row.reason.length <= 4096
      && typeof row.manual === 'boolean' && typeof row.audit === 'boolean'
      && SOURCES.has(row.source), 'automatic row type');
    if (Object.hasOwn(row, 'advice')) requireThat(['inspect', 'expected', 'abstain'].includes(row.advice),
      'automatic row advice');
    requireThat(HASH.test(row.fingerprint ?? '')
      && row.fingerprint === findingFingerprint(report, finding, traces), 'automatic row evidence fingerprint');
    rows.set(row.key, row);
  }
  requireThat(rows.size === findings.size, 'automatic finding coverage');
  return { findings, rows };
}

function validLabel(row) {
  if (!JUDGMENTS.has(row.judgment) || !CONSEQUENCES.has(row.consequence) || !REASONS.has(row.reason)) return false;
  if (row.judgment === 'useful') {
    return row.reason === 'source-supports-action'
      && ['consequential', 'not-consequential', 'unknown'].includes(row.consequence);
  }
  if (row.judgment === 'routine') {
    return row.reason === 'source-supports-routine' && row.consequence === 'not-applicable';
  }
  if (row.judgment === 'wrong') {
    return row.reason === 'source-contradicts' && row.consequence === 'not-applicable';
  }
  return row.reason === 'insufficient-evidence' && row.consequence === 'unknown';
}

function validateLabels(automatic, automaticRows, labels) {
  requireThat(exactKeys(labels, ['schema', 'snapshot', 'reviewerRole', 'rows'])
    && labels.schema === AUTOMATIC_LABELS_SCHEMA && labels.snapshot === automatic.snapshot
    && labels.reviewerRole === 'independent' && Array.isArray(labels.rows), 'independent labels snapshot');
  requireThat(labels.rows.length === automaticRows.size, 'label rows must cover every finding');
  const rows = new Map();
  for (const row of labels.rows) {
    requireThat(exactKeys(row, ['key', 'session', 'event', 'fingerprint', 'judgment', 'consequence', 'reason']),
      'blind label fields');
    const automaticRow = automaticRows.get(row.key);
    requireThat(automaticRow && !rows.has(row.key), 'duplicate or unknown label row');
    requireThat(row.session === automaticRow.session && row.event === automaticRow.event
      && row.fingerprint === automaticRow.fingerprint && HASH.test(row.fingerprint ?? ''),
    'label evidence join');
    requireThat(validLabel(row), 'label judgment or consequence');
    rows.set(row.key, row);
  }
  requireThat(rows.size === automaticRows.size, 'label finding coverage');
  return rows;
}

function emptyEffort() {
  return { status: 'unavailable', pairs: 0, baseline: null, treatment: null, difference: null };
}

function validateArm(arm) {
  return exactKeys(arm, ['activeSeconds', 'touches'])
    && Number.isSafeInteger(arm.activeSeconds) && arm.activeSeconds >= 0
    && Number.isSafeInteger(arm.touches) && arm.touches >= 0;
}

function addSafe(target, source) {
  for (const key of ['activeSeconds', 'touches']) {
    const sum = target[key] + source[key];
    requireThat(Number.isSafeInteger(sum), 'effort total');
    target[key] = sum;
  }
}

function effortSummary(automatic, effort) {
  if (effort == null) return emptyEffort();
  requireThat(exactKeys(effort, ['schema', 'snapshot', 'pairs'])
    && effort.schema === AUTOMATIC_EFFORT_SCHEMA && effort.snapshot === automatic.snapshot
    && Array.isArray(effort.pairs) && effort.pairs.length > 0, 'effort snapshot or pairs');
  const ids = new Set();
  const baseline = { activeSeconds: 0, touches: 0 };
  const treatment = { activeSeconds: 0, touches: 0 };
  for (const pair of effort.pairs) {
    requireThat(exactKeys(pair, ['id', 'baseline', 'treatment'])
      && typeof pair.id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(pair.id)
      && !ids.has(pair.id) && validateArm(pair.baseline) && validateArm(pair.treatment), 'paired effort');
    ids.add(pair.id);
    addSafe(baseline, pair.baseline);
    addSafe(treatment, pair.treatment);
  }
  const difference = {
    activeSeconds: treatment.activeSeconds - baseline.activeSeconds,
    touches: treatment.touches - baseline.touches,
  };
  requireThat(Number.isSafeInteger(difference.activeSeconds) && Number.isSafeInteger(difference.touches),
    'effort difference');
  return { status: 'reported', pairs: effort.pairs.length, baseline, treatment, difference,
    limit: 'Self-reported pairs. Coverage, timing and inclusion of audits and corrections are unverified.' };
}

function blankSeverity() {
  return { eligibleUnresolved: 0, baselineManual: 0, treatmentManual: 0, spotAudits: 0, automated: 0 };
}

function incrementLabel(counts, label) {
  counts[label.judgment]++;
}

/** Make the independent worksheet without exposing the automatic review's decisions. */
export function blankAutomaticLabels(report, automatic) {
  const { rows } = validateAutomatic(report, automatic);
  return {
    schema: AUTOMATIC_LABELS_SCHEMA,
    snapshot: automatic.snapshot,
    reviewerRole: 'independent',
    // Avoid disclosing the detector's pattern and severity ordering.
    rows: [...automatic.rows].sort((a, b) => a.fingerprint.localeCompare(b.fingerprint)).map((row) => ({
      key: row.key,
      session: row.session,
      event: row.event,
      fingerprint: rows.get(row.key).fingerprint,
      judgment: 'unknown',
      consequence: 'unknown',
      reason: 'insufficient-evidence',
    })),
  };
}

/** Compare current manual review with a separately labeled automatic review snapshot. */
export function compareAutomatic({ report, automatic, labels, effort = null }) {
  requireThat(arguments.length === 1, 'call');
  const { findings, rows } = validateAutomatic(report, automatic);
  const labelRows = validateLabels(automatic, rows, labels);
  const bySeverity = { look: blankSeverity(), note: blankSeverity() };
  const labelCounts = { useful: 0, routine: 0, wrong: 0, unknown: 0 };
  const hidden = {
    total: 0,
    knownActionable: 0,
    adverseActionable: 0,
    knownConsequential: 0,
    adverseConsequential: 0,
    unknown: 0,
  };
  let eligibleUnresolved = 0;
  let treatmentManual = 0;
  let spotAudits = 0;
  for (const [key, finding] of findings) {
    if (!['unjudged', 'unsure'].includes(finding.decision)) continue;
    eligibleUnresolved++;
    const automaticRow = rows.get(key);
    const label = labelRows.get(key);
    const severity = bySeverity[finding.severity];
    const manuallyRead = automaticRow.manual || automaticRow.audit;
    severity.eligibleUnresolved++;
    severity.baselineManual++;
    if (manuallyRead) { treatmentManual++; severity.treatmentManual++; }
    else severity.automated++;
    if (automaticRow.audit) { spotAudits++; severity.spotAudits++; }
    incrementLabel(labelCounts, label);
    if (manuallyRead) continue;
    hidden.total++;
    const unknownJudgment = label.judgment === 'unknown';
    const unknownConsequence = label.judgment === 'useful' && label.consequence === 'unknown';
    if (label.judgment === 'useful') hidden.knownActionable++;
    if (label.judgment === 'useful' || unknownJudgment) hidden.adverseActionable++;
    if (label.judgment === 'useful' && label.consequence === 'consequential') hidden.knownConsequential++;
    if (unknownJudgment || (label.judgment === 'useful'
      && ['consequential', 'unknown'].includes(label.consequence))) hidden.adverseConsequential++;
    if (unknownJudgment || unknownConsequence) hidden.unknown++;
  }
  const controls = {
    manualAll: { required: eligibleUnresolved, knownConsequential: 0, adverseConsequential: 0 },
    hideAll: { required: 0, knownConsequential: 0, adverseConsequential: 0 },
  };
  for (const [key, finding] of findings) {
    if (!['unjudged', 'unsure'].includes(finding.decision)) continue;
    const { consequence } = labelRows.get(key);
    if (consequence === 'consequential') controls.hideAll.knownConsequential++;
    if (consequence === 'consequential' || consequence === 'unknown') controls.hideAll.adverseConsequential++;
  }
  const manualReduction = eligibleUnresolved - treatmentManual;
  const manualReductionRate = eligibleUnresolved ? manualReduction / eligibleUnresolved : null;
  return {
    schema: AUTOMATIC_COMPARISON_SCHEMA,
    snapshot: automatic.snapshot,
    policy: automatic.policy,
    population: {
      totalFindings: findings.size,
      eligibleUnresolved,
      baselineManual: eligibleUnresolved,
      treatmentManual,
      spotAudits,
      automated: manualReduction,
      bySeverity,
    },
    controls,
    labels: labelCounts,
    hidden,
    workload: { manualReduction, manualReductionRate, effort: effortSummary(automatic, effort) },
    safety: {
      status: 'not-established',
      empirical: false,
      reason: 'This comparison describes a labeled held-out sample. It does not establish safety.',
    },
  };
}
