import test from 'node:test';
import assert from 'node:assert/strict';
import { handoffControls, handoffScript } from '../lib/review/handoff.mjs';

function report() {
  return {
    schema: 'honestweek.review/1',
    demo: true,
    findings: [
      { key: 'pf-private-one', pattern: 'claim-contradicts-evidence', note: 'PRIVATE raw claim', session: 'ss-private' },
      { key: 'pf-private-two', pattern: 'risky-command', note: 'PRIVATE raw command', session: 'ss-private' },
      { key: 'pf-private-three', pattern: 'cache-misses', note: 'PRIVATE raw cost', session: 'ss-private' },
    ],
    automatic: {
      schema: 'honestweek.automatic/1',
      rows: [
        { key: 'pf-private-one', manual: true, disposition: 'needs-review', fingerprint: 'a'.repeat(64) },
        { key: 'pf-private-two', manual: true, disposition: 'confirmed', fingerprint: 'b'.repeat(64) },
        { key: 'pf-private-three', manual: false, disposition: 'informational', fingerprint: 'c'.repeat(64) },
      ],
    },
  };
}

test('handoff controls exist only for automatic review and start with no recipient items selected', () => {
  assert.equal(handoffControls({ findings: [] }), '');
  const html = handoffControls(report());
  assert.match(html, /data-handoff-controls/);
  assert.match(html, /Made-up example/);
  assert.match(html, /Compare the reported success with the failed check/);
  assert.equal((html.match(/data-handoff-select/g) ?? []).length, 2);
  assert.doesNotMatch(html, /data-handoff-select[^>]+checked/);
  assert.doesNotMatch(html, /PRIVATE raw|ss-private/);
  assert.match(html, /Claim and check result · private context/);
  assert.match(html, /Hard-to-reverse action · private context/);
  assert.match(html, /max-height:24rem;overflow:auto/);
  assert.match(html, /min-width:0/);
  assert.match(html, /type="text"[^>]+inputmode="numeric"[^>]+pattern="\[1-9\]\\d\{0,8\}"/);
  assert.match(html, /data-handoff-picked-count[^>]*aria-live="polite"[^>]*>0 items selected\./);
  assert.equal((html.match(/>Preview selected handoff<\/button>/g) ?? []).length, 1);
  assert.match(html, /data-handoff-preview-selected[^>]+disabled[^>]*>Preview selected handoff<\/button>/);
  assert.match(html, /data-handoff-preview[^>]+tabindex="-1"/);
  assert.match(html, /disabled[^>]*>Download curated Markdown/);
});

test('ranked suggestions are deduplicated, explained, and stay separate from the complete candidate list', () => {
  const input = report();
  input.automatic.rows[0].reason = 'related-concern';
  input.automatic.rows[1].audit = true;
  const html = handoffControls(input, [
    'pf-private-two', 'pf-private-two', 'not-a-candidate', 'pf-private-one', 'pf-private-three',
  ]);
  const suggestions = [...html.matchAll(/data-handoff-suggestion="([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(suggestions, ['pf-private-two', 'pf-private-one']);
  assert.match(html, /Suggested checks/);
  assert.match(html, /no more than one item from any linked group, and each uses a different primary pattern/);
  assert.equal((html.match(/data-handoff-toggle="[^"]+" aria-pressed="false">Add to handoff/g) ?? []).length, 2);
  assert.match(html, /Why suggested: Spot-check this rule before relying on automatic routing\./);
  assert.match(html, /Why suggested: It is linked to another concern that needs a person to reconcile the evidence\./);
  assert.match(html, /All handoff candidates/);
  assert.equal((html.match(/data-handoff-row /g) ?? []).length, 2, 'every manual candidate appears once in the canonical list');
  assert.equal((html.match(/data-handoff-select/g) ?? []).length, 2);
  assert.doesNotMatch(html, /data-handoff-select[^>]+checked/);
});

test('suggestion input is capped at five valid unique keys without hiding later candidates', () => {
  const input = report();
  input.findings = Array.from({ length: 7 }, (_, index) => ({
    key: `pf-private-${index}`, pattern: 'risky-command', at: `2026-12-0${index + 1}T12:00:00.000Z`,
  }));
  input.automatic.rows = input.findings.map((finding, index) => ({
    key: finding.key, manual: true, disposition: 'needs-review', fingerprint: String(index).repeat(64),
  }));
  const keys = input.findings.map((finding) => finding.key);
  const html = handoffControls(input, [...keys, keys[0]]);
  assert.equal((html.match(/data-handoff-suggestion=/g) ?? []).length, 5);
  assert.equal((html.match(/data-handoff-row /g) ?? []).length, 7);
});

test('aliases are stable, distinct and do not expose finding keys', () => {
  const first = handoffControls(report());
  const second = handoffControls(structuredClone(report()));
  const aliases = [...first.matchAll(/data-handoff-alias="([A-Z0-9-]+)"/g)].map((match) => match[1]);
  assert.deepEqual(aliases, [...second.matchAll(/data-handoff-alias="([A-Z0-9-]+)"/g)].map((match) => match[1]));
  assert.equal(new Set(aliases).size, 2);
  assert.ok(aliases.every((alias) => /^HW-[A-F0-9]{10}$/.test(alias)));
  assert.doesNotMatch(aliases.join(' '), /private|pf-/i);
});

test('recipient script builds only allowlisted check tasks and validates public PR locators', () => {
  for (const required of [
    "const publicPr = /^[1-9]\\d{0,8}$/",
    'These are check requests, not findings of fault.',
    'Raw notes, project names, people, paths, session IDs, finding keys, commits, and private evidence details are excluded.',
    "Coordinate privately with the sender using this reference.",
    "download(markdown, 'text/markdown;charset=utf-8', 'honestweek-curated-handoff.md')",
    "all('[data-handoff-add]')",
    "button.dataset.handoffAdd",
    "all('[data-handoff-toggle]')",
    "button.dataset.handoffToggle",
    "select.checked = !select.checked",
    "button.textContent = included ? 'Remove from handoff' : 'Add to handoff'",
    "button.setAttribute('aria-pressed', String(included))",
    "row.querySelector('[data-handoff-select]').checked = true",
    "showTab('share')",
    "typeof inspectJudgmentEvidence === 'function'",
    "inspectJudgmentEvidence(key, button)",
    "by('[data-handoff-picked-count]').textContent = selected.length + ' item'",
    "by('[data-handoff-preview-selected]').disabled = selected.length === 0",
    "preview.focus({ preventScroll: true })",
    "preview.scrollIntoView({ block: 'start' })",
    "row.scrollIntoView({ block: 'center' })",
  ]) assert.ok(handoffScript.includes(required), required);
  assert.ok(handoffScript.indexOf("preview.focus({ preventScroll: true })")
    < handoffScript.indexOf("preview.scrollIntoView({ block: 'start' })"));
  assert.ok(handoffScript.indexOf("by('[data-handoff-download]').disabled = invalid || items.length === 0")
    < handoffScript.indexOf("by('[data-handoff-preview-selected]').disabled = selected.length === 0"));
  const toggleStart = handoffScript.indexOf("all('[data-handoff-toggle]').forEach((button) => button.addEventListener('click'");
  const addStart = handoffScript.indexOf("all('[data-handoff-add]').forEach((button) => button.addEventListener('click'");
  assert.ok(toggleStart < addStart);
  assert.doesNotMatch(handoffScript.slice(toggleStart, addStart), /showTab|scrollIntoView|\.focus/);
  assert.ok(handoffScript.indexOf("row.querySelector('[data-handoff-select]').checked = true", addStart)
    < handoffScript.indexOf("row.scrollIntoView({ block: 'center' })", addStart));
  assert.doesNotMatch(handoffScript, /openAutomaticQueue|showTab\('adjudicate'\)/);
  assert.doesNotMatch(handoffScript, /finding\.note|finding\.session|sourceKey/);
  assert.equal(handoffScript.split('Reproduce one failure, identify what must change before another attempt').length - 1, 1,
    'fixed task text has one source in the browser script');
});

test('unknown patterns receive a neutral source-check task without echoing the pattern', () => {
  const input = report();
  input.findings[0].pattern = '<script>private-pattern</script>';
  const html = handoffControls(input);
  assert.doesNotMatch(html, /private-pattern|script/);
  assert.match(html, /Recorded finding · private context/);
  assert.match(handoffScript, /Inspect the private evidence record and write down only what it supports/);
});

test('made-up review patterns get specific safe private labels and recipient check tasks', () => {
  const patterns = [
    ['context-bloat', 'Long session', 'fresh session'],
    ['cache-miss', 'Repeated context', 'pauses or session structure'],
    ['repeated-tool-error', 'Repeated tool failure', 'Reproduce one failure'],
    ['action-loop', 'Repeated action', 'state change required'],
    ['edits-outside-folder', 'Work location', 'authorized scope'],
    ['subagent-overuse', 'Delegated task shape', 'delegated tasks were distinct'],
    ['needless-check-in', 'Unnecessary check-in', 'real owner decision'],
    ['repeated-file-reads', 'Repeated file read', 'file changed between reads'],
  ];
  const input = report();
  input.findings = patterns.map(([pattern], index) => ({
    key: `pf-private-${index}`, pattern, note: `PRIVATE note ${index}`, session: `ss-${index}`,
    at: `2026-12-${String(index + 1).padStart(2, '0')}T12:00:00.000Z`,
  }));
  input.automatic.rows = input.findings.map((finding, index) => ({
    key: finding.key, manual: true, disposition: 'needs-review', fingerprint: String(index).repeat(64),
  }));
  const html = handoffControls(input);
  for (const [, label, taskFragment] of patterns) {
    assert.match(html, new RegExp(label));
    assert.ok(handoffScript.includes(taskFragment), taskFragment);
  }
  assert.doesNotMatch(html, /PRIVATE note|ss-/);
});
