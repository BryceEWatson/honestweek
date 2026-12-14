import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as nodeFs from 'node:fs';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { runBuild } from '../lib/build.mjs';
import {
  assertSessionInputsStable,
  deriveSessionCoverage,
  deriveSessions,
  SESSION_COUNTING_RULE_VERSION,
} from '../lib/site/sessions.mjs';
import {
  buildWeeklyCoverage,
  WEEKLY_COVERAGE_FILE,
  WeeklyCoverageError,
} from '../lib/weekly-coverage.mjs';
import { makeTempDir, removeTempDir } from './helpers/temp-dir.mjs';
import {
  LEGACY_LOGS,
  MARKED_LOGS,
  NOW,
  siteConfig,
  WEEK_END,
  WEEK_START,
  writeLogs,
} from './fixtures/site-sessions-turn-origin.mjs';

class ExitError extends Error {
  constructor(code) { super(`exit ${code}`); this.code = code; }
}

function io() {
  const value = {
    stdout: '', stderr: '',
    out(text) { value.stdout += text; },
    err(text) { value.stderr += text; },
    exit(code) { throw new ExitError(code); },
  };
  return value;
}

test('coverage uses the canonical counter and accounts for every source file without identifiers', () => {
  const root = makeTempDir('hw-coverage-sessions-');
  try {
    writeLogs(root, [...LEGACY_LOGS, ...MARKED_LOGS]);
    const plain = deriveSessions({ config: siteConfig(), weekStart: WEEK_START, weekEnd: WEEK_END, now: NOW, projectsRoot: root });
    const result = deriveSessionCoverage({ config: siteConfig(), weekStart: WEEK_START, weekEnd: WEEK_END, now: NOW, projectsRoot: root });

    assert.deepEqual(result.sessions, plain, 'the receipt path consumes the exact canonical count');
    assert.equal(result.coverage.ruleVersion, SESSION_COUNTING_RULE_VERSION);
    assert.equal(result.coverage.filesFound, 26);
    assert.equal(result.coverage.counted, 9, 'legacy 6 plus marked-origin 3');
    assert.equal(result.coverage.omissions.ephemeral, 1);
    assert.equal(result.coverage.omissions.programOrAutomated, 11);
    assert.equal(result.coverage.omissions.duplicate, 2);
    assert.equal(result.coverage.omissions.noUsableFirstTurn, 1);
    assert.equal(result.coverage.omissions.missingTimestamp, 1);
    assert.equal(result.coverage.omissions.outsidePeriod, 1);
    assert.equal(
      result.coverage.counted + Object.values(result.coverage.omissions).reduce((sum, n) => sum + n, 0),
      result.coverage.filesFound,
    );
    assert.equal(result.coverage.availability, 'partial', 'two unreadable/undated records prevent a complete claim');
    assert.doesNotMatch(JSON.stringify(result.coverage), /\/work\/|m09|l06/, 'persisted aggregates contain no source identifiers');
  } finally {
    removeTempDir(root);
  }
});

test('a changed session input invalidates the snapshot before output can be written', () => {
  const root = makeTempDir('hw-coverage-moving-');
  try {
    writeLogs(root, [MARKED_LOGS[0]]);
    const result = deriveSessionCoverage({ config: siteConfig(), weekStart: WEEK_START, weekEnd: WEEK_END, now: NOW, projectsRoot: root });
    assert.equal(assertSessionInputsStable(result.inputSnapshot), true);
    const file = join(root, MARKED_LOGS[0].dir, `${MARKED_LOGS[0].name}.jsonl`);
    writeFileSync(file, `${readFileSync(file, 'utf8')}\n`);
    assert.throws(() => assertSessionInputsStable(result.inputSnapshot), /changed while.*coverage receipt/i);
  } finally {
    removeTempDir(root);
  }
});

test('a genuinely empty observed week is distinct from an unavailable source', () => {
  const absent = makeTempDir('hw-coverage-absent-');
  const observed = makeTempDir('hw-coverage-observed-');
  try {
    writeLogs(observed, [LEGACY_LOGS[7]]); // a readable session from the prior week
    const options = { config: siteConfig(), weekStart: WEEK_START, weekEnd: WEEK_END, now: NOW };
    const unavailable = deriveSessionCoverage({ ...options, projectsRoot: absent });
    const quiet = deriveSessionCoverage({ ...options, projectsRoot: observed });
    assert.equal(unavailable.coverage.availability, 'unavailable');
    assert.equal(unavailable.coverage.filesFound, 0);
    assert.equal(quiet.coverage.availability, 'complete');
    assert.equal(quiet.coverage.filesFound, 1);
    assert.equal(quiet.coverage.counted, 0);
    assert.equal(quiet.coverage.omissions.outsidePeriod, 1);
  } finally {
    removeTempDir(absent);
    removeTempDir(observed);
  }
});

test('repeated malformed timestamps remain invalid instead of becoming duplicates', () => {
  const root = makeTempDir('hw-coverage-invalid-time-');
  try {
    const dir = join(root, 'proj');
    mkdirSync(dir);
    const line = JSON.stringify({
      type: 'user', timestamp: 'not-a-date', cwd: '/path/to/your/repo',
      message: { role: 'user', content: 'Review the weekly result.' },
    }) + '\n';
    writeFileSync(join(dir, 'one.jsonl'), line);
    writeFileSync(join(dir, 'two.jsonl'), line);
    const result = deriveSessionCoverage({ config: siteConfig(), weekStart: WEEK_START, weekEnd: WEEK_END, now: NOW, projectsRoot: root });
    assert.equal(result.coverage.omissions.invalidTimestamp, 2);
    assert.equal(result.coverage.omissions.duplicate, 0);
  } finally {
    removeTempDir(root);
  }
});

test('the private receipt separates editorial omissions from verification failures and binds copy to a week', () => {
  const sessionCoverage = {
    availability: 'complete', filesFound: 1, filesScanned: 1, counted: 1,
    omissions: { automated: 0 }, accountingComplete: true, inputFingerprint: 'a'.repeat(64),
  };
  const sessions = { days: [{ date: '2024-06-10', total: 1 }] };
  const lane = {
    version: 2,
    items: [{}],
    policy: { version: 1 },
    sourceStatus: { 'claude-code': { state: 'scanned' }, codex: { state: 'absent' } },
    withheld: { total: { 'overall-capacity': 2 }, scanExcluded: { ideas: { 'assistant-final': 1 } } },
  };
  const week = { start: '2024-06-10', end: '2024-06-16' };
  const receipt = buildWeeklyCoverage({
    week, timezone: 'UTC', generatedAt: NOW.toISOString(), sessionCoverage, sessions,
    promptLaneState: { lane }, items: [{}, {}], verified: [{}], content: { headline: 'A reviewed week' },
    contentWeek: week, prior: null,
  });
  assert.equal(receipt.curation.omissions['overall-capacity'], 2);
  assert.equal(receipt.verification.state, 'passed');
  assert.equal(receipt.verification.failures, 0);
  assert.equal(receipt.copy.method, 'declared-period');
  assert.equal(receipt.publication, 'manual');
  assert.doesNotMatch(JSON.stringify(receipt), /A reviewed week/);

  assert.throws(() => buildWeeklyCoverage({
    week: { start: '2024-06-17', end: '2024-06-23' }, timezone: 'UTC', generatedAt: NOW.toISOString(),
    sessionCoverage, sessions, promptLaneState: { lane: null }, items: [], verified: [],
    content: { headline: 'A reviewed week' }, contentWeek: undefined, prior: receipt,
  }), (error) => error instanceof WeeklyCoverageError && /contentWeek must be/.test(error.message));
});

test('build writes the opt-in private receipt while leaving ordinary output byte-identical', async () => {
  const work = makeTempDir('hw-coverage-build-');
  const sessionsRoot = makeTempDir('hw-coverage-build-sessions-');
  try {
    mkdirSync(join(sessionsRoot, 'proj'));
    writeFileSync(join(sessionsRoot, 'proj', 's1.jsonl'), JSON.stringify({
      type: 'user', timestamp: '2024-06-12T09:00:00Z', cwd: '/path/to/your/repo',
      message: { role: 'user', content: '<system-reminder>context</system-reminder>\nReview the weekly result.' },
    }) + '\n');
    writeFileSync(join(work, 'honestweek.config.json'), JSON.stringify({
      identity: { authorEmails: ['you@example.com'] },
      week: { startsOn: 'monday', timezone: 'UTC' },
      repos: [{ path: '/path/to/your/repo', label: 'your-project', role: 'display' }],
      output: { mode: 'report' },
    }));
    const itemsPath = join(work, 'honestweek.items.json');
    writeFileSync(itemsPath, JSON.stringify({
      week: { start: '2024-06-10', end: '2024-06-16' },
      contentWeek: { start: '2024-06-10', end: '2024-06-16' },
      content: { headline: 'A reviewed week' },
      items: [{ id: 'one', text: 'Reviewed the weekly result', status: 'in progress', receipt: { sessionId: 'local-session' } }],
    }));

    const firstIo = io();
    assert.equal(await runBuild({ cwd: work, now: NOW, io: firstIo, projectsRoot: sessionsRoot }), 0);
    const outputPath = join(work, 'honestweek.report.md');
    const before = readFileSync(outputPath, 'utf8');
    assert.equal(existsSync(join(work, WEEKLY_COVERAGE_FILE)), false, 'default build has no sidecar');

    const coveredIo = io();
    assert.equal(await runBuild({ cwd: work, argv: ['--coverage-receipt'], now: NOW, io: coveredIo, projectsRoot: sessionsRoot }), 0, coveredIo.stderr);
    assert.equal(readFileSync(outputPath, 'utf8'), before, 'new option is additive');
    const receipt = JSON.parse(readFileSync(join(work, WEEKLY_COVERAGE_FILE), 'utf8'));
    assert.equal(receipt.sessions.counted, 1);
    assert.equal(receipt.countingRule.version, SESSION_COUNTING_RULE_VERSION);
    assert.equal(receipt.copy.method, 'declared-period');
    assert.match(readFileSync(join(work, '.gitignore'), 'utf8'), new RegExp(`^${WEEKLY_COVERAGE_FILE}$`, 'm'));

    const pairedOutput = readFileSync(outputPath, 'utf8');
    const pairedCoverage = readFileSync(join(work, WEEKLY_COVERAGE_FILE), 'utf8');
    writeFileSync(itemsPath, JSON.stringify({
      week: { start: '2024-06-10', end: '2024-06-16' },
      contentWeek: { start: '2024-06-10', end: '2024-06-16' },
      content: { headline: 'A changed reviewed week' },
      items: [{ id: 'changed', text: 'Changed the weekly result', status: 'in progress', receipt: { sessionId: 'changed-session' } }],
    }));
    const failedPairIo = io();
    await assert.rejects(
      runBuild({
        cwd: work, argv: ['--coverage-receipt'], now: NOW, io: failedPairIo, projectsRoot: sessionsRoot,
        transactionFs: { coverage: { ...nodeFs, renameSync() { throw new Error('coverage rename failed'); } } },
      }),
      (error) => error instanceof ExitError && error.code === 2,
    );
    assert.match(failedPairIo.stderr, /prior output and coverage were preserved/);
    assert.equal(readFileSync(outputPath, 'utf8'), pairedOutput);
    assert.equal(readFileSync(join(work, WEEKLY_COVERAGE_FILE), 'utf8'), pairedCoverage);

    const priorOutput = readFileSync(outputPath, 'utf8');
    writeFileSync(itemsPath, JSON.stringify({
      week: { start: '2024-06-17', end: '2024-06-23' },
      contentWeek: { start: '2024-06-10', end: '2024-06-16' },
      content: { headline: 'A reviewed week' },
      items: [{ id: 'two', text: 'A later result', status: 'in progress', receipt: { sessionId: 'later-session' } }],
    }));
    const staleIo = io();
    await assert.rejects(
      runBuild({ cwd: work, argv: ['--coverage-receipt'], now: new Date('2024-06-26T12:00:00Z'), io: staleIo, projectsRoot: sessionsRoot }),
      (error) => error instanceof ExitError && error.code === 2,
    );
    assert.match(staleIo.stderr, /time-sensitive content is bound to/);
    assert.equal(readFileSync(outputPath, 'utf8'), priorOutput, 'week-bound copy abort preserves prior output');
  } finally {
    removeTempDir(work);
    removeTempDir(sessionsRoot);
  }
});

test('site coverage stays private and a moving input preserves both prior artifacts', async () => {
  const work = makeTempDir('hw-coverage-site-');
  const sessionsRoot = makeTempDir('hw-coverage-site-sessions-');
  try {
    const sessionDir = join(sessionsRoot, 'proj');
    mkdirSync(sessionDir);
    const sessionFile = join(sessionDir, 's1.jsonl');
    writeFileSync(sessionFile, JSON.stringify({
      type: 'user', timestamp: '2024-06-12T09:00:00Z', cwd: '/path/to/your/repo',
      message: { role: 'user', content: 'Review the generated page.' },
    }) + '\n');
    writeFileSync(join(work, 'honestweek.site.json'), JSON.stringify({
      artifact: 'site.json',
      tree: { type: 'object', props: { sessions: { source: 'derived', key: 'sessions.total' } } },
    }));
    const configPath = join(work, 'honestweek.config.json');
    const config = {
      identity: { authorEmails: ['you@example.com'] },
      week: { startsOn: 'monday', timezone: 'UTC' },
      repos: [{ path: '/path/to/your/repo', label: 'your-project', role: 'display' }],
      output: { mode: 'site', adapter: 'honestweek.site.json' },
    };
    writeFileSync(configPath, JSON.stringify(config));
    writeFileSync(join(work, 'honestweek.items.json'), JSON.stringify({
      week: { start: '2024-06-10', end: '2024-06-16' },
      items: [{ id: 'one', text: 'Reviewed the generated page', status: 'in progress', receipt: { sessionId: 'local-session' } }],
    }));

    const firstIo = io();
    assert.equal(await runBuild({ cwd: work, argv: ['--coverage-receipt'], now: NOW, io: firstIo, projectsRoot: sessionsRoot }), 0, firstIo.stderr);
    const sitePath = join(work, 'site.json');
    const coveragePath = join(work, WEEKLY_COVERAGE_FILE);
    const priorSite = readFileSync(sitePath, 'utf8');
    const priorCoverage = readFileSync(coveragePath, 'utf8');
    assert.deepEqual(JSON.parse(priorSite), { sessions: 1 });
    assert.doesNotMatch(priorSite, /coverage|countingRule|inputFingerprint|honestweek-private/i, 'the private receipt is not part of site output');

    const mutatingAdapter = join(work, 'mutating-adapter.mjs');
    writeFileSync(mutatingAdapter,
      `import { appendFileSync } from 'node:fs';\n` +
      `export const artifact = 'site.json';\n` +
      `export function transform(model) { appendFileSync(${JSON.stringify(sessionFile)}, '\\n'); return { sessions: model.sessions.total }; }\n`,
    );
    writeFileSync(configPath, JSON.stringify({ ...config, output: { mode: 'site', adapter: 'mutating-adapter.mjs' } }));
    const movingIo = io();
    await assert.rejects(
      runBuild({ cwd: work, argv: ['--coverage-receipt'], now: NOW, io: movingIo, projectsRoot: sessionsRoot }),
      (error) => error instanceof ExitError && error.code === 2,
    );
    assert.match(movingIo.stderr, /session logs changed while.*coverage receipt/i);
    assert.equal(readFileSync(sitePath, 'utf8'), priorSite, 'moving input does not replace the site artifact');
    assert.equal(readFileSync(coveragePath, 'utf8'), priorCoverage, 'moving input does not replace the prior receipt');
  } finally {
    removeTempDir(work);
    removeTempDir(sessionsRoot);
  }
});
