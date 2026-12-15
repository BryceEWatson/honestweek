// A private, local view over an already-redacted review report. This renderer does not
// read logs, run checks or publish. Share views come only from shareReports, whose output
// deliberately omits the private review page.
import { reviewNavigation, navigationScript, navigationStyle } from './review-navigation.mjs';
import { handoffControls, handoffScript } from './handoff.mjs';
import { resumeControls, resumeScript } from './resume.mjs';
import { recipientAccounting, shareReports } from './share.mjs';
import { reviewDisposition } from './disposition.mjs';
import { deriveAttention } from './attention.mjs';
import { judgmentEvidencePaths } from './evidence-path.mjs';

const KIND_LABELS = Object.freeze({
  'review-claim': 'Check the claim or delivery step',
  'landing-gap': 'Landing without linked tests',
  'failed-claim': 'Claim after a failed check',
  unchecked: 'Unchecked claim',
  stale: 'Stale evidence',
  'premature-stop': 'Interrupted work',
  'failed-recovery': 'Failed check and retries',
  scope: 'Possible scope drift',
});

const STATE_LABELS = Object.freeze({ open: 'Open', recovered: 'Recovered', uncertain: 'Uncertain' });

const AUTOMATIC_LABELS = Object.freeze({
  'needs-review': 'Needs review', confirmed: 'Confirmed signal', expected: 'Expected',
  wrong: 'Rule looks wrong', informational: 'Informational',
});

const AUTOMATIC_NEXT = Object.freeze({
  inspect: 'Inspect the receipt and settle the human judgment.',
  abstain: 'The optional reviewer abstained. Inspect the record yourself.',
  'needs-review': 'Inspect the receipt before relying on this work.',
  confirmed: 'Check consequence and decide whether this was useful or routine.',
  expected: 'Confirm the context before recording this as routine.',
  wrong: 'Check the receipt, then record wrong if the rule misread it.',
  informational: 'No action is suggested unless this row was selected for audit.',
});

const AUTOMATIC_REASONS = Object.freeze({
  'incomplete-window': 'The review window is incomplete, so this finding needs a person.',
  'invalid-finding': 'The finding is missing a field needed for safe automatic routing.',
  'ambiguous-project-session': 'The session does not map to exactly one configured project.',
  'missing-replay-evidence': 'A unique, receipt-bearing replay record was not available.',
  'pattern-rule-mismatch': 'The finding could not be matched to one current rule version.',
  'related-concern': 'The same event is linked to another concern that needs context.',
  'reported-miss': 'A reviewer previously reported a miss on this evidence.',
  'changed-finding': 'The rule reading changed since the earlier review.',
  'deterministic-performance-signal': 'A narrow resource signal has matching local evidence.',
  'non-automatic-signal': 'This signal is outside the narrow set that can be routed without a person.',
  'prior-correction': 'A prior correction keeps this rule family in manual review.',
  'reviewer-escalation': 'The optional offline reviewer asked for inspection.',
  'reviewer-abstained': 'The optional offline reviewer could not settle this evidence.',
  'human-useful': 'A person recorded this finding as real and worth attention.',
  'human-routine': 'A person recorded this finding as real but routine.',
  'human-wrong': 'A person recorded that the rule misread this evidence.',
  'human-unsure': 'A person recorded that the available evidence could not settle this finding.',
  'later-pass-check-only': 'A later matching run passed for this recorded check only.',
  'latest-matching-failed': 'The latest matching run also recorded a failure.',
  'check-needs-review': 'The check chain does not meet the narrow recovery or confirmed-failure rules.',
});

function automaticReason(value) {
  return AUTOMATIC_REASONS[value] ?? String(value ?? 'No routing reason was recorded.');
}

function jsonForHtml(value) {
  return JSON.stringify(value)
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029');
}

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]));
}

function count(rows, field, value) {
  return rows.filter((row) => row?.[field] === value).length;
}

function safeDate(value) {
  if (!value || !Number.isFinite(Date.parse(value))) return 'Date unavailable';
  return new Date(value).toISOString().replace('T', ' ').replace('.000Z', 'Z');
}

function replayCommand(report, item) {
  const window = report.window ?? {};
  const range = report.demo
    ? '--demo'
    : `--from ${window.from ?? 'FROM'} --to ${window.to ?? 'TO'} --timezone ${window.timezone ?? 'TIMEZONE'}`;
  if (item.key) return `honestweek problems --finding ${item.key} ${range}`;
  return `honestweek replay ${item.session ?? 'SESSION'} ${report.demo ? '--demo' : `--from ${window.from ?? 'FROM'} --to ${window.to ?? 'TO'}`}`;
}

function projectFor(report, session) {
  return (report.projects ?? []).find((project) => (project.sessions ?? []).includes(session))?.label ?? null;
}

function normalizeFollowUp(report) {
  if (Array.isArray(report.followUp)) {
    return report.followUp.map(reviewDisposition).map((item, index) => {
      const finding = (report.findings ?? []).find((row) => item.key ? row.key === item.key :
        row.session === item.session && row.event === item.event &&
        (item.kind === 'scope' ? ['scope-creep', 'edits-outside-folder', 'instruction-violation'].includes(row.pattern) :
          item.kind === 'premature-stop' && row.pattern === item.kind));
      return ({
      id: `case-${index + 1}`,
      kind: KIND_LABELS[item.kind] ? item.kind : 'unchecked',
      state: STATE_LABELS[item.state] ? item.state : 'uncertain',
      session: item.session ?? null,
      event: item.event ?? null,
      at: item.at ?? null,
      note: item.note ?? 'No note was recorded.',
      evidenceEvent: item.evidenceEvent ?? null,
      laterEvent: item.laterEvent ?? null,
      next: item.next ?? 'Inspect the receipt and decide what the record supports.',
      key: item.key ?? finding?.key ?? null,
      version: item.version ?? finding?.version ?? null,
      decision: item.decision ?? finding?.decision ?? null,
      pattern: item.pattern ?? finding?.pattern ?? null,
      project: projectFor(report, item.session),
      });
    });
  }
  return (report.findings ?? []).filter((item) => item.severity === 'look').map((item, index) => ({
    id: `finding-${index + 1}`,
    kind: 'unchecked',
    state: item.decision === 'useful' ? 'open' : 'uncertain',
    session: item.session ?? null,
    event: item.event ?? null,
    at: item.at ?? null,
    note: item.note ?? 'A priority finding needs review.',
    evidenceEvent: null,
    laterEvent: null,
    next: 'Inspect the receipt and record a judgment.',
    key: item.key ?? null,
    version: item.version ?? null,
    decision: item.decision ?? null,
    pattern: item.pattern ?? null,
    project: projectFor(report, item.session),
  }));
}

function overviewCards(report, cases) {
  const rows = report.verification?.rows ?? [];
  const current = count(rows, 'state', 'current');
  const attention = rows.filter((row) => ['failed', 'stale', 'unread', 'unlinked'].includes(row.state)).length;
  return [
    ['Sessions checked', report.sessions ?? 0, `${report.toolCalls ?? 0} tool calls`],
    ['Open cases', count(cases, 'state', 'open'), `${count(cases, 'state', 'uncertain')} uncertain`],
    ['Current evidence', current, `${attention} need context`],
    ['PRs linked to sessions', report.git?.linked ?? 0, `${report.git?.eligibleCommits ?? 0} eligible commits`],
  ].map(([label, value, detail]) => `<article class="metric"><p>${esc(label)}</p><strong>${esc(value)}</strong><span>${esc(detail)}</span></article>`).join('');
}

function earlierConcerns(report) {
  if (!report.outstanding?.length) return '';
  const titles = new Map((report.rules ?? []).map((rule) => [rule.pattern, rule.headline]));
  return `<details class="section carried"><summary><strong>${report.outstanding.length} earlier concern${report.outstanding.length === 1 ? '' : 's'} still unverified</strong></summary>
    <p>These findings were absent from this window. That does not establish a fix. Review their original records separately. They are excluded from the current case counts and exports.</p>
    <div class="table-wrap"><table><thead><tr><th>Finding</th><th>Earlier judgment</th><th>Original record</th></tr></thead><tbody>${report.outstanding.map((x) => `<tr><td>${esc(titles.get(x.pattern) ?? x.pattern)}<small>${esc(x.key)}</small></td><td>${esc(x.decision)}</td><td>${esc(safeDate(x.at))}<small>${esc(x.session)} / ${esc(x.event)}</small></td></tr>`).join('')}</tbody></table></div>
  </details>`;
}

function firstLook(cases) {
  const picks = [];
  for (const [index, c] of cases.entries()) {
    if (c.state === 'recovered' || picks.some((p) => p.c.kind === c.kind)) continue;
    picks.push({ index, c });
    if (picks.length === 3) break;
  }
  if (!picks.length) return '';
  return `<section class="first-look"><h2>Where to start</h2><p>One example per signal. Open a record to check the timeline.</p>${picks.map(({index,c}) => `<button type="button" class="inspect" data-inspect-kind="case" data-inspect-index="${index}"><small>${esc(c.project)} · ${esc(KIND_LABELS[c.kind])} · ${esc(STATE_LABELS[c.state])}</small><span>${esc(c.note)}</span></button>`).join('')}</section>`;
}

function comparisonRows(report) {
  const rules = (report.rules ?? []).filter((rule) => rule.comparison);
  if (!rules.length) return '<div class="empty"><strong>No normalized comparison is available.</strong><p>Separate windows are compared only when the rule version, scope and complete-window requirements match.</p></div>';
  return `<div class="table-wrap"><table><thead><tr><th>Rule</th><th>Earlier</th><th>Current</th><th>Change</th></tr></thead><tbody>${rules.map((rule) => {
    const c = rule.comparison;
    const before = c.previousSessions ? c.previousAffected / c.previousSessions : null;
    const after = c.sessions ? c.affected / c.sessions : null;
    const delta = before == null || after == null ? 'Not comparable' : `${((after - before) * 100).toFixed(1)} points`;
    return `<tr><td>${esc(rule.headline ?? rule.pattern)}</td><td>${esc(c.previousAffected)} / ${esc(c.previousSessions)} <small>${before == null ? '' : `(${(before * 100).toFixed(1)}%)`}</small></td><td>${esc(c.affected)} / ${esc(c.sessions)} <small>${after == null ? '' : `(${(after * 100).toFixed(1)}%)`}</small></td><td>${esc(delta)}</td></tr>`;
  }).join('')}</tbody></table></div>`;
}

function evidenceRows(report) {
  const rows = report.verification?.rows ?? [];
  if (!rows.length) return '<div class="empty"><strong>No verification receipts were emitted.</strong><p>That is absence of evidence, not a clean result.</p></div>';
  return `<div class="evidence-list">${rows.map((row, index) => `<button class="evidence-row inspect" type="button" data-evidence-row data-row-index="${index}" ${index >= 100 ? 'hidden' : ''} data-inspect-kind="evidence" data-inspect-index="${index}">
    <span class="state state-${esc(row.state)}">${esc(row.state)}</span>
    <span><strong>${esc(row.kind)}${row.claimKind ? ` · ${esc(row.claimKind)}` : ''}</strong><small>${esc(safeDate(row.at))} · ${esc(row.change ?? 'baseline')}</small></span>
    <span class="receipt">${esc(row.sessionId ?? 'git')} / ${esc(row.stepId ?? row.receipt?.sha ?? 'receipt unavailable')}</span>
    <span aria-hidden="true">›</span>
  </button>`).join('')}</div>${rows.length > 100 ? `<div class="pager"><button class="button" type="button" id="more-evidence">Show 100 more</button><span id="evidence-count">Showing 100 of ${esc(rows.length)}</span></div>` : ''}`;
}

function caseCards(report, cases, attention = null) {
  if (!cases.length) return '<div class="empty"><strong>No actionable cases were emitted.</strong><p>The review may still contain limitations and quiet sessions worth sampling.</p></div>';
  return cases.map((item, index) => `<article class="case-card" data-case data-case-index="${index}" ${index >= 50 ? 'hidden' : ''} data-kind="${esc(item.kind)}" data-state="${esc(item.state)}" data-project="${esc(attention ? item.projectId : item.project ?? '')}"${attention ? ` data-attention-class="${esc(item.attentionClass ?? '')}"` : ''} data-search="${esc([item.note, item.next, item.kind, item.state, item.pattern, item.project, ...(attention ? [item.key, item.session, item.event, item.evidenceEvent, item.laterEvent] : [])].join(' ').toLowerCase())}">
    <div class="case-top"><span class="eyebrow">${esc(KIND_LABELS[item.kind])}</span><span class="state state-${esc(item.state)}">${esc(STATE_LABELS[item.state])}</span></div>
    <h3>${esc(item.note)}</h3>
    <p class="case-next"><span>Next</span>${esc(item.next)}</p>
    <div class="case-meta"><span>${esc(safeDate(item.at))}</span><span>${esc(item.project ?? 'Project unavailable')} · ${esc(item.pattern ?? 'receipt-backed case')}</span></div>
    <button class="button inspect" type="button" data-inspect-kind="case" data-inspect-index="${index}">Inspect timeline</button>
  </article>`).join('') + (cases.length > 50 ? `<div class="pager case-pager"><button class="button" type="button" id="more-cases">Show 50 more</button><span id="case-count">Showing 50 of ${esc(cases.length)}</span></div>` : '');
}

function priorityRows(report) {
  const rules = (report.rules ?? []).filter((rule) => rule.priority && (rule.priority.useful || rule.priority.unsure || rule.priority.unjudged));
  if (!rules.length) return '<div class="empty"><strong>No priority rule needs a decision.</strong><p>Review quiet-session samples before treating this as evidence that nothing was missed.</p></div>';
  return `<div class="priority-list">${rules.map((rule) => {
    const p = rule.priority;
    const projects = [...new Set((report.findings ?? []).filter((finding) => finding.pattern === rule.pattern)
      .map((finding) => projectFor(report, finding.session)).filter(Boolean))];
    return `<article data-priority data-projects="${esc(projects.map(encodeURIComponent).join(' '))}"><div><span class="eyebrow">${esc(rule.followUp ?? 'untested')}</span><h3>${esc(rule.headline ?? rule.pattern)}</h3>${projects.length ? `<div class="project-tags">${projects.map((project) => `<span>${esc(project)}</span>`).join('')}</div>` : ''}<p>${esc(rule.action ?? 'Inspect the linked cases and judge whether the observation is useful.')}</p></div><div class="priority-counts"><strong>${esc(p.useful ?? 0)}</strong><span>useful</span><strong>${esc(p.unsure ?? 0)}</strong><span>unsure</span><strong>${esc(p.unjudged ?? 0)}</strong><span>unjudged</span></div></article>`;
  }).join('')}</div>`;
}

function judgmentSelect(finding, decisions) {
  return `<select data-judgment data-key="${esc(finding.key)}" data-version="${esc(finding.version)}" aria-label="Judgment for ${esc(finding.key)}">${decisions.map((decision) => `<option value="${decision}"${finding.decision === decision ? ' selected' : ''}>${decision}</option>`).join('')}</select>`;
}

function automaticTrace(row) {
  if (!row) return '';
  const next = AUTOMATIC_NEXT[row.advice] ?? AUTOMATIC_NEXT[row.disposition] ?? AUTOMATIC_NEXT['needs-review'];
  return `<span class="automatic-trace"><span class="automatic-badge automatic-${esc(row.disposition)}">${esc(AUTOMATIC_LABELS[row.disposition] ?? row.disposition)}</span><span class="automatic-source">${esc(row.source === 'human' ? 'Human correction' : 'Rule signal')}${row.audit ? ' · audit sample' : ''}</span><small><b>Signal:</b> ${esc(automaticReason(row.reason))}</small><small><b>Next:</b> ${esc(next)}</small></span>`;
}

function judgmentMember(finding, decisions, automaticByKey = null) {
  const automatic = automaticByKey?.get(finding.key) ?? null;
  const automaticAttrs = automatic ? ` data-automatic-key="${esc(finding.key)}" data-automatic-disposition="${esc(automatic.disposition)}" data-automatic-manual="${esc(automatic.manual)}" data-automatic-audit="${esc(automatic.audit)}" data-automatic-source="${esc(automatic.source)}"` : '';
  const search = automatic
    ? [finding.note, finding.pattern, finding.key, finding.projectLabel, automatic.reason, automatic.disposition].filter(Boolean).join(' ')
    : [finding.note, finding.pattern, finding.key, finding.projectLabel].join(' ');
  const attrs = `class="judgment-row" data-member-key="${esc(finding.key)}"${automaticAttrs} data-day="${esc(safeDate(finding.at))}" data-project-name="${esc(finding.projectLabel)}" data-project-id="${esc(finding.projectId)}" data-session="${esc(finding.session)}" data-pattern="${esc(finding.pattern)}" data-version="${esc(finding.version)}" data-severity="${esc(finding.severity)}" data-decision="${esc(finding.decision)}" data-search="${esc(search.toLowerCase())}"`;
  const copy = `<span${automatic ? ' class="judgment-copy"' : ''}><strong>${esc(finding.note ?? finding.pattern)}</strong><small>${esc(finding.projectLabel ?? 'Project unavailable')} · ${esc(finding.key)} · ${esc(safeDate(finding.at))}</small>${automaticTrace(automatic)}</span>`;
  if (!automatic) return `<label ${attrs}>${copy}${judgmentSelect(finding, decisions)}</label>`;
  return `<div ${attrs}>${copy}<span class="judgment-actions"><button type="button" class="button" data-inspect-judgment-key="${esc(finding.key)}">Inspect evidence</button>${automatic.manual ? `<button class="button" type="button" data-handoff-add="${esc(finding.key)}">Add to handoff</button>` : ''}<label>Your judgment ${judgmentSelect(finding, decisions)}</label></span></div>`;
}

function automaticJudgmentTools() {
  return `<div class="automatic-judgment-tools" data-automatic-judgment-tools><div class="automatic-queue-buttons" role="group" aria-label="Automatic review queue"><button type="button" class="button primary" data-automatic-queue="manual" aria-pressed="true">Manual queue</button><button type="button" class="button" data-automatic-queue="audit" aria-pressed="false">Audit sample</button><button type="button" class="button" data-automatic-queue="all" aria-pressed="false">All findings</button><button type="button" class="button" data-automatic-queue="reviewed" aria-pressed="false">Human reviewed</button></div><p><strong>Automatic review routes attention. It does not decide a finding.</strong> Change the human judgment below, save the worksheet, then rerun the review. A correction changes only that receipt-bound row.</p></div>`;
}

function judgmentRows(report, attention = null, automatic = null) {
  const decisions = ['unjudged', 'useful', 'routine', 'wrong', 'unsure'];
  const automaticByKey = automatic?.byKey ?? null;
  const risk = new Map(['needs-review', 'confirmed', 'wrong', 'expected', 'informational'].map((value, index) => [value, index]));
  const findings = [...(report.findings ?? [])].sort((a, b) =>
    Number(b.severity === 'look') - Number(a.severity === 'look') ||
    (risk.get(automaticByKey?.get(a.key)?.disposition) ?? 9) - (risk.get(automaticByKey?.get(b.key)?.disposition) ?? 9));
  if (!findings.length) return '<div class="empty">No finding is available to adjudicate.</div>';
  if (attention) {
    const projects = (report.projects ?? []).map((project, index) => ({ id: `project-${index + 1}`, label: project.label }));
    const groups = attention.judgments.groups.map((group) => `<details open class="judgment-group" data-judgment-group data-search="${esc(group.search)}" data-project-id="${esc(group.projectId)}" data-session="${esc(group.session)}" data-pattern="${esc(group.pattern)}" data-version="${esc(group.version)}" data-severity="${esc(group.severity)}" data-decision="${esc(group.decision)}"><summary><span><strong>${esc(group.pattern)}</strong><small>${esc(group.projectLabel)} · ${esc(safeDate(group.earliest))} to ${esc(safeDate(group.latest))}</small></span><span data-group-count>${esc(group.count)} findings · ${esc(group.decision)}</span></summary><div class="judgment-members">${group.members.map((member) => judgmentMember(member, decisions, automaticByKey)).join('')}</div></details>`).join('');
    const singles = attention.judgments.singles.map((finding) => judgmentMember(finding, decisions, automaticByKey)).join('');
    const automaticFilters = automatic ? `<label>Automatic signal <select id="automatic-disposition-filter"><option value="">All signals</option>${Object.entries(AUTOMATIC_LABELS).map(([value, label]) => `<option value="${esc(value)}">${esc(label)}</option>`).join('')}</select></label><label>Queue <select id="automatic-audit-filter"><option value="manual">Manual queue</option><option value="audit">Audit sample</option><option value="set-aside">Set aside</option><option value="priority">Priority decisions</option><option value="notes">Note decisions</option><option value="all">All findings</option><option value="reviewed">Human reviewed</option></select></label>` : '';
    return `${automatic ? automaticJudgmentTools() : ''}<div class="judgment-tools${automatic ? ' has-automatic' : ''}"><label>Find a judgment <input id="judgment-search" type="search" placeholder="Project, note or key"></label><label>Project <select id="judgment-project-filter"><option value="">All projects</option>${projects.map((project) => `<option value="${esc(project.id)}" data-judgment-project>${esc(project.label)}</option>`).join('')}</select></label>${automaticFilters}<label class="judgment-fold"><span>Repeated findings</span><span><input id="judgment-repeat-toggle" type="checkbox" checked> Fold matching rows</span></label></div><div class="judgment-list">${groups}${singles}</div>`;
  }
  if (automatic) {
    const rows = findings.map((finding) => judgmentMember({ ...finding,
      projectLabel: projectFor(report, finding.session) ?? 'Project unavailable', projectId: '' },
    decisions, automaticByKey)).join('');
    return `${automaticJudgmentTools()}<label>Find a judgment <input id="judgment-search" type="search" placeholder="Project, note or key"></label><div class="judgment-list">${rows}</div>`;
  }
  return `<label>Find a judgment <input id="judgment-search" type="search" placeholder="Project, note or key"></label><div class="judgment-list">${findings.map((finding) => `<label class="judgment-row"><span><strong>${esc(finding.note ?? finding.pattern)}</strong><small>${esc(projectFor(report, finding.session) ?? 'Project unavailable')} · ${esc(finding.key)} · ${esc(safeDate(finding.at))}</small></span><select data-judgment data-key="${esc(finding.key)}" data-version="${esc(finding.version)}" aria-label="Judgment for ${esc(finding.key)}">${decisions.map((decision) => `<option value="${decision}"${finding.decision === decision ? ' selected' : ''}>${decision}</option>`).join('')}</select></label>`).join('')}</div>`;
}

function attentionCaseButton(cases, item) {
  const value = cases[item.index];
  if (!value) return '';
  return `<button type="button" class="attention-case inspect" data-attention-case-index="${item.index}" data-inspect-kind="case" data-inspect-index="${item.index}"><span><strong>${esc(KIND_LABELS[value.kind])}</strong><small>${esc(value.project ?? 'Project unavailable')} · ${esc(STATE_LABELS[value.state])}</small></span><span>${esc(value.note)}</span></button>`;
}

function attentionCases(attention, cases) {
  const failed = attention.cases.failedAgain;
  const claims = attention.cases.claims;
  const counts = attention.cases.counts;
  return `<section class="attention-panel" data-attention-controls><div class="attention-switches"><label><input id="attention-case-toggle" type="checkbox" checked> Show decision routes</label><label><input id="attention-repeat-toggle" type="checkbox" checked> Fold repeated findings in Judgments</label></div><div id="attention-case-sections"><details open data-attention-section="failed-again"><summary><strong>Failed again</strong><span>${esc(failed.length)}</span></summary><p>The latest unambiguous same-session retry is also recorded as failed. This does not decide whether the failure is understood.</p>${failed.length ? failed.map((item) => attentionCaseButton(cases, item)).join('') : '<div class="empty">No unambiguous repeated failure is recorded.</div>'}</details><details open data-attention-section="claims"><summary><strong>Check this claim or delivery step</strong><span>${esc(claims.length)}</span></summary><p>Review warnings stay distinct from claims linked to failed evidence.</p>${claims.length ? claims.map((item) => attentionCaseButton(cases, item)).join('') : '<div class="empty">No claim or delivery warning is recorded.</div>'}</details><div class="attention-counts"><button type="button" data-attention-filter="stale">${esc(counts.stale)} stale</button><button type="button" data-attention-filter="missing">${esc(counts.missing)} missing</button><button type="button" data-attention-filter="unreadable">${esc(counts.unreadable)} unreadable</button><button type="button" data-attention-filter="recovered">${esc(counts.recovered)} recovered</button><button type="button" data-attention-tab="overview">${esc(counts.earlier)} earlier</button>${counts.unknown ? `<span>${esc(counts.unknown)} unknown join${counts.unknown === 1 ? '' : 's'} remain in the full list</span>` : ''}</div></div></section>`;
}

function automaticContext(report) {
  const value = report.automatic;
  if (!value || value.schema !== 'honestweek.automatic/1' || !Array.isArray(value.rows)) return null;
  const findings = new Map((report.findings ?? []).map((finding) => [finding.key, finding]));
  const rows = value.rows.filter((row) => row && findings.has(row.key)).map((row) => ({
    ...row, finding: findings.get(row.key),
  }));
  const byKey = new Map(rows.map((row) => [row.key, row]));
  const counts = Object.fromEntries(Object.keys(AUTOMATIC_LABELS).map((name) =>
    [name, rows.filter((row) => row.disposition === name).length]));
  return { value, rows, byKey, counts,
    priority: rows.filter((row) => row.finding.severity === 'look'),
    notes: rows.filter((row) => row.finding.severity !== 'look'),
    manual: rows.filter((row) => row.manual),
    audit: rows.filter((row) => row.audit),
    reviewed: rows.filter((row) => row.source === 'human'),
  };
}

function automaticOverview(report, automatic) {
  if (!automatic) return '';
  const { first: firstRows, byKey: linked } = automatic.navigation;
  const lead = automatic.counts['needs-review']
    ? `${automatic.manual.length} findings are in the manual queue; ${automatic.counts['needs-review']} still need a person to inspect the receipt.`
    : `${automatic.manual.length} findings are in the manual queue. No rule-routed signal currently needs review; the audit sample still checks what routing may have missed.`;
  const setAside = automatic.rows.filter((row) => !row.manual && row.disposition === 'informational');
  const priorityManual = automatic.manual.filter((row) => row.finding.severity === 'look');
  const noteManual = automatic.manual.filter((row) => row.finding.severity !== 'look');
  const cards = [
    ['All findings', automatic.rows.length, 'every finding kept', 'all'],
    ['Set aside', setAside.length, 'information, still auditable', 'set-aside'],
    ['Priority decisions', priorityManual.length, 'still need a person', 'priority'],
    ['Note decisions', noteManual.length, 'notes can still carry risk', 'notes'],
  ].map(([label, value, detail, queueName]) => `<button type="button" class="automatic-metric" data-automatic-queue="${queueName}"><span>${esc(label)}</span><strong>${esc(value)}</strong><small>${esc(detail)}</small></button>`).join('');
  const first = firstRows.map((row) => {
    const group = linked.get(row.key);
    const peers = group?.keys.filter(key => key !== row.key) ?? [];
    const summary = group ? `<div class="linked-summary"><strong>${group.keys.length} linked findings</strong>
      <p>${esc(group.reason)}</p><ul>${peers.slice(0, 2).map(key => {
        const other = automatic.byKey.get(key);
        return `<li>${esc(other.finding.note ?? other.finding.pattern)}</li>`;
      }).join('')}</ul>${peers.length > 2 ? `See ${peers.length - 2} more in the timeline.` : ''}</div>` : '';
    const next = AUTOMATIC_NEXT[row.advice] ?? AUTOMATIC_NEXT[row.disposition] ?? AUTOMATIC_NEXT['needs-review'];
    return `<article class="automatic-route" data-automatic-disposition="${esc(row.disposition)}"><div><span class="automatic-badge automatic-${esc(row.disposition)}">${esc(AUTOMATIC_LABELS[row.disposition] ?? row.disposition)}</span><span class="automatic-severity">${row.finding.severity === 'look' ? 'Priority finding' : 'Note'}</span><span class="automatic-draft" data-draft-shortlist-key="${esc(row.key)}" hidden></span></div><h3>${esc(row.finding.note ?? row.finding.pattern)}</h3><small class="automatic-context">${esc(row.finding.projectLabel ?? projectFor(report, row.finding.session) ?? 'Project unavailable')} · ${esc(row.finding.pattern ?? 'Pattern unavailable')} · ${esc(safeDate(row.finding.at))}</small>${summary}<p><b>${esc(row.source === 'human' ? 'Human correction' : 'Rule signal')}:</b> ${esc(automaticReason(row.reason))}</p><p><b>Next:</b> ${esc(next)}</p><div class="automatic-route-actions"><button type="button" class="button primary" data-automatic-open-evidence-key="${esc(row.key)}">Inspect evidence</button><button type="button" class="button" data-automatic-open-key="${esc(row.key)}">Review judgment</button></div></article>`;
  }).join('');
  const checkGroups = new Map();
  for (const check of automatic.value.checks ?? []) {
    const key = `${check.disposition}\0${check.reason}`;
    const group = checkGroups.get(key) ?? { disposition: check.disposition, reason: check.reason, count: 0 };
    group.count += 1;
    checkGroups.set(key, group);
  }
  const checks = [...checkGroups.values()].map((check) => {
    const limit = check.disposition === 'recovered'
      ? 'A later matching result covers only that recorded check. It does not make an earlier claim true or cover later edits.'
      : check.disposition === 'confirmed'
        ? 'The linked record confirms the signal, not its cause, consequence or whether a later session fixed it.'
        : 'The available record cannot settle recovery. Missing or partial evidence is not a failure.';
    return `<li data-automatic-check-disposition="${esc(check.disposition)}"><span class="automatic-badge automatic-${esc(check.disposition)}">${esc(check.disposition.replace('-', ' '))}</span><strong>${esc(check.count)} check route${check.count === 1 ? '' : 's'}</strong><p>${esc(automaticReason(check.reason))}</p><small>${esc(limit)}</small></li>`;
  }).join('');
  const legacy = report.legacyPreview === true
    ? '<div class="automatic-legacy" data-automatic-legacy><strong>Preview from saved event references.</strong> No fresh receipt verification.</div>' : '';
  return `<section class="automatic-overview" data-automatic-overview>${legacy}<div class="automatic-head"><div><span class="eyebrow">Automatic review · private routing</span><h2>Start with what needs a decision</h2><p>${esc(lead)} Priority findings and notes remain separate, and every row stays available in Judgments.</p></div><span class="automatic-policy">${esc(automatic.value.policy ?? 'Policy unavailable')}</span></div><div class="automatic-metrics">${cards}</div><p class="automatic-draft-overview" data-draft-overview role="status" aria-live="polite"><strong data-draft-overview-count></strong><span data-draft-overview-note>Saved run counts stay unchanged until you rerun the review.</span></p><div class="automatic-queue-links"><button type="button" class="button" data-automatic-queue="audit">Open ${esc(automatic.audit.length)} audit samples</button><button type="button" class="button" data-automatic-queue="reviewed">Open ${esc(automatic.reviewed.length)} human-reviewed rows</button></div><div class="automatic-layout"><div><div class="automatic-section-head"><div><span class="eyebrow">Risk first</span><h3>Manual queue</h3></div><button type="button" class="button" data-automatic-queue="all">See all ${esc(automatic.rows.length)}</button></div><div class="automatic-routes">${first || '<div class="empty"><strong>No manual rows.</strong><p>Use the audit sample to check the routing before treating silence as a clean result.</p></div>'}</div></div><aside class="automatic-guide"><span class="eyebrow">Correction workflow</span><h3>The person has the last word</h3><ol><li>Open the receipt and check the source signal.</li><li>Set useful, routine, wrong or unsure on that finding only.</li><li>Download the worksheet and rerun with <code>--auto-review --since review.json</code>.</li></ol><p>Automatic routing never edits the worksheet or recipient reports. A correction changes the selected receipt-bound row and leaves the rest intact.</p><button type="button" class="button primary" data-automatic-queue="manual">Open the manual queue</button></aside></div>${checks ? `<details class="automatic-checks"><summary><strong>Recovery limits</strong><span>${checks ? (automatic.value.checks ?? []).length : 0} check routes</span></summary><p>A later pass is deliberately narrow. Expand this before relying on a recovered label.</p><ul>${checks}</ul></details>` : ''}</section>`;
}

function receiptMap(report) {
  const { total, included, omitted, groups } = recipientAccounting(report);
  return `<details class="section"><summary>Private receipt map · ${included} of ${total} evidence rows included</summary>
    <p>${omitted} excluded from evidence groups because their type, state or receipt could not be verified.
    References below point to rows in the full Evidence list, starting at 1. This map stays private.</p>
    <p>Review dates and small counts before forwarding either download. They can identify work even without names.</p>
    ${groups.map(g => `<details><summary>${g.team} / ${g.leadership} · ${g.rows.length} rows</summary><p>${g.rows.join(', ')}</p></details>`).join('')}
  </details>`;
}

function sharePanels(shares, report) {
  if (!shares.length) return '<div class="empty"><strong>No sanitized report is available.</strong><p>The private review stays on this machine and is not substituted as a share view.</p></div>';
  return `${report ? receiptMap(report) : ''}<div class="share-grid">${shares.map((share, index) => `<article class="share-card" data-share="${index}">
    <div class="share-heading"><div><span class="eyebrow">Recipient view</span><h3>${esc(share.label)}</h3></div><span class="safe-mark">Preview before sharing</span></div>
    <div class="recipient-frame"><iframe sandbox="allow-modals allow-same-origin" title="${esc(share.label)} preview" data-share-frame="${index}"></iframe></div>
    ${report ? `<details><summary>Preview Markdown · ${esc(share.label)}</summary><pre style="white-space:pre-wrap;overflow-wrap:anywhere;max-height:28rem;overflow:auto">${esc(share.markdown)}</pre></details>
    ` : ''}<div class="share-actions">
      <button class="button primary" type="button" data-share-action="html" data-share-index="${index}">Download HTML</button>
      <button class="button" type="button" data-share-action="markdown" data-share-index="${index}">Download Markdown</button>
      <button class="button" type="button" data-share-action="print" data-share-index="${index}">Print / save PDF</button>
    </div>
  </article>`).join('')}</div>`;
}

/** Render a self-contained, offline review dashboard from an already-redacted report. */
export function renderDashboard(report, worksheetText, options = undefined) {
  if (!report || typeof report !== 'object' || !report.window || !report.verification) {
    throw new TypeError('Expected a redacted private review report.');
  }
  const shares = shareReports(report);
  const automatic = automaticContext(report);
  const attention = options?.attention === true ? deriveAttention(report) : null;
  const normalized = normalizeFollowUp(report);
  const cases = attention ? normalized.map((item, sourceIndex) => {
    const projectIndex = (report.projects ?? []).findIndex((project) => (project.sessions ?? []).includes(item.session));
    const attentionClass = Object.entries(attention.cases.filters)
      .filter(([, indexes]) => indexes.includes(sourceIndex)).map(([name]) => name).join(' ');
    return { ...item, sourceIndex, attentionClass,
      projectId: projectIndex >= 0 ? `project-${projectIndex + 1}` : 'project-unavailable' };
  }) : normalized;
  const evidencePaths = automatic ? judgmentEvidencePaths(report) : null;
  if (automatic) automatic.navigation = reviewNavigation(report, automatic, evidencePaths);
  const data = attention
    ? { report, cases, shares, worksheetText: String(worksheetText ?? ''), attention,
      ...(automatic ? { judgmentEvidence: evidencePaths, linkedGroups: automatic.navigation.groups } : {}) }
    : { report, cases, shares, worksheetText: String(worksheetText ?? ''),
      ...(automatic ? { judgmentEvidence: evidencePaths, linkedGroups: automatic.navigation.groups } : {}) };
  const title = report.demo ? 'Made-up review' : 'Private work review';
  const from = report.window.from ?? 'start';
  const to = report.window.to ?? 'end';
  const attentionCss = attention ? `
.attention-panel{margin:0 0 22px;padding:18px;border:1px solid #b9d4c6;border-radius:16px;background:#eef6f0}.attention-switches{display:flex;flex-wrap:wrap;gap:18px;margin-bottom:14px}.attention-switches label{font-size:13px;font-weight:700;color:var(--green)}.attention-panel details{margin-top:10px;padding:12px;border:1px solid var(--line);border-radius:12px;background:#fff}.attention-panel summary{display:flex;justify-content:space-between;gap:12px;cursor:pointer}.attention-panel details>p{color:var(--muted);font-size:13px}.attention-case{width:100%;display:grid;grid-template-columns:minmax(180px,.7fr) minmax(0,1fr);gap:12px;margin-top:7px;padding:11px;border:1px solid var(--line);border-radius:9px;background:#fff;text-align:left;cursor:pointer}.attention-case span,.attention-case small{display:block}.attention-case small{margin-top:3px;color:var(--muted)}.attention-counts{display:flex;flex-wrap:wrap;gap:7px;margin-top:12px}.attention-counts button,.attention-counts span{padding:7px 9px;border:1px solid var(--line);border-radius:99px;background:#fff;font-size:12px}.judgment-tools{display:grid;grid-template-columns:minmax(0,1fr) 220px 180px;gap:12px}.judgment-tools label{display:grid;gap:5px}.judgment-tools input,.judgment-tools select{width:100%;padding:9px;border:1px solid var(--line);border-radius:8px;background:#fff}.judgment-fold span:last-child{display:flex;align-items:center;gap:7px;padding:9px;border:1px solid var(--line);border-radius:8px;background:#fff}.judgment-fold input{width:auto}.judgment-group{border:1px solid var(--line);border-radius:12px;background:#fbfaf5}.judgment-group summary{display:flex;justify-content:space-between;gap:14px;padding:13px;cursor:pointer}.judgment-group summary span,.judgment-group summary small{display:block}.judgment-group summary small{margin-top:4px;color:var(--muted)}.judgment-members{display:grid;gap:7px;padding:0 8px 8px}.judgment-members .judgment-row{background:#fff}.judgment-row[hidden],.judgment-group[hidden]{display:none}.attention-focus{outline:3px solid #f2c567;outline-offset:3px}
@media(max-width:600px){.attention-case,.judgment-tools{grid-template-columns:1fr}.judgment-group summary{display:block}}
` : '';
  const automaticCss = automatic ? `${navigationStyle}
.automatic-overview{margin:0 0 28px;padding:clamp(22px,4vw,34px);border:1px solid #a9cdbb;border-radius:24px;background:linear-gradient(145deg,#f8fcf8 0,#e8f3ec 62%,#f7f0dc 100%);box-shadow:0 20px 55px rgba(23,91,69,.09)}.automatic-legacy{margin:-6px -6px 22px;padding:14px 16px;border:1px solid #d5a34d;border-radius:13px;background:#fff4d9;color:#75450f}.automatic-legacy strong{margin-right:5px}.automatic-head{display:flex;align-items:flex-start;justify-content:space-between;gap:24px}.automatic-head h2{margin-top:5px}.automatic-head p{max-width:720px;margin:9px 0 0;color:#41544a;line-height:1.55}.automatic-policy{flex:none;padding:6px 10px;border:1px solid #a9cdbb;border-radius:99px;background:rgba(255,255,255,.7);color:var(--green);font:700 11px ui-monospace,SFMono-Regular,Consolas,monospace}.automatic-metrics{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px;margin:24px 0 12px}.automatic-metric{display:grid;gap:4px;padding:16px;border:1px solid rgba(23,91,69,.2);border-radius:15px;background:rgba(255,255,255,.74);text-align:left;cursor:pointer}.automatic-metric:hover{border-color:var(--green);transform:translateY(-1px)}.automatic-metric span{color:var(--green);font-size:12px;font-weight:750}.automatic-metric strong{font:500 30px Georgia,serif}.automatic-metric small{color:var(--muted)}.automatic-queue-links{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:24px}.automatic-layout{display:grid;grid-template-columns:minmax(0,1.65fr) minmax(250px,.75fr);gap:18px;align-items:start}.automatic-section-head{display:flex;justify-content:space-between;align-items:end;gap:16px;margin-bottom:10px}.automatic-section-head h3{margin:3px 0 0;font:500 25px Georgia,serif}.automatic-routes{display:grid;gap:9px}.automatic-route{padding:16px;border:1px solid var(--line);border-left:4px solid var(--amber);border-radius:13px;background:#fff}.automatic-route[data-automatic-disposition="confirmed"]{border-left-color:var(--red)}.automatic-route[data-automatic-disposition="expected"],.automatic-route[data-automatic-disposition="informational"]{border-left-color:#78968a}.automatic-route h3{margin:9px 0 7px}.automatic-route p{margin:5px 0;color:#48554e;font-size:13px;line-height:1.5}.automatic-context{display:block;color:var(--muted);overflow-wrap:anywhere}.automatic-route-actions{display:flex;flex-wrap:wrap;gap:7px;margin-top:10px}.automatic-badge,.automatic-severity{display:inline-flex;margin-right:6px;padding:4px 8px;border-radius:99px;font-size:10px;font-weight:800;text-transform:uppercase;letter-spacing:.05em}.automatic-badge{background:var(--amber2);color:var(--amber)}.automatic-confirmed{background:var(--red2);color:var(--red)}.automatic-expected,.automatic-informational,.automatic-recovered{background:var(--green2);color:var(--green)}.automatic-wrong{background:#e7e9ee;color:#42516a}.automatic-severity{background:#f0ede5;color:#5c655f}.automatic-guide{padding:20px;border:1px solid rgba(23,91,69,.25);border-radius:16px;background:#173f34;color:#f8f4ea}.automatic-guide .eyebrow{color:#b9dfcb}.automatic-guide h3{font:500 25px Georgia,serif}.automatic-guide ol{padding-left:20px;line-height:1.55}.automatic-guide p{color:#cfe0d7;font-size:13px;line-height:1.55}.automatic-guide code{color:#fff4d3}.automatic-guide .button.primary{border-color:#f2c567;background:#f2c567;color:#173f34}.automatic-checks{margin-top:18px;padding:16px;border:1px solid rgba(23,91,69,.2);border-radius:14px;background:rgba(255,255,255,.65)}.automatic-checks>summary{display:flex;justify-content:space-between;cursor:pointer}.automatic-checks>p{color:var(--muted);font-size:13px}.automatic-checks ul{display:grid;gap:8px;padding:0;list-style:none}.automatic-checks li{padding:13px;border:1px solid var(--line);border-radius:10px;background:#fff}.automatic-checks li strong{display:block;margin:8px 0 4px}.automatic-checks li p,.automatic-checks li small{display:block;margin:4px 0;color:var(--muted);line-height:1.45}.automatic-judgment-tools{display:flex;align-items:center;justify-content:space-between;gap:20px;margin-bottom:16px;padding:16px;border:1px solid #a9cdbb;border-radius:14px;background:#eef6f0}.automatic-judgment-tools p{max-width:640px;margin:0;color:#41544a;font-size:13px;line-height:1.5}.automatic-queue-buttons{display:flex;flex-wrap:wrap;gap:7px}.judgment-tools.has-automatic{grid-template-columns:minmax(180px,1fr) repeat(3,minmax(145px,190px)) 180px}.automatic-trace{display:grid;grid-template-columns:max-content max-content;gap:5px 8px;margin-top:9px;padding:9px 10px;border-left:3px solid #a9cdbb;background:#f3f7f3}.automatic-trace .automatic-source{align-self:center;color:var(--green);font-size:11px;font-weight:700}.automatic-trace small{grid-column:1/-1;margin:0;color:#536158;line-height:1.4}.judgment-copy{min-width:0}.judgment-actions{display:grid;flex:none;gap:7px;min-width:140px}.judgment-row[data-severity="look"]{border-left:3px solid var(--amber)}.judgment-row[data-automatic-disposition="needs-review"],.judgment-row[data-automatic-disposition="confirmed"]{background:#fffdf8}
.automatic-draft-overview{display:flex;flex-wrap:wrap;gap:5px 10px;align-items:baseline;margin:0 0 12px;padding:9px 11px;border:1px solid rgba(23,91,69,.2);border-radius:10px;background:rgba(255,255,255,.65);color:#41544a;font-size:12px}.automatic-draft-overview strong{color:var(--green)}.automatic-draft{display:inline-flex;margin-right:6px;padding:4px 8px;border-radius:99px;background:#e8f0fb;color:#315c7d;font-size:10px;font-weight:800;text-transform:uppercase;letter-spacing:.05em}.automatic-draft[hidden]{display:none}
@media(max-width:980px){.automatic-metrics{grid-template-columns:repeat(2,minmax(0,1fr))}.automatic-layout{grid-template-columns:1fr}.automatic-judgment-tools{display:grid}.judgment-tools.has-automatic{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media(max-width:600px){.automatic-head,.automatic-section-head{display:block}.automatic-policy{display:inline-flex;margin-top:12px}.automatic-metrics,.judgment-tools.has-automatic{grid-template-columns:1fr}.automatic-trace{grid-template-columns:1fr}.automatic-trace small{grid-column:auto}}
` : '';

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light"><meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; frame-src 'self' data: blob:;">
<title>${esc(title)} | honestweek</title>
<style>
:root{--ink:#17201b;--muted:#657067;--paper:#f4f0e8;--panel:#fffdf8;--line:#d9d3c7;--green:#175b45;--green2:#dcece4;--amber:#9b5b16;--amber2:#f8e9cf;--red:#9a3c32;--red2:#f6dfda;--blue:#315c7d;--shadow:0 18px 50px rgba(35,44,38,.09);font-family:Inter,ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:var(--ink);background:var(--paper);font-synthesis:none}
*{box-sizing:border-box}body{margin:0;background:linear-gradient(150deg,#f9f6ef 0,#f0eadf 62%,#e9eee9 100%);min-height:100vh}button,input,select{font:inherit}button{color:inherit}.shell{display:grid;grid-template-columns:250px minmax(0,1fr);min-height:100vh}.rail{position:sticky;top:0;height:100vh;padding:28px 22px;background:#153b31;color:#f9f4e9;display:flex;flex-direction:column}.brand{display:flex;gap:11px;align-items:center;font-weight:750;letter-spacing:-.02em}.brand-mark{display:grid;place-items:center;width:34px;height:34px;border-radius:10px;background:#f2c567;color:#173c31;font-family:Georgia,serif;font-size:23px}.rail-note{margin:28px 0 20px;padding:16px;border:1px solid rgba(255,255,255,.14);border-radius:14px;background:rgba(255,255,255,.06)}.rail-note span,.rail-note small{display:block}.rail-note span{font-size:12px;text-transform:uppercase;letter-spacing:.12em;color:#c6d9ce}.rail-note strong{display:block;margin:5px 0;font:600 20px/1.2 Georgia,serif}.rail-note small{color:#c7d1ca;line-height:1.45}.nav{display:grid;gap:6px}.nav button{border:0;text-align:left;padding:11px 13px;border-radius:10px;background:transparent;color:#cddbd2;cursor:pointer}.nav button:hover,.nav button[aria-selected=true]{background:#f8f4e9;color:#183b31}.rail-foot{margin-top:auto;font-size:12px;line-height:1.5;color:#b7c9bf}.main{min-width:0;padding:40px clamp(24px,5vw,72px) 70px}.topbar{display:flex;align-items:flex-start;justify-content:space-between;gap:24px;margin-bottom:32px}.kicker,.eyebrow{text-transform:uppercase;letter-spacing:.12em;font-size:11px;font-weight:750;color:var(--green)}h1{margin:7px 0 7px;font:500 clamp(36px,5vw,64px)/.98 Georgia,serif;letter-spacing:-.045em}h2{margin:0;font:500 clamp(25px,3vw,36px)/1.1 Georgia,serif;letter-spacing:-.025em}h3{margin:7px 0 8px;font-size:17px;line-height:1.3}.subhead{margin:0;color:var(--muted)}.privacy{display:flex;gap:9px;align-items:center;padding:9px 12px;border:1px solid #b9d4c6;border-radius:99px;background:#edf7f0;color:var(--green);font-size:13px;white-space:nowrap}.privacy:before{content:"";width:8px;height:8px;border-radius:50%;background:#2e8b67;box-shadow:0 0 0 4px #d8eee2}.tab{display:none}.tab.active{display:block}.metrics{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:13px;margin-bottom:28px}.metric{padding:20px;border:1px solid var(--line);border-radius:18px;background:rgba(255,253,248,.86);box-shadow:0 9px 30px rgba(35,44,38,.04)}.metric p{margin:0;color:var(--muted);font-size:12px}.metric strong{display:block;margin:8px 0 2px;font:500 32px/1 Georgia,serif}.metric span{font-size:12px;color:var(--muted)}.section{margin-top:18px;padding:26px;border:1px solid var(--line);border-radius:22px;background:rgba(255,253,248,.92);box-shadow:var(--shadow)}.section-head{display:flex;align-items:end;justify-content:space-between;gap:24px;margin-bottom:20px}.section-head p{max-width:600px;margin:6px 0 0;color:var(--muted);line-height:1.5}.filterbar{display:grid;grid-template-columns:minmax(180px,1fr) 170px 170px;gap:10px;margin-bottom:18px}.filterbar input,.filterbar select{width:100%;border:1px solid var(--line);border-radius:11px;padding:10px 12px;background:#fffdf9;color:var(--ink)}.case-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:13px}.case-card{padding:19px;border:1px solid var(--line);border-radius:16px;background:#fff}.case-card[hidden]{display:none}.case-top,.case-meta,.share-heading{display:flex;justify-content:space-between;align-items:center;gap:12px}.case-card h3{font-family:Georgia,serif;font-size:20px;font-weight:500}.case-next{padding:12px;border-radius:10px;background:#f5f2eb;color:#4c554f;line-height:1.45}.case-next span{display:block;margin-bottom:4px;color:var(--green);font-size:10px;font-weight:800;text-transform:uppercase;letter-spacing:.12em}.case-meta{margin:13px 0;color:var(--muted);font-size:11px}.state{display:inline-flex;padding:4px 8px;border-radius:99px;font-size:11px;font-weight:750;text-transform:capitalize;background:#eceae4;color:#505a53}.state-open,.state-failed{background:var(--red2);color:var(--red)}.state-recovered,.state-current{background:var(--green2);color:var(--green)}.state-uncertain,.state-stale,.state-unread,.state-unlinked{background:var(--amber2);color:var(--amber)}.button{border:1px solid var(--line);border-radius:9px;padding:8px 11px;background:#fff;cursor:pointer;font-size:13px}.button:hover{border-color:#86958c;background:#f7f5ef}.button.primary{border-color:var(--green);background:var(--green);color:#fff}.evidence-list{display:grid;gap:7px}.evidence-row{width:100%;display:grid;grid-template-columns:85px 1fr minmax(210px,auto) 18px;gap:13px;align-items:center;padding:12px;border:1px solid var(--line);border-radius:11px;background:#fff;text-align:left;cursor:pointer}.evidence-row:hover{border-color:#89978f}.evidence-row small{display:block;margin-top:3px;color:var(--muted)}.receipt{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;color:var(--muted);font-size:11px;overflow-wrap:anywhere}.table-wrap{overflow:auto}table{width:100%;border-collapse:collapse;font-size:13px}th,td{padding:11px 10px;border-bottom:1px solid var(--line);text-align:left}th{color:var(--muted);font-size:11px;text-transform:uppercase;letter-spacing:.08em}td small{color:var(--muted)}.empty{padding:25px;border:1px dashed #bdb6aa;border-radius:13px;text-align:center;color:var(--muted)}.empty strong{color:var(--ink)}.empty p{margin:7px 0 0}.priority-list{display:grid;gap:9px}.priority-list article{display:flex;justify-content:space-between;gap:20px;padding:16px;border:1px solid var(--line);border-radius:13px;background:#fff}.priority-list p{margin:5px 0 0;color:var(--muted)}.priority-counts{display:grid;grid-template-columns:repeat(3,auto);gap:2px 12px;align-content:center;text-align:center}.priority-counts strong{font:500 22px Georgia,serif}.priority-counts span{grid-row:2;color:var(--muted);font-size:10px;text-transform:uppercase}.worksheet-actions{display:flex;flex-wrap:wrap;gap:9px}.worksheet-note{color:var(--muted);line-height:1.5}.share-intro{display:grid;grid-template-columns:1.4fr .8fr;gap:20px;align-items:end;margin-bottom:25px}.share-intro aside{padding:15px;border:1px solid #b9d4c6;border-radius:13px;background:#edf7f0;color:#315a49;font-size:13px;line-height:1.5}.share-grid{display:grid;gap:18px}.share-card{padding:22px;border:1px solid var(--line);border-radius:19px;background:var(--panel);box-shadow:var(--shadow)}.safe-mark{padding:5px 9px;border-radius:99px;background:var(--green2);color:var(--green);font-size:11px}.recipient-frame{height:430px;margin:16px 0;border:1px solid var(--line);border-radius:13px;overflow:hidden;background:#fff}.recipient-frame iframe{width:100%;height:100%;border:0;background:#fff}.share-actions{display:flex;flex-wrap:wrap;gap:8px}.dialog{width:min(690px,calc(100vw - 28px));max-height:85vh;border:0;border-radius:20px;padding:0;box-shadow:0 30px 90px rgba(17,29,22,.3)}.dialog::backdrop{background:rgba(13,28,21,.58);backdrop-filter:blur(4px)}.dialog-head{display:flex;justify-content:space-between;gap:20px;padding:20px 22px;border-bottom:1px solid var(--line)}.dialog-head button{border:0;background:transparent;font-size:25px;cursor:pointer}.dialog-body{padding:22px;overflow:auto}.timeline{display:grid;grid-template-columns:20px 1fr;gap:0 12px}.timeline i{position:relative;width:10px;height:10px;margin:6px 0;border-radius:50%;background:var(--green)}.timeline i:not(:last-of-type):after{content:"";position:absolute;left:4px;top:11px;width:2px;height:45px;background:var(--line)}.timeline div{padding-bottom:17px}.timeline strong,.timeline small{display:block}.timeline small{margin-top:4px;color:var(--muted)}.command{margin:16px 0 0;padding:13px;border-radius:10px;background:#17251f;color:#e8eee9;font:12px/1.5 ui-monospace,SFMono-Regular,Consolas,monospace;overflow-wrap:anywhere}.inspect-grid{display:grid;grid-template-columns:120px 1fr;gap:8px 12px;margin-top:17px;font-size:13px}.inspect-grid dt{color:var(--muted)}.inspect-grid dd{margin:0;overflow-wrap:anywhere}.print-blocker{display:none}
@media(max-width:900px){.shell{grid-template-columns:1fr}.rail{position:static;height:auto;padding:17px 20px}.rail-note,.rail-foot{display:none}.nav{display:flex;overflow:auto;margin-top:14px}.nav button{white-space:nowrap}.main{padding:28px 18px 50px}.metrics{grid-template-columns:repeat(2,minmax(0,1fr))}.case-grid{grid-template-columns:1fr}.share-intro{grid-template-columns:1fr}.evidence-row{grid-template-columns:80px 1fr 15px}.receipt{grid-column:2}.filterbar{grid-template-columns:1fr 1fr}.filterbar input{grid-column:1/-1}}
@media(max-width:520px){.topbar{display:block}.privacy{display:inline-flex;margin-top:14px}.metrics{grid-template-columns:1fr 1fr}.section{padding:18px}.filterbar{grid-template-columns:1fr}.filterbar input{grid-column:auto}.priority-list article{display:block}.priority-counts{margin-top:15px}.recipient-frame{height:360px}}
@media print{#app{display:none!important}.print-blocker{display:block;padding:40px;font:18px/1.5 Georgia,serif}.print-blocker strong{display:block;font-size:30px;margin-bottom:10px}}
.filterbar{grid-template-columns:minmax(180px,1fr) repeat(3,155px)}.project-tags{display:flex;flex-wrap:wrap;gap:5px}.project-tags span{padding:3px 7px;border-radius:99px;background:#e8eee9;color:#315a49;font-size:10px}.pager{display:flex;justify-content:center;align-items:center;gap:12px;margin-top:16px;color:var(--muted);font-size:12px}.case-pager{grid-column:1/-1}.judgment-list{display:grid;gap:7px}.judgment-row{display:flex;justify-content:space-between;align-items:center;gap:20px;padding:13px;border:1px solid var(--line);border-radius:11px;background:#fff}.judgment-row small{display:block;margin-top:4px;color:var(--muted)}.judgment-row select{min-width:130px;padding:8px;border:1px solid var(--line);border-radius:8px;background:#fff}
html,body{width:100%;max-width:100%;overflow-x:hidden}.shell,.rail,.main,.tab,.section,.section-head,.metrics,.metric,.case-grid,.case-card,.evidence-list,.evidence-row,.priority-list,.priority-list article,.share-intro,.share-grid,.share-card,.recipient-frame,.judgment-list,.judgment-row{min-width:0;max-width:100%}.rail{overflow:hidden}.nav{min-width:0;max-width:100%}.case-card h3,.case-next,.case-meta,.section-head p,.priority-list h3,.priority-list p,.judgment-row strong,.judgment-row small,.share-intro,.share-heading{overflow-wrap:anywhere}.case-meta,.share-heading{flex-wrap:wrap}.evidence-row>*{min-width:0}.table-wrap{max-width:100%;overscroll-behavior-inline:contain}.recipient-frame iframe{display:block;max-width:100%}
@media(max-width:900px){.rail{width:100%;max-width:100vw}.nav{width:100%;overflow-x:auto;overscroll-behavior-inline:contain}.main{width:100%;max-width:100vw}.filterbar{grid-template-columns:minmax(0,1fr) minmax(0,1fr)}.filterbar input{grid-column:1/-1}.section-head>*{min-width:0}}
@media(max-width:520px){.filterbar{grid-template-columns:minmax(0,1fr)}.filterbar input{grid-column:auto}.judgment-row{display:grid;grid-template-columns:minmax(0,1fr)}.judgment-row select{width:100%;min-width:0}.evidence-row{grid-template-columns:72px minmax(0,1fr) 14px}.receipt{grid-column:2}.section-head{display:block}.case-meta{align-items:flex-start}}
.carried summary{cursor:pointer;color:var(--green)}.carried small{display:block;overflow-wrap:anywhere}.carried .table-wrap{max-height:390px;overflow:auto}
[hidden]{display:none!important}
.first-look{display:grid;gap:8px;margin:22px 0}.first-look button{text-align:left;cursor:pointer;border:1px solid var(--line);background:var(--panel);border-radius:12px;padding:14px 18px;display:grid;gap:6px;line-height:1.45;overflow-wrap:anywhere}.first-look button:hover{border-color:var(--green)}.first-look small{color:var(--green);font-weight:600}
@media(max-width:600px){.nav{flex-wrap:wrap;gap:4px}.nav button{font-size:14px;padding:8px}.judgment-row{min-width:0}.command{overflow-wrap:anywhere}}
${attentionCss}${automaticCss}
</style></head><body>
<div class="print-blocker"><strong>The private review is not a share report.</strong>Use the Share tab to print a sanitized team or leadership view.</div>
<div class="shell" id="app"><aside class="rail"><div class="brand"><span class="brand-mark">h</span>honestweek</div><div class="rail-note"><span>Review window</span><strong>${esc(from)}<br>to ${esc(to)}</strong><small>${esc(report.window.timezone ?? 'Timezone unavailable')} · local only</small></div><nav class="nav" aria-label="Dashboard"><button type="button" data-tab="overview" aria-selected="true">Overview</button><button type="button" data-tab="cases" aria-selected="false">Cases</button><button type="button" data-tab="evidence" aria-selected="false">Evidence</button><button type="button" data-tab="adjudicate" aria-selected="false">Judgments</button><button type="button" data-tab="share" aria-selected="false">Share</button></nav><p class="rail-foot">Fresh local records only.<br>Missing proof is not failure.</p></aside>
<main class="main"><header class="topbar"><div><span class="kicker">${esc(report.demo ? 'Demonstration data' : 'Private · offline')}</span><h1>${esc(title)}</h1><p class="subhead">Evidence first. Decisions stay with the reviewer.</p></div><span class="privacy">No network access</span></header>
<section class="tab active" data-panel="overview">${report.limited ? '<div class="section"><strong>Partial window.</strong> Only the displayed dates fit in this run.</div>' : ''}${automaticOverview(report, automatic)}<div class="metrics">${overviewCards(report, cases)}</div>${earlierConcerns(report)}${firstLook(cases)}<section class="section"><div class="section-head"><div><span class="eyebrow">Comparable evidence</span><h2>What changed</h2><p>Rates use checked sessions as their denominator only when both windows are comparable. A different work mix can still move them.</p></div></div>${comparisonRows(report)}</section><section class="section"><div class="section-head"><div><span class="eyebrow">Attention order</span><h2>Priorities</h2></div></div>${priorityRows(report)}</section></section>
<section class="tab" data-panel="cases"><div class="section-head"><div><span class="eyebrow">Actionable review</span><h2>Cases</h2><p>These are observations to inspect, not automatic findings of failure. Filters change this private view only; exports use the complete sanitized report.</p></div></div>${attention ? attentionCases(attention, cases) : ''}<div class="filterbar"><input id="case-search" type="search" placeholder="Search notes, next steps or rules" aria-label="Search cases"><select id="project-filter" aria-label="Filter by project"><option value="">All projects</option>${(report.projects ?? []).map((project, index) => `<option value="${attention ? `project-${index + 1}` : esc(project.label)}">${esc(project.label)}</option>`).join('')}</select><select id="kind-filter" aria-label="Filter by kind"><option value="">All case types</option>${Object.entries(KIND_LABELS).map(([value,label]) => `<option value="${esc(value)}">${esc(label)}</option>`).join('')}</select><select id="state-filter" aria-label="Filter by state"><option value="">All states</option>${Object.entries(STATE_LABELS).map(([value,label]) => `<option value="${esc(value)}">${esc(label)}</option>`).join('')}</select></div><div class="case-grid" id="case-grid">${caseCards(report, cases, attention)}</div></section>
<section class="tab" data-panel="evidence"><div class="section-head"><div><span class="eyebrow">Exact receipts</span><h2>Evidence</h2><p>Current means the linked local record still supports a pass. Unread or unlinked evidence cannot establish a failure, and this view does not check live CI.</p></div></div>${evidenceRows(report)}<section class="section"><div class="section-head"><div><span class="eyebrow">Manual miss search</span><h2>Quiet-session sample</h2><p>A reproducible starting point, not a population miss-rate estimate.</p></div></div>${(report.sample ?? []).length ? `<div class="evidence-list">${report.sample.map((row) => `<div class="evidence-row"><span class="state">sample</span><strong>${esc(row.session)}</strong><span class="receipt">${esc(row.event)}</span></div>`).join('')}</div>` : '<div class="empty">No quiet session was available to sample.</div>'}</section></section>
<section class="tab" data-panel="adjudicate"><div class="section-head"><div><span class="eyebrow">Human judgment</span><h2>Which findings were useful?</h2><p class="worksheet-note">Save the worksheet before closing this page. Rerun the review with it to update the counts and exports. Use the same project and author settings.</p></div></div><section class="section">${automatic ? resumeControls(report) : ''}${judgmentRows(report, attention, automatic)}<div class="worksheet-actions"><button class="button primary" type="button" id="download-worksheet">Download judgments worksheet</button><button class="button" type="button" id="copy-worksheet">Copy worksheet</button></div><pre class="command">honestweek problems --review ${automatic ? '--auto-review ' : ''}${report.demo ? '--demo' : '--from ' + esc(from) + ' --to ' + esc(to) + ' --timezone ' + esc(report.window.timezone)}${automatic ? ' --since review.json' : ''} --judgments judgments.txt --review-out ../review-updated</pre></section><section class="section"><div class="section-head"><div><span class="eyebrow">Decision vocabulary</span><h2>Five narrow choices</h2></div></div><div class="table-wrap"><table><tbody><tr><th>useful</th><td>Real and worth attention.</td></tr><tr><th>routine</th><td>Real but ordinary.</td></tr><tr><th>wrong</th><td>The check misread the record.</td></tr><tr><th>unsure</th><td>The available record cannot settle it.</td></tr><tr><th>unjudged</th><td>No human decision yet.</td></tr></tbody></table></div></section></section>
<section class="tab" data-panel="share">${automatic ? handoffControls(report, automatic.navigation.first.map(row => row.key)) : ''}<div class="share-intro"><div><span class="eyebrow">Recipient preview</span><h2>Share the conclusion, not the private page</h2><p class="subhead">Each audience gets a separate sanitized artifact. Private project labels and case filters never carry into these exports.</p></div><aside>The review dashboard itself cannot be printed. Print and PDF actions below target only the selected sanitized report. Re-run with saved judgments before exporting a new decision state.</aside></div>${sharePanels(shares, attention ? report : null)}</section>
</main></div><dialog class="dialog" id="inspect-dialog"><div class="dialog-head"><div><span class="eyebrow">Receipt inspection</span><h3 id="dialog-title">Evidence timeline</h3></div><button type="button" id="dialog-close" aria-label="Close">×</button></div><div class="dialog-body" id="dialog-body"></div></dialog>
<script id="dashboard-data" type="application/json">${jsonForHtml(data)}</script><script>
(() => {
  'use strict';
  const data = JSON.parse(document.getElementById('dashboard-data').textContent);
  const by = (selector) => document.querySelector(selector);
  const all = (selector) => [...document.querySelectorAll(selector)];
  const cleanName = (value) => String(value || 'report').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'report';
  const download = (text, type, name) => {
    const url = URL.createObjectURL(new Blob([text], { type }));
    const a = document.createElement('a'); a.href = url; a.download = name; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const htmlText = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const showTab = (name) => {
    all('[data-tab]').forEach((button) => button.setAttribute('aria-selected', String(button.dataset.tab === name)));
    all('[data-panel]').forEach((panel) => panel.classList.toggle('active', panel.dataset.panel === name));
    history.replaceState(null, '', '#' + name);
  };
  all('[data-tab]').forEach((button) => button.addEventListener('click', () => showTab(button.dataset.tab)));
  const initial = location.hash.slice(1)${attention ? ".split('?')[0]" : ''}; if (all('[data-tab]').some((b) => b.dataset.tab === initial)) showTab(initial);

  let visibleCases = 50;
  let visibleEvidence = 100;
  ${attention ? "let attentionClassFilter = '';" : ''}${automatic ? "\n  let automaticQueueMode = 'manual';" : ''}
  const filter = () => {
    const search = by('#case-search').value.trim().toLowerCase();
    const project = by('#project-filter').value; const kind = by('#kind-filter').value; const state = by('#state-filter').value;
    let matched = 0;
    all('[data-case]').forEach((card) => {
      const matches = !((project && card.dataset.project !== project) || (kind && card.dataset.kind !== kind) || (state && card.dataset.state !== state) || (search && !card.dataset.search.includes(search))${attention ? " || (attentionClassFilter && !card.dataset.attentionClass.split(' ').includes(attentionClassFilter))" : ''});
      card.hidden = !matches || matched >= visibleCases;
      if (matches) matched += 1;
    });
    ${attention ? '' : "all('[data-priority]').forEach((row) => { row.hidden = !!project && !row.dataset.projects.split(' ').includes(encodeURIComponent(project)); });"}
    if (by('#case-count')) by('#case-count').textContent = 'Showing ' + Math.min(visibleCases, matched) + ' of ' + matched + ' matching cases';
    if (by('#more-cases')) by('#more-cases').hidden = visibleCases >= matched;
  };
  ['#case-search','#project-filter','#kind-filter','#state-filter'].forEach((id) => by(id)?.addEventListener('input', () => { ${attention ? "attentionClassFilter = ''; " : ''}visibleCases = 50; filter(); }));
  by('#more-cases')?.addEventListener('click', () => { visibleCases += 50; filter(); });
  by('#more-evidence')?.addEventListener('click', () => {
    visibleEvidence += 100;
    const rows = all('[data-evidence-row]');
    rows.forEach((row) => { row.hidden = Number(row.dataset.rowIndex) >= visibleEvidence; });
    by('#evidence-count').textContent = 'Showing ' + Math.min(visibleEvidence, rows.length) + ' of ' + rows.length;
    if (visibleEvidence >= rows.length) by('#more-evidence').hidden = true;
  });
  ${attention ? `const caseToggle = by('#attention-case-toggle');
  caseToggle?.addEventListener('change', () => { by('#attention-case-sections').hidden = !caseToggle.checked; });
  const repeatToggle = by('#attention-repeat-toggle');
  const judgmentRepeatToggle = by('#judgment-repeat-toggle');
  const applyRepeatToggle = () => all('[data-judgment-group]').forEach((group) => { group.open = !!repeatToggle?.disabled || !repeatToggle?.checked; });
  [repeatToggle, judgmentRepeatToggle].filter(Boolean).forEach((toggle) => toggle.addEventListener('change', () => {
    const checked = toggle.checked;
    [repeatToggle, judgmentRepeatToggle].filter(Boolean).forEach((other) => { other.checked = checked; });
    applyRepeatToggle();
  }));
  applyRepeatToggle();
  all('[data-attention-filter]').forEach((button) => button.addEventListener('click', () => {
    showTab('cases');
    const value = button.dataset.attentionFilter;
    by('#case-search').value = '';
    by('#project-filter').value = '';
    by('#kind-filter').value = '';
    by('#state-filter').value = '';
    attentionClassFilter = value;
    visibleCases = Number.MAX_SAFE_INTEGER; filter();
    by('#case-grid')?.scrollIntoView({ block: 'start' });
  }));
  all('[data-attention-tab]').forEach((button) => button.addEventListener('click', () => showTab(button.dataset.attentionTab)));
  ` : ''}

  const dialog = by('#inspect-dialog');
  const details = (label, value) => '<dt>' + htmlText(label) + '</dt><dd>' + htmlText(value ?? 'Not recorded') + '</dd>';
  const inspectCase = (item) => {
    by('#dialog-title').textContent = item.note;
    const referenced = new Set([item.event, item.evidenceEvent, item.laterEvent].filter(Boolean));
    const traced = (data.report.trace ?? []).filter((row) => referenced.has(row.event)).sort((a,b) => String(a.at).localeCompare(String(b.at)));
    ${attention ? `const source = (data.report.followUp ?? [])[item.sourceIndex];
    const attempts = Array.isArray(source?.attempts) ? source.attempts : [];
    const traceByEvent = new Map((data.report.trace ?? []).map((row) => [row.event, row]));
    const valueText = (value) => value == null ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value);
    const attemptPoints = attempts.filter((attempt) => attempt && typeof attempt === 'object' && attempt.event).map((attempt) => {
      const row = traceByEvent.get(attempt.event) ?? {};
      const facts = [Number.isSafeInteger(row.passed) ? row.passed + ' passed' : null,
        Number.isSafeInteger(row.failed) ? row.failed + ' failed' : null, attempt.reason ?? row.reason ? 'Reason: ' + valueText(attempt.reason ?? row.reason) : null,
        attempt.coverage ?? row.coverage ? 'Coverage: ' + valueText(attempt.coverage ?? row.coverage) : null].filter(Boolean).join(' · ');
      return [(attempt.relation ?? 'Attempt') + (attempt.result ?? attempt.state ? ' · ' + (attempt.result ?? attempt.state) : ''),
        attempt.event, attempt.at ?? row.at ?? null, facts];
    });
    ` : ''}const points = ${attention ? 'attemptPoints.length ? attemptPoints : ' : ''}traced.length ? traced.map((row) => [
      row.kind + (row.result ? ' · ' + row.result : ''), row.event, row.at,
      [Number.isSafeInteger(row.passed) ? row.passed + ' passed' : null, Number.isSafeInteger(row.failed) ? row.failed + ' failed' : null, Number.isSafeInteger(row.suitesFailed) ? row.suitesFailed + ' suites failed' : null${attention ? ", row.reason ? 'Reason: ' + valueText(row.reason) : null, row.coverage ? 'Coverage: ' + valueText(row.coverage) : null" : ''}].filter(Boolean).join(', '),
    ]) : [
      ['Observed', item.event, item.at],
      ['Evidence', item.evidenceEvent, null],
      ['Later record', item.laterEvent, null],
    ].filter((x) => x[1]);
    by('#dialog-body').innerHTML = '<div class="timeline">' + points.map((p) => '<i></i><div><strong>' + htmlText(p[0]) + '</strong><small>' + htmlText(p[1]) + (p[2] ? ' · ' + htmlText(p[2]) : '') + (p[3] ? ' · ' + htmlText(p[3]) : '') + '</small></div>').join('') + '</div><dl class="inspect-grid">' + details('State', item.state) + ${attention ? "details('Reason', source?.reason) + details('Coverage', source?.coverage) + details('Scope', valueText(source?.scope)) + " : ''}details('Project', item.project) + details('Session', item.session) + details('Next', item.next) + '</dl><div class="command">' + htmlText((() => { const w=data.report.window||{}; if(item.key){const range=data.report.demo?'--demo':'--from '+(w.from||'FROM')+' --to '+(w.to||'TO')+' --timezone '+(w.timezone||'TIMEZONE');return 'honestweek problems --finding '+item.key+' '+range;} return 'honestweek replay '+(item.session||'SESSION')+' '+(data.report.demo?'--demo':'--from '+(w.from||'FROM')+' --to '+(w.to||'TO')); })()) + '</div>';
    dialog.showModal();
  };
  const inspectEvidence = (row) => {
    by('#dialog-title').textContent = row.kind + (row.claimKind ? ' · ' + row.claimKind : '');
    by('#dialog-body').innerHTML = '<dl class="inspect-grid">' + details('State', row.state) + details('Change', row.change) + details('Observed', row.at) + details('Session', row.sessionId ?? 'Git') + details('Event', row.stepId) + details('Backing event', row.backingStepId) + details('Reason', row.reason) + details('Commit', row.receipt?.sha) + '</dl>';
    dialog.showModal();
  };
  ${automatic ? `const evidenceNode = (name, text, className = '') => {
    const node = document.createElement(name);
    if (className) node.className = className;
    node.textContent = String(text ?? 'Not recorded');
    return node;
  };
  const appendEvidenceDetail = (list, label, value) => {
    list.append(evidenceNode('dt', label), evidenceNode('dd', value));
  };
  ${navigationScript}
  const inspectJudgmentEvidence = (key, source) => {
    const path = data.judgmentEvidence?.[key];
    if (!path) return;
    all('[data-return-focus="true"]').forEach((node) => delete node.dataset.returnFocus);
    source.dataset.returnFocus = 'true';
    by('#dialog-title').textContent = linkedByKey.has(key) ? 'Linked evidence' : 'Evidence for ' + path.context.pattern;
    const body = by('#dialog-body');
    body.replaceChildren();
    const group = linkedByKey.get(key);
    if (group) groupPicker(body, group, key, source);
    body.append(evidenceNode('p', path.finding.note));
    body.append(evidenceNode('p', 'This is a rule summary. The original message text stays in your local history. If the wording matters, check the source before deciding.', 'evidence-limit'));
    const timeline = document.createElement('div'); timeline.className = 'timeline';
    const events = group?.timeline ?? path.timeline;
    if (!events.length) {
      timeline.append(evidenceNode('p', 'No linked evidence event was recorded. The replay command below is the available inspection path.'));
    }
    for (const point of events) {
      timeline.append(document.createElement('i'));
      const copy = document.createElement('div');
      copy.append(evidenceNode('strong', point.role));
      copy.append(evidenceNode('small', [point.event, point.at, point.detail].filter(Boolean).join(' · ')));
      timeline.append(copy);
    }
    body.append(timeline);
    const context = document.createElement('dl'); context.className = 'inspect-grid';
    decisionTools(body, key);
    appendEvidenceDetail(context, 'Automatic route', path.context.disposition);
    appendEvidenceDetail(context, 'Routing reason', path.context.reason);
    appendEvidenceDetail(context, 'Source', path.context.source);
    appendEvidenceDetail(context, 'Project', path.context.project);
    appendEvidenceDetail(context, 'Session', path.finding.session);
    appendEvidenceDetail(context, 'Finding', path.finding.key);
    appendEvidenceDetail(context, 'Rule version', path.context.version);
    body.append(context);
    body.append(evidenceNode('p', 'Later evidence is shown as context. It does not make an earlier claim true or establish recovery by itself.', 'evidence-limit'));
    if (path.openSource) {
      body.append(evidenceNode('p', 'Open the source turn locally. Run this command from the same project with the original settings. Review private text only on your own screen.'));
      const copy = evidenceNode('button', 'Copy source command', 'button');
      copy.type = 'button';
      copy.addEventListener('click', async () => {
        try { await navigator.clipboard.writeText(path.openSource); copy.textContent = 'Command copied'; }
        catch { copy.textContent = 'Select the command below to copy it'; }
      });
      body.append(copy, evidenceNode('div', path.openSource, 'command'));
    } else {
      body.append(evidenceNode('div', path.command, 'command'));
    }
    if (!dialog.open) dialog.showModal();
    dialog.scrollTop = 0;
    body.scrollTop = 0;
  };
  all('[data-inspect-judgment-key],[data-automatic-open-evidence-key]').forEach((button) => button.addEventListener('click', () =>
    inspectJudgmentEvidence(button.dataset.inspectJudgmentKey ?? button.dataset.automaticOpenEvidenceKey, button)));
  ` : ''}all('.inspect').forEach((button) => button.addEventListener('click', () => {
    const index = Number(button.dataset.inspectIndex);
    ${attention ? `if (button.dataset.inspectKind === 'case') {
      all('.attention-focus').forEach((node) => node.classList.remove('attention-focus'));
      button.classList.add('attention-focus');
      button.dataset.returnFocus = 'true';
      history.replaceState(null, '', '#cases?focus=' + index);
    }
    ` : ''}button.dataset.inspectKind === 'case' ? inspectCase(data.cases[index]) : inspectEvidence(data.report.verification.rows[index]);
  }));
  by('#dialog-close').addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', (event) => { if (event.target === dialog) dialog.close(); });
  ${automatic ? "dialog.addEventListener('cancel', () => { /* Escape uses the native dialog close path. */ });\n  " : ''}${attention || automatic ? `dialog.addEventListener('close', () => {
    const source = by('[data-return-focus="true"]');
    if (source) { delete source.dataset.returnFocus; source.focus(); }
  });
  ` : ''}${attention ? `
  const focusParam = new URLSearchParams(location.hash.split('?')[1] ?? '').get('focus');
  if (focusParam !== null && /^\\d+$/.test(focusParam)) {
    const index = Number(focusParam); visibleCases = Math.max(visibleCases, index + 1); filter();
    const source = by('[data-attention-case-index="' + index + '"]') ?? by('[data-case-index="' + index + '"] .inspect');
    if (source) { showTab('cases'); source.click(); }
  }
  ` : ''}

  by('#judgment-search')?.addEventListener('input', (e) => {
    const q = e.target.value.trim().toLowerCase();
    all('.judgment-row').forEach((row) => { row.hidden = !row.querySelector('span').textContent.toLowerCase().includes(q); });
  });
  ${attention ? `const filterJudgments = () => {
    const q = by('#judgment-search')?.value.trim().toLowerCase() ?? '';
    const project = by('#judgment-project-filter')?.value ?? '';
    ${automatic ? `const disposition = by('#automatic-disposition-filter')?.value ?? '';
    const queue = by('#automatic-audit-filter')?.value ?? automaticQueueMode;
    const automaticMatches = (row) => (!disposition || row.dataset.automaticDisposition === disposition) &&
      (queue === 'all' || (queue === 'manual' && row.dataset.automaticManual === 'true') ||
       (queue === 'audit' && row.dataset.automaticAudit === 'true') ||
       (queue === 'set-aside' && row.dataset.automaticManual === 'false' && row.dataset.automaticDisposition === 'informational') ||
       (queue === 'priority' && row.dataset.automaticManual === 'true' && row.dataset.severity === 'look') ||
       (queue === 'notes' && row.dataset.automaticManual === 'true' && row.dataset.severity === 'note') ||
       (queue === 'reviewed' && row.dataset.automaticSource === 'human'));
    ` : ''}all('[data-judgment-group]').forEach((group) => {
      const members = [...group.querySelectorAll('.judgment-row')];
      for (const row of members) row.hidden = !!q && !row.dataset.search.includes(q);${automatic ? '\n      for (const row of members) if (!row.hidden && !automaticMatches(row)) row.hidden = true;' : ''}
      const matches = members.some(row => !row.hidden) && (!project || group.dataset.projectId === project);
      group.hidden = !matches;
      ${automatic ? "const countLabel = group.querySelector('[data-group-count]');\n      if (countLabel) countLabel.textContent = members.filter(row => !row.hidden).length + ' of ' + members.length + ' matching · ' + (group.dataset.decision || 'unjudged');\n      " : ''}if (matches && (q || project)) group.open = true;
      else if (matches) group.open = !!repeatToggle?.disabled || !repeatToggle?.checked;
    });
    all('.judgment-list > .judgment-row').forEach((row) => {
      row.hidden = !((!q || row.dataset.search.includes(q)) && (!project || row.dataset.projectId === project));${automatic ? '\n      if (!row.hidden && !automaticMatches(row)) row.hidden = true;' : ''}
    });
  };
  by('#judgment-search')?.addEventListener('input', filterJudgments);
  by('#judgment-project-filter')?.addEventListener('input', filterJudgments);
  ${automatic ? `by('#automatic-disposition-filter')?.addEventListener('input', filterJudgments);
  by('#automatic-audit-filter')?.addEventListener('input', (event) => {
    automaticQueueMode = event.target.value;
    all('[data-automatic-queue]').forEach((button) => button.setAttribute('aria-pressed', String(button.dataset.automaticQueue === automaticQueueMode)));
    filterJudgments();
  });
  const openAutomaticQueue = (name) => {
    automaticQueueMode = name;
    if (by('#judgment-search')) by('#judgment-search').value = '';
    if (by('#judgment-project-filter')) by('#judgment-project-filter').value = '';
    if (by('#automatic-disposition-filter')) by('#automatic-disposition-filter').value = '';
    if (by('#automatic-audit-filter')) by('#automatic-audit-filter').value = name;
    all('[data-automatic-queue]').forEach((button) => button.setAttribute('aria-pressed', String(button.dataset.automaticQueue === name)));
    showTab('adjudicate');
    filterJudgments();
    by('[data-panel="adjudicate"]')?.scrollIntoView({ block: 'start' });
  };
  all('[data-automatic-queue]').forEach((button) => button.addEventListener('click', () => openAutomaticQueue(button.dataset.automaticQueue)));
  all('[data-automatic-open-key]').forEach((button) => button.addEventListener('click', () => {
    openAutomaticQueue('all');
    by('#judgment-search').value = button.dataset.automaticOpenKey;
    filterJudgments();
    by('[data-automatic-key="' + button.dataset.automaticOpenKey + '"] [data-judgment]')?.focus();
  }));
  filterJudgments();
  ` : ''}const bucketFields = ['projectId', 'session', 'pattern', 'version', 'severity', 'decision'];
  const sameBucket = (a, b) => bucketFields.every((field) => a.dataset[field] === b.dataset[field]);
  const refreshGroup = (group) => {
    const members = [...group.querySelectorAll('.judgment-row')];
    group.dataset.search = members.map((member) => member.dataset.search).join(' ');
    const label = group.querySelector('[data-group-count]');
    if (label) label.textContent = members.length + ' finding' + (members.length === 1 ? '' : 's') + ' · ' + (group.dataset.decision || 'unjudged');
    if (members.length < 2) { group.replaceWith(...members); return; }
    const dates = members.map(member => member.dataset.day).sort();
    group.querySelector('summary small').textContent = members[0].dataset.projectName + ' · ' + dates[0] + ' to ' + dates.at(-1);
  };
  ` : ''}
  by('#download-worksheet')?.addEventListener('click', () => download(data.worksheetText, 'text/plain;charset=utf-8', 'judgments.txt'));
  by('#copy-worksheet')?.addEventListener('click', async (event) => { try { await navigator.clipboard.writeText(data.worksheetText); event.currentTarget.textContent = 'Copied'; } catch { event.currentTarget.textContent = 'Copy unavailable'; } });
  all('[data-judgment]').forEach((select) => select.addEventListener('change', () => {
    const key = select.dataset.key; const version = select.dataset.version;
    data.worksheetText = data.worksheetText.split(/\\r?\\n/).map((line) => {
      const parts = line.trim().split(/\\s+/);
      return parts[0] === key && parts[2] === version ? key + ' ' + select.value + ' ' + version : line;
    }).join('\\n');
    all('[data-judgment]').filter((other) => other.dataset.key === key).forEach((other) => { other.value = select.value; });
    ${attention ? `const row = select.closest('.judgment-row');
    const oldGroup = row?.closest('[data-judgment-group]');
    if (row) row.dataset.decision = select.value;
    if (oldGroup && oldGroup.dataset.decision !== select.value) {
      oldGroup.after(row);
      refreshGroup(oldGroup);
    }
    if (row && !row.closest('[data-judgment-group]') && /^[a-p]{24}$/.test(row.dataset.version)
        && ['cache-miss', 'oversized-tool-output', 'overthinking'].includes(row.dataset.pattern)) {
      let target = all('[data-judgment-group]').find((candidate) => sameBucket(candidate, row));
      if (!target) {
        const peer = all('.judgment-list > .judgment-row').find((candidate) => candidate !== row && sameBucket(candidate, row));
        if (peer) {
          target = document.createElement('details');
          target.className = 'judgment-group';
          target.dataset.judgmentGroup = '';
          target.innerHTML = '<summary><span><strong></strong><small></small></span><span data-group-count></span></summary><div class="judgment-members"></div>';
          target.querySelector('strong').textContent = row.dataset.pattern;
          peer.before(target);
          for (const field of bucketFields) target.dataset[field] = row.dataset[field];
          target.querySelector('.judgment-members').append(peer);
        }
      }
      if (target) { target.querySelector('.judgment-members').append(row); refreshGroup(target); }
    }
    filterJudgments();
    const destination = row?.closest('[data-judgment-group]');
    if (destination) destination.open = true;
    select.focus();
    ` : ''}
  }));
  data.shares.forEach((share, index) => { const frame = document.querySelector('[data-share-frame="' + index + '"]'); if (frame) frame.srcdoc = share.html; });
  all('[data-share-action]').forEach((button) => button.addEventListener('click', () => {
    const share = data.shares[Number(button.dataset.shareIndex)]; const base = 'honestweek-' + cleanName(share.id);
    if (button.dataset.shareAction === 'html') download(share.html, 'text/html;charset=utf-8', base + '.html');
    if (button.dataset.shareAction === 'markdown') download(share.markdown, 'text/markdown;charset=utf-8', base + '.md');
    if (button.dataset.shareAction === 'print') {
      const frame = document.querySelector('[data-share-frame="' + button.dataset.shareIndex + '"]');
      frame.contentWindow.focus(); frame.contentWindow.print();
    }
  }));
${automatic ? resumeScript + handoffScript : ''}})();
</script></body></html>`;
}
