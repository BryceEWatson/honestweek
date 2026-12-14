import test from 'node:test';
import assert from 'node:assert/strict';
import { Script } from 'node:vm';
import { renderDashboard } from '../lib/review/dashboard.mjs';

function report() {
  return {
    schema: 'honestweek.review/1',
    demo: false,
    createdAt: '2026-12-14T16:00:00.000Z',
    since: '2026-12-01T16:00:00.000Z',
    window: { from: '2026-12-01', to: '2026-12-07', timezone: 'Etc/UTC' },
    sessions: 8,
    toolCalls: 42,
    limited: false,
    statusCounts: { unchecked: 1, undetectable: 2 },
    projects: [{ label: 'Example service', sessions: ['ss-aaaaaaaaaaaa'] }],
    git: { linked: 3, eligibleCommits: 4, readable: 1, unreadable: 0 },
    verification: {
      counts: { unreadMessages: 0, messages: 12 },
      rows: [{
        kind: 'claim', claimKind: 'tests-pass', state: 'stale', change: 'changed', was: 'current',
        at: '2026-12-04T12:00:00.000Z', sessionId: 'ss-aaaaaaaaaaaa', stepId: 'ev-bbbbbbbbbbbb',
        backingStepId: 'ev-cccccccccccc', reason: 'The revision changed after the check.',
        receipt: { kind: 'log-record', sourceId: 'ss-aaaaaaaaaaaa', offset: 1, length: 2, digest: 'abcdefghijklmnop' },
      }],
    },
    findings: [{
      key: 'pf-aaaaaaaaaaaa', pattern: 'claim-after-check', version: 'abcdefghijklmnopqrstuvwx',
      severity: 'look', decision: 'unjudged', change: 'new', session: 'ss-aaaaaaaaaaaa',
      event: 'ev-bbbbbbbbbbbb', at: '2026-12-04T12:00:00.000Z', note: 'A check was followed by an edit.',
    }],
    followUp: [{
      kind: 'stale', state: 'open', session: 'ss-aaaaaaaaaaaa', event: 'ev-bbbbbbbbbbbb',
      at: '2026-12-04T12:00:00.000Z', note: 'A stale claim needs review <img src=x onerror=alert(1)>.',
      evidenceEvent: 'ev-cccccccccccc', laterEvent: 'ev-dddddddddddd', next: 'Run the check on the exact revision.',
      pattern: 'claim-after-check', key: 'pf-aaaaaaaaaaaa',
    }],
    rules: [{
      pattern: 'claim-after-check', headline: 'Claim after a stale check', followUp: 'seen-again',
      action: 'Run the check again after the final edit.',
      priority: { useful: 1, routine: 0, wrong: 0, unsure: 0, unjudged: 1 },
      comparison: { previousAffected: 2, previousSessions: 10, affected: 1, sessions: 8 },
    }],
    sample: [{ session: 'ss-eeeeeeeeeeee', event: 'ev-ffffffffffff' }],
    outstanding: [],
    misses: [],
  };
}

test('renders an offline private dashboard with cases, receipts, adjudication and sanitized sharing', () => {
  const html = renderDashboard(report(), '# worksheet\npf-aaaaaaaaaaaa unjudged abcdefghijklmnopqrstuvwx\n');
  assert.match(html, /^<!doctype html>/);
  assert.match(html, /Private work review/);
  assert.match(html, /No network access/);
  assert.match(html, /Missing proof is not failure/);
  assert.match(html, /All projects/);
  assert.match(html, /Example service/);
  assert.match(html, /Inspect timeline/);
  assert.match(html, /honestweek problems/);
  assert.match(html, /Download judgments worksheet/);
  assert.match(html, /data-judgment/);
  assert.match(html, /--judgments/);
  assert.match(html, /Download HTML/);
  assert.match(html, /Download Markdown/);
  assert.match(html, /Print \/ save PDF/);
  assert.match(html, /The private review is not a share report/);
  assert.doesNotMatch(html, /<img src=x/);
  assert.doesNotMatch(html, /https?:\/\//);
  assert.doesNotMatch(html, /<script[^>]+src=/);
  assert.doesNotMatch(html, /<link[^>]+href=/);
  const embedded = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  assert.ok(embedded, 'the interactive script is present');
  assert.doesNotThrow(() => new Script(embedded));
});

test('bounds long case and evidence lists behind incremental controls', () => {
  const input = report();
  input.followUp = Array.from({ length: 120 }, (_, index) => ({
    ...input.followUp[0], event: `ev-${String(index).padStart(12, 'a')}`, note: `Review case ${index + 1}`,
  }));
  input.verification.rows = Array.from({ length: 205 }, (_, index) => ({
    ...input.verification.rows[0], stepId: `ev-${String(index).padStart(12, 'b')}`,
  }));
  const html = renderDashboard(input, '# worksheet\n');
  assert.match(html, /id="more-cases">Show 50 more/);
  assert.match(html, /Showing 50 of 120/);
  assert.match(html, /id="more-evidence">Show 100 more/);
  assert.match(html, /Showing 100 of 205/);
  assert.match(html, /data-case-index="50" hidden/);
  assert.match(html, /data-row-index="100" hidden/);
});

test('escapes hostile report strings in static markup and embedded JSON', () => {
  const input = report();
  input.projects[0].label = '</script><script>globalThis.pwned = true</script>';
  const html = renderDashboard(input, '</script><script>globalThis.worksheetPwned = true</script>');
  assert.doesNotMatch(html, /<\/script><script>globalThis\./);
  assert.equal((html.match(/<script(?:\s|>)/g) ?? []).length, 2);
  assert.match(html, /\\u003c\/script\\u003e/);
});

test('refuses to render a value that is not a review report', () => {
  assert.throws(() => renderDashboard({}, ''), /redacted private review report/);
});

test('earlier concerns remain visible even if the current window has no cases', () => {
  const input = report();
  input.followUp = [];
  input.findings = [];
  input.outstanding = [{ key: 'pf-abcdefghijkl', pattern: 'old-check', decision: 'useful',
    session: 'old-session', event: 'old-event', at: '2025-03-04T10:00:00.000Z' }];
  const html = renderDashboard(input, '');
  const section = html.split('<details class="section carried">')[1].split('</details>')[0];
  assert.match(section, /1 earlier concern/);
  assert.match(section, /old-check.*useful.*old-session \/ old-event/s);
  assert.match(section, /absent from this window/);
});
