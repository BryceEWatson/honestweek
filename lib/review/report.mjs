// Private reviews read fresh configured logs only. Nothing here sends or publishes a report.
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { buildWorkHistory } from '../replay/index.mjs';
import { letterHash } from '../replay/ids.mjs';
import { createRedactor } from '../redact.mjs';
import { createProblemsRoute, redactAnswer } from '../view/problems-route.mjs';
import { PAGE_IDS } from '../view/page-link.mjs';
import { reviewCoverage } from './coverage.mjs';
import { landingCoverage } from './landings.mjs';
import { compareReview, schema, worksheet } from './progress.mjs';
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
    for (const name of ['review.json', 'review.md', 'judgments.txt']) {
      writeFileSync(join(staging, name), files[name], { flag: 'wx', mode: 0o600 });
    }
    renameSync(staging, target);
  } catch (err) {
    rmSync(staging, { recursive: true, force: true });
    throw err;
  }
}

// Changing a check starts a separate comparison even when the catalog version didn't move.
function ruleVersion() {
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

export function assembleReview({ week, history, now, previous, judgments }) {
  const { config, demo, from, to, timezone } = week;
  const checked = createProblemsRoute({ longSessionTokens: config.longSessionTokens ?? null }).checked(history, now);
  if (!checked) throw new Error('The problem checks did not finish.');
  const { result, keys } = checked;
  const eligible = new Set(history.sessions.filter((s) => s.private === false).map((s) => s.key));
  const events = new Map(history.events.filter((e) => eligible.has(e.session) &&
    e.t >= history.window.startT && e.t < history.window.endT).map((e) => [e.id, e]));
  const version = ruleVersion();
  const findings = [];
  const rules = result.patterns.map((p) => {
    const rule = letterHash(JSON.stringify([version, p.id, p.detection, result.thresholds, p.fixVersion, config.longSessionTokens]), 24);
    for (const f of p.findings) {
      if (!PAGE_IDS.session.test(f.session) || !PAGE_IDS.event.test(f.event) || !keys.has(f)) throw new Error('A finding lacks its replay reference.');
      findings.push({ key: keys.get(f), pattern: p.id, rule: f.rule, version: rule, severity: f.severity,
        evidence: f.verdictEvidence, session: f.session, event: f.event, at: f.at, note: f.note });
    }
    return { pattern: p.id, headline: p.headline ?? p.name, status: p.status, version: rule,
      fixVersion: p.fixVersion ?? null, action: p.mitigation?.[0]?.action ?? null,
      verify: p.testExpect ?? null, rechecks: (p.fixTests ?? []).map((t) => ({
        version: t.version, session: t.session, event: t.event, at: t.at, fired: t.fired.state, problem: t.problem.state
      })) };
  });
  const scope = reviewScope(week);
  const verification = reviewCoverage(history);
  const occupied = new Set(findings.map((f) => f.session));
  const quiet = new Map();
  for (const e of events.values()) if (!occupied.has(e.session) && !quiet.has(e.session)) quiet.set(e.session, e.id);
  const sample = [...quiet].map(([session,event]) => ({session,event})).sort((a,b) =>
    letterHash(from + a.session).localeCompare(letterHash(from + b.session))).slice(0, 5);
  const report = { schema, scope, demo, createdAt: new Date(now).toISOString(), since: previous?.createdAt ?? null,
    window: { from, to, timezone }, limited: !!week.windowNote, catalog: result.catalog.version,
    sessions: result.coverage.sessions.value, toolCalls: result.coverage.toolCalls.value, skipped: history.skipped,
    statusCounts: result.statusCounts, verification, git: landingCoverage(config, history, verification), findings, rules, sample };
  return compareReview(report, previous, judgments, events);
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
    const report = assembleReview({ week, history, now: started, previous, judgments });
    const safe = redactAnswer(report, scrub);
    const json = JSON.stringify(safe, null, 2) + '\n';
    const markdown = renderReview(safe);
    const sheet = worksheet(safe);
    if ('--review-out' in values) {
      saveReview(resolve(cwd, values['--review-out']), { 'review.json': json, 'review.md': markdown, 'judgments.txt': sheet });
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
