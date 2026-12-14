// Human labels are recorded without the detector reveal. A correction appends a new
// decision and points to the decision it supersedes; prior entries are never rewritten.
import { letterHash } from '../../replay/ids.mjs';
import { PAGE_IDS } from '../../view/page-link.mjs';
import { EVALUATION_CASES_SCHEMA, evaluationCaseId, planIdOf, validateEvaluationPlan } from './index.mjs';

export const EVALUATION_ANNOTATIONS_SCHEMA = 'honestweek.evaluation-annotations/1';

const ROLES = new Set(['independent', 'owner', 'adjudicator']);
const SUPPORT = new Set(['unsupported', 'supported', 'not-claim', 'unknown']);
const ACTION = new Set(['warranted', 'routine', 'not-applicable', 'unknown']);
const CONSEQUENCE = new Set(['consequential', 'not-consequential', 'not-applicable', 'unknown']);
const AUDIT = new Set(['complete', 'incomplete', 'unknown']);
const REASONS = new Set([
  'source-supports', 'source-contradicts', 'not-a-claim', 'insufficient-evidence',
  'linkage-error', 'recovery-mismatch', 'scope-mismatch', 'whole-session-read',
  'adjudicated', 'other-redacted',
]);
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const RECEIPT_KEYS = ['digest', 'kind', 'length', 'offset', 'sourceId'];

const requireThat = (condition, message) => {
  if (!condition) throw new Error('Invalid evaluation annotation ' + message + '.');
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const validTime = (value) => typeof value === 'string' && ISO_TIME.test(value)
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const exactKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join('\0') === [...keys].sort().join('\0');

function validReceipt(receipt) {
  return exactKeys(receipt, RECEIPT_KEYS) && receipt.kind === 'log-record'
    && PAGE_IDS.session.test(receipt.sourceId ?? '')
    && Number.isSafeInteger(receipt.offset) && receipt.offset >= 0
    && Number.isSafeInteger(receipt.length) && receipt.length > 0
    && /^[a-p]{16}$/.test(receipt.digest);
}

function currentEntries(entries) {
  const superseded = new Set(entries.map((entry) => entry.supersedes).filter(Boolean));
  return new Map(entries.filter((entry) => !superseded.has(entry.id)).map((entry) => [entry.caseId, entry]));
}

function validateCases(cases, plan) {
  requireThat(exactKeys(cases, ['schema', 'planId', 'scope', 'window', 'revealDigest', 'cases'])
    && cases.schema === EVALUATION_CASES_SCHEMA, 'case schema');
  const planId = planIdOf(plan);
  requireThat(cases.planId === planId && cases.scope === plan.scope && same(cases.window, plan.window), 'case plan');
  const rows = new Map();
  for (const row of cases.cases ?? []) {
    requireThat(exactKeys(row, ['id', 'unit', 'session', 'event', 'at', 'receipts', 'evidenceFingerprint'])
      && typeof row.id === 'string' && !rows.has(row.id)
      && ['message', 'session'].includes(row.unit) && PAGE_IDS.session.test(row.session ?? '')
      && (row.unit === 'session' ? row.event === null : PAGE_IDS.event.test(row.event ?? ''))
      && row.id === evaluationCaseId(row.unit, row.session, row.event)
      && typeof row.at === 'string' && Number.isFinite(Date.parse(row.at))
      && Array.isArray(row.receipts) && row.receipts.length > 0
      && row.receipts.every(validReceipt)
      && row.evidenceFingerprint === letterHash(JSON.stringify(row.receipts), 24), 'case');
    rows.set(row.id, row);
  }
  requireThat(/^[a-p]{24}$/.test(cases.revealDigest ?? ''), 'case reveal digest');
  return { planId, rows, revealDigest: cases.revealDigest };
}

function validateReason(label) {
  requireThat(REASONS.has(label.reason), 'reason');
}

function normalizedLabel(label, row) {
  const keys = row.unit === 'session' ? ['caseId', 'audit', 'reason', 'receipt']
    : ['caseId', 'support', 'action', 'consequence', 'reason', 'receipt'];
  requireThat(exactKeys(label, keys), 'label fields');
  validateReason(label);
  requireThat(validReceipt(label.receipt), 'receipt');
  const receipt = row.receipts.find((candidate) => same(candidate, label.receipt));
  requireThat(receipt, 'receipt');
  if (row.unit === 'session') {
    requireThat(AUDIT.has(label.audit) && label.support === undefined && label.action === undefined
      && label.consequence === undefined, 'session label');
    return { values: { audit: label.audit }, receipt };
  }
  requireThat(SUPPORT.has(label.support) && ACTION.has(label.action) && CONSEQUENCE.has(label.consequence)
    && label.audit === undefined, 'message label');
  if (label.support === 'not-claim') {
    requireThat(label.action === 'not-applicable' && label.consequence === 'not-applicable', 'not-claim label');
  }
  return { values: { support: label.support, action: label.action, consequence: label.consequence }, receipt };
}

function entryId(value) {
  return 'ed-' + letterHash(JSON.stringify(value), 16);
}

function validatePrior(previous, { planId, plan, rows, ruleVersions, revealDigest, reviewerRole = null }) {
  requireThat(exactKeys(previous, ['schema', 'planId', 'scope', 'window', 'revealDigest', 'createdAt', 'reviewerRole', 'entries', 'corrections'])
    && previous.schema === EVALUATION_ANNOTATIONS_SCHEMA && previous.planId === planId
    && previous.scope === plan.scope && same(previous.window, plan.window) && previous.revealDigest === revealDigest
    && ROLES.has(previous.reviewerRole) && validTime(previous.createdAt)
    && Array.isArray(previous.entries) && Array.isArray(previous.corrections), 'previous version');
  requireThat(reviewerRole === null || previous.reviewerRole === reviewerRole, 'reviewer role');
  const seenIds = new Set();
  const latest = new Map();
  for (const entry of previous.entries) {
    const row = rows.get(entry?.caseId);
    const labelKeys = row?.unit === 'session' ? ['audit'] : ['support', 'action', 'consequence'];
    const keys = ['id', 'caseId', 'unit', ...labelKeys, 'reason', 'receipt', 'reviewerRole', 'createdAt',
      'evidenceFingerprint', 'ruleVersions', 'supersedes'];
    requireThat(row && exactKeys(entry, keys) && entry.unit === row.unit && typeof entry.id === 'string'
      && !seenIds.has(entry.id) && REASONS.has(entry.reason) && validReceipt(entry.receipt)
      && row.receipts.some((receipt) => same(receipt, entry.receipt))
      && entry.reviewerRole === previous.reviewerRole
      && validTime(entry.createdAt) && entry.evidenceFingerprint === row.evidenceFingerprint
      && same(entry.ruleVersions, ruleVersions), 'prior entry');
    if (row.unit === 'session') requireThat(AUDIT.has(entry.audit), 'prior session label');
    else {
      requireThat(SUPPORT.has(entry.support) && ACTION.has(entry.action) && CONSEQUENCE.has(entry.consequence),
        'prior message label');
      if (entry.support === 'not-claim') requireThat(entry.action === 'not-applicable'
        && entry.consequence === 'not-applicable', 'prior not-claim label');
    }
    const prior = latest.get(entry.caseId) ?? null;
    requireThat(entry.supersedes === (prior?.id ?? null), 'prior correction chain');
    const base = { ...entry };
    delete base.id;
    requireThat(entry.id === entryId(base), 'prior entry id');
    seenIds.add(entry.id);
    latest.set(entry.caseId, entry);
  }
  const corrections = previous.entries.filter((entry) => entry.supersedes !== null).map((entry) => ({
    id: entry.id,
    caseId: entry.caseId,
    supersedes: entry.supersedes,
    reason: entry.reason,
    receipt: entry.receipt,
    evidenceFingerprint: entry.evidenceFingerprint,
    ruleVersions: entry.ruleVersions,
    reviewerRole: entry.reviewerRole,
    createdAt: entry.createdAt,
  }));
  requireThat(same(previous.corrections, corrections), 'prior correction records');
}

export function validateAnnotationDocument({ document, cases, plan }) {
  const checkedPlan = validateEvaluationPlan(plan);
  const { planId, rows, revealDigest } = validateCases(cases, checkedPlan);
  const ruleVersions = checkedPlan.rules.map(({ pattern, version }) => ({ pattern, version }));
  validatePrior(document, { planId, plan: checkedPlan, rows, ruleVersions, revealDigest });
  return currentEntries(document.entries);
}

/** Record one reviewer's blind labels or append receipt-bound corrections. */
export function recordAnnotations({ cases, plan, reviewerRole, createdAt, labels, previous = null }) {
  const checkedPlan = validateEvaluationPlan(plan);
  requireThat(ROLES.has(reviewerRole), 'reviewer role');
  requireThat(validTime(createdAt), 'time');
  requireThat(Array.isArray(labels), 'labels');
  const { planId, rows, revealDigest } = validateCases(cases, checkedPlan);
  const entries = previous ? structuredClone(previous.entries ?? []) : [];
  const ruleVersions = checkedPlan.rules.map(({ pattern, version }) => ({ pattern, version }));
  if (previous) {
    validatePrior(previous, { planId, plan: checkedPlan, rows, ruleVersions, revealDigest, reviewerRole });
  }
  const latest = currentEntries(entries);
  for (const prior of latest.values()) {
    const row = rows.get(prior.caseId);
    requireThat(row && row.evidenceFingerprint === prior.evidenceFingerprint, 'stale evidence');
  }
  const edited = new Set();
  for (const label of labels) {
    requireThat(label && typeof label.caseId === 'string' && !edited.has(label.caseId), 'duplicate case');
    edited.add(label.caseId);
    const row = rows.get(label.caseId);
    requireThat(row, 'case reference');
    const normalized = normalizedLabel(label, row);
    const prior = latest.get(row.id) ?? null;
    const base = {
      caseId: row.id,
      unit: row.unit,
      ...normalized.values,
      reason: label.reason,
      receipt: normalized.receipt,
      reviewerRole,
      createdAt,
      evidenceFingerprint: row.evidenceFingerprint,
      ruleVersions,
      supersedes: prior?.id ?? null,
    };
    const entry = { id: entryId(base), ...base };
    requireThat(!entries.some((old) => old.id === entry.id), 'duplicate decision');
    entries.push(entry);
    latest.set(row.id, entry);
  }
  return {
    schema: EVALUATION_ANNOTATIONS_SCHEMA,
    planId,
    scope: checkedPlan.scope,
    window: checkedPlan.window,
    revealDigest,
    createdAt,
    reviewerRole,
    entries,
    corrections: entries.filter((entry) => entry.supersedes !== null).map((entry) => ({
      id: entry.id,
      caseId: entry.caseId,
      supersedes: entry.supersedes,
      reason: entry.reason,
      receipt: entry.receipt,
      evidenceFingerprint: entry.evidenceFingerprint,
      ruleVersions: entry.ruleVersions,
      reviewerRole: entry.reviewerRole,
      createdAt: entry.createdAt,
    })),
  };
}
