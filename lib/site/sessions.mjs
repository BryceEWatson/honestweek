// lib/site/sessions.mjs — the interactive-session hero deriver (session-derived).
//
// honestweek's git verify-or-abort proves what was COMMITTED. The session hero —
// "interactive coding sessions per day" — is a different, weaker evidence class:
// it is counted from the local agent session logs, NOT git-commit-verified. This
// module derives that count deterministically and labels it `session-derived` so
// the provenance never overstates it as a git fact.
//
// To make honestweek a faithful generator of an existing site's hero, the
// interactive-vs-automated classification + resume-dedup MUST match the target's
// own counting (a different rule would yield a different number than the live
// page). The rules below are GENERIC heuristics about what an interactive human
// prompt looks like — they name no target site, repo, or field, so the module
// stays clean-room:
//   - a session is INTERACTIVE iff its first human prompt is a real prompt, not
//     an automated operator probe, a system/command wrapper, or an agent
//     system-prompt;
//   - unless the config sets `output.skipProgramSessions` to false, a session
//     someone else opened (its first user record's `turnOrigin` or `origin.kind` names a
//     program, a task or another session) is counted only from the first later
//     turn marked as the person's, looked for through the whole log, and not at all
//     without one; a log with neither field reads as it always has;
//   - a RESUMED session (a new log file replaying the same first prompt at the
//     same instant) is counted once, deduped by that first-prompt timestamp;
//   - a session is counted on the local calendar day its first prompt was sent.
//
// Counts are deterministic (reproducible from the on-disk logs, not authored), so
// they are eligible to be verified numbers — but the section is tagged
// `session-derived`, never git-commit-verified. Be honest about WHAT is counted:
// a session-LOG-FILE classified interactive is a PROXY for a human work session,
// not an exact count of one. The classifier + exact-timestamp dedup have known
// two-sided error (a false-positive classification or a fresh-timestamp resume
// overcounts; a timestamp collision or an unreadable head undercounts). The error
// is surfaced, not hidden, in the emitted filesFound/filesScanned/automatedExcluded/
// undetermined/duplicatesSkipped diagnostics — an adapter should not render the
// headline total as an exact, verified session count. `filesFound` (the raw count of
// logs enumerated under the resolved root, before any filter) is the "did the root
// yield anything at all" signal: 0 means no logs were found (e.g. building off the
// local machine / a wrong CLAUDE_CONFIG_DIR), which the build surfaces as a warning.
//
// Zero runtime dependencies: Node built-ins only.

import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';

import { enumerateSessionFiles, resolveProjectsRoot, readHead, matchRepo, markedAsPersons, sentByOther } from '../claude-adapter.mjs';
import { localDateInTimezone } from '../resolve-week.mjs';
import { weekGrid } from './week-grid.mjs';

const MTIME_SLACK_MS = 36 * 3600 * 1000; // coarse pre-filter slack for tz skew

/**
 * The public version of the counting semantics. Increment this only when a file
 * can move between counted and omitted without its bytes changing. A coverage
 * receipt records this number so two consumers can tell whether their totals
 * were produced by the same rule.
 */
export const SESSION_COUNTING_RULE_VERSION = 1;

// Sessions whose CWD is under the OS temp location are ephemeral capability/tooling
// probes, not interactive coding work — exclude them so the hero counts real
// sessions. The ENCODED project-dir name embeds the cwd (path separators -> "-"),
// so a temp cwd shows as "...-AppData-Local-Temp-..." here. Matched against the
// encoded-dir NAME only (not the session file's own location, which may itself sit
// under a temp dir in tests).
const EPHEMERAL_DIR_RE = /AppData-Local-Temp|(?:^|-)te?mp-/i;

/** The encoded project-dir name a session file lives under (its parent dir). */
function projectDirName(file) {
  const parts = file.replace(/\\/g, '/').split('/');
  return parts.length >= 2 ? parts[parts.length - 2] : '';
}

/**
 * Is `text` a real interactive human prompt (vs. an automated/agent/system turn)?
 * Generic, target-agnostic heuristics; errs toward EXCLUDING a turn that looks
 * machine-generated, so an automated run is never counted as interactive work.
 */
export function isInteractiveFirstPrompt(text) {
  if (!text) return false;
  let t = String(text).trim();
  // Leading injected system-reminders are harness scaffolding — look past every one of them
  // (the Claude desktop app can put two ahead of a typed turn).
  t = t.replace(/^(?:<system-reminder>[\s\S]*?<\/system-reminder>\s*)+/i, '').trim();
  if (!t) return false;
  if (/^Project(\s+state)?\s*:/i.test(t)) return false; // automated operator probe
  if (/^<(system-reminder|command-|task-notification|local-command)/i.test(t)) return false; // wrapper turn
  if (/^(You are|Your task|<task>|You will be|ROLE:)/i.test(t)) return false; // agent system-prompt
  return true;
}

/** Stringify a user record's message content (string, or an array of text parts). */
function contentText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((x) => (typeof x === 'string' ? x : x && typeof x.text === 'string' ? x.text : '')).join(' ');
  }
  return '';
}

/**
 * True since this count reads who sent a session's first turn, unless the config sets
 * `output.skipProgramSessions` to false (see firstUserMessage). A site that keeps its own copy of
 * these rules, to check this count against, reads it to apply the same rule as the honestweek it
 * loads, so the two copies never disagree whichever version is installed.
 */
export const READS_TURN_SENDER = true;

/**
 * True since two changes to this count, which a site that keeps its own copy of these rules
 * applies together, reading this the way it reads READS_TURN_SENDER so its count follows the
 * honestweek it loads: a session someone else opened is searched for the person's first marked
 * turn through the whole log, not only its head (see firstUserMessage), and a first prompt is read
 * past every leading system-reminder, not only the first (see isInteractiveFirstPrompt).
 */
export const READS_PAST_HEAD = true;

const isUserRecord = (o) => o && o.type === 'user' && o.message && o.message.role === 'user';

const SCAN_CHUNK = 1024 * 1024;
const HUMAN_MARK = Buffer.from('"human"');

/**
 * The first user record in `file` marked as the person's, read a chunk at a time from the start
 * so a long log never sits in memory whole. Only a line holding the word "human" in quotes is
 * parsed. Null when there is none or the file can't be read.
 */
function firstMarkedTurn(file) {
  let fd;
  try {
    fd = openSync(file, 'r');
  } catch {
    return null;
  }
  try {
    const chunk = Buffer.alloc(SCAN_CHUNK);
    let carry = Buffer.alloc(0);
    let pos = 0;
    for (;;) {
      const n = readSync(fd, chunk, 0, SCAN_CHUNK, pos);
      const done = n === 0;
      pos += n;
      const buf = done ? carry : carry.length ? Buffer.concat([carry, chunk.subarray(0, n)]) : chunk.subarray(0, n);
      let start = 0;
      for (;;) {
        let nl = buf.indexOf(10, start);
        if (nl === -1) {
          if (!done) break;
          nl = buf.length; // the last line, with no newline after it
        }
        if (nl > start) {
          const line = buf.subarray(start, nl);
          if (line.indexOf(HUMAN_MARK) !== -1) {
            let o = null;
            try {
              o = JSON.parse(line.toString('utf8'));
            } catch {
              // a malformed line is skipped
            }
            if (isUserRecord(o) && markedAsPersons(o)) return o;
          }
        }
        start = nl + 1;
        if (start >= buf.length) break;
      }
      if (done) return null;
      carry = Buffer.from(buf.subarray(Math.min(start, buf.length)));
    }
  } finally {
    closeSync(fd);
  }
}

/**
 * Return the first human turn's { text, timestamp } plus the session cwd. Returns
 * null when no first user record is found in the head. The first turn and the cwd
 * come from the head alone, through the main adapter's bounded-head reader (readHead),
 * so the head discipline has one implementation.
 *
 * With `readSender` (on unless the config's `output.skipProgramSessions` is false), it reads who sent
 * each user record, as current Claude Code says. When the first one names someone
 * other than the person (`sentByOther`: a program such as a script, the Agent SDK
 * or a headless `claude -p` run, a background task's notice, another session), the
 * first human turn is the first later record marked as the person's ("human"); an
 * unmarked record after someone else's turn is a tool result or harness context,
 * not the person's turn. That later turn is looked for through the whole log, not only
 * its head: a coordinator's long opening turn and the work after it can put the person's
 * first turn megabytes in. With no such turn anywhere, the result carries `byOther: true`
 * and the session isn't counted. A first user record with no sender, as older
 * Claude Code writes, reads exactly as it does without `readSender`.
 */
export function firstUserMessage(file, maxBytes, { readSender = false } = {}) {
  const { lines, eof } = readHead(file, maxBytes);
  let cwd = null;
  let othersTurn = null; // the first user record, when someone other than the person sent it
  const turn = (o) => ({ text: contentText(o.message.content), timestamp: typeof o.timestamp === 'string' ? o.timestamp : null, cwd });
  for (const ln of lines) {
    let o;
    try {
      o = JSON.parse(ln);
    } catch {
      continue; // a malformed or head-truncated line is skipped
    }
    if (cwd == null && typeof o.cwd === 'string') cwd = o.cwd;
    if (isUserRecord(o)) {
      if (othersTurn == null) {
        if (!readSender || !sentByOther(o)) return turn(o);
        othersTurn = o;
      } else if (markedAsPersons(o)) {
        return turn(o);
      }
    }
  }
  if (!othersTurn) return null;
  if (!eof) {
    // The head held someone else's turn and none of the person's: read on for a later one.
    // The first user record is someone else's, so the first marked record in the file comes after it.
    const later = firstMarkedTurn(file);
    if (later) return turn(later);
  }
  return { ...turn(othersTurn), byOther: true };
}

/** Build a cwd→label resolver from config.repos (clean-room: labels come from the
 *  TARGET's config, never hardcoded here). Returns 'other' for an unconfigured cwd.
 *
 *  Attribution is PREFIX-based (longest-match), via the SAME matchRepo the digest
 *  adapter uses: a session counts for the repo one of whose WORKING TREES contains
 *  its cwd. So a session started in a git worktree (<repo>/.claude/worktrees/<name>)
 *  or a subdirectory (<repo>/<sub>) credits <repo>, not the catch-all 'other'. This is
 *  how real multi-session work is launched (a worktree per task), and it unifies the
 *  ATTRIBUTION RULE with the digest — the two can no longer disagree on WHICH project
 *  a session belongs to, so a project's count no longer drops the worktree sessions
 *  that produced its items. It does NOT make the hero and the digest count the same
 *  SET of sessions: the hero still applies filters the digest does not (ephemeral-cwd
 *  exclusion, the interactive classifier, first-prompt-timestamp dedup), so it can
 *  still read lower for those reasons — see this module's header on that two-sided
 *  error.
 *
 *  "Working tree" means every checkout of the repo's git repository, not only the
 *  configured directory — so a worktree that lives NEXT TO it (<repo>-<task>, or
 *  anywhere else on disk) credits <repo> too, which is what lets a build launched
 *  from a dedicated sibling worktree still count the sessions run in the primary
 *  checkout. A SEPARATE CLONE that merely shares a name prefix (<repo>-parity) has
 *  its own git database, never appears in <repo>'s worktree list, and correctly
 *  stays 'other' rather than over-crediting <repo>. */
function labelResolver(config) {
  return (cwd) => matchRepo(cwd, config)?.label ?? 'other';
}

/**
 * deriveSessions({ config, weekStart, weekEnd, now, projectsRoot? }) -> sessions section
 *
 * Enumerates the local interactive sessions that STARTED within the completed
 * week, deduped by first-prompt timestamp, bucketed per day + per project label.
 * `weekStart`/`weekEnd` are Date objects (from resolveWeek); `now` is the build
 * instant. Returns a generic `sessions` section a target adapter maps onto its
 * own field names. Tagged `provenance: 'session-derived'`.
 */
function statSignature(file) {
  try {
    const value = statSync(file);
    return {
      file,
      state: 'readable',
      size: value.size,
      mtimeMs: value.mtimeMs,
      ctimeMs: value.ctimeMs,
      isFile: value.isFile(),
    };
  } catch {
    return { file, state: 'unreadable' };
  }
}

function snapshotSessionInputs(root, files = enumerateSessionFiles(root)) {
  const entries = files.slice().sort().map(statSignature);
  const digest = createHash('sha256');
  for (const entry of entries) digest.update(JSON.stringify(entry)).update('\n');
  return { root, files: files.slice().sort(), entries, fingerprint: digest.digest('hex') };
}

/**
 * Assert that the enumerated session inputs still have the same membership and
 * filesystem metadata as when they were counted. Paths stay in memory and are
 * never part of the persisted receipt; only the opaque aggregate fingerprint is.
 */
export function assertSessionInputsStable(snapshot) {
  const current = snapshotSessionInputs(snapshot.root);
  if (current.fingerprint !== snapshot.fingerprint) {
    const error = new Error('session logs changed while the weekly coverage receipt was being built; rerun build against a stable snapshot.');
    error.coverageUnstable = true;
    throw error;
  }
  return true;
}

function deriveSessionsInternal({ config, weekStart, weekEnd, now, projectsRoot, coverage = false } = {}) {
  const tz = config?.week?.timezone || 'UTC';
  const weekStartKey = weekStart.toISOString().slice(0, 10);
  const weekEndKey = weekEnd.toISOString().slice(0, 10);
  const todayKey = localDateInTimezone(now ?? new Date(weekEnd.getTime()), tz).toISOString().slice(0, 10);
  const lowerBoundMs = weekStart.getTime() - MTIME_SLACK_MS;
  const labelFor = labelResolver(config);
  const readSender = config?.output?.skipProgramSessions !== false; // see firstUserMessage

  const root = projectsRoot ?? resolveProjectsRoot();
  const files = enumerateSessionFiles(root);
  const inputSnapshot = coverage ? snapshotSessionInputs(root, files) : null;

  const seenFirstTs = new Set();
  const perDay = new Map(); // dateKey -> { total, byProject }
  const projectTotals = {};
  let interactiveTotal = 0;
  let automatedExcluded = 0;
  let filesScanned = 0;
  let undetermined = 0;
  let duplicatesSkipped = 0;
  const omissions = coverage ? {
    ephemeral: 0,
    notAReadableFile: 0,
    outsideScanWindow: 0,
    noUsableFirstTurn: 0,
    programOrAutomated: 0,
    missingTimestamp: 0,
    invalidTimestamp: 0,
    duplicate: 0,
    outsidePeriod: 0,
  } : null;

  for (const file of files) {
    if (EPHEMERAL_DIR_RE.test(projectDirName(file))) {
      if (coverage) omissions.ephemeral += 1;
      continue; // ephemeral temp/probe session — not real work
    }
    let st;
    try {
      st = statSync(file);
    } catch {
      if (coverage) omissions.notAReadableFile += 1;
      continue;
    }
    if (!st.isFile()) {
      if (coverage) omissions.notAReadableFile += 1;
      continue;
    }
    if (st.mtimeMs < lowerBoundMs) {
      if (coverage) omissions.outsideScanWindow += 1;
      continue; // too old to start in-window
    }
    filesScanned += 1;

    const fu = firstUserMessage(file, undefined, { readSender });
    if (!fu) {
      undetermined += 1;
      if (coverage) omissions.noUsableFirstTurn += 1;
      continue;
    }
    if (fu.byOther || !isInteractiveFirstPrompt(fu.text)) {
      automatedExcluded += 1; // someone else's session with no turn from the person, or an automated first prompt
      if (coverage) omissions.programOrAutomated += 1;
      continue;
    }
    if (!fu.timestamp) {
      undetermined += 1;
      if (coverage) omissions.missingTimestamp += 1;
      continue;
    }
    const started = new Date(fu.timestamp);
    if (Number.isNaN(started.getTime())) {
      if (coverage) omissions.invalidTimestamp += 1;
      continue;
    }
    if (seenFirstTs.has(fu.timestamp)) {
      duplicatesSkipped += 1; // resumed session replaying the same valid first prompt
      if (coverage) omissions.duplicate += 1;
      continue;
    }
    seenFirstTs.add(fu.timestamp);
    const dateKey = localDateInTimezone(started, tz).toISOString().slice(0, 10);
    if (dateKey < weekStartKey || dateKey > weekEndKey) {
      if (coverage) omissions.outsidePeriod += 1;
      continue; // started outside the week
    }

    const label = labelFor(fu.cwd);
    if (!perDay.has(dateKey)) perDay.set(dateKey, { total: 0, byProject: {} });
    const bucket = perDay.get(dateKey);
    bucket.total += 1;
    bucket.byProject[label] = (bucket.byProject[label] || 0) + 1;
    projectTotals[label] = (projectTotals[label] || 0) + 1;
    interactiveTotal += 1;
  }

  const days = weekGrid(weekStartKey, todayKey).map((stub) => {
    const b = perDay.get(stub.date) || { total: 0, byProject: {} };
    return { ...stub, total: b.total, byProject: b.byProject };
  });
  const max = days.reduce((m, d) => Math.max(m, d.total), 0);

  const sessions = {
    metric: 'interactive-sessions',
    provenance: 'session-derived', // counted from local session logs, NOT git-commit-verified
    windowDays: days.length,
    weekStart: weekStartKey,
    weekEnd: weekEndKey,
    max,
    total: interactiveTotal,
    days,
    projectTotals,
    interactiveTotal,
    automatedExcluded,
    // Raw count of session logs ENUMERATED under the resolved root, before the ephemeral/mtime/interactive
    // filters. The "did the root yield any logs at all" signal: 0 means the root was empty/absent (e.g. a
    // build run off the local machine, or a wrong CLAUDE_CONFIG_DIR), which is distinct from a quiet week
    // (filesScanned/interactiveTotal can be 0 while filesFound > 0). The build warns when this is 0.
    filesFound: files.length,
    filesScanned,
    undetermined,
    duplicatesSkipped,
  };

  if (!coverage) return { sessions };
  const omitted = Object.values(omissions).reduce((sum, count) => sum + count, 0);
  if (files.length !== interactiveTotal + omitted) {
    throw new Error('session coverage accounting does not reconcile.');
  }
  const uncertain = omissions.notAReadableFile + omissions.noUsableFirstTurn +
    omissions.missingTimestamp + omissions.invalidTimestamp;
  const availability = files.length === 0 ? 'unavailable' : uncertain > 0 ? 'partial' : 'complete';
  return {
    sessions,
    coverage: {
      ruleVersion: SESSION_COUNTING_RULE_VERSION,
      availability,
      filesFound: files.length,
      filesScanned,
      counted: interactiveTotal,
      omissions,
      accountingComplete: true,
      inputFingerprint: inputSnapshot.fingerprint,
    },
    inputSnapshot,
  };
}

export function deriveSessions(options = {}) {
  return deriveSessionsInternal(options).sessions;
}

/**
 * Derive the byte-compatible sessions section plus private coverage accounting.
 * The ordinary deriveSessions export intentionally returns no extra keys.
 */
export function deriveSessionCoverage(options = {}) {
  return deriveSessionsInternal({ ...options, coverage: true });
}
