// The plan fixes the window and sample before reading source records. Only sample
// opens logs. Annotation never needs the answer key, a project config or a network.
import { lstatSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { openWeek } from './ask.mjs';
import { findConfig } from './config-lookup.mjs';
import { loadConfig } from './config.mjs';
import { defaultRoots } from './replay/sources.mjs';
import { resolveViewWindow, validTimezone } from './view/own-week.mjs';
import { WEEK } from './demo/week.mjs';
import { buildWorkHistory } from './replay/index.mjs';
import { letterHash } from './replay/ids.mjs';
import { loadCatalog, THRESHOLDS } from './problems/index.mjs';
import { DRAFTS } from './problems/drafts.mjs';
import { fixVersion } from './problems/fix-tests.mjs';
import { assembleReview, reviewScope, ruleVersion, savePrivateBundle } from './review/report.mjs';
import { prepareEvaluation, EVALUATION_PLAN_SCHEMA } from './review/evaluation/index.mjs';
import { recordAnnotations } from './review/evaluation/annotations.mjs';
import { verifiedAutomatic } from './review/automatic.mjs';
import { compareAutomatic } from './review/evaluation/automatic.mjs';
import { scoreEvaluation } from './review/evaluation/score.mjs';

const help = `honestweek evaluate: check how often completion warnings hold up and what they miss.

Each command writes a new private folder outside Git. Replace the capitalized paths.
  evaluate automatic --report REVIEW/review.json --labels AUDIT.json [--effort EFFORT.json] --out COMPARISON
Use independent labels from a copy of audit.json. This comparison covers findings only.
Check for missed completion claims separately with the commands below.
  evaluate plan --demo --seed 731 --sample-size 4 --review-minutes 15 --out PLAN
  evaluate sample --plan PLAN/plan.json --out SAMPLE
  evaluate annotate --plan PLAN/plan.json --cases SAMPLE/cases.json --worksheet SAMPLE/annotations.json --reviewer-role independent --out LABELS
  evaluate score --plan PLAN/plan.json --cases SAMPLE/cases.json --reveal SAMPLE/reveal.json --annotations LABELS/annotations.json --out SCORE

For real work replace --demo with --from YYYY-MM-DD --to YYYY-MM-DD.
Use the same optional --config FILE for plan and sample. Set --timezone ZONE on plan.
The sample size caps sessions, split across sessions with and without warnings.
Read the local replay for each case before editing a copy of the worksheet.
Keep reveal.json and coverage.json away from reviewers until labels are frozen.
Use correct in place of annotate with --previous LABELS/annotations.json for changes.
Roles are owner, independent or adjudicator. Repeat --annotations for separate reviews.
Score accepts --adjudication FILE and --prior-score FILE. Unknown labels stay unknown.
`;

const commands = {
  automatic: ['report', 'labels', 'effort'],
  plan: ['demo', 'from', 'to', 'timezone', 'config', 'seed', 'sample-size', 'review-minutes'],
  sample: ['plan', 'config'],
  annotate: ['plan', 'cases', 'worksheet', 'reviewer-role'],
  correct: ['plan', 'cases', 'worksheet', 'reviewer-role', 'previous'],
  score: ['plan', 'cases', 'reveal', 'annotations', 'adjudication', 'prior-score'],
};
function requireValue(value, message) {
  if (!value) {
    const error = new Error(message);
    error.safeMessage = message;
    throw error;
  }
  return value;
}
function read(path) {
  const stat = lstatSync(path);
  requireValue(stat.isFile() && stat.size <= 64 * 1024 * 1024, 'Use a regular file up to 64 MB.');
  return JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
}
function number(value, min) {
  const n = Number(value);
  requireValue(/^\d+$/.test(value) && Number.isSafeInteger(n) && n >= min, 'Check seed, session count and review minutes.');
  return n;
}
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const encode = value => JSON.stringify(value, null, 2) + '\n';

// Same version inputs as assembleReview, without needing the contents of the window.
function versions(config) {
  const version = ruleVersion();
  return ['unverified-done-claim', 'claim-contradicts-evidence'].map(pattern => {
    const p = loadCatalog().patterns.find(item => item.id === pattern);
    const fix = p.testPrompt && DRAFTS[pattern] ? fixVersion(DRAFTS[pattern]) : null;
    return { pattern, version: letterHash(JSON.stringify([version, pattern, p.detection,
      THRESHOLDS, fix, config.longSessionTokens]), 24) };
  });
}

function makePlan(v) {
  const demo = !!v.demo;
  requireValue(!demo || !(v.from || v.to || v.timezone || v.config), 'The demo has its own config and dates.');
  requireValue(demo || (v.from && v.to), 'Choose --demo or an explicit --from and --to.');
  const config = demo ? { longSessionTokens: 150_000 } : loadConfig(findConfig({ cwd: process.cwd(), flag: v.config }).path);
  const timezone = demo ? WEEK.timezone : v.timezone ?? config.week.timezone;
  requireValue(validTimezone(timezone), 'Choose a valid timezone.');
  const window = demo ? WEEK : { ...resolveViewWindow({ '--from': v.from, '--to': v.to }, timezone), timezone };
  const n = number(v['sample-size'], 2);
  const plan = {
    schema: EVALUATION_PLAN_SCHEMA, demo, window, opportunityVersion: 'claim-turn/1',
    scope: reviewScope({ demo, config, roots: defaultRoots(process.env) }),
    seed: number(v.seed, 0), reviewMinutes: number(v['review-minutes'], 1),
    rules: versions(config), sample: { busySessions: Math.ceil(n / 2), quietSessions: Math.floor(n / 2) },
  };
  return { ...plan, checksum: digest(plan) };
}

async function sample({ demo, ...plan }, config) {
  requireValue(!demo || !config, 'A demo plan cannot use a personal config.');
  const { from, to, timezone } = plan.window;
  const week = openWeek({ command: 'problems', cwd: process.cwd(), env: process.env, now: Date.now,
    io: { err: () => {} }, flags: new Set(demo ? ['--demo'] : []),
    values: demo ? {} : { '--from': from, '--to': to, '--timezone': timezone, '--config': config } });
  try {
    requireValue(reviewScope(week) === plan.scope && !week.windowNote && week.from === from && week.to === to &&
      digest(versions(week.config)) === digest(plan.rules), 'The scope, rules or available window changed. Freeze a new plan.');
    const history = await buildWorkHistory({ config: week.config, roots: week.roots, from, to, timezone,
      usage: true, keepRaw: true, updates: false });
    const report = assembleReview({ week, history, now: Date.now(), previous: null, judgments: '' });
    const { coverage, cases, reveal } = prepareEvaluation({ history, report, plan });
    const labels = cases.cases.map(row => ({
      caseId: row.id, receipt: row.receipts[0], reason: 'insufficient-evidence',
      ...(row.unit === 'session' ? { audit: 'unknown' } :
        { support: 'unknown', action: 'unknown', consequence: 'unknown' }),
    }));
    return { 'coverage.json': encode(coverage), 'cases.json': encode(cases),
      'reveal.json': encode(reveal), 'annotations.json': encode(labels) };
  } finally { week.cleanup(); }
}

function scoreText(score) {
  const lines = ['# Completion claim review', '', 'Unknown labels remain unresolved. These bounds describe missing labels, not sampling uncertainty.',
    '', '| Measure | Estimate | Lower | Upper |', '|---|---:|---:|---:|'];
  const show = n => Number.isFinite(n) ? (n * 100).toFixed(1) + '%' : 'Unknown';
  for (const [key, label] of [['precision', 'Precision'], ['recall', 'Recall'], ['unflaggedPrevalence', 'Unsupported among unflagged messages']]) {
    const m = score.metrics[key];
    lines.push('| ' + label + ' | ' + [m?.point, m?.bounds?.lower, m?.bounds?.upper].map(show).join(' | ') + ' |');
  }
  lines.push('', 'Unresolved messages: ' + score.unresolved.messageCases + '. Sampled sessions: ' + score.coverage.groups + '.',
    '', 'Recurrence: ' + score.recurrence.status + '. This comparison cannot establish a cause.',
    '', 'See [the local score](score.json) for denominators and limitations.', '');
  return lines.join('\n');
}

async function generate(action, v) {
  if (action === 'automatic') {
    const report = read(v.report);
    const automatic = verifiedAutomatic(report);
    const comparison = compareAutomatic({ report, automatic, labels: read(v.labels),
      ...(v.effort ? { effort: read(v.effort) } : {}) });
    return { 'comparison.json': encode(comparison) };
  }
  if (action === 'plan') return { 'plan.json': encode(makePlan(v)) };
  const { checksum, ...body } = read(v.plan);
  const { demo, ...plan } = body;
  requireValue(typeof demo === 'boolean' && plan.schema === EVALUATION_PLAN_SCHEMA && digest(body) === checksum, 'The plan changed.');
  requireValue(/^[a-p]{24}$/.test(plan.scope) && validTimezone(plan.window.timezone), 'Invalid plan scope.');
  resolveViewWindow({ '--from': plan.window.from, '--to': plan.window.to }, plan.window.timezone);
  if (action === 'sample') return sample(body, v.config);
  const cases = read(v.cases);
  if (action === 'score') {
    const score = scoreEvaluation({ plan, cases, reveal: read(v.reveal), annotations: v.annotations.map(read),
      adjudication: v.adjudication ? read(v.adjudication) : null, prior: v['prior-score'] ? read(v['prior-score']) : null });
    return { 'score.json': encode(score), 'score.md': scoreText(score) };
  }
  const labels = read(v.worksheet);
  requireValue(Array.isArray(labels) && labels.every(label => !Object.hasOwn(label, 'note')), 'Use coded labels without notes.');
  const annotations = recordAnnotations({ plan, cases, labels, reviewerRole: v['reviewer-role'],
    createdAt: new Date().toISOString(), previous: action === 'correct' ? read(v.previous) : null });
  return { 'annotations.json': encode(annotations) };
}

export default async function run(argv) {
  if (argv.includes('--help') || argv.includes('-h')) { process.stdout.write(help); return 0; }
  const [action, ...args] = argv;
  try {
    requireValue(Object.hasOwn(commands, action), 'Choose an evaluation command.');
    const allowed = [...commands[action], 'out'];
    const values = Object.create(null);
    for (let i = 0; i < args.length; i++) {
      const token = args[i];
      const name = token.slice(2);
      requireValue(token.startsWith('--') && allowed.includes(name), 'Unknown evaluation option.');
      requireValue(name === 'annotations' || !(name in values), 'Repeated option.');
      const value = name === 'demo' ? true : args[++i];
      requireValue(value && (value === true || !value.startsWith('--')), 'Missing --' + name);
      if (name === 'annotations') (values.annotations ??= []).push(value);
      else values[name] = value;
    }
    for (const name of allowed) {
      if (!['config', 'demo', 'from', 'to', 'timezone', 'adjudication', 'prior-score', 'effort'].includes(name))
        requireValue(values[name], 'Missing --' + name);
    }
    const files = await generate(action, values);
    requireValue(Object.values(files).every(text => Buffer.byteLength(text) <= 64 * 1024 * 1024),
      'The sample exceeds the file limit. Use a smaller window or fewer sessions.');
    savePrivateBundle(resolve(values.out), files);
    process.stdout.write('Saved ' + Object.keys(files).join(', ') + ' in the new private folder.\n');
    return 0;
  } catch (err) {
    // Inputs may contain private text, paths and configuration errors.
    process.stderr.write('honestweek evaluate: ' + (err.safeMessage ??
      'Check the options, frozen scope, input records and new output folder outside Git.') + ' See evaluate --help.\n');
    return 1;
  }
}
