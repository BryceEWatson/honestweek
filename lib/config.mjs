// lib/config.mjs — load, validate, and normalize honestweek.config.json.
//
// This is the foundation every other module receives its config from. It is
// deliberately strict and fails LOUD: every validation failure throws an Error
// whose message names the offending field and says what was wrong, never a
// best-effort coercion past a bad config. That mirrors the build-time abort
// discipline (an unverifiable claim aborts the build) at the config layer.
//
// Zero runtime dependencies: Node built-ins only (node:fs, node:path, node:os).
// Error messages never dump the whole config (which could echo private
// redaction terms) — they name the offending field/value-type only.

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, resolve } from 'node:path';

import { currentCommand } from './invocation.mjs';
import { checkDisplayOverlap } from './repo-identity.mjs';

/** The valid repo trust levels. featured = git-read + git-verified + headlined;
 *  reference = git-read but not headlined; display = summarized generically,
 *  NEVER git-read. Strictly validated here so downstream can trust the tag. */
export const ROLES = ['featured', 'reference', 'display'];

/** The supported output modes. digest is the default and the trust anchor.
 *  `page` is the STANDALONE site: a self-contained, interactive HTML report (the
 *  dark console design, built in) that needs no target project — open
 *  it directly or serve it with `preview`. `site` integrates a verified report
 *  into an existing target website's data artifact — its write path comes from the
 *  committed adapter (output.adapter), not a fixed default file, so it has no entry
 *  in DEFAULT_OUTPUT_FILES. `client` is a light, printable HTML report of the work
 *  done for one client over any period (the items file's `period`), described by
 *  the top-level `client` block; it is meant to be handed to that client. */
export const OUTPUT_MODES = ['post', 'changelog', 'digest', 'report', 'page', 'site', 'client'];

/** v0.1 only supports weeks that start on Monday. */
export const WEEK_STARTS = ['monday'];

/** Default local output file per mode — the single source of truth shared with
 *  the emitters. A loaded config always carries a concrete output.file. */
export const DEFAULT_OUTPUT_FILES = Object.freeze({
  post: 'honestweek.post.md',
  changelog: 'CHANGELOG.md',
  digest: 'honestweek.digest.md',
  report: 'honestweek.report.md',
  page: 'honestweek.report.html',
  client: 'honestweek.client.html',
});

/**
 * Email-shape rule (no regex library, no personal data): valid iff the value is
 * a string with exactly one "@", a non-empty local part, and a non-empty domain
 * that contains a "." (and no surrounding whitespace).
 */
export function isEmailShaped(value) {
  if (typeof value !== 'string') return false;
  if (value.trim() !== value || value.length === 0) return false;
  const parts = value.split('@');
  if (parts.length !== 2) return false;
  const [local, domain] = parts;
  if (local.length === 0 || domain.length === 0) return false;
  if (!domain.includes('.')) return false;
  if (domain.startsWith('.') || domain.endsWith('.')) return false;
  if (/\s/.test(value)) return false;
  return true;
}

/** Expand a leading ~ / ~/ to the user's home dir; resolve relatives against
 *  the config file's directory; pass absolutes through unchanged. */
export function resolveRepoPath(rawPath, configDir) {
  if (rawPath === '~' || rawPath === '~/' || rawPath === '~\\') {
    return homedir();
  }
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    return resolve(homedir(), rawPath.slice(2));
  }
  if (isAbsolute(rawPath)) {
    return rawPath;
  }
  return resolve(configDir, rawPath);
}

function fail(message) {
  throw new Error(`honestweek config: ${message}`);
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Validate + normalize a parsed config object. Returns a NEW object; never
 * mutates the input. `configDir` is the directory used to resolve relative repo
 * paths (defaults to the current working directory).
 */
export function normalizeConfig(raw, { configDir = process.cwd() } = {}) {
  if (!isPlainObject(raw)) {
    fail('top-level value must be a JSON object.');
  }

  // --- identity.authorEmails (required, non-empty, all email-shaped) ---
  if (!isPlainObject(raw.identity)) {
    fail('"identity" is required and must be an object with an "authorEmails" array.');
  }
  const authorEmails = raw.identity.authorEmails;
  if (!Array.isArray(authorEmails) || authorEmails.length === 0) {
    fail('"identity.authorEmails" is required and must be a non-empty array.');
  }
  authorEmails.forEach((email, i) => {
    if (!isEmailShaped(email)) {
      fail(`"identity.authorEmails[${i}]" is not an email-shaped string.`);
    }
  });

  // --- repos (required, non-empty; each has path, label, valid role) ---
  if (!Array.isArray(raw.repos) || raw.repos.length === 0) {
    fail('"repos" is required and must be a non-empty array.');
  }
  const repos = raw.repos.map((repo, i) => {
    if (!isPlainObject(repo)) {
      fail(`"repos[${i}]" must be an object with "path", "label", and "role".`);
    }
    if (typeof repo.path !== 'string' || repo.path.length === 0) {
      fail(`"repos[${i}].path" is required and must be a non-empty string.`);
    }
    if (typeof repo.label !== 'string' || repo.label.length === 0) {
      fail(`"repos[${i}].label" is required and must be a non-empty string.`);
    }
    if (!ROLES.includes(repo.role)) {
      fail(`"repos[${i}].role" must be one of ${JSON.stringify(ROLES)} (got ${JSON.stringify(repo.role)}).`);
    }
    return {
      path: repo.path,
      label: repo.label,
      role: repo.role,
      resolvedPath: resolveRepoPath(repo.path, configDir),
    };
  });

  // A display-only repository must never be git-read (AGENTS.md invariant 4), so a list where
  // git would read one anyway is refused here, for a hand-written config as much as for one
  // init or Setup wrote: the same repository as both display and read, or one inside the other.
  const overlap = checkDisplayOverlap(repos.map((r) => ({ path: r.resolvedPath, label: r.label, role: r.role })));
  if (overlap) fail(`"repos": ${overlap}`);

  // --- week (optional; defaults applied) ---
  const rawWeek = raw.week;
  if (rawWeek !== undefined && !isPlainObject(rawWeek)) {
    fail('"week" must be an object when present.');
  }
  const startsOn = rawWeek?.startsOn ?? 'monday';
  if (!WEEK_STARTS.includes(startsOn)) {
    fail(`"week.startsOn" must be "monday" for v0.1 (got ${JSON.stringify(startsOn)}).`);
  }
  let timezone = rawWeek?.timezone;
  if (timezone !== undefined && (typeof timezone !== 'string' || timezone.length === 0)) {
    fail('"week.timezone" must be a non-empty string when present.');
  }
  if (timezone === undefined) {
    timezone = hostTimezone();
  }

  // --- redaction (optional; default empty arrays) ---
  const rawRedaction = raw.redaction;
  if (rawRedaction !== undefined && !isPlainObject(rawRedaction)) {
    fail('"redaction" must be an object when present.');
  }
  const redaction = {
    codenames: normalizeStringArray(rawRedaction?.codenames, 'redaction.codenames'),
    names: normalizeStringArray(rawRedaction?.names, 'redaction.names'),
    terms: normalizeStringArray(rawRedaction?.terms, 'redaction.terms'),
  };

  // --- output (optional; mode defaults to digest; file derived if absent) ---
  const rawOutput = raw.output;
  if (rawOutput !== undefined && !isPlainObject(rawOutput)) {
    fail('"output" must be an object when present.');
  }
  const mode = rawOutput?.mode ?? 'digest';
  if (!OUTPUT_MODES.includes(mode)) {
    fail(`"output.mode" must be one of ${JSON.stringify(OUTPUT_MODES)} (got ${JSON.stringify(mode)}).`);
  }

  // output.adapter — REQUIRED for the site mode (the committed honestweek.site.json
  // that maps the verified model onto the target's data artifact). Resolved like a
  // repo path (absolute, ~, or relative to the config dir). Ignored for other modes.
  let adapter = rawOutput?.adapter;
  if (adapter !== undefined && (typeof adapter !== 'string' || adapter.length === 0)) {
    fail('"output.adapter" must be a non-empty string when present.');
  }
  if (mode === 'site' && adapter === undefined) {
    fail('"output.adapter" is required for mode "site" (the path to the committed site adapter).');
  }
  if (adapter !== undefined) adapter = resolveRepoPath(adapter, configDir);

  let file = rawOutput?.file;
  if (file !== undefined && (typeof file !== 'string' || file.length === 0)) {
    fail('"output.file" must be a non-empty string when present.');
  }
  if (file === undefined && mode !== 'site') {
    // site derives its write path from the adapter's `artifact`; every other mode
    // has a documented default file.
    file = DEFAULT_OUTPUT_FILES[mode];
    if (!file) {
      fail(`"output.file" is required for mode ${JSON.stringify(mode)} and could not be derived.`);
    }
  }

  // Redaction control. honestweek redacts every emitted byte by default. A `site`
  // integration whose target has its OWN established redactor (applied inside the
  // committed transform, for exact placeholder parity) sets this false to receive
  // the raw verified bundle. Honored ONLY in site mode; the markdown emitters
  // always redact. The transform then owns redaction + provenance.redactions.
  let redact = rawOutput?.redact;
  if (redact !== undefined && typeof redact !== 'boolean') {
    fail('"output.redact" must be a boolean when present.');
  }
  if (redact === undefined) redact = true;
  // A static (.json) adapter does NOT scrub strings — only honestweek's deepRedact
  // does. So redact:false is only safe with a TRANSFORM adapter (which redacts with
  // the target's own redactor). Reject the leaky pairing loudly rather than emit raw.
  if (mode === 'site' && redact === false && typeof adapter === 'string' && !/\.(mjs|cjs|js)$/.test(adapter)) {
    fail('"output.redact": false requires a transform adapter (.mjs/.js/.cjs) that performs redaction — a static .json adapter does not scrub strings, so disabling honestweek redaction would leak.');
  }

  // The interactive-session count (lib/site/sessions.mjs) leaves out a session someone else
  // opened (a program, a background task, another session) that has no turn from the person.
  // On by default, as the rest of honestweek reads such turns; false restores the old count.
  const skipProgramSessions = rawOutput?.skipProgramSessions;
  if (skipProgramSessions !== undefined && typeof skipProgramSessions !== 'boolean') {
    fail('"output.skipProgramSessions" must be a boolean when present.');
  }

  // Opt-in local weekly archive (the "/log" series). Off by default; when on,
  // build snapshots each week + maintains a local index — never pushed.
  const archive = rawOutput?.archive === true;
  let archiveDir = rawOutput?.archiveDir;
  if (archiveDir !== undefined && (typeof archiveDir !== 'string' || archiveDir.length === 0)) {
    fail('"output.archiveDir" must be a non-empty string when present.');
  }
  if (archiveDir === undefined) archiveDir = 'honestweek.archive';

  // --- client (required for mode "client"; ignored otherwise) ---
  // Who the report is for and from, and optional per-repo pull-request link bases
  // ({ "<repo label>": "https://host/owner/repo/pull/" }) so PR numbers become links.
  let client;
  if (raw.client !== undefined || mode === 'client') {
    const rc = raw.client;
    if (!isPlainObject(rc)) fail('"client" is required for mode "client" and must be an object.');
    const str = (key, required) => {
      const v = rc[key];
      if (v === undefined && !required) return undefined;
      if (typeof v !== 'string' || !v.trim()) fail(`"client.${key}" ${required ? 'is required and ' : ''}must be a non-empty string.`);
      return v.trim();
    };
    const prLinks = rc.prLinks ?? {};
    if (!isPlainObject(prLinks)) fail('"client.prLinks" must be an object of repo label -> https URL prefix.');
    const labels = new Set(repos.map((r) => r.label));
    for (const [label, url] of Object.entries(prLinks)) {
      if (!labels.has(label)) fail(`"client.prLinks" names ${JSON.stringify(label)}, which is not a configured repo label.`);
      if (typeof url !== 'string' || !/^https:\/\/[^\s"'<>]+$/.test(url)) fail(`"client.prLinks.${label}" must be an https URL prefix.`);
    }
    const selected = rc.repositories;
    if (selected !== undefined && (!Array.isArray(selected) || !selected.length ||
        new Set(selected).size !== selected.length || selected.some(label =>
          typeof label !== 'string' || repos.filter(r => r.label === label).length !== 1 ||
          repos.some(r => r.label === label && r.role === 'display')))) {
      fail('"client.repositories" needs distinct configured repository labels, excluding display repositories.');
    }
    client = {
      ...(selected ? { repositories: [...selected] } : {}),
      name: str('name', true),
      ...(str('preparedFor') ? { preparedFor: str('preparedFor') } : {}),
      ...(str('preparedBy') ? { preparedBy: str('preparedBy') } : {}),
      ...(str('organization') ? { organization: str('organization') } : {}),
      prLinks: { ...prLinks },
    };
  }

  // --- voice (optional; OFF by default) — the authored-prose honesty lint. ---
  // denyMeta gates the build-time voice-fence; denyPhrases extends the built-in
  // denylist (literal, case-insensitive); allowPhrases carves out a false positive
  // without disabling the lint. Absent -> the lint never runs (today's behavior).
  const rawVoice = raw.voice;
  if (rawVoice !== undefined && !isPlainObject(rawVoice)) {
    fail('"voice" must be an object when present.');
  }
  const denyMeta = rawVoice?.denyMeta ?? false;
  if (typeof denyMeta !== 'boolean') {
    fail('"voice.denyMeta" must be a boolean when present.');
  }
  const voice = {
    denyMeta,
    denyPhrases: normalizeStringArray(rawVoice?.denyPhrases, 'voice.denyPhrases'),
    allowPhrases: normalizeStringArray(rawVoice?.allowPhrases, 'voice.allowPhrases'),
  };

  // --- mine (optional; drives `honestweek mine`) ---
  // Absent -> mining still runs, with defaults and no destination schema. Everything
  // here is about the DESTINATION, which honestweek deliberately knows nothing else
  // about: where drafts go, what frontmatter that site uses, which repos are yours,
  // and which errors it has already covered.
  const rawMine = raw.mine;
  if (rawMine !== undefined && !isPlainObject(rawMine)) {
    fail('"mine" must be an object when present.');
  }
  let mine;
  if (rawMine !== undefined) {
    const rawDraft = rawMine.draft;
    if (rawDraft !== undefined && !isPlainObject(rawDraft)) {
      fail('"mine.draft" must be an object when present.');
    }
    if (rawDraft?.dir !== undefined && (typeof rawDraft.dir !== 'string' || rawDraft.dir.length === 0)) {
      fail('"mine.draft.dir" must be a non-empty string when present.');
    }
    if (rawDraft?.frontmatter !== undefined && !isPlainObject(rawDraft.frontmatter)) {
      fail('"mine.draft.frontmatter" must be an object when present.');
    }
    if (rawMine.ledger !== undefined && (typeof rawMine.ledger !== 'string' || rawMine.ledger.length === 0)) {
      fail('"mine.ledger" must be a non-empty string when present.');
    }
    // Shape-validated like identity.authorEmails, not merely "an array of strings".
    // An entry without an "owner/name" shape was accepted here and silently discarded
    // at use, which turns issues on the user's OWN repo into third-party evidence —
    // the exact discriminator the miner is built around.
    const ownRepos = normalizeStringArray(rawMine.ownRepos, 'mine.ownRepos');
    ownRepos.forEach((slug, i) => {
      if (!/^[\w.-]+\/[\w.-]+$/.test(slug)) {
        fail(`"mine.ownRepos[${i}]" must be "owner/name" (got ${JSON.stringify(slug)}).`);
      }
    });
    mine = {
      ...(rawMine.ledger !== undefined ? { ledger: rawMine.ledger } : {}),
      ownRepos,
      publishedErrorStrings: normalizeStringArray(rawMine.publishedErrorStrings, 'mine.publishedErrorStrings'),
      ...(rawDraft !== undefined
        ? { draft: { ...(rawDraft.dir !== undefined ? { dir: rawDraft.dir } : {}), ...(rawDraft.frontmatter !== undefined ? { frontmatter: rawDraft.frontmatter } : {}) } }
        : {}),
    };
  }

  // --- curation + public rendition policy (local prompt lane) ---
  const rawCuration = raw.curation;
  if (rawCuration !== undefined && !isPlainObject(rawCuration)) fail('"curation" must be an object when present.');
  const allowedCuration = new Set(['maxItems','automaticMinScore','categoryCaps','weights','retentionWeeks','automaticCarryWeeks']);
  const unknownCuration = Object.keys(rawCuration ?? {}).filter((k) => !allowedCuration.has(k));
  if (unknownCuration.length) fail(`"curation" contains unknown key ${JSON.stringify(unknownCuration[0])}.`);
  const int = (value, dflt, field, min, max) => {
    const v = value ?? dflt;
    if (!Number.isInteger(v) || v < min || v > max) fail(`"${field}" must be an integer from ${min} to ${max}.`);
    return v;
  };
  const defaultCaps = { prompts: 2, ideas: 2, techniques: 3, decisions: 2, reversals: 1, nextSteps: 2 };
  const defaultWeights = {
    'decision-or-reversal': 3, 'observed-verification': 2, recurs: 2,
    'unresolved-next-step': 1, 'follow-on-correction': 1,
    'positive-feedback': 2, 'negative-feedback': -2,
    'decision-request': 1, 'reversal-request': 1, 'next-step-request': 1,
  };
  const rawCaps = rawCuration?.categoryCaps;
  if (rawCaps !== undefined && !isPlainObject(rawCaps)) fail('"curation.categoryCaps" must be an object when present.');
  const rawWeights = rawCuration?.weights;
  if (rawWeights !== undefined && !isPlainObject(rawWeights)) fail('"curation.weights" must be an object when present.');
  const unknownCaps = Object.keys(rawCaps ?? {}).filter((k) => !(k in defaultCaps));
  if (unknownCaps.length) fail(`"curation.categoryCaps" contains unknown key ${JSON.stringify(unknownCaps[0])}.`);
  const unknownWeights = Object.keys(rawWeights ?? {}).filter((k) => !(k in defaultWeights));
  if (unknownWeights.length) fail(`"curation.weights" contains unknown key ${JSON.stringify(unknownWeights[0])}.`);
  const curation = {
    maxItems: int(rawCuration?.maxItems, 12, 'curation.maxItems', 1, 50),
    automaticMinScore: int(rawCuration?.automaticMinScore, 2, 'curation.automaticMinScore', -10, 10),
    categoryCaps: Object.fromEntries(Object.entries(defaultCaps).map(([k,v]) => [k, int(rawCaps?.[k], v, `curation.categoryCaps.${k}`, 0, 20)])),
    weights: Object.fromEntries(Object.entries(defaultWeights).map(([k,v]) => [k, int(rawWeights?.[k], v, `curation.weights.${k}`, -10, 10)])),
    retentionWeeks: int(rawCuration?.retentionWeeks, 12, 'curation.retentionWeeks', 1, 12),
    automaticCarryWeeks: int(rawCuration?.automaticCarryWeeks, 2, 'curation.automaticCarryWeeks', 0, 2),
  };

  const rawPrivacy = raw.privacy;
  if (rawPrivacy !== undefined && !isPlainObject(rawPrivacy)) fail('"privacy" must be an object when present.');
  if (Object.keys(rawPrivacy ?? {}).some((k) => k !== 'publicRenditions')) fail('"privacy" contains an unknown key.');
  const rawPublic = rawPrivacy?.publicRenditions;
  if (rawPublic !== undefined && !isPlainObject(rawPublic)) fail('"privacy.publicRenditions" must be an object when present.');
  const allowedPublic = new Set(['enabled','maxAutomaticChangedPercent','generalizationMappings','neverPublicTerms']);
  if (Object.keys(rawPublic ?? {}).some((k) => !allowedPublic.has(k))) fail('"privacy.publicRenditions" contains an unknown key.');
  const enabled = rawPublic?.enabled ?? true;
  if (typeof enabled !== 'boolean') fail('"privacy.publicRenditions.enabled" must be a boolean.');
  const mappings = rawPublic?.generalizationMappings ?? {};
  if (!isPlainObject(mappings)) fail('"privacy.publicRenditions.generalizationMappings" must be an object.');
  if (Object.keys(mappings).length) fail('"privacy.publicRenditions.generalizationMappings" is not supported in Slice 1; use canonical redaction terms.');
  const privacy = { publicRenditions: {
    enabled,
    maxAutomaticChangedPercent: int(rawPublic?.maxAutomaticChangedPercent, 20, 'privacy.publicRenditions.maxAutomaticChangedPercent', 0, 20),
    generalizationMappings: {},
    neverPublicTerms: normalizeStringArray(rawPublic?.neverPublicTerms, 'privacy.publicRenditions.neverPublicTerms'),
  } };

  // --- goalsFile (optional): the goal list `honestweek view` reads. Resolved like a
  // repo path (relative to this file, ~ expanded). Absent, nothing changes.
  if (raw.goalsFile !== undefined && (typeof raw.goalsFile !== 'string' || raw.goalsFile.trim().length === 0)) {
    fail('"goalsFile" must be a non-empty string (the path to your goal list) when present.');
  }
  const goalsFile = raw.goalsFile === undefined ? undefined : resolveRepoPath(raw.goalsFile, configDir);

  // --- history (optional): how far back view looks with no window flags. Absent, it's the
  // last 7 days, as before.
  const history = raw.history === undefined ? undefined : normalizeHistory(raw.history);
  const historyLimitMB = raw.historyLimitMB === undefined ? undefined : normalizeHistoryLimit(raw.historyLimitMB);

  // --- insights (optional): whether view's Problems page includes what Claude Code's /insights
  // wrote, as its own group. Absent or false, it doesn't.
  if (raw.insights !== undefined && typeof raw.insights !== 'boolean') fail('"insights" must be true or false when present.');

  // --- longSessionTokens (optional): the context size past which view's Problems page flags a
  // long session. Absent, that check doesn't run: no vendor recommends a number for it.
  if (raw.longSessionTokens !== undefined && !(Number.isInteger(raw.longSessionTokens) && raw.longSessionTokens >= LONG_SESSION_MIN && raw.longSessionTokens <= LONG_SESSION_MAX)) {
    fail(`"longSessionTokens" must be a whole number from ${LONG_SESSION_MIN} to ${LONG_SESSION_MAX} when present.`);
  }

  // --- saveResults (optional): whether view keeps its results between runs, in a folder beside
  // this file, and for how long (issue 151). Absent or off, nothing is saved or read.
  const saveResults = raw.saveResults === undefined ? undefined : normalizeSaveResults(raw.saveResults);

  return {
    identity: { authorEmails: authorEmails.map(String) },
    week: { startsOn, timezone },
    repos,
    redaction,
    output: { mode, file, redact, archive, archiveDir, ...(adapter !== undefined ? { adapter } : {}), ...(skipProgramSessions === false ? { skipProgramSessions } : {}) },
    voice,
    curation,
    privacy,
    ...(mine !== undefined ? { mine } : {}),
    ...(client !== undefined ? { client } : {}),
    ...(goalsFile !== undefined ? { goalsFile } : {}),
    ...(history !== undefined ? { history } : {}),
    ...(historyLimitMB !== undefined ? { historyLimitMB } : {}),
    ...(raw.insights === true ? { insights: true } : {}),
    ...(raw.longSessionTokens !== undefined ? { longSessionTokens: raw.longSessionTokens } : {}),
    ...(saveResults !== undefined ? { saveResults } : {}),
  };
}

/** How long a saved day may be kept, in days (lib/saved/store.mjs reads the same numbers). */
export const SAVE_KEEP_DAYS = Object.freeze({ min: 1, max: 36500, default: 365 });

/** { on, keepDays?, history?, otherSessions? }: on, history and otherSessions are true or false,
 *  and keepDays a whole number of days in range. */
export function normalizeSaveResults(value) {
  const msg = `"saveResults" must be { "on": true or false, "keepDays": n, "history": true or false, "otherSessions": true or false } with n from ${SAVE_KEEP_DAYS.min} to ${SAVE_KEEP_DAYS.max} (all but "on" may be left out).`;
  if (!isPlainObject(value)) fail(msg);
  if (Object.keys(value).some((k) => !['on', 'keepDays', 'history', 'otherSessions'].includes(k))) fail(msg);
  for (const k of ['history', 'otherSessions']) if (value[k] !== undefined && typeof value[k] !== 'boolean') fail(msg);
  if (typeof value.on !== 'boolean') fail(msg);
  if (value.keepDays !== undefined && !(Number.isInteger(value.keepDays) && value.keepDays >= SAVE_KEEP_DAYS.min && value.keepDays <= SAVE_KEEP_DAYS.max)) fail(msg);
  return { on: value.on, ...(value.keepDays !== undefined ? { keepDays: value.keepDays } : {}), ...(value.history !== undefined ? { history: value.history } : {}), ...(value.otherSessions !== undefined ? { otherSessions: value.otherSessions } : {}) };
}

/** The range a long-session limit may take, in tokens of context. */
export const LONG_SESSION_MIN = 10_000;
export const LONG_SESSION_MAX = 10_000_000;

const isDay = (d) => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d;

/** One of { days: n }, { from: "YYYY-MM-DD" }, { from, to } (a range in the past, both days
 *  included) or { all: true }; anything else fails. */
export function normalizeHistory(value) {
  const msg = '"history" must be { "days": n } with n from 1 to 3660, { "from": "YYYY-MM-DD" }, { "from": "YYYY-MM-DD", "to": "YYYY-MM-DD" }, or { "all": true }.';
  if (!isPlainObject(value)) fail(msg);
  const keys = Object.keys(value).sort().join(',');
  if (keys === 'days') {
    if (!Number.isInteger(value.days) || value.days < 1 || value.days > 3660) fail(msg);
    return { days: value.days };
  }
  if (keys === 'from') {
    if (!isDay(value.from)) fail(msg);
    return { from: value.from };
  }
  if (keys === 'from,to') {
    if (!isDay(value.from) || !isDay(value.to) || value.from > value.to) fail(msg);
    return { from: value.from, to: value.to };
  }
  if (keys === 'all' && value.all === true) return { all: true };
  fail(msg);
}

/** The most log data, in MB, a saved choice loads at once. */
export const HISTORY_LIMIT_MB = Object.freeze({ default: 500, min: 50, max: 20000 });
export function normalizeHistoryLimit(value) {
  if (!Number.isInteger(value) || value < HISTORY_LIMIT_MB.min || value > HISTORY_LIMIT_MB.max) fail(`"historyLimitMB" must be a whole number of MB from ${HISTORY_LIMIT_MB.min} to ${HISTORY_LIMIT_MB.max}.`);
  return value;
}

function normalizeStringArray(value, fieldName) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    fail(`"${fieldName}" must be an array of strings when present.`);
  }
  value.forEach((entry, i) => {
    if (typeof entry !== 'string') {
      fail(`"${fieldName}[${i}]" must be a string.`);
    }
  });
  return value.slice();
}

/** Resolve the host IANA timezone deterministically; fall back to "UTC". */
export function hostTimezone() {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return typeof tz === 'string' && tz.length > 0 ? tz : 'UTC';
  } catch {
    return 'UTC';
  }
}

/**
 * loadConfig(path) — read, parse, validate, normalize honestweek.config.json.
 * Throws a clear Error naming the offending file/field on any failure. Repo
 * paths are resolved relative to the directory containing the config file.
 */
export function loadConfig(path) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      throw new Error(`honestweek config: file not found at ${path}. Run ${currentCommand()} init in that folder to set one up.`);
    }
    throw new Error(`honestweek config: could not read ${path}: ${err?.message ?? err}`);
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`honestweek config: ${path} is not valid JSON (${err?.message ?? err}).`);
  }

  return normalizeConfig(parsed, { configDir: dirname(resolve(path)) });
}
