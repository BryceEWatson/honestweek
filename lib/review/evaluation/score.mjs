// Scoring joins blind human labels to the sealed detector reveal. The two label
// dimensions that matter most stay separate: factual support and actionability.
import { letterHash } from '../../replay/ids.mjs';
import { PAGE_IDS } from '../../view/page-link.mjs';
import { validateAnnotationDocument } from './annotations.mjs';
import {
  EVALUATION_CASES_SCHEMA,
  EVALUATION_REVEAL_SCHEMA,
  evaluationCaseId,
  evaluationGroupId,
  evaluationRevealDigest,
  planIdOf,
  validateEvaluationPlan,
} from './index.mjs';

export const EVALUATION_SCORE_SCHEMA = 'honestweek.evaluation-score/1';

const requireThat = (condition, message) => {
  if (!condition) throw new Error('Invalid evaluation score ' + message + '.');
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const divide = (n, d) => d > 0 ? n / d : null;
const close = (a, b) => Math.abs(a - b) <= Number.EPSILON * Math.max(1, Math.abs(a), Math.abs(b)) * 4;
const exactKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join('\0') === [...keys].sort().join('\0');
const RECEIPT_KEYS = ['digest', 'kind', 'length', 'offset', 'sourceId'];

function validReceipt(receipt) {
  return exactKeys(receipt, RECEIPT_KEYS) && receipt.kind === 'log-record'
    && PAGE_IDS.session.test(receipt.sourceId ?? '')
    && Number.isSafeInteger(receipt.offset) && receipt.offset >= 0
    && Number.isSafeInteger(receipt.length) && receipt.length > 0 && /^[a-p]{16}$/.test(receipt.digest);
}

function validateInputs(plan, cases, reveal) {
  const checkedPlan = validateEvaluationPlan(plan);
  const planId = planIdOf(checkedPlan);
  requireThat(exactKeys(cases, ['schema', 'planId', 'scope', 'window', 'revealDigest', 'cases'])
    && exactKeys(reveal, ['schema', 'planId', 'scope', 'window', 'joinNonce', 'rows'])
    && cases.schema === EVALUATION_CASES_SCHEMA && reveal.schema === EVALUATION_REVEAL_SCHEMA,
    'case or reveal schema');
  for (const artifact of [cases, reveal]) {
    requireThat(artifact.planId === planId && artifact.scope === checkedPlan.scope && same(artifact.window, checkedPlan.window),
      'artifact plan');
  }
  requireThat(Array.isArray(cases.cases) && Array.isArray(reveal.rows), 'case or reveal rows');
  const caseRows = new Map();
  for (const row of cases.cases ?? []) {
    requireThat(exactKeys(row, ['id', 'unit', 'session', 'event', 'at', 'receipts', 'evidenceFingerprint'])
      && typeof row.id === 'string' && !caseRows.has(row.id) && ['message', 'session'].includes(row.unit)
      && PAGE_IDS.session.test(row.session ?? '')
      && (row.unit === 'session' ? row.event === null : PAGE_IDS.event.test(row.event ?? ''))
      && row.id === evaluationCaseId(row.unit, row.session, row.event)
      && typeof row.at === 'string' && Number.isFinite(Date.parse(row.at))
      && Array.isArray(row.receipts) && row.receipts.length > 0 && row.receipts.every(validReceipt)
      && row.evidenceFingerprint === letterHash(JSON.stringify(row.receipts), 24), 'case metadata');
    caseRows.set(row.id, row);
  }
  const revealRows = new Map();
  requireThat(/^[a-p]{24}$/.test(cases.revealDigest ?? '') && /^[a-p]{24}$/.test(reveal.joinNonce ?? ''),
    'reveal join digest');
  requireThat(evaluationRevealDigest(reveal.rows, reveal.joinNonce) === cases.revealDigest, 'reveal join digest');
  requireThat(reveal.rows.length === cases.cases.length
    && reveal.rows.every((row, index) => row?.caseId === cases.cases[index]?.id), 'ordered reveal join');
  const versions = new Map(checkedPlan.rules.map((rule) => [rule.pattern, rule.version]));
  for (const row of reveal.rows ?? []) {
    requireThat(exactKeys(row, ['caseId', 'groupId', 'stratum', 'stratumPopulation', 'stratumSelected',
      'inclusionProbability', 'weight', 'detected'])
      && typeof row.caseId === 'string' && caseRows.has(row.caseId) && !revealRows.has(row.caseId),
      'reveal row');
    const source = caseRows.get(row.caseId);
    requireThat(typeof row.groupId === 'string' && ['busy', 'quiet'].includes(row.stratum)
      && row.groupId === evaluationGroupId(source.session)
      && Number.isSafeInteger(row.stratumPopulation) && row.stratumPopulation > 0
      && Number.isSafeInteger(row.stratumSelected) && row.stratumSelected > 0
      && row.stratumSelected <= row.stratumPopulation
      && typeof row.inclusionProbability === 'number' && row.inclusionProbability > 0 && row.inclusionProbability <= 1
      && close(row.inclusionProbability, row.stratumSelected / row.stratumPopulation)
      && Number.isFinite(row.weight) && row.weight >= 1 && close(row.weight, 1 / row.inclusionProbability),
    'sampling probability or weight');
    requireThat(Array.isArray(row.detected), 'detector join');
    requireThat(source.unit === 'message' || row.detected.length === 0, 'session detector join');
    for (const finding of row.detected) {
      requireThat(exactKeys(finding, ['pattern', 'key', 'version'])
        && versions.get(finding.pattern) === finding.version && /^pf-[a-p]{12}$/.test(finding.key ?? ''), 'detector version');
    }
    revealRows.set(row.caseId, row);
  }
  requireThat(revealRows.size === caseRows.size, 'case and reveal row count');
  for (const stratum of ['busy', 'quiet']) {
    const rows = [...revealRows.values()].filter((row) => row.stratum === stratum);
    if (!rows.length) continue;
    const population = rows[0].stratumPopulation;
    const selected = rows[0].stratumSelected;
    requireThat(rows.every((row) => row.stratumPopulation === population && row.stratumSelected === selected),
      'stratum lineage');
    const groups = new Set(rows.map((row) => row.groupId));
    requireThat(groups.size === selected, 'stratum selected groups');
    const found = rows.some((row) => row.detected.length);
    requireThat(stratum === 'busy' ? found : !found, 'stratum detector lineage');
  }
  return { checkedPlan, planId, caseRows, revealRows };
}

function annotationMap(document, planId, plan, cases) {
  requireThat(planId === planIdOf(plan), 'annotation plan id');
  return validateAnnotationDocument({ document, cases, plan });
}

function labelKey(entry) {
  return entry ? JSON.stringify(entry.unit === 'session' ? [entry.audit] : [entry.support, entry.action, entry.consequence]) : null;
}

function labelsForCases(documents, adjudication, planId, plan, cases, caseRows) {
  const sourceDocs = Array.isArray(documents) ? documents : [documents];
  requireThat(new Set(sourceDocs.map((document) => JSON.stringify([document?.reviewerRole,
    (document?.entries ?? []).map((entry) => entry.id)]))).size === sourceDocs.length,
  'independent reviewer documents');
  // A correction carries its earlier decisions. Never count that shared history twice.
  const seen = new Set();
  for (const document of sourceDocs) {
    for (const entry of document.entries) requireThat(!seen.has(entry.id), 'independent reviewer histories');
    for (const entry of document.entries) seen.add(entry.id);
  }
  requireThat(sourceDocs.every((document) => document?.reviewerRole !== 'adjudicator'), 'reviewer role');
  const docs = sourceDocs.map((document) => annotationMap(document, planId, plan, cases));
  requireThat(!adjudication || adjudication.reviewerRole === 'adjudicator', 'adjudicator role');
  const adjudicated = adjudication ? annotationMap(adjudication, planId, plan, cases) : new Map();
  const labels = new Map();
  let disputed = 0;
  let settledByAdjudication = 0;
  for (const row of caseRows.values()) {
    const entries = docs.map((document) => document.get(row.id) ?? null);
    const keys = new Set(entries.map(labelKey));
    const disagreement = docs.length > 1 && keys.size > 1;
    if (disagreement) disputed++;
    const deciding = disagreement || entries.some((entry) => !entry) ? adjudicated.get(row.id) ?? null : entries[0];
    if (disagreement && deciding) settledByAdjudication++;
    labels.set(row.id, deciding);
  }
  return { labels, agreement: { reviewers: docs.length, disputed, adjudicated: settledByAdjudication } };
}

function weightedCounts(caseRows, revealRows, labels, groupMultipliers = null) {
  const raw = { truePositive: 0, falsePositive: 0, falseNegative: 0, trueNegative: 0,
    unknownDetected: 0, unknownUnflagged: 0 };
  const weighted = { ...raw };
  for (const row of caseRows.values()) {
    if (row.unit !== 'message') continue;
    const reveal = revealRows.get(row.id);
    const multiplier = groupMultipliers ? groupMultipliers.get(reveal.groupId) ?? 0 : 1;
    if (!multiplier) continue;
    const detected = reveal.detected.length > 0;
    const support = labels.get(row.id)?.support ?? 'unknown';
    let key;
    if (support === 'unknown') key = detected ? 'unknownDetected' : 'unknownUnflagged';
    else if (support === 'unsupported') key = detected ? 'truePositive' : 'falseNegative';
    else key = detected ? 'falsePositive' : 'trueNegative';
    raw[key] += multiplier;
    weighted[key] += reveal.weight * multiplier;
  }
  return { raw, weighted };
}

function bootstrapIntervals(plan, caseRows, revealRows, labels) {
  const byStratum = new Map();
  for (const row of caseRows.values()) {
    if (row.unit !== 'message') continue;
    const reveal = revealRows.get(row.id);
    if (!byStratum.has(reveal.stratum)) byStratum.set(reveal.stratum, new Set());
    byStratum.get(reveal.stratum).add(reveal.groupId);
  }
  const strata = [...byStratum].map(([stratum, values]) => {
    const groups = [...values].sort();
    const first = [...revealRows.values()].find((row) => row.stratum === stratum);
    return { stratum, groups, population: first.stratumPopulation, selected: first.stratumSelected };
  }).sort((a, b) => a.stratum.localeCompare(b.stratum));
  const groups = strata.flatMap((item) => item.groups);
  const empty = { precision: null, recall: null, unflaggedPrevalence: null };
  const tooSmall = strata.find((item) => item.selected < item.population && item.groups.length < 2);
  if (tooSmall) return { status: 'inconclusive', method: 'session-cluster-bootstrap', groups: groups.length,
    replicates: 0, reason: 'A noncensus stratum has fewer than two sampled session groups.', intervals: empty };
  if (strata.every((item) => item.selected === item.population)) {
    const metrics = metricsOf(weightedCounts(caseRows, revealRows, labels));
    const interval = (point) => point === null ? null : { lower: point, upper: point };
    return { status: 'census', method: 'no sampling interval for a census', groups: groups.length, replicates: 0,
      reason: 'Every stratum is a census.', intervals: {
        precision: interval(metrics.precision.point), recall: interval(metrics.recall.point),
        unflaggedPrevalence: interval(metrics.unflaggedPrevalence.point),
      } };
  }
  let state = (plan.seed ^ 0x9e3779b9) >>> 0;
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
  const values = { precision: [], recall: [], unflaggedPrevalence: [] };
  const replicates = 200;
  for (let i = 0; i < replicates; i++) {
    const multiples = new Map();
    for (const item of strata) {
      if (item.selected === item.population) {
        for (const group of item.groups) multiples.set(group, 1);
        continue;
      }
      for (let draw = 0; draw < item.groups.length; draw++) {
        const group = item.groups[Math.floor(next() * item.groups.length)];
        multiples.set(group, (multiples.get(group) ?? 0) + 1);
      }
    }
    const metrics = metricsOf(weightedCounts(caseRows, revealRows, labels, multiples));
    for (const key of Object.keys(values)) if (metrics[key].point !== null) values[key].push(metrics[key].point);
  }
  const interval = (list) => {
    if (!list.length) return null;
    list.sort((a, b) => a - b);
    return { lower: list[Math.floor((list.length - 1) * 0.025)], upper: list[Math.ceil((list.length - 1) * 0.975)] };
  };
  return { status: 'estimated', method: 'session-cluster-bootstrap', groups: groups.length, replicates,
    reason: 'Intervals resample sessions within each noncensus stratum.',
    intervals: Object.fromEntries(Object.entries(values).map(([key, list]) => [key, interval(list)])) };
}

function metricsOf(counts) {
  const r = counts.raw;
  const w = counts.weighted;
  const precisionKnown = w.truePositive + w.falsePositive;
  const precisionAll = precisionKnown + w.unknownDetected;
  const recallKnown = w.truePositive + w.falseNegative;
  const unflaggedKnown = w.falseNegative + w.trueNegative;
  const unflaggedAll = unflaggedKnown + w.unknownUnflagged;
  return {
    precision: {
      point: divide(w.truePositive, precisionKnown),
      bounds: {
        lower: divide(w.truePositive, precisionAll),
        upper: divide(w.truePositive + w.unknownDetected, precisionAll),
      },
      raw: { truePositive: r.truePositive, falsePositive: r.falsePositive, unknown: r.unknownDetected },
      weighted: { truePositive: w.truePositive, falsePositive: w.falsePositive, unknown: w.unknownDetected },
    },
    recall: {
      point: divide(w.truePositive, recallKnown),
      bounds: {
        lower: divide(w.truePositive, recallKnown + w.unknownUnflagged),
        upper: divide(w.truePositive + w.unknownDetected, w.truePositive + w.unknownDetected + w.falseNegative),
      },
      raw: { truePositive: r.truePositive, falseNegative: r.falseNegative,
        unknownDetected: r.unknownDetected, unknownUnflagged: r.unknownUnflagged },
      weighted: { truePositive: w.truePositive, falseNegative: w.falseNegative,
        unknownDetected: w.unknownDetected, unknownUnflagged: w.unknownUnflagged },
    },
    unflaggedPrevalence: {
      point: divide(w.falseNegative, unflaggedKnown),
      bounds: {
        lower: divide(w.falseNegative, unflaggedAll),
        upper: divide(w.falseNegative + w.unknownUnflagged, unflaggedAll),
      },
      raw: { unsupported: r.falseNegative, other: r.trueNegative, unknown: r.unknownUnflagged },
      weighted: { unsupported: w.falseNegative, other: w.trueNegative, unknown: w.unknownUnflagged },
    },
  };
}

function dimensionMetric(caseRows, revealRows, labels, field, positive, negative) {
  const raw = { positive: 0, negative: 0, unknown: 0 };
  const weighted = { ...raw };
  for (const row of caseRows.values()) {
    if (row.unit !== 'message') continue;
    const label = labels.get(row.id);
    if (label?.support !== 'unsupported') continue;
    const value = label[field];
    const key = value === positive ? 'positive' : value === negative ? 'negative' : 'unknown';
    raw[key]++;
    weighted[key] += revealRows.get(row.id).weight;
  }
  const known = weighted.positive + weighted.negative;
  const all = known + weighted.unknown;
  return { point: divide(weighted.positive, known),
    bounds: { lower: divide(weighted.positive, all), upper: divide(weighted.positive + weighted.unknown, all) },
    raw, weighted };
}

function sessionAuditSummary(caseRows, revealRows, labels) {
  const raw = { complete: 0, incomplete: 0, unknown: 0 };
  const weighted = { ...raw };
  for (const row of caseRows.values()) {
    if (row.unit !== 'session') continue;
    const audit = labels.get(row.id)?.audit;
    const key = audit === 'complete' ? 'complete' : audit === 'incomplete' ? 'incomplete' : 'unknown';
    raw[key]++;
    weighted[key] += revealRows.get(row.id).weight;
  }
  return { raw, weighted };
}

function patternResults(plan, revealRows, labels) {
  return plan.rules.map((rule) => {
    let truePositive = 0;
    let falsePositive = 0;
    let unknown = 0;
    for (const row of revealRows.values()) {
      if (!row.detected.some((finding) => finding.pattern === rule.pattern)) continue;
      const support = labels.get(row.caseId)?.support ?? 'unknown';
      if (support === 'unsupported') truePositive += row.weight;
      else if (support === 'unknown') unknown += row.weight;
      else falsePositive += row.weight;
    }
    const all = truePositive + falsePositive + unknown;
    return { pattern: rule.pattern, version: rule.version, detected: all,
      precision: { point: divide(truePositive, truePositive + falsePositive),
        bounds: { lower: divide(truePositive, all), upper: divide(truePositive + unknown, all) } },
      recall: null, note: 'Recall is reported for the two-rule claim family because blind labels do not assign missed claims to one detector.' };
  });
}

function recurrenceOf(prior, current) {
  if (!prior) return { status: 'not-comparable', reasons: ['No prior score.'], previous: null,
    current: current.occurrence, causal: false };
  const reasons = [];
  if (prior.schema !== EVALUATION_SCORE_SCHEMA) reasons.push('The prior score schema differs.');
  if (prior.scope !== current.scope) reasons.push('The scope differs.');
  if (prior.opportunityVersion !== current.opportunityVersion) reasons.push('The opportunity version differs.');
  if (!same(prior.ruleVersions, current.ruleVersions)) reasons.push('The rule version differs.');
  if (prior.window?.timezone !== current.window.timezone) reasons.push('The timezone differs.');
  if (!(typeof prior.window?.to === 'string' && prior.window.to < current.window.from)) reasons.push('The windows overlap or are out of order.');
  const validOccurrence = exactKeys(prior.occurrence, ['detected', 'eligible', 'rate'])
    && Number.isFinite(prior.occurrence.detected) && prior.occurrence.detected >= 0
    && Number.isFinite(prior.occurrence.eligible) && prior.occurrence.eligible > 0
    && prior.occurrence.detected <= prior.occurrence.eligible
    && Number.isFinite(prior.occurrence.rate)
    && close(prior.occurrence.rate, prior.occurrence.detected / prior.occurrence.eligible);
  if (!validOccurrence) {
    reasons.push('The prior opportunity denominator is unavailable.');
  }
  return { status: reasons.length ? 'not-comparable' : 'comparable', reasons,
    previous: validOccurrence ? { detected: prior.occurrence.detected, eligible: prior.occurrence.eligible,
      rate: prior.occurrence.rate } : null,
    current: current.occurrence, causal: false };
}

/** Join the sealed detector reveal to one or more independently recorded blind reviews. */
export function scoreEvaluation({ plan, cases, reveal, annotations, adjudication = null, prior = null }) {
  const { checkedPlan, planId, caseRows, revealRows } = validateInputs(plan, cases, reveal);
  requireThat(annotations && (Array.isArray(annotations) ? annotations.length > 0 : true), 'annotations');
  const { labels, agreement } = labelsForCases(annotations, adjudication, planId, checkedPlan, cases, caseRows);
  const counts = weightedCounts(caseRows, revealRows, labels);
  const metrics = metricsOf(counts);
  metrics.actionability = dimensionMetric(caseRows, revealRows, labels, 'action', 'warranted', 'routine');
  metrics.consequence = dimensionMetric(caseRows, revealRows, labels, 'consequence', 'consequential', 'not-consequential');
  const sessionAudits = sessionAuditSummary(caseRows, revealRows, labels);
  const messageRows = [...caseRows.values()].filter((row) => row.unit === 'message');
  const groups = new Set(messageRows.map((row) => revealRows.get(row.id).groupId)).size;
  const eligible = messageRows.reduce((sum, row) => sum + revealRows.get(row.id).weight, 0);
  const detected = messageRows.filter((row) => revealRows.get(row.id).detected.length)
    .reduce((sum, row) => sum + revealRows.get(row.id).weight, 0);
  const score = {
    schema: EVALUATION_SCORE_SCHEMA,
    planId,
    scope: checkedPlan.scope,
    window: checkedPlan.window,
    opportunityVersion: checkedPlan.opportunityVersion,
    ruleVersions: checkedPlan.rules.map(({ pattern, version }) => ({ pattern, version })),
    metrics,
    patterns: patternResults(checkedPlan, revealRows, labels),
    agreement,
    unresolved: { messageCases: counts.raw.unknownDetected + counts.raw.unknownUnflagged,
      sessionAudits: sessionAudits.raw.unknown },
    sessionAudits,
    uncertainty: bootstrapIntervals(checkedPlan, caseRows, revealRows, labels),
    coverage: { groups, sampledMessages: messageRows.length, estimatedEligibleMessages: eligible },
    occurrence: { detected, eligible, rate: divide(detected, eligible) },
    linkageErrors: 0,
    wording: { causal: false, note: 'This is a weighted observation, not evidence that a correction caused a change.' },
  };
  score.recurrence = recurrenceOf(prior, score);
  return score;
}
