// Private reviews read fresh configured logs only. Nothing here sends or publishes a report.
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { buildWorkHistory } from '../replay/index.mjs';
import { letterHash } from '../replay/ids.mjs';
import { createRedactor } from '../redact.mjs';
import { createProblemsRoute, redactAnswer } from '../view/problems-route.mjs';
import { PAGE_IDS } from '../view/page-link.mjs';
import { isPrLanded, testRunResult } from '../replay/metrics.mjs';
import { blankAdvice, carryOutstanding, deriveAutomatic, findingFingerprint, reviewHistory } from './automatic.mjs';
import { blankAutomaticLabels } from './evaluation/automatic.mjs';
import { receiptOf, reviewCoverage } from './coverage.mjs';
import { landingCoverage } from './landings.mjs';
import { compareReview, schema, worksheet } from './progress.mjs';
import { auxiliaryCheckResult, followUp } from './followup.mjs';
import { renderDashboard } from './dashboard.mjs';
import { renderReview } from './summary.mjs';

function input(path) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > 64 * 1024 * 1024) throw new Error('Expected a review file under 64 MB.');
  return readFileSync(path, 'utf8').replace(/^\uFEFF/, '');
}

function absent(path) {
  try { lstatSync(path); return false; }
  catch (e) { if (e.code === 'ENOENT') return true; throw e; }
}

export function saveReview(target, files) {
  savePrivateBundle(target, Object.fromEntries(['review.json', 'review.md', 'judgments.txt', 'review.html'].map(name => [name, files[name]])));
}

export function savePrivateBundle(target, files) {
  // Resolve the parent first so a junction into a checkout is treated like that checkout.
  const parent = realpathSync(dirname(target));
  for (let p = parent; ; p = dirname(p)) {
    if (!absent(join(p, '.git')) || (!absent(join(p, 'HEAD')) && !absent(join(p, 'objects')))) {
      throw new Error('Choose a private review folder outside Git.');
    }
    if (p === dirname(p)) break;
  }
  if (!absent(target)) throw new Error('Choose a new folder for each review.');
  const staging = join(parent, '.review-' + randomUUID());
  mkdirSync(staging, { mode: 0o700 });
  try {
    for (const name of Object.keys(files)) {
      if (!/^[a-z]+\.(json|txt|html|md)$/.test(name)) throw new Error('Invalid private file name.');
      writeFileSync(join(staging, name), files[name], { flag: 'wx', mode: 0o600 });
    }
    renameSync(staging, target);
  } catch (err) {
    rmSync(staging, { recursive: true, force: true });
    throw err;
  }
}

// Changing a check starts a separate comparison even when the catalog version didn't move.
export function ruleVersion() {
  return letterHash(['checks','classify','context','backing','index','fix-tests'].map((name) =>
    readFileSync(new URL('../problems/' + name + '.mjs', import.meta.url), 'utf8').replace(/\r\n/g, '\n')).join('\0'), 24);
}

// The author list changes which landings are eligible. Never compare groups that
// used different identities, even if the project folders stayed the same.
export function reviewScope({ demo, config, roots }) {
  if (demo) return letterHash('demo', 24);
  const identities = [...new Set(config.identity.authorEmails.map((x) => x.toLowerCase()))].sort();
  return letterHash(JSON.stringify([config.repos.map((r) => [r.label, r.resolvedPath ?? r.path, r.role]), roots, identities]), 24);
}

// A tool invocation and its completion can be different log records.
export function automaticTraceEvidence(event, demo = false) {
  const record = ref => ref ? receiptOf({ refs: [ref] }) : null;
  const records = [(event.refs ?? []).map(record), record(event.end?.ref)];
  return {
    session: event.session, receipt: receiptOf(event),
    // Keep a compact commitment to every contributing record. The synthetic
    // demo embeds a fresh temporary directory in those records on each run.
    ...(!demo ? { recordDigest: letterHash(JSON.stringify(records), 32) } : {}),
    endAt: Number.isFinite(event.end?.t) ? new Date(event.end.t).toISOString() : null,
  };
}

export function assembleReview({ week, history, now, previous, judgments, automatic = false }) {
  const { config, demo, from, to, timezone } = week;
  const checked = createProblemsRoute({ longSessionTokens: config.longSessionTokens ?? null }).checked(history, now);
  if (!checked) throw new Error('The problem checks did not finish.');
  const { result, keys } = checked;
  const eligible = new Set(history.sessions.filter((s) => s.private === false).map((s) => s.key));
  const eventTime = (event) => Number.isFinite(event?.t) ? event.t : Date.parse(event?.at ?? '');
  const events = new Map(history.events.filter((e) => eligible.has(e.session) &&
    Number.isFinite(eventTime(e)) && eventTime(e) >= history.window.startT && eventTime(e) < history.window.endT).map((e) => [e.id, e]));
  const version = ruleVersion();
  const findings = [];
  const rules = result.patterns.map((p) => {
    const rule = letterHash(JSON.stringify([version, p.id, p.detection, result.thresholds, p.fixVersion, config.longSessionTokens]), 24);
    for (const f of p.findings) {
      if (!PAGE_IDS.session.test(f.session) || !PAGE_IDS.event.test(f.event) || !keys.has(f)) throw new Error('A finding lacks its replay reference.');
      findings.push({ key: keys.get(f), pattern: p.id, rule: f.rule, version: rule, severity: f.severity,
        evidence: f.verdictEvidence, session: f.session, event: f.event, at: f.at, note: f.note,
        ...(events.get(f.related)?.session === f.session ? { related: f.related } : {}) });
    }
    return { pattern: p.id, headline: p.headline ?? p.name, status: p.status, version: rule,
      fixVersion: p.fixVersion ?? null, action: p.mitigation?.[0]?.action ?? null,
      verify: p.testExpect ?? null, rechecks: (p.fixTests ?? []).map((t) => ({
        version: t.version, session: t.session, event: t.event, at: t.at, fired: t.fired.state, problem: t.problem.state
      })) };
  });
  const scope = reviewScope(week);
  const verification = reviewCoverage(history);
  // Keep the mapping in the private report. Match before redaction so two
  // projects with the same redacted label never acquire each other's sessions.
  const projects = config.repos.filter((r) => ['featured', 'reference'].includes(r.role))
    .map(({ label }) => ({ label, sessions: [...eligible].filter((key) => history._sessionRepo(key) === label) }));
  const cases = followUp(history, verification, findings);
  // The turn and landing checks see different evidence from the stricter check-to-claim
  // match. Preserve the warning without promoting it to proof of a failed claim.
  for (const f of findings) {
    if (f.severity !== 'look' || !['claim-contradicts-evidence', 'unverified-done-claim'].includes(f.pattern) ||
        events.get(f.event)?.session !== f.session) continue;
    const prior = cases.find((c) => c.event === f.event && c.session === f.session &&
      ['unchecked', 'failed-claim', 'stale'].includes(c.kind));
    if (prior && prior.kind !== 'unchecked') {
      prior.key = f.key;
      prior.pattern = f.pattern;
      continue;
    }
    const landing = isPrLanded(events.get(f.event));
    const kind = landing ? 'landing-gap' : f.pattern === 'claim-contradicts-evidence' ? 'review-claim' : 'unchecked';
    const item = { kind, session: f.session, event: f.event, at: f.at, state: 'uncertain',
      key: f.key, pattern: f.pattern, note: f.note, evidenceEvent: f.related ?? prior?.evidenceEvent ?? null,
      laterEvent: null, next: landing ? 'Check the pull request and CI records before deciding whether tests were missing.'
        : 'Compare the recorded check with the work described. Confirm the revision and any later correction.' };
    if (prior) Object.assign(prior, item);
    else cases.push(item);
  }
  // Put the few specific contradictions ahead of the larger backlog of missing records.
  const rank = (c) => c.kind === 'review-claim' || c.kind === 'failed-claim' ? 0 :
    c.state === 'open' ? 1 : c.key ? 2 : c.state === 'recovered' ? 4 : 3;
  cases.sort((a, b) => rank(a) - rank(b));
  for (const c of cases) {
    if (events.get(c.event)?.session !== c.session || !eligible.has(c.session) ||
        [c.evidenceEvent, c.laterEvent, ...(c.attempts ?? []).map((attempt) => attempt.event)]
          .some((id) => id != null && events.get(id)?.session !== c.session)) {
      throw new Error('A follow-up lacks its local replay reference.');
    }
  }
  // A compact, typed timeline. Never copy tool input, output or message text into it.
  const traceIds = new Set(cases.flatMap((c) => [c.event, c.evidenceEvent, c.laterEvent,
    ...(c.attempts ?? []).map((attempt) => attempt.event)]));
  for (const f of findings) if (automatic || f.severity === 'look') traceIds.add(f.event);
  const trace = [];
  const verificationByEvent = new Map(verification.rows.filter((row) => row.stepId).map((row) => [row.stepId, row]));
  const number = (n) => Number.isSafeInteger(n) && n >= 0 ? n : null;
  for (const id of traceIds) {
    const e = events.get(id);
    if (!e) continue;
    const result = testRunResult(e) ?? auxiliaryCheckResult(e);
    const counts = result && e.derived.tests;
    const verified = verificationByEvent.get(id);
    trace.push({ event: id, at: e.at, kind: e.kind, result: result ?? null,
      ...(automatic ? automaticTraceEvidence(e, demo) : {}),
      passed: number(counts?.pass), failed: number(counts?.fail), suitesFailed: number(counts?.suitesFailed),
      reason: verified?.reason ?? null, scope: verified?.scope ?? null });
  }
  const occupied = new Set([...findings, ...cases].map((f) => f.session));
  const quiet = new Map();
  for (const e of events.values()) if (!occupied.has(e.session) && !quiet.has(e.session)) quiet.set(e.session, e.id);
  const sample = [...quiet].map(([session,event]) => ({session,event})).sort((a,b) =>
    letterHash(from + a.session).localeCompare(letterHash(from + b.session))).slice(0, 5);
  const report = { schema, scope, demo, createdAt: new Date(now).toISOString(), since: previous?.createdAt ?? null,
    window: { from, to, timezone }, limited: !!week.windowNote, catalog: result.catalog.version,
    sessions: result.coverage.sessions.value, toolCalls: result.coverage.toolCalls.value, skipped: history.skipped,
    projects, trace, followUp: cases,
    statusCounts: result.statusCounts, verification, git: landingCoverage(config, history, verification), findings, rules, sample };
  const changed = new Set();
  if (automatic && previous) {
    // The previous worksheet carries keys and rule versions. Check the source
    // record as well, so an edited log cannot inherit an earlier decision.
    const prior = reviewHistory(previous);
    if (judgments && !previous.automatic) throw new Error('Use the original automatic review for corrections.');
    const priorKeys = new Set([...previous.findings, ...previous.outstanding].map(f => f.key));
    const safe = redactAnswer(report, createRedactor(config).redact);
    const index = new Map(safe.trace.map(t => [t.event, [t]]));
    for (const f of safe.findings) {
      if ((priorKeys.has(f.key) || judgments) && prior.get(f.key) !== findingFingerprint(safe, f, index)) {
        changed.add(f.key);
      }
    }
  }
  return compareReview(report, previous, judgments, events, changed);
}

// Use only a fresh, redacted snapshot, even when the local viewer is showing private text.
export function snapshotDashboard({ week, history, now }) {
  const report = assembleReview({ week, history, now, previous: null, judgments: '' });
  const safe = redactAnswer(report, createRedactor(week.config).redact);
  return renderDashboard(safe, worksheet(safe));
}

export async function runReview({ week, values, flags, cwd, io, now }) {
  const { config, roots, from, to, timezone } = week;
  const scrub = createRedactor(config).redact;
  try {
    const read = (key) => key in values ? input(resolve(cwd, values[key])) : null;
    const previous = '--since' in values ? JSON.parse(read('--since')) : null;
    if ('--since' in values && !previous) throw new Error('Expected an earlier review.');
    const judgments = read('--judgments') ?? '';
    const started = now();
    const history = await buildWorkHistory({ config, roots, from, to, timezone, usage: true, keepRaw: true, updates: true });
    const automatic = flags.has('--auto-review');
    const report = assembleReview({ week, history, now: started, previous, judgments, automatic });
    const safe = redactAnswer(report, scrub);
    const encode = value => JSON.stringify(value, null, 2) + '\n';
    if (automatic) {
      carryOutstanding(safe, reviewHistory(previous));
      const advice = '--advice' in values ? JSON.parse(read('--advice')) : undefined;
      safe.automatic = deriveAutomatic(safe, { advice });
    }
    const json = encode(safe);
    const markdown = renderReview(safe);
    const sheet = worksheet(safe);
    if ('--review-out' in values) {
      const files = { 'review.json': json, 'review.md': markdown, 'judgments.txt': sheet,
        'review.html': renderDashboard(safe, sheet, { attention: automatic || flags.has('--attention') }) };
      const target = resolve(cwd, values['--review-out']);
      if (automatic) {
        savePrivateBundle(target, { ...files, 'automatic.json': encode(safe.automatic),
          'audit.json': encode(blankAutomaticLabels(safe, safe.automatic)),
          'advice.json': encode(blankAdvice(safe.automatic)) });
      } else saveReview(target, files);
    }
    io.out(flags.has('--json') ? json : markdown);
    return 0;
  } catch (err) {
    const message = err instanceof SyntaxError || err instanceof TypeError || err.code
      ? 'Check the input files, logs and output folder.' : scrub(err.message);
    io.err('honestweek problems: ' + message + '\n');
    return 1;
  }
}
