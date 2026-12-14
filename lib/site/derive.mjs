// lib/site/derive.mjs — the git-derived site sections + model augmentation.
//
// The site emitter resolves an adapter against a VERIFIED, derived-augmented
// model. This module computes the derived sections that an integrated site needs
// and that honestweek can stand behind because every number in them is
// re-derived from git (or deterministically counted from sessions), never
// authored:
//   - chart       — commits/day across the readable repos, with per-repo counts
//                   and the day's items (the git-grounded activity signal).
//   - provenance  — itemsTotal / itemsVerified / commitsVerified / redactions.
//   - sessions    — the interactive-session hero (see sessions.mjs; session-derived).
//
// `augmentSiteModel` returns a NEW model = the assembled report model plus these
// sections. The value context (values.mjs) seeds its verified-number set from
// EXACTLY these trusted sections, so a number can reach the artifact only if it
// is one of these re-derived facts.
//
// Zero runtime dependencies: Node built-ins + system git (via lib/git.mjs).

import { commitDatesInWindow } from '../git.mjs';
import { statusForTag, STATUSES } from '../badges.mjs';
import { localDateInTimezone } from '../resolve-week.mjs';
import { weekGrid } from './week-grid.mjs';
import { deriveSessions } from './sessions.mjs';
import { deriveArchive, repoLastActivity } from './archive.mjs';

/** The primary cited commit SHA for an item, from any supported provenance.
 *  (A local copy of build's picker so derive stays free of a build→derive cycle.) */
function primarySha(item) {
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

/** Map each item to its git-derived date (YYYY-MM-DD) via its verified primary
 *  commit, or null when it cites no resolved commit (then it has no chart day). */
function itemDate(item, verifiedIndex) {
  const sha = primarySha(item);
  const v = sha ? verifiedIndex.get(sha) : null;
  const iso = v?.dateISO;
  return typeof iso === 'string' ? iso.slice(0, 10) : null;
}

/**
 * deriveChart({ config, weekStartKey, weekEndKey, todayKey }) -> chart
 *
 * commits/day across the readable (featured/reference) repos for the week, keyed
 * by author-date (the chart's day buckets and `repoTotals` use ONE git query so
 * the site's per-repo "commits this week" can't disagree with the chart). A
 * display-role repo is NEVER git-read; an unreadable repo contributes nothing
 * (never a fabricated zero-for-real). Mirrors the integrated tool's git flags
 * (author-filtered, `--no-merges`) so the numbers byte-match.
 *
 * Shared git derivation: used by both the `site` mode (augmentSiteModel) and the
 * standalone `page` mode (lib/emit/page.mjs) — it is the one chart derivation, not
 * site-only, so the two report styles can't disagree on commits/day.
 */
export function deriveChart({ config, weekStartKey, weekEndKey, todayKey }) {
  const authorEmails = config?.identity?.authorEmails ?? [];
  // Only FEATURED repos are charted: featured = git-read + headlined; reference is
  // git-read for verification only (not headlined, so not charted); display is
  // never git-read. (Mirrors the integrated tool's featured-only chart.)
  const repos = (Array.isArray(config?.repos) ? config.repos : []).filter((r) => r.role === 'featured');

  const days = weekGrid(weekStartKey, todayKey).map((stub) => ({ ...stub, total: 0, byRepo: {}, items: [] }));
  const byDate = new Map(days.map((d) => [d.date, d]));
  const repoTotals = {};

  for (const repo of repos) {
    repoTotals[repo.label] = 0;
    for (const key of commitDatesInWindow(repo.resolvedPath ?? repo.path, authorEmails, weekStartKey, weekEndKey)) {
      const bucket = byDate.get(key);
      if (!bucket) continue; // outside the 7-day grid — never invented
      bucket.total += 1;
      bucket.byRepo[repo.label] = (bucket.byRepo[repo.label] || 0) + 1;
      repoTotals[repo.label] += 1;
    }
  }

  const max = days.reduce((m, d) => Math.max(m, d.total), 0);
  return { metric: 'commits', windowDays: days.length, weekStart: weekStartKey, weekEnd: weekEndKey, max, days, repoTotals };
}

/**
 * The ONE in-week window test, by derived date key. Everything that asks "does this
 * belong to the week being reported?" goes through here so the answer cannot differ
 * between the feed, the per-project stats and the provenance counts.
 */
function isInWeekDate(dateKey, weekStartKey, weekEndKey) {
  return typeof dateKey === 'string' && dateKey !== '' && dateKey >= weekStartKey && dateKey <= weekEndKey;
}

/** The same test for an item, using its derived date. */
function isInWeekItem(item, weekStartKey, weekEndKey) {
  return isInWeekDate(item?.date, weekStartKey, weekEndKey);
}

/**
 * groupInWeekByProject(richItems, weekStartKey, weekEndKey) ->
 *   Map<name, { repo, dates: Set<string>, entries, statusCounts }>
 *
 * Group the IN-WEEK items by their project key (`item.project ?? item.repo`), recording each group's
 * first-seen repo label, its Set of distinct in-week entry dates, its entry count, and its status tally.
 * ONE place owns the in-week window filter + the project-key rule, so `deriveProjectStats` (which derives
 * `daysActive`) and `reconcileGeneralizedSessionTotals` (which derives the per-project session floor) can
 * never drift on HOW a group is formed or which dates count — the drift that would silently desync the
 * active-day count from the session count this whole reconciliation exists to keep in step.
 */
function groupInWeekByProject(richItems, weekStartKey, weekEndKey) {
  const per = new Map();
  for (const item of Array.isArray(richItems) ? richItems : []) {
    if (!isInWeekItem(item, weekStartKey, weekEndKey)) continue;
    const project = item.project ?? item.repo ?? null;
    if (project == null) continue;
    let info = per.get(project);
    if (!info) {
      info = { repo: item.repo ?? null, dates: new Set(), entries: 0, statusCounts: {} };
      per.set(project, info);
    }
    info.entries += 1;
    const status = item.status ?? statusFor(item);
    info.statusCounts[status] = (info.statusCounts[status] || 0) + 1;
    info.dates.add(item.date);
  }
  return per;
}

/**
 * deriveProjectStats(richItems, chart, weekStartKey, weekEndKey, sessions?) ->
 *   { [project]: { entries, statusCounts, daysActive } }
 *
 * Per-project aggregate COUNTS over the IN-WEEK items + chart + sessions. These are
 * the numbers a grouped site card shows that are not already in chart/sessions
 * (entries, status tallies, active-day count). Only items whose derived date falls
 * in the reported week are counted (the feed never overclaims earlier-week work).
 *
 * `daysActive` is max(commit-active days, session-active days, entry-active days): a
 * git-backed project counts the days it committed (chart.byRepo); a display-role /
 * session-only project (never git-read, so 0 commit-days) counts the days it had
 * interactive sessions (sessions.days[].byProject), so it no longer reads `0` active-days
 * for a week it was genuinely active. Session-active days are attributed by the key the
 * session bundle buckets under: a project's CONFIG REPO-LABEL (`_repo`) when it has one,
 * else — for a REPO-LESS display / session-only project — its STATS KEY (the project name),
 * which is the same key the bundle buckets under and the key a consumer joins
 * `sessionsThisWeek` by, so a repo-less project's `daysActive` can never disagree with its
 * shown session count. The catch-all `'other'` is never credited to a named project.
 *
 * ENTRIES-DERIVED FLOOR (cross-cwd reconciliation): a group whose curated in-week entries
 * span D distinct days was genuinely active on D days — each entry is honestweek-derived,
 * in-week evidence of that day's work — so `daysActive` can never fall below D. This closes
 * the cross-cwd gap the cwd session bundle alone leaves: a session run from ANOTHER project's
 * cwd (bucketed under that cwd, not here) but curated here BY CONTENT lands as an entry on
 * its day, lifting `daysActive` to match the rows a consumer renders beneath the header,
 * instead of the cwd-only count that renders "active 1 day" above 2 rows dated on 2 days. The
 * floor applies ONLY when the project is ALREADY a counted commit/session source (its
 * commit- or session-day count is > 0); a pure dated/private thread with no activity signal
 * of its own keeps `daysActive` 0 (surfaced by its dated item alone, never a fabricated tally
 * — the same reason `'other'` is never credited).
 *
 * All three inputs are deterministic counts (git / on-disk session logs / in-week entry dates),
 * never authored, so the fact-fence can still trace every number. `sessions` is optional: absent,
 * `daysActive` is max(commit-days, entry-days) for a git-backed project, else 0 (unchanged for a
 * repo-less project with no session bundle).
 */
export function deriveProjectStats(richItems, chart, weekStartKey, weekEndKey, sessions) {
  const days = chart?.days ?? [];
  // Session-active days are attributed by the key the session bundle buckets under
  // (sessions.days[].byProject / projectTotals). The catch-all 'other' (and a null key) get no
  // credit: that pool belongs to no single named project, so crediting it would mis-attribute
  // unconfigured-cwd (or another project's) sessions to a named one.
  const sessionDays = (label) =>
    label == null || label === 'other' ? 0 : (sessions?.days ?? []).filter((d) => (d.byProject?.[label] || 0) > 0).length;
  const stats = {};
  for (const [project, info] of groupInWeekByProject(richItems, weekStartKey, weekEndKey)) {
    const repo = info.repo;
    const commitDays = repo ? days.filter((d) => (d.byRepo[repo] || 0) > 0).length : 0;
    // Session-day key: a git-backed project uses its config repo-label (repo); a repo-less display /
    // session-only project (repo null) falls back to its STATS KEY (the project name) — the same key
    // the bundle buckets under (sessions.days[].byProject) and that the consumer joins sessionsThisWeek
    // by. So a repo-less project counts the days it actually had sessions instead of reading 0, and its
    // daysActive can never disagree with the (name-keyed) session count shown beside it.
    const sessionKey = repo ?? project;
    // The commit/session activity signal: the days git or the cwd session bundle already prove active.
    const activeSignal = Math.max(commitDays, sessionDays(sessionKey));
    // Entries-derived floor (cross-cwd reconciliation, see reconcileGeneralizedSessionTotals' doc): a
    // group already shown as a commit/session source (activeSignal > 0) is lifted to at least its distinct
    // in-week entry-day count, so its "active D days" can never undercount the rows a consumer renders
    // beneath it. The activeSignal > 0 gate is not a vibe boundary: it is the SAME line that decides
    // whether this project shows an activity tally AT ALL. A project with >= 1 commit- or session-day has
    // INDEPENDENT evidence it was a live project this week, so crediting its curated entry-days as
    // active-days reconciles two views (cwd bundle vs. content) of a known-active project. A project with
    // ZERO commit- and session-days has NO such independent evidence — its only signal is the curated
    // rows themselves — so honestweek conservatively shows those rows WITHOUT manufacturing an active-day
    // count (daysActive stays 0, the consumer omits the "active D days" clause). That is the same choice
    // that keeps the catch-all 'other' pool and the #47 repo-less-no-session thread at 0.
    const entryDays = info.dates.size;
    const daysActive = activeSignal > 0 ? Math.max(activeSignal, entryDays) : activeSignal;
    stats[project] = { entries: info.entries, statusCounts: info.statusCounts, daysActive };
  }
  return stats;
}

/**
 * reconcileGeneralizedSessionTotals(sessions, richItems, config, weekStartKey, weekEndKey) -> void
 *
 * The session-count twin of deriveProjectStats' entries-derived active-day floor, applied to the
 * per-project session totals the session bundle attributes BY CWD. The bundle buckets each session
 * under the project whose cwd it ran in; a session run from ANOTHER project's cwd yet curated here by
 * CONTENT never lands in this project's cwd bucket. So `sessions.projectTotals[key]` (the cwd count a
 * consumer joins its "N sessions this week" teaser from) can be SMALLER than the distinct days this
 * group's published entries span — the "1 session" that renders above 2 rows dated on 2 days.
 *
 * For each GENERALIZED group (a project with NO config repo, or a DISPLAY-role repo) that is ALREADY a
 * counted session-source (`projectTotals[key] > 0`), this lifts its total to at least the distinct
 * in-week entry-day count, so the teaser can never undercount the rows beneath it.
 *
 * WHAT THE LIFTED VALUE MEANS (construct honesty — a session count is not a day count):
 *   The raw `projectTotals[key]` is a tally of session-LOG FILES whose cwd matched this project. The
 *   lifted value is NOT that; it is a LOWER BOUND on the project's distinct session-active DAYS, derived
 *   from its curated entry-days. The inference is: (a) a generalized group has NO config repo, so it has
 *   NO commits — every one of its curated in-week entries is session-derived work, so each entry-day is a
 *   day the project had a session (possibly one bucketed under another project's cwd); and (b) a session
 *   runs on exactly one calendar day, so N distinct session-active days imply >= N sessions. Hence
 *   entry-DAYS (never entry COUNT) is the floor: 2 rows on 2 days imply >= 2 sessions; 3 rows on 2 days
 *   still imply only >= 2, never 3. This is the same "a project can't be active on more days than it had
 *   sessions" invariant that keeps `sessionsThisWeek >= daysActive`; the lifted teaser reports that
 *   floor, a distinct-session-DAY count, not a raw session-file tally. State it as such in any UI copy.
 *
 * PARTITION NOTE (an invariant this DELIBERATELY relaxes): before reconciliation `sessions.projectTotals`
 * is a strict PARTITION of `sessions.interactiveTotal` (deriveSessions increments exactly one bucket +
 * the total per session). Lifting a generalized bucket does NOT touch `total`/`interactiveTotal` (a
 * cross-cwd session is one real session; inflating the deduplicated total would be the dishonest move), so
 * AFTER reconciliation `sum(projectTotals)` can EXCEED `total`. That is intentional: a cross-cwd session
 * legitimately counts toward two projects' day-spans (its cwd project AND the project its work was curated
 * to). A consumer must therefore NOT render `sum(projectTotals)` as if it equalled `total`; the two are no
 * longer a partition. The bumped value is a deterministic distinct-day count in the trusted `sessions`
 * root, so it is fact-fence-ELIGIBLE (seedVerifiedNumbers walks it) — but note the fence checks provenance
 * (no fabricated number), not this partition relationship, which is why it is documented here and pinned
 * by a test rather than caught by the fence.
 *
 * Deliberately scoped OUT:
 *   - FEATURED / reference (git-backed, first-class) projects — untouched, so their cwd session count
 *     stays a pure partition and a consumer's mis-wiring gate ("first-class work but 0 sessions AND 0
 *     commits") keeps its teeth. Their cross-cwd gap, if any, is already caught by commit evidence.
 *   - Generalized groups that are NOT counted session-sources (no cwd session under their key) — left
 *     ABSENT (not created at 0/N), so a pure dated/private thread still shows no session tally rather
 *     than a fabricated one (mirrors the daysActive floor's activeSignal-gate).
 *   - The catch-all `'other'` pool — never reconciled onto a named project.
 */
export function reconcileGeneralizedSessionTotals(sessions, richItems, config, weekStartKey, weekEndKey) {
  if (!sessions || !sessions.projectTotals) return;
  const repos = Array.isArray(config?.repos) ? config.repos : [];
  const displayLabels = new Set(repos.filter((r) => r.role === 'display').map((r) => r.label));
  // Git-backed (featured/reference) repo labels: their projectTotals entry is a pure cwd partition we
  // never touch — even if a repo-less project's NAME happens to collide with one of these labels.
  const gitBackedLabels = new Set(repos.filter((r) => r.role !== 'display').map((r) => r.label));
  // Group by the SAME shared helper deriveProjectStats uses, so the in-week window + project-key rule
  // (and thus which dates count) cannot drift between the active-day floor and this session floor.
  for (const [name, info] of groupInWeekByProject(richItems, weekStartKey, weekEndKey)) {
    const key = info.repo ?? name; // the same key the consumer joins sessionsThisWeek by (repo, else name)
    if (key === 'other') continue; // never reconcile the catch-all pool onto a named project
    if (gitBackedLabels.has(key)) continue; // never touch a git-backed repo's cwd bucket (even via a name collision)
    const generalized = info.repo == null || displayLabels.has(info.repo);
    if (!generalized) continue; // git-backed first-class projects keep a pure cwd partition
    const current = sessions.projectTotals[key];
    if (!(current > 0)) continue; // not a counted session-source -> stays absent (no fabricated tally)
    const entryDays = info.dates.size;
    if (entryDays > current) sessions.projectTotals[key] = entryDays;
  }
}

/**
 * deriveProvenance({ items, verified, weekStartKey, weekEndKey })
 *   -> { itemsTotal, itemsVerified, commitsVerified, redactions }
 *
 * Counts for THE WEEK BEING REPORTED. This block lives inside a per-week artifact,
 * next to `weekOf`/`weekStart`/`weekEnd`, so the three COUNTS OF CONTENT --
 * `itemsTotal`, `itemsVerified`, `commitsVerified` -- must describe that week and
 * nothing else.
 *
 * `redactions` is the one exception and is deliberately NOT week-scoped (see its note
 * below). It counts an operation on the write rather than content in the week, so do
 * not read this block as uniformly week-scoped.
 *
 * It used to count the whole authored corpus instead. `items` is the full authored
 * set (all weeks), and only the feed was ever week-filtered, so a report whose page
 * showed 23 entries carried `itemsTotal: 304` -- the total number of items ever
 * authored -- and `commitsVerified: 114` beside a week with 43 commits. Measured
 * across the published /log archive, `itemsTotal` rose monotonically week over week
 * (70, 70, 90, 123, 211, 226, 281, 304) while the entries beneath it did not. A
 * provenance block that overstates by 13x is worse than none, because its name
 * promises it was counted.
 *
 * Pass `richItems` (dates already derived), not the raw authored items: an item's
 * week placement comes from its verified commit date, which raw items do not carry.
 *
 * `redactions` is left 0 here and filled by the build AFTER the redaction pass (its
 * true value is the redactor's hit count for that write). It is the ONE field in this
 * block that is not week-scoped, on purpose: the redactor runs once over the whole
 * emitted bundle, and that bundle carries the full `richItems` corpus, so a scrub
 * triggered by an out-of-week item still lands in this count. That is the honest
 * reading of the field. It says how much this WRITE scrubbed, not how much the week
 * contained, and week-scoping the number would mean reporting a redaction pass that
 * never ran. Cite it as a property of the write, never as a fact about the week.
 *
 * `itemsVerified` deliberately equals `itemsTotal`: the build aborts before this runs
 * unless every cited commit resolved, so every published item is a verified one. It is
 * a restatement rather than an independent measurement, and it is kept only because
 * consumers already read the field.
 *
 * `commitsVerified` counts re-derived commits whose own author-date falls in the week
 * -- the same date basis the chart buckets by -- so it cannot count a commit the week
 * did not contain.
 */
export function deriveProvenance({ items, verified, weekStartKey, weekEndKey }) {
  const itemsTotal = (Array.isArray(items) ? items : []).filter((i) =>
    isInWeekItem(i, weekStartKey, weekEndKey),
  ).length;
  const commitsVerified = (Array.isArray(verified) ? verified : []).filter((v) =>
    isInWeekDate(typeof v?.dateISO === 'string' ? v.dateISO.slice(0, 10) : null, weekStartKey, weekEndKey),
  ).length;
  return {
    itemsTotal,
    itemsVerified: itemsTotal,
    commitsVerified,
    redactions: 0,
  };
}

/** featured-role repo labels whose repo is readable (for meta.featuredRepos). */
function featuredRepoLabels(config) {
  return (Array.isArray(config?.repos) ? config.repos : [])
    .filter((r) => r.role === 'featured')
    .map((r) => r.label);
}

/**
 * augmentSiteModel(model, ctx) -> rich site BUNDLE
 *
 * `ctx = { config, items, verified, verifiedIndex, week, now, projectsRoot?,
 * content?, projects? }`. Returns the assembled model PLUS every derived section a
 * site artifact needs: chart, sessions, provenance, per-project stat counts,
 * per-repo git history (archive + lastActivity), derived meta, the verified
 * full-field items (with re-derived dates), and the curated `content`/`projects`
 * passthrough. A static adapter maps the subset it references; a transform
 * consumes the whole bundle. Every NUMBER here is git/session-derived or a
 * deterministic count — never authored — so the fact-fence can trace all of them.
 */
export function augmentSiteModel(model, { config, items, verified, verifiedIndex, week, now, projectsRoot, sessions: suppliedSessions, content, projects } = {}) {
  const tz = config?.week?.timezone || 'UTC';
  const weekStart = new Date(`${week.start}T00:00:00.000Z`);
  const weekEnd = new Date(`${week.end}T23:59:59.999Z`);
  const weekStartKey = week.start;
  const weekEndKey = week.end;

  // tz-correct "today" for the volatile isToday flag (masked by the parity gate).
  const instant = now instanceof Date ? now : new Date(weekEnd.getTime());
  const todayKey = localDateInTimezone(instant, tz).toISOString().slice(0, 10);

  const chart = deriveChart({ config, weekStartKey, weekEndKey, todayKey });
  // A coverage-receipt build supplies the exact session snapshot it already
  // counted. Ordinary builds derive here as before, preserving their output.
  const sessions = suppliedSessions
    ? structuredClone(suppliedSessions)
    : deriveSessions({ config, weekStart, weekEnd, now, projectsRoot });

  // Per-repo git history (readable repos only; display repos are never git-read).
  const authorEmails = config?.identity?.authorEmails ?? [];
  const repos = (Array.isArray(config?.repos) ? config.repos : [])
    .filter((r) => r.role !== 'display')
    .map((r) => {
      const path = r.resolvedPath ?? r.path;
      return { label: r.label, role: r.role, archive: deriveArchive(path, authorEmails, instant), lastActivity: repoLastActivity(path, authorEmails) };
    });

  // Verified, full-field items: the authored fields pass through (redacted later by
  // build), with the git-derived date attached and verified=true (build aborts
  // before this runs unless every cited commit resolved).
  const richItems = (Array.isArray(items) ? items : []).map((item) => ({
    ...item,
    status: item.status ?? statusFor(item),
    // The git-derived commit date wins; an item that cites no commit (e.g. a
    // display-repo, session-dated item) keeps its authored date.
    date: itemDate(item, verifiedIndex) ?? item.date ?? null,
    verified: true,
  }));

  // Counted AFTER richItems, because an item's week placement comes from its verified
  // commit date and the raw authored items do not carry one yet. Counting the raw set
  // here is what made every report's provenance describe the whole corpus.
  const provenance = deriveProvenance({ items: richItems, verified, weekStartKey, weekEndKey });

  const projectStats = deriveProjectStats(richItems, chart, weekStartKey, weekEndKey, sessions);
  // Cross-cwd reconciliation: lift a GENERALIZED group's cwd session total to at least the distinct
  // days its curated entries span, so a consumer's "N sessions this week" teaser can never undercount
  // the rows beneath it (the twin of the entries-derived daysActive floor above). Mutates
  // sessions.projectTotals BEFORE the bundle is emitted, so the fact-fence seeds the reconciled value.
  reconcileGeneralizedSessionTotals(sessions, richItems, config, weekStartKey, weekEndKey);

  // Reconnect the chart/hero to the feed: each day carries that day's items.
  const itemsByDate = new Map();
  for (const it of richItems) {
    if (!it.date) continue;
    if (!itemsByDate.has(it.date)) itemsByDate.set(it.date, []);
    itemsByDate.get(it.date).push({ id: it.id ?? null, title: it.title ?? it.text ?? it.summary ?? '', status: it.status, project: it.project ?? it.repo ?? null });
  }
  for (const day of chart.days) day.items = itemsByDate.get(day.date) || [];
  for (const day of sessions.days) day.items = itemsByDate.get(day.date) || [];

  const meta = {
    weekStart: weekStartKey,
    weekEnd: weekEndKey,
    weekOf: weekStartKey,
    windowDays: chart.windowDays,
    featuredRepos: featuredRepoLabels(config),
    authorEmails: authorEmails.slice(),
    generatedAt: instant.toISOString(),
  };

  return {
    ...model,
    meta,
    chart,
    sessions,
    provenance,
    projectStats,
    repos,
    items: richItems,
    content: content ?? null,
    projects: projects ?? null,
  };
}
