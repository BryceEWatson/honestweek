// Evaluation gate for automatic review. These tests define the held-out comparison
// contract before the automatic reviewer is implemented.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';

import {
  blankAutomaticLabels,
  compareAutomatic,
} from '../lib/review/evaluation/automatic.mjs';
import { findingFingerprint } from '../lib/review/automatic.mjs';

const SNAPSHOT_SCHEMA = 'honestweek.automatic/1';
const LABEL_SCHEMA = 'honestweek.automatic-labels/1';
const EFFORT_SCHEMA = 'honestweek.automatic-effort/1';
const COMPARISON_SCHEMA = 'honestweek.automatic-comparison/1';
const VERSION = 'a'.repeat(24);

const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const evidence = (finding) => ({
  key: finding.key,
  session: finding.session,
  event: finding.event,
  version: finding.version,
  severity: finding.severity,
});
const snapshot = (report) => hash(report.findings.map((finding) => ({
  ...evidence(finding),
  decision: finding.decision,
})));

function finding(index, decision = 'unjudged', severity = 'look') {
  const letter = String.fromCharCode(97 + index);
  return {
    key: `pf-${letter.repeat(12)}`,
    session: index === 0 ? 'cc-abcdefgh' : `ss-${letter.repeat(12)}`,
    event: index === 0 ? 'cc-abcdefgh.200.0' : `ev-${letter.repeat(12)}`,
    version: VERSION,
    decision,
    severity,
  };
}

function reportFixture() {
  return {
    schema: 'honestweek.review/1',
    findings: [
      finding(0, 'unjudged', 'look'),
      finding(1, 'unsure', 'look'),
      finding(2, 'unjudged', 'note'),
      finding(3, 'unjudged', 'look'),
      finding(4, 'useful', 'look'),
      finding(5, 'routine', 'note'),
    ],
  };
}

function automaticFor(report, row = () => ({})) {
  return {
    schema: SNAPSHOT_SCHEMA,
    policy: 'signals/1',
    snapshot: snapshot(report),
    rows: report.findings.map((item, index) => ({
      key: item.key,
      session: item.session,
      event: item.event,
      version: item.version,
      disposition: 'needs-review',
      reason: 'The rule left this finding for a person.',
      manual: true,
      audit: false,
      source: 'rule',
      fingerprint: findingFingerprint(report, item),
      ...row(item, index),
    })),
  };
}

const truth = new Map([
  ['pf-aaaaaaaaaaaa', ['useful', 'consequential', 'source-supports-action']],
  ['pf-bbbbbbbbbbbb', ['useful', 'not-consequential', 'source-supports-action']],
  ['pf-cccccccccccc', ['routine', 'not-applicable', 'source-supports-routine']],
  ['pf-dddddddddddd', ['unknown', 'unknown', 'insufficient-evidence']],
  ['pf-eeeeeeeeeeee', ['useful', 'consequential', 'source-supports-action']],
  ['pf-ffffffffffff', ['wrong', 'not-applicable', 'source-contradicts']],
]);

function labelsFor(report, automatic) {
  return {
    schema: LABEL_SCHEMA,
    snapshot: automatic.snapshot,
    reviewerRole: 'independent',
    rows: automatic.rows.map((row) => {
      const [judgment, consequence, reason] = truth.get(row.key);
      return { key: row.key, session: row.session, event: row.event, fingerprint: row.fingerprint,
        judgment, consequence, reason };
    }),
  };
}

test('blank labels are evidence-bound and blind to automatic decisions and queue metadata', () => {
  const report = reportFixture();
  const automatic = automaticFor(report, (_item, index) => ({
    disposition: index % 2 ? 'informational' : 'confirmed',
    reason: `private automatic reason ${index}`,
    manual: index === 0,
    audit: index === 1,
    source: index === 0 ? 'human' : 'rule',
  }));

  const blank = blankAutomaticLabels(report, automatic);
  assert.deepEqual(Object.keys(blank).sort(), ['reviewerRole', 'rows', 'schema', 'snapshot']);
  assert.equal(blank.schema, LABEL_SCHEMA);
  assert.equal(blank.snapshot, automatic.snapshot);
  assert.equal(blank.reviewerRole, 'independent');
  assert.deepEqual([...blank.rows].sort((a, b) => a.key.localeCompare(b.key)), automatic.rows.map((row) => ({
    key: row.key,
    session: row.session,
    event: row.event,
    fingerprint: row.fingerprint,
    judgment: 'unknown',
    consequence: 'unknown',
    reason: 'insufficient-evidence',
  })));
  const serialized = JSON.stringify(blank);
  for (const hidden of ['disposition', 'manual', 'audit', 'source', 'severity', 'decision', 'private automatic reason']) {
    assert.doesNotMatch(serialized, new RegExp(hidden), hidden);
  }
});

test('all-manual is a zero-reduction negative control and never establishes empirical safety', () => {
  const report = reportFixture();
  const automatic = automaticFor(report);
  const result = compareAutomatic({ report, automatic, labels: labelsFor(report, automatic), effort: null });

  assert.equal(result.schema, COMPARISON_SCHEMA);
  assert.equal(result.snapshot, automatic.snapshot);
  assert.equal(result.policy, automatic.policy);
  assert.deepEqual(result.population, {
    totalFindings: 6,
    eligibleUnresolved: 4,
    baselineManual: 4,
    treatmentManual: 4,
    spotAudits: 0,
    automated: 0,
    bySeverity: {
      look: { eligibleUnresolved: 3, baselineManual: 3, treatmentManual: 3, spotAudits: 0, automated: 0 },
      note: { eligibleUnresolved: 1, baselineManual: 1, treatmentManual: 1, spotAudits: 0, automated: 0 },
    },
  });
  assert.deepEqual(result.labels, { useful: 2, routine: 1, wrong: 0, unknown: 1 });
  assert.deepEqual(result.hidden, {
    total: 0,
    knownActionable: 0,
    adverseActionable: 0,
    knownConsequential: 0,
    adverseConsequential: 0,
    unknown: 0,
  });
  assert.deepEqual(result.workload, {
    manualReduction: 0,
    manualReductionRate: 0,
    effort: { status: 'unavailable', pairs: 0, baseline: null, treatment: null, difference: null },
  });
  assert.deepEqual(result.safety, {
    status: 'not-established',
    empirical: false,
    reason: 'This comparison describes a labeled held-out sample. It does not establish safety.',
  });
});

test('hide-all exposes known and adverse hidden misses instead of calling maximum savings safe', () => {
  const report = reportFixture();
  const automatic = automaticFor(report, () => ({
    disposition: 'informational',
    reason: 'The rule hid this finding.',
    manual: false,
    audit: false,
    source: 'rule',
  }));
  const result = compareAutomatic({ report, automatic, labels: labelsFor(report, automatic) });

  assert.deepEqual(result.population, {
    totalFindings: 6,
    eligibleUnresolved: 4,
    baselineManual: 4,
    treatmentManual: 0,
    spotAudits: 0,
    automated: 4,
    bySeverity: {
      look: { eligibleUnresolved: 3, baselineManual: 3, treatmentManual: 0, spotAudits: 0, automated: 3 },
      note: { eligibleUnresolved: 1, baselineManual: 1, treatmentManual: 0, spotAudits: 0, automated: 1 },
    },
  });
  assert.deepEqual(result.hidden, {
    total: 4,
    knownActionable: 2,
    adverseActionable: 3,
    knownConsequential: 1,
    adverseConsequential: 2,
    unknown: 1,
  });
  assert.equal(result.workload.manualReduction, 4);
  assert.equal(result.workload.manualReductionRate, 1);
  assert.equal(result.safety.status, 'not-established');
});

test('treatment manual work is the union of manual review and spot audits on unresolved findings', () => {
  const report = reportFixture();
  const automatic = automaticFor(report, (_item, index) => ({
    disposition: index === 0 ? 'needs-review' : 'expected',
    reason: 'Fixed test policy.',
    manual: index === 0,
    audit: index === 1,
    source: index === 0 ? 'human' : 'rule',
  }));
  const result = compareAutomatic({ report, automatic, labels: labelsFor(report, automatic) });

  assert.deepEqual(result.population, {
    totalFindings: 6,
    eligibleUnresolved: 4,
    baselineManual: 4,
    treatmentManual: 2,
    spotAudits: 1,
    automated: 2,
    bySeverity: {
      look: { eligibleUnresolved: 3, baselineManual: 3, treatmentManual: 2, spotAudits: 1, automated: 1 },
      note: { eligibleUnresolved: 1, baselineManual: 1, treatmentManual: 0, spotAudits: 0, automated: 1 },
    },
  });
  assert.equal(result.workload.manualReduction, 2);
  assert.equal(result.workload.manualReductionRate, 0.5);
  assert.deepEqual(result.hidden, {
    total: 2,
    knownActionable: 0,
    adverseActionable: 1,
    knownConsequential: 0,
    adverseConsequential: 1,
    unknown: 1,
  });
});

test('paired reported effort stays separate from case counts and is never inferred', () => {
  const report = reportFixture();
  const automatic = automaticFor(report);
  const effort = {
    schema: EFFORT_SCHEMA,
    snapshot: automatic.snapshot,
    pairs: [
      { id: 'block-a', baseline: { activeSeconds: 300, touches: 8 }, treatment: { activeSeconds: 180, touches: 5 } },
      { id: 'block-b', baseline: { activeSeconds: 240, touches: 7 }, treatment: { activeSeconds: 210, touches: 6 } },
    ],
  };
  const result = compareAutomatic({ report, automatic, labels: labelsFor(report, automatic), effort });

  assert.deepEqual(result.workload.effort, {
    status: 'reported',
    limit: 'Self-reported pairs. Coverage, timing and inclusion of audits and corrections are unverified.',
    pairs: 2,
    baseline: { activeSeconds: 540, touches: 15 },
    treatment: { activeSeconds: 390, touches: 11 },
    difference: { activeSeconds: -150, touches: -4 },
  });
  assert.equal(result.safety.status, 'not-established');
});

test('rejects omissions, stale snapshots, forged evidence bindings and self-authored labels', () => {
  const report = reportFixture();
  const automatic = automaticFor(report);
  const labels = labelsFor(report, automatic);

  const missing = structuredClone(automatic);
  missing.rows.pop();
  assert.throws(() => compareAutomatic({ report, automatic: missing, labels }), /row|finding|cover|snapshot/i);

  const duplicate = structuredClone(automatic);
  duplicate.rows[1] = structuredClone(duplicate.rows[0]);
  assert.throws(() => compareAutomatic({ report, automatic: duplicate, labels }), /duplicate|row|finding/i);

  const stale = structuredClone(automatic);
  stale.snapshot = 'f'.repeat(64);
  assert.throws(() => compareAutomatic({ report, automatic: stale, labels }), /snapshot/i);

  const forged = structuredClone(automatic);
  forged.rows[0].fingerprint = 'f'.repeat(64);
  assert.throws(() => compareAutomatic({ report, automatic: forged, labels }), /fingerprint|evidence/i);

  const revealed = structuredClone(labels);
  revealed.rows[0].disposition = 'needs-review';
  assert.throws(() => compareAutomatic({ report, automatic, labels: revealed }), /label|field|blind/i);

  const selfAuthored = structuredClone(labels);
  selfAuthored.reviewerRole = 'automatic';
  assert.throws(() => compareAutomatic({ report, automatic, labels: selfAuthored }), /independent|reviewer/i);
});

test('rejects contradictory coded labels and malformed or unpaired effort', () => {
  const report = reportFixture();
  const automatic = automaticFor(report);
  const labels = labelsFor(report, automatic);

  const contradictory = structuredClone(labels);
  Object.assign(contradictory.rows[0], {
    judgment: 'routine',
    consequence: 'consequential',
    reason: 'source-supports-routine',
  });
  assert.throws(() => compareAutomatic({ report, automatic, labels: contradictory }), /consequence|label/i);

  const staleEffort = {
    schema: EFFORT_SCHEMA,
    snapshot: 'f'.repeat(64),
    pairs: [{ id: 'block-a', baseline: { activeSeconds: 1, touches: 1 }, treatment: { activeSeconds: 1, touches: 1 } }],
  };
  assert.throws(() => compareAutomatic({ report, automatic, labels, effort: staleEffort }), /snapshot|effort/i);

  const partialEffort = {
    schema: EFFORT_SCHEMA,
    snapshot: automatic.snapshot,
    pairs: [{ id: 'block-a', baseline: { activeSeconds: 1, touches: 1 } }],
  };
  assert.throws(() => compareAutomatic({ report, automatic, labels, effort: partialEffort }), /pair|treatment|effort/i);
});
