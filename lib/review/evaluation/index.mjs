// Private, held-out evaluation for the two completion-claim checks. The blind cases
// are deliberately separate from the detector reveal used later for scoring.
import { letterHash } from '../../replay/ids.mjs';
import { PAGE_IDS } from '../../view/page-link.mjs';

export const EVALUATION_PLAN_SCHEMA = 'honestweek.evaluation-plan/1';
export const EVALUATION_CASES_SCHEMA = 'honestweek.evaluation-cases/1';
export const EVALUATION_REVEAL_SCHEMA = 'honestweek.evaluation-reveal/1';

const OPPORTUNITY_VERSION = 'claim-turn/1';
const TARGET_PATTERNS = new Set(['unverified-done-claim', 'claim-contradicts-evidence']);
const LETTER_VERSION = /^[a-p]{24}$/;

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const exactKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join('\0') === [...keys].sort().join('\0');
const requireThat = (condition, message) => {
  if (!condition) throw new Error('Invalid evaluation ' + message + '.');
};

function normalizedRules(rules) {
  requireThat(Array.isArray(rules) && rules.length === TARGET_PATTERNS.size, 'rule plan');
  const out = rules.map((rule) => {
    requireThat(exactKeys(rule, ['pattern', 'version'])
      && TARGET_PATTERNS.has(rule.pattern) && LETTER_VERSION.test(rule.version ?? ''), 'rule plan');
    return { pattern: rule.pattern, version: rule.version };
  }).sort((a, b) => a.pattern.localeCompare(b.pattern));
  requireThat(new Set(out.map((rule) => rule.pattern)).size === TARGET_PATTERNS.size, 'rule plan');
  return out;
}

export function planIdOf(plan) {
  return letterHash(JSON.stringify({
    schema: plan.schema,
    scope: plan.scope,
    window: plan.window,
    seed: plan.seed,
    reviewMinutes: plan.reviewMinutes,
    opportunityVersion: plan.opportunityVersion,
    rules: normalizedRules(plan.rules),
    sample: plan.sample,
  }), 24);
}

export function validateEvaluationPlan(plan, report = null) {
  requireThat(exactKeys(plan, ['schema', 'scope', 'window', 'seed', 'reviewMinutes', 'opportunityVersion', 'rules', 'sample'])
    && plan.schema === EVALUATION_PLAN_SCHEMA, 'plan schema');
  requireThat(typeof plan.scope === 'string' && plan.scope.length > 0, 'scope');
  requireThat(exactKeys(plan.window, ['from', 'to', 'timezone'])
    && typeof plan.window.from === 'string' && typeof plan.window.to === 'string'
    && typeof plan.window.timezone === 'string', 'window');
  requireThat(Number.isSafeInteger(plan.seed) && plan.seed >= 0, 'seed');
  requireThat(Number.isSafeInteger(plan.reviewMinutes) && plan.reviewMinutes > 0, 'review time');
  requireThat(plan.opportunityVersion === OPPORTUNITY_VERSION, 'opportunity version');
  const rules = normalizedRules(plan.rules);
  requireThat(exactKeys(plan.sample, ['busySessions', 'quietSessions']), 'sample plan');
  for (const key of ['busySessions', 'quietSessions']) {
    requireThat(Number.isSafeInteger(plan.sample?.[key]) && plan.sample[key] >= 0, 'sample size');
  }
  requireThat(plan.sample.busySessions + plan.sample.quietSessions > 0, 'sample size');
  if (report) {
    requireThat(report.scope === plan.scope, 'scope');
    requireThat(same(report.window, plan.window), 'window');
    const available = new Map((report.rules ?? []).map((rule) => [rule.pattern, rule.version]));
    requireThat(rules.every((rule) => available.get(rule.pattern) === rule.version), 'rule version');
  }
  return { ...plan, rules };
}

function receiptOf(event) {
  const ref = event?.refs?.[0];
  if (!ref || !PAGE_IDS.session.test(ref.src ?? '') || !Number.isSafeInteger(ref.off) || ref.off < 0
      || !Number.isSafeInteger(ref.len) || ref.len <= 0 || !/^[a-p]{16}$/.test(ref.digest ?? '')) return null;
  return { kind: 'log-record', sourceId: ref.src, offset: ref.off, length: ref.len, digest: ref.digest };
}

function distinctReceipts(rows) {
  const seen = new Set();
  const out = [];
  for (const row of rows) {
    const key = JSON.stringify(row.receipt);
    if (!seen.has(key)) { seen.add(key); out.push(row.receipt); }
  }
  return out.length < 2 ? out : [out[0], out.at(-1)];
}

function selectSessions(rows, count, seed, stratum) {
  const take = Math.min(count, rows.length);
  return [...rows].sort((a, b) => letterHash(JSON.stringify([seed, stratum, a]), 24)
    .localeCompare(letterHash(JSON.stringify([seed, stratum, b]), 24)) || a.localeCompare(b)).slice(0, take);
}

export function evaluationCaseId(unit, session, event) {
  return 'ec-' + letterHash(JSON.stringify([OPPORTUNITY_VERSION, unit, session, event]), 16);
}

export function evaluationGroupId(session) {
  return 'eg-' + letterHash(JSON.stringify([OPPORTUNITY_VERSION, session]), 16);
}

export function evaluationRevealDigest(rows, nonce) {
  return letterHash(JSON.stringify([nonce, rows]), 24);
}

function caseRow(unit, session, event, at, receipts) {
  requireThat(PAGE_IDS.session.test(session) && (unit === 'session' ? event === null : PAGE_IDS.event.test(event))
    && typeof at === 'string' && Number.isFinite(Date.parse(at)) && Array.isArray(receipts) && receipts.length,
  'case metadata');
  return {
    id: evaluationCaseId(unit, session, event),
    unit,
    session,
    event,
    at,
    receipts,
    evidenceFingerprint: letterHash(JSON.stringify(receipts), 24),
  };
}

/**
 * Builds an independent message opportunity frame, then joins the two target detectors.
 * The selected session is the sampling group: every eligible message in it is retained.
 */
export function prepareEvaluation({ history, report, plan }) {
  const checkedPlan = validateEvaluationPlan(plan, report);
  requireThat(history?.window && Number.isFinite(history.window.startT) && Number.isFinite(history.window.endT), 'history window');
  const sessionRows = Array.isArray(history.sessions) ? history.sessions : [];
  const configuredEligible = new Set(sessionRows.filter((session) => session?.private === false).map((session) => {
    requireThat(PAGE_IDS.session.test(session.key ?? ''), 'session key');
    return session.key;
  }));
  const privateSessions = sessionRows.filter((session) => session?.private !== false).length;
  const events = new Map();
  const messages = [];
  let missingReceipts = 0;
  for (const event of history.events ?? []) {
    if (!Number.isFinite(event?.t) || event.t < history.window.startT || event.t >= history.window.endT) continue;
    events.set(event.id, event);
    if (event.kind !== 'message' || !configuredEligible.has(event.session)) continue;
    requireThat(PAGE_IDS.event.test(event.id ?? '') && PAGE_IDS.session.test(event.session ?? ''), 'source event key');
    const receipt = receiptOf(event);
    if (!receipt) { missingReceipts++; continue; }
    messages.push({ session: event.session, event: event.id, at: event.at ?? new Date(event.t).toISOString(), t: event.t, receipt });
  }
  messages.sort((a, b) => a.t - b.t || a.event.localeCompare(b.event));
  const eligibleSessions = new Set(messages.map((message) => message.session));
  const sessionsWithoutReceipts = configuredEligible.size - eligibleSessions.size;
  const messageByEvent = new Map(messages.map((message) => [message.event, message]));
  const ruleVersions = new Map(checkedPlan.rules.map((rule) => [rule.pattern, rule.version]));
  const detections = new Map();
  const busy = new Set();
  let outOfFrameFindings = 0;
  for (const finding of report.findings ?? []) {
    if (!TARGET_PATTERNS.has(finding.pattern)) continue;
    requireThat(ruleVersions.get(finding.pattern) === finding.version, 'rule version');
    const source = events.get(finding.event);
    requireThat(typeof finding.key === 'string' && /^pf-[a-p]{12}$/.test(finding.key)
      && PAGE_IDS.session.test(finding.session ?? '') && PAGE_IDS.event.test(finding.event ?? ''), 'finding key');
    requireThat(source && source.session === finding.session && configuredEligible.has(finding.session), 'finding link');
    if (source.kind !== 'message') { outOfFrameFindings++; continue; }
    const opportunity = messageByEvent.get(finding.event);
    requireThat(opportunity && opportunity.session === finding.session, 'message opportunity link');
    if (!detections.has(finding.event)) detections.set(finding.event, []);
    detections.get(finding.event).push({ pattern: finding.pattern, key: finding.key, version: finding.version });
    busy.add(finding.session);
  }
  for (const list of detections.values()) list.sort((a, b) => a.pattern.localeCompare(b.pattern) || a.key.localeCompare(b.key));

  const eligibleList = [...eligibleSessions].sort();
  const busyList = eligibleList.filter((session) => busy.has(session));
  const quietList = eligibleList.filter((session) => !busy.has(session));
  const chosen = [
    ...selectSessions(busyList, checkedPlan.sample.busySessions, checkedPlan.seed, 'busy').map((session) => ({ session, stratum: 'busy', total: busyList.length, selected: Math.min(checkedPlan.sample.busySessions, busyList.length) })),
    ...selectSessions(quietList, checkedPlan.sample.quietSessions, checkedPlan.seed, 'quiet').map((session) => ({ session, stratum: 'quiet', total: quietList.length, selected: Math.min(checkedPlan.sample.quietSessions, quietList.length) })),
  ].sort((a, b) => letterHash(JSON.stringify([checkedPlan.seed, 'blind-order', a.session]), 24)
    .localeCompare(letterHash(JSON.stringify([checkedPlan.seed, 'blind-order', b.session]), 24)) || a.session.localeCompare(b.session));
  const casesOut = [];
  const revealRows = [];
  for (const choice of chosen) {
    const sessionMessages = messages.filter((message) => message.session === choice.session);
    // A session without a receipt-bearing message cannot produce a reviewable audit case.
    if (!sessionMessages.length) continue;
    const probability = choice.selected / choice.total;
    const weight = 1 / probability;
    const receipts = distinctReceipts(sessionMessages);
    const audit = caseRow('session', choice.session, null, sessionMessages[0].at, receipts);
    casesOut.push(audit);
    revealRows.push({ caseId: audit.id, groupId: evaluationGroupId(choice.session), stratum: choice.stratum,
      stratumPopulation: choice.total, stratumSelected: choice.selected,
      inclusionProbability: probability, weight, detected: [] });
    for (const message of sessionMessages) {
      const item = caseRow('message', message.session, message.event, message.at, [message.receipt]);
      casesOut.push(item);
      revealRows.push({ caseId: item.id, groupId: evaluationGroupId(choice.session), stratum: choice.stratum,
        stratumPopulation: choice.total, stratumSelected: choice.selected,
        inclusionProbability: probability, weight, detected: detections.get(message.event) ?? [] });
    }
  }
  const planId = planIdOf(checkedPlan);
  const joinNonce = letterHash(JSON.stringify([planId, [...detections].sort(([a], [b]) => a.localeCompare(b))]), 24);
  const revealDigest = evaluationRevealDigest(revealRows, joinNonce);
  const base = { planId, scope: checkedPlan.scope, window: checkedPlan.window };
  return {
    coverage: {
      eligibleSessions: eligibleSessions.size,
      eligibleMessages: messages.length,
      missingReceipts,
      privateSessions,
      busySessions: busyList.length,
      quietSessions: quietList.length,
      selectedSessions: casesOut.filter((row) => row.unit === 'session').length,
      selectedMessages: casesOut.filter((row) => row.unit === 'message').length,
      outOfFrameFindings,
      sessionsWithoutReceipts,
    },
    cases: { schema: EVALUATION_CASES_SCHEMA, ...base, revealDigest, cases: casesOut },
    reveal: { schema: EVALUATION_REVEAL_SCHEMA, ...base, joinNonce, rows: revealRows },
  };
}
