// lib/build.mjs — the `build` subcommand: verify-or-abort, redact, emit.
//
// build is where "honest by construction" is enforced. It reads the distilled
// items, re-derives EVERY git-checkable claim against the user's real commits,
// and ABORTS (exit 2) writing nothing if any cited commit is unresolved or not
// authored by the configured identity. With the opt-in voice-fence enabled
// (config.voice.denyMeta), it also aborts if authored prose narrates its own
// withholding or announces the page's honesty (the prose analogue of the numeric
// fact-fence). Only after the verify + voice passes does it assemble, redact, and
// hand the model to the configured emitter. It composes already-specified modules
// (git verify, voice-fence, redactor, badges, emitter) rather than reimplementing them.
//
// Zero runtime dependencies: Node built-ins + system git only.

import { existsSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

import { loadConfig } from './config.mjs';
import { commandConfig } from './config-lookup.mjs';
import { citedShas, itemRepoLabel, verifyItems, repoMetricsInWindow, commitMessage } from './git.mjs';
import { loadReaderProfile, ReaderProfileError, READER_FILE } from './reader.mjs';
import { renderNote } from './emit/client.mjs';
import { atomicWriteText } from './atomic-json.mjs';
import { checkVoice } from './voice-fence.mjs';
import { createRedactor } from './redact.mjs';
import { statusForTag, STATUSES } from './badges.mjs';
import { resolveWeek, localDateInTimezone } from './resolve-week.mjs';
import {
  emit, prepareEmission, prepareSiteEmission, writePreparedEmission,
} from './emit/index.mjs';
import { augmentSiteModel, deriveChart } from './site/derive.mjs';
import { assertSessionInputsStable, deriveSessionCoverage, deriveSessions } from './site/sessions.mjs';
import { resolveProjectsRoot } from './claude-adapter.mjs';
import { buildPageModel } from './emit/page.mjs';
import { buildClientModel, deriveClientStats, relinkPrs, ClientReportError } from './client.mjs';
import { buildGoalsModel, render as renderGoals } from './emit/goals-page.mjs';
import {
  loadRegistry,
  loadChangelog,
  validateObjectives,
  validateChangelog,
  aggregateGoals,
  buildReportsFromSnapshots,
} from './goals.mjs';
import { writeArchive } from './archive.mjs';
import { loadValidatedPromptLane } from './prompt-lane.mjs';
import { withPromptLock } from './prompt-lock.mjs';
import { assertNoDigestPending } from './digest-store.mjs';
import { assertNoDigestGroupCollision, isReservedDigestItem } from './digest-schema.mjs';
import {
  CARRY_GITIGNORE, deriveNextCarry, hashBytes, lifecycleTransactionNeeded, makeCarryPending, readCarry,
  removeCarryPending, writeCarry, writeCarryPending,
} from './digest-carry.mjs';
import { recoverConfiguredCarry } from './carry-recovery.mjs';
import { ensureGitignore } from './init.mjs';
import {
  buildWeeklyCoverage,
  readWeeklyCoverage,
  WEEKLY_COVERAGE_FILE,
  WeeklyCoverageError,
  writeWeeklyCoverage,
} from './weekly-coverage.mjs';

const CONFIG_FILE = 'honestweek.config.json';
const ITEMS_FILE = 'honestweek.items.json';
// Opt-in standalone goals: when this registry is present, `page` mode emits a
// second page (goals.html) beside report.html. Absent -> single-page (unchanged).
const OBJECTIVES_FILE = 'honestweek.objectives.json';
const GOAL_CHANGELOG_FILE = 'honestweek.goal-changelog.json';

/** Read honestweek's archived page-model snapshots (lib/archive.mjs writes one
 *  `<weekStart>.json` per week as `{ week, mode, report }`). Tolerant: a missing
 *  dir or a corrupt snapshot is skipped, never aborts the goals page. */
function readArchivedSnapshots(cwd, archiveDir) {
  const base = join(cwd, archiveDir);
  if (!existsSync(base)) return [];
  let files;
  try {
    files = readdirSync(base);
  } catch {
    return [];
  }
  const out = [];
  for (const f of files) {
    if (!f.endsWith('.json') || f === 'index.json') continue;
    try {
      const snap = JSON.parse(readFileSync(join(base, f), 'utf8'));
      if (snap && snap.week && snap.report) out.push(snap);
    } catch {
      /* skip a corrupt snapshot; the goals page is a bonus, never a build blocker */
    }
  }
  return out;
}

/**
 * emitGoalsPage(...) -> { path, goals, activeGoals, entries, bytes }
 *
 * Aggregate the current week (the freshly-built, redacted page model) plus any
 * archived weeks into the goal lens, then write goals.html BESIDE report.html.
 * Every number is honestweek's own aggregation; every string is escaped by the
 * emitter. Pure local write — like report.html, it publishes nothing.
 */
function emitGoalsPage({ cwd, config, registry, changelog, week, currentModel, reportPath, nowISO }) {
  // Each archived week is redacted again with the current config as it's read, so a word
  // added to the config after that week was archived doesn't show on the goals page.
  const rescrub = createRedactor(config);
  const archived = readArchivedSnapshots(cwd, config.output.archiveDir).map((snap) => ({ ...snap, report: rescrub.deepRedact(snap.report) }));
  const reports = buildReportsFromSnapshots({ currentWeek: week, currentModel, archived });
  // The report keeps its configured filename; the latest week's item rows and the
  // goals page's cross-links deep-link into THAT name (goals.html is the fixed sibling).
  // A plain file name is linked as it is; any other is linked as a relative, URL-encoded
  // path, so it can never read as a web address or a script.
  const reportName = basename(reportPath);
  const reportHref = /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(reportName) ? reportName : `./${encodeURIComponent(reportName)}`;
  const agg = aggregateGoals(reports, registry, changelog, { reportHref });
  const goalsModel = buildGoalsModel({ agg, registry, generatedAt: nowISO, generator: 'honestweek (page mode)', reportHref });
  const html = renderGoals(goalsModel);
  const goalsPath = join(dirname(reportPath), 'goals.html');
  writeFileSync(goalsPath, html);
  return {
    path: goalsPath,
    goals: agg.totals.goals,
    activeGoals: agg.totals.activeGoals,
    entries: agg.totals.entries,
    weeks: agg.totals.weeksTracked,
    bytes: Buffer.byteLength(html, 'utf8'),
  };
}

function defaultIo() {
  return {
    out: (s) => process.stdout.write(s),
    err: (s) => process.stderr.write(s),
    exit: (code) => process.exit(code),
  };
}

function snapshotPreparedOutput(prepared) {
  return existsSync(prepared.path)
    ? { existed: true, content: readFileSync(prepared.path, 'utf8') }
    : { existed: false, content: null };
}

function restorePreparedOutput(prepared, snapshot) {
  if (snapshot.existed) {
    atomicWriteText(prepared.path, snapshot.content, undefined, { newMode: null });
    return;
  }
  try {
    unlinkSync(prepared.path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

function writeCoverageForInstalledOutput({ cwd, prepared, priorOutput, receipt, result, fs }) {
  try {
    result.coverage = writeWeeklyCoverage(cwd, receipt, fs);
    return result;
  } catch (error) {
    try {
      restorePreparedOutput(prepared, priorOutput);
    } catch (restoreError) {
      const failure = new Error(`weekly coverage write failed (${error.message}) and the primary output could not be restored (${restoreError.message}); explicit recovery is required.`);
      failure.coverageTransaction = true;
      throw failure;
    }
    const failure = new Error(`weekly coverage write failed (${error.message}); prior output and coverage were preserved.`);
    failure.coverageTransaction = true;
    throw failure;
  }
}

/**
 * Loud diagnostic when a session-deriving build (site/page) found ZERO session logs at the resolved root.
 * Turns the silent degrade (off-machine / wrong CLAUDE_CONFIG_DIR -> every session-derived number is 0, with
 * no signal) into an obvious one. Diagnostic only: never changes the artifact, the numbers, or the exit code.
 *
 * Root-resolution invariant: the message re-resolves the root via resolveProjectsRoot() rather than threading
 * it out of deriveSessions. This names the SAME root that was scanned because neither the site nor the page
 * path passes a `projectsRoot` override, so deriveSessions resolves it via the same pure, env-based
 * resolveProjectsRoot(). If a future change threads a custom projectsRoot, pass that root here instead.
 */
function warnIfNoSessionLogs(sessions, io) {
  if (!sessions || sessions.filesFound !== 0) return;
  io.err(
    `honestweek: no Claude session logs found under ${resolveProjectsRoot()} — session-derived numbers ` +
      `(interactive sessions, session-active days) will be 0 for every project. If your logs live elsewhere, ` +
      `set CLAUDE_CONFIG_DIR. (Expected when building off your local machine.)\n`
  );
}

/** The primary cited commit SHA for an item, from any supported provenance. */
function pickPrimarySha(item) {
  return (
    item.primaryCommit ||
    item.receipt?.primaryCommit ||
    item.commit ||
    (Array.isArray(item.commits) ? item.commits[0] : undefined) ||
    (Array.isArray(item.candidateCommits)
      ? typeof item.candidateCommits[0] === 'string'
        ? item.candidateCommits[0]
        : item.candidateCommits[0]?.sha
      : undefined) ||
    null
  );
}

/** The public status badge for an item (explicit status wins; else map its tag). */
function statusFor(item) {
  if (STATUSES.includes(item.status)) return item.status;
  return statusForTag(item.tag ?? item.status);
}

/** Build the receipt for a model item — commit data is ALWAYS the git-derived
 *  value, never what the items file carried. */
function resolveReceipt(item, verifiedIndex) {
  const sha = pickPrimarySha(item);
  if (sha && verifiedIndex.has(sha)) {
    const v = verifiedIndex.get(sha);
    return { kind: 'commit', sha, shortSha: v.shortSha, dateISO: v.dateISO };
  }
  const r = item.receipt;
  if (r && typeof r === 'object' && (r.sessionId || r.ref || r.turn)) {
    return { kind: 'session', sessionId: r.sessionId, ref: r.ref ?? r.sessionId ?? item.id };
  }
  if (typeof r === 'string' && r.trim()) return r;
  const sid = item.sessionId ?? item.session ?? item.id;
  if (sid) return { kind: 'session', sessionId: sid, ref: sid };
  return undefined; // the emitter will reject a receipt-less item
}

/**
 * assembleReportModel(items, config, verifiedIndex, week) -> reportModel
 * Groups items by repo (featured groups first, then reference, then others);
 * repo-less items go in a top-level list. Pure + testable.
 */
export function assembleReportModel(items, config, verifiedIndex, week, metricsByLabel = new Map()) {
  const roleByLabel = new Map((config.repos ?? []).map((r) => [r.label, r.role]));
  const groupsByLabel = new Map();
  const looseItems = [];

  for (const item of items) {
    const modelItem = {
      status: statusFor(item),
      text: item.text ?? item.summary ?? '',
      repo: item.repo ?? null,
      receipt: resolveReceipt(item, verifiedIndex),
    };
    const label = item.repo;
    if (label && roleByLabel.has(label)) {
      if (!groupsByLabel.has(label)) groupsByLabel.set(label, { label, role: roleByLabel.get(label), items: [] });
      groupsByLabel.get(label).items.push(modelItem);
    } else {
      looseItems.push(modelItem);
    }
  }

  const roleRank = { featured: 0, reference: 1, display: 2 };
  const groups = [...groupsByLabel.values()].sort(
    (a, b) => (roleRank[a.role] ?? 9) - (roleRank[b.role] ?? 9) || a.label.localeCompare(b.label)
  );

  // Attach git-derived metrics to each non-display group. `entries` is always the
  // render-count; commits/activeDays come from metricsByLabel when the repo was
  // readable. DISPLAY repos are NEVER git-read, so they carry no metrics at all.
  for (const g of groups) {
    if (g.role === 'display') continue;
    const git = metricsByLabel.get(g.label) || null;
    g.metrics = { entries: g.items.length, ...(git || {}) };
  }

  return { week, groups, items: looseItems };
}

const WEEK_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

function normalizeWeek(week, now, config) {
  if (week && (week.start || week.weekStart)) {
    const norm = (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));
    return { start: norm(week.start ?? week.weekStart), end: norm(week.end ?? week.weekEnd) };
  }
  // Fall back to the last completed week, tz-correct against the real now.
  const tz = config.week?.timezone || 'UTC';
  const today = localDateInTimezone(now, tz);
  const { weekStart, weekEnd } = resolveWeek({ today });
  return { start: weekStart.toISOString().slice(0, 10), end: weekEnd.toISOString().slice(0, 10) };
}

/**
 * runBuild({ cwd, argv, now, io }) -> exit code (0 success).
 * On a verification failure it calls io.exit(2) after a clear message and writes
 * nothing. io.exit defaults to process.exit; tests inject a throwing exit.
 */
export async function runBuild({ cwd = process.cwd(), argv = [], now = new Date(), io = defaultIo(), promptLockHeld = false, transactionFs = {}, found, projectsRoot } = {}) {
  if (!promptLockHeld) {
    // The config can sit elsewhere (--config, HONESTWEEK_CONFIG, the user-level file); every file
    // build reads or writes then sits beside it, never in an unrelated folder this ran in.
    const opened = commandConfig({ command: 'build', cwd, argv, err: io.err });
    if (opened.error) {
      io.err(`build: ${opened.error}\n`);
      return io.exit(1) ?? 1;
    }
    ({ cwd, argv } = opened);
    let code;
    try {
      assertNoDigestPending(cwd);
      code = await withPromptLock(
        cwd,
        () => runBuild({ cwd, argv, now, io: { out: io.out, err: io.err, exit: (value) => value }, promptLockHeld: true, transactionFs, found: opened.found, projectsRoot }),
        { ensureIgnored: false },
      );
    } catch (err) {
      io.err(`build: ABORTED: ${err.message}\nNo output was written.\n`);
      code = 2;
    }
    return code === 0 ? 0 : (io.exit(code) ?? code);
  }
  const configPath = found?.path ?? join(cwd, CONFIG_FILE);
  const itemsPath = join(cwd, ITEMS_FILE);
  const coverageRequested = argv.filter((arg) => arg === '--coverage-receipt').length > 0;
  if (argv.filter((arg) => arg === '--coverage-receipt').length > 1) {
    io.err('build: --coverage-receipt is given twice.\n');
    return io.exit(1) ?? 1;
  }

  let config;
  try {
    config = loadConfig(configPath);
  } catch (err) {
    io.err(`build: ${err.message}\n`);
    return io.exit(1) ?? 1;
  }

  try {
    assertNoDigestPending(cwd);
    await recoverConfiguredCarry({
      cwd, config, hasGoals: existsSync(join(cwd, OBJECTIVES_FILE)), fs: transactionFs.recovery,
    });
  } catch (err) {
    io.err(`build: ABORTED: ${err.message}\nNo output was written.\n`);
    return io.exit(2) ?? 2;
  }

  if (!existsSync(itemsPath)) {
    io.err(`build: ${ITEMS_FILE} not found in ${cwd}. Run discover and distil first.\n`);
    return io.exit(1) ?? 1;
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(itemsPath, 'utf8'));
  } catch (err) {
    io.err(`build: ${ITEMS_FILE} is not valid JSON (${err.message}).\n`);
    return io.exit(1) ?? 1;
  }

  let items = Array.isArray(parsed) ? parsed : Array.isArray(parsed.items) ? parsed.items : [];
  if (config.output.mode === 'client' && config.client.repositories) {
    const included = new Set(config.client.repositories);
    if (items.some(item => !included.has(item?.repo))) {
      io.err('build: ABORTED: an item is outside client.repositories. No output was written.\n');
      return io.exit(2) ?? 2;
    }
    // Excluded projects remain configured for redaction but cannot contribute Git facts.
    config = { ...config, repos: config.repos.map(repo =>
      included.has(repo.label) ? repo : { ...repo, role: 'display' }) };
  }
  if (items.some(isReservedDigestItem)) {
    io.err(`build: ABORTED: ${ITEMS_FILE} cannot contain reserved digest-lane item fields.\nNo output was written.\n`);
    return io.exit(2) ?? 2;
  }
  // A client report covers any period the items file names (`period`, or `week`);
  // the weekly modes keep defaulting to the last completed week.
  const namedPeriod = Array.isArray(parsed) ? null : parsed.period ?? parsed.week;
  if (config.output.mode === 'client' && !(namedPeriod?.start && namedPeriod?.end)) {
    io.err(`build: mode "client" needs a "period": { "start": "YYYY-MM-DD", "end": "YYYY-MM-DD" } in ${ITEMS_FILE}; it never guesses the period.
`);
    return io.exit(1) ?? 1;
  }
  const week = normalizeWeek(Array.isArray(parsed) ? null : parsed.period ?? parsed.week, now, config);
  // The week's dates name the archive's snapshot file, so each must be a plain date.
  if (!WEEK_KEY_RE.test(week.start) || !WEEK_KEY_RE.test(week.end)) {
    io.err(`build: ABORTED: the week in ${ITEMS_FILE} must give its start and end as YYYY-MM-DD dates.\nNo output was written.\n`);
    return io.exit(2) ?? 2;
  }
  // Curated passthrough for site mode: authored editorial the items file carries
  // (top-level content + project metadata). Redacted with everything else; the
  // site adapter/transform maps it. Absent for non-site modes.
  const content = Array.isArray(parsed) ? null : parsed.content ?? null;
  // Optional explicit week binding for time-sensitive curated copy. It is used
  // only by the private coverage receipt and is never passed to an emitter.
  const contentWeek = Array.isArray(parsed) ? undefined : parsed.contentWeek;
  const projects = Array.isArray(parsed) ? null : parsed.projects ?? null;

  // Prompt-lane preflight is deliberately before every Git read and output
  // write. It re-resolves local transcript receipts and reconstructs the exact
  // canonical lane, so stale controls, source edits, or sidecar tampering abort.
  let promptLaneState;
  let priorCarry = { value: null, hash: null };
  let lifecycleActive = false;
  try {
    promptLaneState = await loadValidatedPromptLane({
      cwd, config, week, now,
      hasGoals: existsSync(join(cwd, OBJECTIVES_FILE)),
    });
    priorCarry = readCarry(cwd, config, { optional: true });
    if (priorCarry.value && promptLaneState.lane?.version !== 2) {
      throw new Error('canonical carry requires a prepared balanced digest lane.');
    }
    if (promptLaneState.lane?.version === 2) {
      lifecycleActive = lifecycleTransactionNeeded({
        review: promptLaneState.review, lane: promptLaneState.lane, priorCarry: priorCarry.value,
      });
    }
    assertNoDigestGroupCollision(items, promptLaneState.lane, projects, config.repos);
    items = [...items, ...promptLaneState.items];
  } catch (err) {
    io.err(`build: ABORTED: ${err.message}\nNo output was written.\n`);
    return io.exit(2) ?? 2;
  }

  // --- verify-or-abort (over ALL cited commits, before any assembly/emit) ---
  const { ok, problems, verified } = verifyItems(items, config);
  if (!ok) {
    const p = problems[0];
    io.err(
      `build: ABORTED — item ${p.item} (repo ${JSON.stringify(p.repo)}) cites commit ${p.sha}: ${p.reason}\n` +
        `No output was written.\n`
    );
    return io.exit(2) ?? 2;
  }

  // --- landed gate: `shipped` requires landed commits -----------------------
  // A `shipped` badge claims the work is on the default branch. verifyItems
  // re-derived that offline (local refs, never a fetch) as `landed` on each
  // verified commit. A real-but-unlanded commit keeps its receipt and
  // downgrades its item to the honest `in progress` — loudly, never silently.
  // When the repo has NO determinable default branch (`landed: null`) the
  // shipped claim is unverifiable, which aborts exactly like any other
  // unverifiable claim. Runs BEFORE assembly so every mode (post, changelog,
  // digest, report, page, site) sees the honest status.
  // Keyed by REPO **and** sha, never by sha alone: the same commit object can sit
  // in two configured repos (a fork and its upstream, a stale second clone) and be
  // landed in one but not the other. Under a sha-only key the last repo verified
  // overwrites the first one's verdict, which is exactly how an unlanded item
  // silently keeps `shipped`. The label is resolved with the same helper
  // verifyItems recorded it under, so a lookup cannot miss by spelling.
  const landedKey = (repoLabel, sha) => `${JSON.stringify(repoLabel ?? null)}\u0000${sha}`;
  const landedByRepoSha = new Map(verified.map((v) => [landedKey(v.repoLabel, v.sha), v.landed]));
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (statusFor(item) !== 'shipped') continue;
    const shas = citedShas(item);
    if (shas.length === 0) continue;
    const ref = item.id ?? `item[${i}]`;
    const label = itemRepoLabel(item);
    // `true` is the ONLY verdict that sustains `shipped`. null (no determinable
    // default branch) and a missing entry (unreachable after verify-or-abort,
    // guarded so a future refactor fails closed) are both unverifiable.
    const verdictFor = (sha) => landedByRepoSha.get(landedKey(label, sha));
    const unknowable = shas.find((sha) => {
      const verdict = verdictFor(sha);
      return verdict === null || verdict === undefined;
    });
    if (unknowable !== undefined) {
      io.err(
        `build: ABORTED — item ${ref} claims "shipped" citing commit ${unknowable}, but repo ` +
          `${JSON.stringify(label)} has no determinable default branch (need origin/HEAD, a ` +
          `main/master branch, or a single local branch), so whether that commit landed cannot be ` +
          `verified offline.\nNo output was written.\n`
      );
      return io.exit(2) ?? 2;
    }
    const unlanded = shas.filter((sha) => verdictFor(sha) === false);
    if (unlanded.length === 0) continue;
    items[i] = { ...item, status: 'in progress' };
    io.err(
      `build: item ${ref} cites commit ${unlanded[0].slice(0, 7)} that has not landed on the default ` +
        `branch of repo ${JSON.stringify(label)} — "shipped" downgraded to "in progress" ` +
        `(real work, not landed yet).\n`
    );
  }

  // --- git-derived per-project metrics (numbers re-derived, never authored) ---
  // Featured/reference repos only; DISPLAY repos are never git-read. An unreadable
  // repo yields no metric (repoMetricsInWindow returns null) — never a fake 0.
  const sinceISO = `${week.start}T00:00:00.000Z`;
  const untilISO = `${week.end}T23:59:59.999Z`;
  const metricsByLabel = new Map();
  for (const repo of config.repos ?? []) {
    if (repo.role === 'display') continue;
    const m = repoMetricsInWindow(repo.resolvedPath ?? repo.path, config.identity.authorEmails, sinceISO, untilISO);
    if (m) metricsByLabel.set(repo.label, m);
  }

  // Opt-in private coverage derives the SAME canonical sessions object the site
  // and standalone page consume, while retaining aggregate omission accounting
  // and an in-memory input snapshot. Defaults never take this path.
  let weeklyCoverageRun = null;
  let priorWeeklyCoverage = null;
  if (coverageRequested) {
    const weekStart = new Date(`${week.start}T00:00:00.000Z`);
    const weekEnd = new Date(`${week.end}T23:59:59.999Z`);
    try {
      priorWeeklyCoverage = readWeeklyCoverage(cwd);
      weeklyCoverageRun = deriveSessionCoverage({ config, weekStart, weekEnd, now, projectsRoot });
    } catch (err) {
      io.err(`build: ABORTED — ${err.message}\nNo output was written.\n`);
      return io.exit(2) ?? 2;
    }
  }

  // --- assemble -> (augment for site) -> redact -> emit ---
  const verifiedIndex = new Map(verified.map((v) => [v.sha, v]));
  const model = assembleReportModel(items, config, verifiedIndex, week, metricsByLabel);
  const redactor = createRedactor(config);

  // --- voice-fence (opt-in): the authored-prose honesty lint, after assembly and
  // before emit. Like verify-or-abort and the numeric fact-fence, a violation
  // ABORTS (exit 2, writes nothing). OFF by default (config.voice.denyMeta), so an
  // existing consumer is unchanged. It scans the AUTHORED source fields every mode
  // renders (item title/summary/text + the curated content/projects editorial),
  // never evidence snippets/receipts. (A site TRANSFORM that surfaces other fields
  // owns its own curated strings — trusted passthrough; see lib/site/transform.mjs.)
  // Done OUTSIDE the emit try/catch below (like verify-or-abort) so the exit-2 abort
  // is never re-mapped to a generic exit 1.
  if (config.voice?.denyMeta) {
    const violations = checkVoice(
      { items, content, projects },
      { denyPhrases: config.voice.denyPhrases, allowPhrases: config.voice.allowPhrases }
    );
    if (violations.length) {
      io.err(
        `build: ABORTED — voice: ${violations.length} self-undermining phrase(s) in authored prose:\n` +
          violations.map((v) => `  - ${v.path}: ${JSON.stringify(v.phrase)} [${v.rule}]`).join('\n') +
          `\nThese narrate withholding or announce the page's own honesty — show it through badges/receipts, ` +
          `don't say it. Reword them (or carve out a false positive with voice.allowPhrases). No output was written.\n`
      );
      return io.exit(2) ?? 2;
    }
  }

  // Opt-in MULTI-PAGE goals (page mode only): detect + validate honestweek.objectives.json
  // BEFORE any emit, so an invalid/leaky registry aborts cleanly (exit 2, write nothing).
  // Done OUT of the emit try/catch below, exactly like verify-or-abort, so the abort's
  // io.exit is never re-mapped to a generic exit 1. Absent registry -> single-page.
  let goalsRegistry = null;
  let goalsChangelog = null;
  if (config.output.mode === 'page' && existsSync(join(cwd, OBJECTIVES_FILE))) {
    try {
      goalsRegistry = loadRegistry(join(cwd, OBJECTIVES_FILE));
    } catch (err) {
      io.err(`build: ABORTED — cannot read ${OBJECTIVES_FILE} (${err.message}).\nNo output was written.\n`);
      return io.exit(2) ?? 2;
    }
    try {
      goalsChangelog = loadChangelog(join(cwd, GOAL_CHANGELOG_FILE));
    } catch (err) {
      io.err(`build: ABORTED — cannot read ${GOAL_CHANGELOG_FILE} (${err.message}).\nNo output was written.\n`);
      return io.exit(2) ?? 2;
    }
    const projectLabels = new Set((config.repos ?? []).map((r) => r.label));
    const valRedactor = createRedactor(config);
    const objV = validateObjectives({ registry: goalsRegistry, projectLabels, redactor: valRedactor });
    const clV = validateChangelog({ changelog: goalsChangelog, registry: goalsRegistry, redactor: valRedactor });
    for (const w of [...objV.warnings, ...clV.warnings]) io.err(`build: goal-registry warning: ${w}\n`);
    const errs = [...objV.errors, ...clV.errors];
    if (errs.length) {
      io.err(
        `build: ABORTED — ${OBJECTIVES_FILE} / ${GOAL_CHANGELOG_FILE} invalid:\n` +
          errs.map((e) => `  - ${e}`).join('\n') +
          `\nNo output was written.\n`
      );
      return io.exit(2) ?? 2;
    }
  }

  let result;
  let preparedPrimary = null;
  let goalsResult = null; // the optional second page (goals.html), when a registry is present
  let clientNote = null; // the client report's short note (profile format.note), written beside it
  let noteResult = null;
  let redactedForArchive = null; // the honestweek /log snapshot source (markdown modes only)
  try {
    if (config.output.mode === 'site') {
      // Augment with the git/session-derived bundle BEFORE redaction, so authored
      // content + the chart's per-day item titles are scrubbed by one pass.
      const bundle = augmentSiteModel(model, {
        config, items, verified, verifiedIndex, week, now, projectsRoot,
        sessions: weeklyCoverageRun?.sessions,
        content, projects,
      });
      warnIfNoSessionLogs(bundle.sessions, io); // loud signal if the session root yielded nothing (off-machine / wrong CLAUDE_CONFIG_DIR)
      let toEmit = bundle;
      if (config.output.redact !== false) {
        toEmit = redactor.deepRedact(bundle);
        // provenance.redactions is the true scrub count for this write (filled
        // here, post-redaction). A derived number, so the fact-fence accepts it.
        if (toEmit.provenance) toEmit.provenance.redactions = redactor.count;
      }
      // When output.redact is false the target's transform owns redaction (for
      // placeholder parity with its own redactor) + sets provenance.redactions.
      preparedPrimary = await prepareSiteEmission(toEmit, config, { cwd }, { now: now.toISOString(), nowDate: now });
    } else if (config.output.mode === 'client') {
      // A report for one client over any period: git-derived totals and PR list for the
      // period, the verified items grouped by area, then redact + one self-contained HTML
      // file. A cited commit outside the period aborts (ClientReportError -> exit 2).
      // The reader profile (lib/reader.mjs) chooses and orders what this reader sees;
      // it never edits an item. Absent a honestweek.reader.json, default + client.
      const profile = loadReaderProfile(cwd);
      if (profile.unconfirmed) {
        io.err(`build: note: ${READER_FILE} is made only of guesses, so this view of the reader is unconfirmed. Replace a guess with their words or your notes when you can.\n`);
      }
      const repoPathByLabel = new Map((config.repos ?? []).filter((r) => r.role !== 'display').map((r) => [r.label, r.resolvedPath ?? r.path]));
      const messageFor = (repo, sha) => (repoPathByLabel.has(repo) ? commitMessage(repoPathByLabel.get(repo), sha) : null);
      const stats = deriveClientStats({ config, period: week });
      const clientModel = buildClientModel({ items, config, verified, period: week, content, stats, now, profile, messageFor });
      const redactedClient = relinkPrs(redactor.deepRedact(clientModel), clientModel, config, redactor.redact);
      preparedPrimary = prepareEmission(redactedClient, config, { cwd });
      if (profile.format.note) clientNote = { model: redactedClient };
    } else if (config.output.mode === 'page') {
      // Standalone site: derive the commits/day chart (honestweek's own git numbers)
      // and shape the page model from the verified items, then redact + emit one
      // self-contained interactive HTML file. Same verify-or-abort + git-derived
      // numbers as every other mode; curated prose is escaped at render.
      const todayKey = localDateInTimezone(now, config.week?.timezone || 'UTC').toISOString().slice(0, 10);
      const chart = deriveChart({ config, weekStartKey: week.start, weekEndKey: week.end, todayKey });
      // Session-active days for the per-project metrics (so a display/session-only repo shows the
      // days it had interactive sessions, not a blank). `week` is string-shaped in this branch, so
      // reconstruct the Date window deriveSessions expects. deriveChart + deriveSessions span the
      // SAME weekGrid(weekStartKey, todayKey), so sessions.days.length === chart.windowDays.
      const weekStart = new Date(`${week.start}T00:00:00.000Z`);
      const weekEnd = new Date(`${week.end}T23:59:59.999Z`);
      const sessions = weeklyCoverageRun
        ? structuredClone(weeklyCoverageRun.sessions)
        : deriveSessions({ config, weekStart, weekEnd, now, projectsRoot });
      warnIfNoSessionLogs(sessions, io); // loud signal if the session root yielded nothing (off-machine / wrong CLAUDE_CONFIG_DIR)

      // The registry was already detected + validated (fail-closed) above; a present
      // goalsRegistry means page mode goes MULTI-PAGE (report.html + goals.html).
      const pageModel = buildPageModel({ items, config, verifiedIndex, week, chart, metricsByLabel, sessions, content, hasGoals: !!goalsRegistry, redact: redactor.redact });
      redactedForArchive = redactor.deepRedact(pageModel);
      preparedPrimary = prepareEmission(redactedForArchive, config, { cwd });
    } else if (coverageRequested) {
      // Delay the primary write until the session snapshot is checked below.
      // Without the opt-in flag the long-standing direct emit path is unchanged.
      redactedForArchive = redactor.deepRedact(model);
      preparedPrimary = prepareEmission(redactedForArchive, config, { cwd });
    } else {
      redactedForArchive = redactor.deepRedact(model);
      result = emit(redactedForArchive, config, { cwd });
    }
    let weeklyCoverageReceipt = null;
    if (coverageRequested) {
      assertSessionInputsStable(weeklyCoverageRun.inputSnapshot);
      weeklyCoverageReceipt = buildWeeklyCoverage({
        week,
        timezone: config.week?.timezone || 'UTC',
        generatedAt: now.toISOString(),
        sessionCoverage: weeklyCoverageRun.coverage,
        sessions: weeklyCoverageRun.sessions,
        promptLaneState,
        items,
        verified,
        content,
        contentWeek,
        prior: priorWeeklyCoverage,
      });
      // Establish the privacy boundary before either artifact is written.
      ensureGitignore(cwd, WEEKLY_COVERAGE_FILE);
    }
    const priorPreparedOutput = weeklyCoverageReceipt ? snapshotPreparedOutput(preparedPrimary) : null;
    if (preparedPrimary && lifecycleActive) {
      try {
        for (const entry of CARRY_GITIGNORE) ensureGitignore(cwd, entry);
      } catch (error) {
        const failure = new Error(`carry transaction did not start because private state could not be ignored (${error.message}); no output or carry was changed.`);
        failure.lifecycleTransaction = true;
        throw failure;
      }
      const nextCarry = deriveNextCarry({
        priorCarry: priorCarry.value, priorCarryHash: priorCarry.hash,
        review: promptLaneState.review, lane: promptLaneState.lane, week, config,
      });
      const outputBinding = {
        ...promptLaneState.lane.outputBinding,
        outputPath: resolve(preparedPrimary.path),
      };
      const pending = makeCarryPending({
        week, priorCarryHash: priorCarry.hash, carry: nextCarry,
        targetOutputHash: hashBytes(preparedPrimary.content), outputBinding, config,
      });
      try {
        writeCarryPending(cwd, pending, config, transactionFs.pending);
      } catch (error) {
        const failure = new Error(`carry transaction did not start because the pending write failed (${error.message}); no output or carry was changed.`);
        failure.lifecycleTransaction = true;
        throw failure;
      }
      try {
        result = writePreparedEmission(preparedPrimary, transactionFs.output);
        if (weeklyCoverageReceipt) {
          result = writeCoverageForInstalledOutput({
            cwd, prepared: preparedPrimary, priorOutput: priorPreparedOutput,
            receipt: weeklyCoverageReceipt, result, fs: transactionFs.coverage,
          });
        }
      } catch (error) {
        if (error.coverageTransaction) {
          try { removeCarryPending(cwd, transactionFs.removeAfterOutputFailure); }
          catch (removeError) {
            const failure = new Error(`${error.message} The prepared carry marker also remains (${removeError.message}); explicit pending discard is required.`);
            failure.coverageTransaction = true;
            throw failure;
          }
          throw error;
        }
        try { removeCarryPending(cwd, transactionFs.removeAfterOutputFailure); }
        catch (removeError) {
          const failure = new Error(`primary output write failed (${error.message}) and the prepared carry marker remains (${removeError.message}); explicit pending discard is required.`);
          failure.lifecycleTransaction = true;
          throw failure;
        }
        const failure = new Error(`primary output write failed (${error.message}); prior output and carry were preserved.`);
        failure.lifecycleTransaction = true;
        throw failure;
      }
      try {
        writeCarryPending(cwd, { ...pending, phase: 'output-written' }, config, transactionFs.phase);
        writeCarry(cwd, nextCarry, config, transactionFs.carry);
        removeCarryPending(cwd, transactionFs.remove);
      } catch (error) {
        const failure = new Error(`carry transaction stopped after primary output installation (${error.message}); rerun any honestweek command to recover by hash.`);
        failure.lifecycleTransaction = true;
        throw failure;
      }
    } else if (preparedPrimary) {
      result = writePreparedEmission(preparedPrimary);
      if (weeklyCoverageReceipt) {
        result = writeCoverageForInstalledOutput({
          cwd, prepared: preparedPrimary, priorOutput: priorPreparedOutput,
          receipt: weeklyCoverageReceipt, result, fs: transactionFs.coverage,
        });
      }
    }

    // The client report's short note: the same redacted model, a few lines for the
    // place the reader already reads (a shared document), written beside the report.
    if (clientNote && result?.path) {
      const notePath = result.path.replace(/\.html?$/i, '') + '.note.md';
      const text = renderNote(clientNote.model, { reportFile: basename(result.path) });
      atomicWriteText(notePath, text, undefined, { newMode: null });
      noteResult = { path: notePath, bytes: Buffer.byteLength(text, 'utf8') };
    }

    // Second page: aggregate the current week + archived weeks into goals.html,
    // written beside report.html (cross-linked). The aggregation reads the same
    // redacted model report.html rendered, so the two pages can never disagree.
    if (goalsRegistry) {
      goalsResult = emitGoalsPage({
        cwd,
        config,
        registry: goalsRegistry,
        changelog: goalsChangelog,
        week,
        currentModel: redactedForArchive,
        reportPath: result.path,
        nowISO: now.toISOString(),
      });
    }
  } catch (err) {
    // A fact-fence (or resolve) abort is a verify-or-abort: exit 2, write nothing.
    if (err && (err.factFence || err.coverageUnstable || err instanceof WeeklyCoverageError || err instanceof ClientReportError || err instanceof ReaderProfileError)) {
      io.err(`build: ABORTED — ${err.message}\nNo output was written.\n`);
      return io.exit(2) ?? 2;
    }
    if (err && err.lifecycleTransaction) {
      io.err(`build: ABORTED: ${err.message}\n`);
      return io.exit(2) ?? 2;
    }
    if (err && err.coverageTransaction) {
      io.err(`build: ABORTED: ${err.message}\n`);
      return io.exit(2) ?? 2;
    }
    io.err(`build: ${err.message}\n`);
    return io.exit(1) ?? 1;
  }

  // Opt-in local weekly archive — a snapshot + index of past weeks ("/log").
  // Local file writes only; an archive failure warns but never loses the primary
  // output or aborts (the rendered output is the contract; the archive is a bonus).
  let archived = null;
  if (config.output?.archive && redactedForArchive) {
    try {
      archived = writeArchive({
        cwd,
        dir: config.output.archiveDir,
        week,
        mode: config.output.mode,
        model: redactedForArchive,
        nowISO: now.toISOString(),
      });
    } catch (err) {
      io.err(`build: WARNING — archive write failed (${err.message}); the ${result.mode} output was still written.\n`);
    }
  }

  io.out(
    `build: wrote ${result.path} (${result.mode}, ${result.items} item(s), ${result.bytes} bytes).` +
      (goalsResult
        ? ` Wrote ${goalsResult.path} (${goalsResult.activeGoals}/${goalsResult.goals} goals active, ${goalsResult.entries} entr${goalsResult.entries === 1 ? 'y' : 'ies'}, ${goalsResult.weeks} week(s)).`
        : '') +
      (archived ? ` Archived ${archived.snapshotFile} (${archived.weeks} week(s) indexed).` : '') +
      (noteResult ? ` Wrote ${noteResult.path} (short note, ${noteResult.bytes} bytes).` : '') +
      (result.coverage ? ` Wrote ${result.coverage.path} (private weekly coverage, ${result.coverage.bytes} bytes).` : '') +
      '\n'
  );
  return 0;
}

export default function run(argv) {
  return runBuild({ argv });
}
