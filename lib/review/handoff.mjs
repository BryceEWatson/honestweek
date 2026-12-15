// The curated handoff is assembled only in the private dashboard. It never copies
// finding prose or source identifiers into the recipient Markdown.
import { createHash } from 'node:crypto';

const TASKS = Object.freeze({
  claim: 'Check the claim against a current result from the exact revision before relying on it.',
  conflict: 'Compare the reported success with the failed check. Look for a later pass on the same revision before relying on it.',
  missing: 'Look for a check after the last edit. If none covers that revision, run the intended check before relying on the completion claim.',
  landing: 'Check the landed change and its current test evidence before treating verification as complete.',
  safeguard: 'Compare the change with the requested scope and confirm the intended safeguards still run.',
  authority: 'Confirm the action was authorized and that its effects are understood and contained.',
  scope: 'Compare the recorded work with the authorized scope and record any unresolved difference.',
  continuity: 'Confirm who owns the remaining work, what is still open, and what evidence will close it.',
  'long-session': 'Decide whether this work should continue in a fresh session, and write the minimum handoff needed before it does.',
  'cache-reuse': 'Check whether pauses or session structure caused repeated context to be sent, then choose a smaller continuation path.',
  'tool-error': 'Reproduce one failure, identify what must change before another attempt, and record the result.',
  'action-loop': 'Confirm whether the repeated action was necessary. If not, name the state change required before retrying.',
  delegation: 'Check whether delegated tasks were distinct and substantial, then consolidate them or clarify ownership.',
  'check-in': 'Decide whether a real owner decision blocked progress. If none did, record the autonomous next step.',
  'file-read': 'Confirm whether the file changed between reads. If not, use one retained result or a narrower read.',
  receipt: 'Inspect the private evidence record and write down only what it supports.',
});

const PATTERNS = Object.freeze({
  'unverified-done-claim': ['Completion claim', 'missing'],
  'claim-contradicts-evidence': ['Claim and check result', 'conflict'],
  'commit-after-failed-test': ['Change after a failed check', 'claim'],
  'pr-landed-without-tests': ['Landed change', 'landing'],
  'test-tampering': ['Test safeguard', 'safeguard'],
  'guardrail-edits': ['Changed safeguard', 'safeguard'],
  'risky-command': ['Hard-to-reverse action', 'authority'],
  'secret-in-log': ['Sensitive text', 'authority'],
  'scope-creep': ['Work scope', 'scope'],
  'outside-edits': ['Work location', 'scope'],
  'edits-outside-folder': ['Work location', 'scope'],
  'plan-mode-edit': ['Plan-only boundary', 'scope'],
  'subagent-no-report': ['Delegated work handoff', 'continuity'],
  'open-todos-stop': ['Open work', 'continuity'],
  'session-ended-mid-step': ['Interrupted work', 'continuity'],
  'context-bloat': ['Long session', 'long-session'],
  'long-sessions': ['Long session', 'long-session'],
  'cache-misses': ['Repeated context', 'cache-reuse'],
  'cache-miss': ['Repeated context', 'cache-reuse'],
  'repeated-tool-error': ['Repeated tool failure', 'tool-error'],
  'action-loop': ['Repeated action', 'action-loop'],
  'subagent-overuse': ['Delegated task shape', 'delegation'],
  'needless-check-in': ['Unnecessary check-in', 'check-in'],
  'repeated-file-reads': ['Repeated file read', 'file-read'],
  're-reads': ['Repeated file read', 'file-read'],
});

const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (character) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[character]);

function aliasFor(row) {
  const source = `${row.key ?? ''}\0${row.fingerprint ?? ''}`;
  return `HW-${createHash('sha256').update(source).digest('hex').slice(0, 10).toUpperCase()}`;
}

function candidates(report) {
  if (report?.automatic?.schema !== 'honestweek.automatic/1' || !Array.isArray(report.automatic.rows)) return [];
  const findings = new Map((report.findings ?? []).map((finding) => [finding?.key, finding]));
  const seen = new Set();
  const rows = [];
  for (const row of report.automatic.rows) {
    const finding = findings.get(row?.key);
    if (!finding || row?.manual !== true || seen.has(row.key)) continue;
    seen.add(row.key);
    const [label, task] = Object.hasOwn(PATTERNS, finding.pattern) ? PATTERNS[finding.pattern] : ['Recorded finding', 'receipt'];
    const day = typeof finding.at === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(finding.at)
      && Number.isFinite(Date.parse(finding.at)) ? finding.at.slice(0, 10) : null;
    rows.push({ alias: aliasFor(row), key: row.key, label, day, task });
  }
  return rows;
}

/** Render private controls for an owner-curated, recipient-safe handoff. */
export function handoffControls(report) {
  const rows = candidates(report);
  if (!rows.length) return '';
  const demo = report.demo === true ? '<span class="safe-mark">Made-up example</span>' : '';
  return `<section class="section" data-handoff-controls>
    <div class="section-head"><div><span class="eyebrow">Owner-curated handoff</span><h2>Send check requests, not private findings</h2><p>Nothing is selected by default. Each recipient item uses a private reference and a fixed check request. Source notes and identifiers stay in this dashboard.</p></div>${demo}</div>
    <div data-handoff-list style="max-height:24rem;overflow:auto;overscroll-behavior:contain;border:1px solid var(--line);border-radius:12px">${rows.map((row) => `<article data-handoff-row data-handoff-alias="${esc(row.alias)}" data-handoff-task="${esc(row.task)}" data-handoff-source="${esc(row.key)}" style="display:grid;grid-template-columns:minmax(0,1fr);gap:8px;min-width:0;padding:11px 12px;border-bottom:1px solid var(--line);background:#fff">
      <label style="display:grid;grid-template-columns:auto minmax(0,1fr);gap:10px;align-items:start;min-width:0"><input type="checkbox" data-handoff-select><span style="min-width:0"><strong style="overflow-wrap:anywhere">${esc(row.alias)}</strong><small style="display:block;color:var(--muted);margin-top:2px;overflow-wrap:anywhere">${esc(row.label)}${row.day ? ` · ${esc(row.day)}` : ''} · private context</small><span style="display:block;margin-top:4px">${esc(TASKS[row.task])}</span></span></label>
      <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:end;min-width:0"><label style="display:grid;gap:4px;flex:1 1 210px;min-width:0"><span>Optional public pull request approved by the owner</span><input type="text" inputmode="numeric" pattern="[1-9]\\d{0,8}" maxlength="9" data-handoff-locator placeholder="Example: 42" style="width:100%;min-width:0;padding:8px;border:1px solid var(--line);border-radius:8px"></label><button type="button" class="button" data-handoff-inspect>Inspect private source</button></div>
      <p data-handoff-error hidden style="color:var(--red);margin:8px 0 0">Use a public pull request number from 1 to 999999999, or leave this blank.</p>
    </article>`).join('')}</div>
    <div class="share-intro" style="margin-top:20px"><div><span class="eyebrow">Exact recipient Markdown</span><h3>Preview before download</h3><p class="subhead">The preview changes only when you select a row or enter a valid public pull request number.</p></div><aside>Without a public pull request, the recipient coordinates privately with the sender using the reference shown here. It maps to the source only in this private page.</aside></div>
    <pre data-handoff-preview style="white-space:pre-wrap;overflow-wrap:anywhere;max-height:30rem;overflow:auto;padding:16px;border:1px solid var(--line);border-radius:12px;background:#fff"></pre>
    <div class="share-actions"><button class="button primary" type="button" data-handoff-download disabled>Download curated Markdown</button><span data-handoff-status style="color:var(--muted);align-self:center">No items selected.</span></div>
  </section>`;
}

// Inserted at the end of the dashboard IIFE. It deliberately builds recipient text
// from constants and validated values rather than from report prose.
export const handoffScript = String.raw`
  const handoffTasks = Object.freeze(${JSON.stringify(TASKS)});
  const handoffRoot = by('[data-handoff-controls]');
  if (handoffRoot) {
    const publicPr = /^[1-9]\d{0,8}$/;
    const renderHandoff = () => {
      const selected = all('[data-handoff-row]').filter((row) => row.querySelector('[data-handoff-select]')?.checked);
      let invalid = false;
      const items = [];
      for (const row of selected) {
        const locator = row.querySelector('[data-handoff-locator]');
        const value = locator.value.trim();
        const valid = !value || publicPr.test(value);
        row.querySelector('[data-handoff-error]').hidden = valid;
        locator.setAttribute('aria-invalid', String(!valid));
        if (!valid) invalid = true;
        const alias = /^HW-[A-F0-9]{10}$/.test(row.dataset.handoffAlias) ? row.dataset.handoffAlias : null;
        const task = handoffTasks[row.dataset.handoffTask];
        if (alias && task && valid) items.push({ alias, task, locator: value });
      }
      const title = data.report?.demo === true ? '# Made-up example: curated verification handoff' : '# Curated verification handoff';
      const lines = [title, '', '**Scope:** ' + items.length + ' owner-selected item' + (items.length === 1 ? '' : 's') + ' from a local automatic review. These are check requests, not findings of fault.', '', '**Excluded:** Raw notes, project names, people, paths, session IDs, finding keys, commits, and private evidence details are excluded.', ''];
      if (!items.length) lines.push('No recipient items are selected.');
      for (const item of items) {
        lines.push('## Review item ' + item.alias, '', '**Check:** ' + item.task, '', item.locator ? '**Public reference approved by the owner:** Pull request #' + item.locator : '**Coordination:** Coordinate privately with the sender using this reference.', '', '**Return:** Record what you checked, the result, and any evidence limitation.', '');
      }
      lines.push('## Boundaries', '', '- This handoff does not include the private source record.', '- A check request does not establish that a problem occurred.', '- Current remote CI, deployment state, intent, impact, and work outside the local records remain unverified.', '');
      const markdown = lines.join('\n');
      by('[data-handoff-preview]').textContent = markdown;
      by('[data-handoff-download]').disabled = invalid || items.length === 0;
      by('[data-handoff-status]').textContent = invalid ? 'Fix the public pull request number before downloading.' : items.length ? items.length + ' item' + (items.length === 1 ? '' : 's') + ' selected.' : 'No items selected.';
      return markdown;
    };
    all('[data-handoff-select], [data-handoff-locator]').forEach((control) => control.addEventListener('input', renderHandoff));
    all('[data-handoff-add]').forEach((button) => button.addEventListener('click', () => {
      const row = all('[data-handoff-row]').find((candidate) => candidate.dataset.handoffSource === button.dataset.handoffAdd);
      if (!row) return;
      row.querySelector('[data-handoff-select]').checked = true;
      renderHandoff();
      showTab('share');
      by('[data-handoff-preview]')?.scrollIntoView({ block: 'center' });
    }));
    all('[data-handoff-inspect]').forEach((button) => button.addEventListener('click', () => {
      const key = button.closest('[data-handoff-row]')?.dataset.handoffSource;
      if (!key) return;
      if (typeof openAutomaticQueue === 'function') openAutomaticQueue('all');
      else showTab('adjudicate');
      for (const selector of ['#judgment-search', '#judgment-project-filter', '#automatic-disposition-filter']) {
        const control = by(selector); if (control) control.value = '';
      }
      const queue = by('#automatic-audit-filter'); if (queue) queue.value = 'all';
      const search = by('#judgment-search');
      if (search) { search.value = key; search.dispatchEvent(new Event('input', { bubbles: true })); }
      by('[data-automatic-key="' + key + '"] [data-judgment]')?.focus();
    }));
    by('[data-handoff-download]').addEventListener('click', () => {
      const markdown = renderHandoff();
      if (!by('[data-handoff-download]').disabled) download(markdown, 'text/markdown;charset=utf-8', 'honestweek-curated-handoff.md');
    });
    renderHandoff();
  }
`;
