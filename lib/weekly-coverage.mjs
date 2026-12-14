// lib/weekly-coverage.mjs -- private, versioned weekly coverage receipts.
//
// The receipt contains aggregate counts and omission reasons only. Session IDs,
// source paths, repo labels and authored copy never leave memory. It is opt-in
// and local: build writes it only for --coverage-receipt and adds the filename
// to .gitignore before writing it.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { atomicWriteText } from './atomic-json.mjs';
import { SESSION_COUNTING_RULE_VERSION } from './site/sessions.mjs';

export const WEEKLY_COVERAGE_SCHEMA_VERSION = 1;
export const WEEKLY_COVERAGE_FILE = 'honestweek.coverage.json';

export class WeeklyCoverageError extends Error {}

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const samePeriod = (a, b) => a?.start === b?.start && a?.end === b?.end;

function sourceAvailability(sourceStatus) {
  const answer = {};
  for (const name of ['claude-code', 'codex']) {
    const state = sourceStatus?.[name]?.state;
    if (typeof state === 'string') answer[name] = state;
  }
  return answer;
}

function selectedCount(lane) {
  return Array.isArray(lane?.items) ? lane.items.length : 0;
}

function curationCoverage(promptLaneState) {
  const lane = promptLaneState?.lane;
  if (!lane) {
    return {
      state: 'not-prepared',
      selected: 0,
      omissions: {},
      scanExcluded: {},
      sources: {},
    };
  }
  return {
    state: 'prepared',
    ruleVersion: lane.policy?.version ?? null,
    selected: selectedCount(lane),
    omissions: { ...(lane.withheld?.total ?? {}) },
    scanExcluded: structuredClone(lane.withheld?.scanExcluded ?? {}),
    sources: sourceAvailability(lane.sourceStatus),
  };
}

function copyBinding({ content, contentWeek, week }) {
  if (content == null) return { state: 'absent' };
  if (!contentWeek || typeof contentWeek !== 'object' || Array.isArray(contentWeek) ||
      typeof contentWeek.start !== 'string' || typeof contentWeek.end !== 'string') {
    throw new WeeklyCoverageError('contentWeek must be { "start": "YYYY-MM-DD", "end": "YYYY-MM-DD" } when content and a weekly coverage receipt are present.');
  }
  if (!samePeriod(contentWeek, week)) {
    throw new WeeklyCoverageError(`time-sensitive content is bound to ${contentWeek.start}..${contentWeek.end}, not the report week ${week.start}..${week.end}.`);
  }
  const hash = sha256(JSON.stringify(content));
  return {
    state: 'bound',
    method: 'declared-period',
    hash,
  };
}

export function readWeeklyCoverage(cwd) {
  const path = join(cwd, WEEKLY_COVERAGE_FILE);
  if (!existsSync(path)) return null;
  let value;
  try {
    value = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new WeeklyCoverageError(`${WEEKLY_COVERAGE_FILE} is unreadable (${error.message}); move it aside and rebuild.`);
  }
  if (value?.schemaVersion !== WEEKLY_COVERAGE_SCHEMA_VERSION || !value.period || !value.copy) {
    throw new WeeklyCoverageError(`${WEEKLY_COVERAGE_FILE} has an unsupported schema; move it aside and rebuild.`);
  }
  return value;
}

export function buildWeeklyCoverage({
  week,
  timezone,
  generatedAt,
  sessionCoverage,
  sessions,
  promptLaneState,
  items,
  verified,
  content,
  contentWeek,
  prior,
}) {
  const copy = copyBinding({ content, contentWeek, week });
  return {
    schemaVersion: WEEKLY_COVERAGE_SCHEMA_VERSION,
    kind: 'honestweek-private-weekly-coverage',
    period: { start: week.start, end: week.end, timezone },
    generatedAt,
    privacy: {
      scope: 'local-only',
      sourceIdentifiers: 'omitted',
      authoredCopy: 'hashed-only',
    },
    countingRule: {
      id: 'honestweek.interactive-session-count',
      version: SESSION_COUNTING_RULE_VERSION,
      periodBasis: 'local date of first qualifying human prompt',
      programStarted: 'count from first later turn marked human',
      wrappedTurns: 'ignore every leading system-reminder wrapper',
      duplicates: 'same qualifying prompt timestamp counts once',
      compaction: 'compacted summaries do not count as human turns',
    },
    sources: {
      sessionLogs: {
        state: sessionCoverage.availability,
        filesFound: sessionCoverage.filesFound,
        filesScanned: sessionCoverage.filesScanned,
        stable: true,
        fingerprint: sessionCoverage.inputFingerprint,
      },
      curatedDigest: curationCoverage(promptLaneState).sources,
    },
    sessions: {
      counted: sessionCoverage.counted,
      byDay: sessions.days.map(({ date, total }) => ({ date, total })),
      completeness: sessionCoverage.availability,
      accountingComplete: sessionCoverage.accountingComplete,
      omissions: { ...sessionCoverage.omissions },
    },
    curation: curationCoverage(promptLaneState),
    verification: {
      state: 'passed',
      itemsChecked: Array.isArray(items) ? items.length : 0,
      commitsChecked: Array.isArray(verified) ? verified.length : 0,
      failures: 0,
    },
    copy,
    publication: 'manual',
  };
}

export function writeWeeklyCoverage(cwd, receipt, fs) {
  const path = join(cwd, WEEKLY_COVERAGE_FILE);
  const content = JSON.stringify(receipt, null, 2) + '\n';
  atomicWriteText(path, content, fs, { newMode: 0o600 });
  return { path, bytes: Buffer.byteLength(content, 'utf8') };
}
