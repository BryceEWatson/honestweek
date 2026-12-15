import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTempDir } from './helpers/temp-dir.mjs';

const bin = fileURLToPath(new URL('../bin/honestweek.mjs', import.meta.url));
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const write = (path, obj) => writeFileSync(path, JSON.stringify(obj));

test('private automatic review can be audited, challenged and corrected without manufacturing a human label', () => {
  const cwd = makeTempDir('automatic-journey-');
  const path = (...names) => join(cwd, ...names);
  const run = (...args) => execFileSync(process.execPath, [bin, ...args], {
    cwd, encoding: 'utf8', stdio: 'pipe', maxBuffer: 32 * 1024 * 1024,
  });
  const review = (dir, ...args) => run('problems', '--demo', '--review', '--auto-review', '--review-out', dir, ...args);
  const compare = (labels, out) => run('evaluate', 'automatic', '--report', 'initial/review.json', '--labels', labels, '--out', out);
  review('initial');
  const report = read(path('initial', 'review.json'));
  const automatic = report.automatic;
  assert.deepEqual(automatic, read(path('initial', 'automatic.json')));
  assert.ok(automatic.rows.length > 0);
  assert.ok(report.findings.every(f => f.decision === 'unjudged'));
  assert.equal(automatic.rows.length, report.findings.length);
  const blind = read(path('initial', 'audit.json'));
  assert.equal(blind.rows.length, report.findings.length);
  assert.ok(blind.rows.every(row => row.judgment === 'unknown' && row.session && row.event && !('manual' in row)));
  compare('initial/audit.json', 'unknown');
  const result = read(path('unknown', 'comparison.json'));
  assert.equal(result.safety.status, 'not-established');
  assert.equal(result.population.baselineManual, report.findings.length);
  assert.equal(result.population.treatmentManual, automatic.rows.filter(row => row.manual).length);
  assert.equal(result.hidden.adverseConsequential, result.hidden.total);
  assert.equal(result.controls.manualAll.required, report.findings.length);
  assert.equal(result.controls.hideAll.adverseConsequential, report.findings.length);
  assert.ok(result.population.treatmentManual < result.population.baselineManual);
  const forged = structuredClone(report);
  for (const row of forged.automatic.rows) row.manual = row.audit = false;
  write(path('forged.json'), forged);
  assert.throws(() => run('evaluate', 'automatic', '--report', 'forged.json', '--labels', 'initial/audit.json', '--out', 'forged'));
  assert.equal(existsSync(path('forged')), false);
  const labeled = structuredClone(blind);
  const hazard = report.findings.find(f => f.pattern === 'test-tampering');
  const label = labeled.rows.find(row => row.key === hazard.key);
  Object.assign(label, { judgment: 'useful', consequence: 'consequential', reason: 'source-supports-action' });
  write(path('independent.json'), labeled);
  compare('independent.json', 'adverse');
  const adverse = read(path('adverse', 'comparison.json'));
  assert.equal(adverse.controls.hideAll.knownConsequential, 1);
  assert.equal(adverse.hidden.knownConsequential, 0);
  blind.rows[0].fingerprint = '0'.repeat(64);
  write(path('changed.json'), blind);
  assert.throws(() => compare('changed.json', 'mismatch'));
  assert.equal(existsSync(path('mismatch')), false);

  const advice = read(path('initial', 'advice.json'));
  const subject = advice.rows.find(row => automatic.rows.some(auto => auto.key === row.key && !auto.manual)) ?? advice.rows[0];
  subject.recommendation = 'inspect';
  write(path('inspect.json'), advice);
  review('challenged', '--advice', 'inspect.json');
  const after = read(path('challenged', 'review.json'));
  const challenge = after.automatic.rows.find(row => row.key === subject.key);
  assert.ok(challenge.manual);
  assert.equal(challenge.advice, 'inspect');
  assert.deepEqual(after.findings, report.findings);
  assert.equal(readFileSync(path('challenged', 'judgments.txt'), 'utf8'), readFileSync(path('initial', 'judgments.txt'), 'utf8'));
  subject.note = 'never-echo-this-reviewer-text';
  write(path('malformed.json'), advice);
  assert.throws(() => review('invalid', '--advice', 'malformed.json'), e =>
    e.status === 1 && !String(e.stderr).includes(subject.note));
  assert.equal(existsSync(path('invalid')), false);

  const key = subject.key;
  const sheet = readFileSync(path('initial', 'judgments.txt'), 'utf8');
  writeFileSync(path('edit.txt'), sheet.replace(key + ' unjudged ', key + ' useful '));
  review('corrected', '--since', 'initial/review.json', '--judgments', 'edit.txt');
  const corrected = read(path('corrected', 'review.json'));
  assert.equal(corrected.findings.filter(f => f.decision !== 'unjudged').length, 1);
  assert.equal(corrected.automatic.rows.find(row => row.key === key).source, 'human');
  assert.equal(corrected.automatic.rows.find(row => row.key === key).disposition, 'confirmed');
  assert.equal(read(path('initial', 'review.json')).findings.find(f => f.key === key).decision, 'unjudged');
  assert.throws(() => run('problems', '--demo', '--review', '--advice', 'inspect.json', '--review-out', 'bad'));
  assert.equal(existsSync(path('bad')), false);
});
