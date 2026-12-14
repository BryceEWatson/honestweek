// Recipient reports are rebuilt from a small allowlist. They never copy prose or identifiers
// from the private review, even when that review has already passed through the redactor.

import { reviewDisposition } from './disposition.mjs';

const ROW_KINDS = new Set(['claim', 'test-result', 'merged-pr']);
const ROW_STATES = new Set(['current', 'stale', 'failed', 'unread', 'unlinked']);
const FOLLOW_UP_KINDS = new Set(['review-claim', 'landing-gap', 'failed-claim', 'unchecked', 'stale', 'premature-stop', 'failed-recovery', 'scope']);
const FOLLOW_UP_STATES = new Set(['open', 'recovered', 'uncertain']);
const DECISIONS = new Set(['unjudged', 'useful', 'routine', 'wrong', 'unsure']);
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const HEX = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const LETTER_HASH = /^[a-p]{16}$/;

const ROW_LABEL = {
  claim: 'Completion claims',
  'test-result': 'Local check runs',
  'merged-pr': 'Local landing records',
};

const STATE_LABEL = {
  current: 'Current local support', stale: 'Historical or stale support', failed: 'Failed check',
  unread: 'Unread result', unlinked: 'Missing local link',
};

const FOLLOW_UP = {
  'review-claim': {
    label: 'A claim or delivery step warrants review',
    action: 'Compare the check result and the revision before relying on the reported outcome.',
  },
  'landing-gap': {
    label: 'A landing has no test in its linked sessions',
    action: 'Check the pull request and remote checks before concluding that testing was missed.',
  },
  'failed-claim': {
    label: 'Claim followed a failed check',
    action: 'Verify a passing check before repeating the success claim.',
  },
  unchecked: {
    label: 'Claim lacks a readable local result',
    action: 'Link a local check result, or state that the outcome is unknown.',
  },
  stale: {
    label: 'Claim relies on a check that may not cover the current revision',
    action: 'Check the revision and confirm that the result still applies.',
  },
  'premature-stop': {
    label: 'Possible interruption or unfinished work',
    action: 'Check whether work was paused intentionally before resuming.',
  },
  'failed-recovery': {
    label: 'Follow-up on a failed check',
    action: 'Reproduce the recovery path and record a passing recheck.',
  },
  scope: {
    label: 'Recorded work warrants a scope review',
    action: 'Compare the completed work with the authorized scope and record unresolved differences.',
  },
};

const FOLLOW_UP_OUTCOME = {
  open: 'The local record shows an unresolved follow-up.',
  recovered: 'A later current local check supplies recovery evidence; a later edit can make it stale.',
  uncertain: 'The local record cannot settle the outcome.',
};

const safeCount = (value) => Number.isSafeInteger(value) && value >= 0 ? value : 0;
const safeDay = (value) => typeof value === 'string' && ISO_DAY.test(value) ? value : null;
const safeTime = (value) => typeof value === 'string' && ISO_TIME.test(value) && !Number.isNaN(Date.parse(value)) ? value : null;
const esc = (value) => String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function receiptKey(receipt) {
  if (!receipt || typeof receipt !== 'object') return null;
  if (receipt.kind === 'git-commit' && typeof receipt.sourceId === 'string' && receipt.sourceId && HEX.test(receipt.sha ?? '')) {
    return JSON.stringify(['git', receipt.sourceId, receipt.sha]);
  }
  if (receipt.kind === 'log-record' && typeof receipt.sourceId === 'string' && receipt.sourceId
      && Number.isSafeInteger(receipt.offset) && receipt.offset >= 0
      && Number.isSafeInteger(receipt.length) && receipt.length > 0
      && LETTER_HASH.test(receipt.digest ?? '')) {
    return JSON.stringify(['log', receipt.sourceId, receipt.offset, receipt.length, receipt.digest]);
  }
  return null;
}

function evidenceRows(report) {
  const rows = [];
  for (const [index, row] of (report?.verification?.rows ?? []).entries()) {
    const receipt = receiptKey(row?.receipt);
    if (!ROW_KINDS.has(row?.kind) || !ROW_STATES.has(row?.state) || !receipt) continue;
    rows.push({
      kind: row.kind,
      state: row.state,
      at: safeTime(row.at),
      receipt,
      index: index + 1,
      session: row.sessionId,
      stepId: typeof row.stepId === 'string' ? row.stepId : null,
    });
  }
  return rows;
}

function evidenceGroups(rows, prefix) {
  const groups = [];
  for (const kind of ROW_KINDS) {
    for (const state of ROW_STATES) {
      const members = rows.filter((row) => row.kind === kind && row.state === state);
      if (!members.length) continue;
      const dates = members.map((row) => row.at).filter(Boolean).sort();
      groups.push({
        ref: prefix + (groups.length + 1),
        kind,
        state,
        observations: members.length,
        receipts: new Set(members.map((row) => row.receipt)).size,
        latest: dates.at(-1)?.slice(0, 10) ?? null,
        receiptKeys: new Set(members.map((row) => row.receipt)),
      });
    }
  }
  return groups;
}

// Only the private preview receives this crosswalk. References are local to one report.
export function recipientAccounting(report) {
  const rows = evidenceRows(report);
  const total = report.verification.rows?.length ?? 0;
  const groups = evidenceGroups(rows, 'E').map((group, i) => ({
    team: group.ref, leadership: 'L' + (i + 1),
    rows: rows.filter(r => r.kind === group.kind && r.state === group.state).map(r => r.index),
  }));
  return { total, included: rows.length, omitted: total - rows.length, groups };
}

function followUpGroups(report, rows, evidence) {
  const byStep = new Map();
  for (const row of rows) {
    if (!row.stepId) continue;
    if (!byStep.has(row.stepId)) byStep.set(row.stepId, []);
    byStep.get(row.stepId).push(row);
  }
  function matching(item, event) {
    const candidates = byStep.get(event) ?? [];
    return candidates.filter(row => row.session == null || row.session === item.session);
  }
  const groups = new Map();
  for (const raw of report?.followUp ?? []) {
    const item = reviewDisposition(raw);
    if (!FOLLOW_UP_KINDS.has(item?.kind) || !FOLLOW_UP_STATES.has(item?.state)) continue;
    const retries = matching(item, item.laterEvent).filter(r => r.kind === 'test-result');
    const retry = item.kind === 'failed-recovery' && item.state === 'open' && retries.length === 1 ? retries[0].state : null;
    const qualification = item !== raw ? item.qualification : null;
    const key = [item.kind, item.state, retry, qualification].join(':');
    if (!groups.has(key)) groups.set(key, { kind: item.kind, state: item.state, qualification: qualification ? { note: item.note, next: item.next } : null, retry, count: 0, linked: 0, receipts: new Set() });
    const group = groups.get(key);
    group.count++;
    const caseReceipts = new Set();
    for (const field of ['event', 'evidenceEvent', 'laterEvent']) {
      const candidates = matching(item, item[field]);
      const receipts = new Set(candidates.map(row => row.receipt));
      if (receipts.size === 1) caseReceipts.add(candidates[0].receipt);
    }
    if (caseReceipts.size) group.linked++;
    for (const receipt of caseReceipts) group.receipts.add(receipt);
  }
  const order = { open: 0, uncertain: 1, recovered: 2 };
  return [...groups.values()].sort((a, b) => order[a.state] - order[b.state]
    || [...FOLLOW_UP_KINDS].indexOf(a.kind) - [...FOLLOW_UP_KINDS].indexOf(b.kind)).map((group) => {
      const refs = evidence.filter((entry) => [...group.receipts].some((receipt) => entry.receiptKeys.has(receipt))).map((entry) => entry.ref);
      return {
        ...group,
        refs,
        linkage: group.linked + ' of ' + group.count + ' linked to verification rows',
      };
    });
}

function judgmentCounts(report) {
  const counts = Object.fromEntries([...DECISIONS].map((decision) => [decision, 0]));
  for (const finding of report?.findings ?? []) if (DECISIONS.has(finding?.decision)) counts[finding.decision]++;
  return counts;
}

function normalized(report, prefix) {
  const rows = evidenceRows(report);
  const evidence = evidenceGroups(rows, prefix);
  const judgments = judgmentCounts(report);
  const from = safeDay(report?.window?.from);
  const to = safeDay(report?.window?.to);
  const limited = report?.limited === true;
  return {
    demo: report?.demo === true,
    from,
    to,
    period: from && to ? from + ' to ' + to : 'Configured review window',
    createdAt: safeTime(report?.createdAt),
    limited,
    sessions: Number.isSafeInteger(report?.sessions) && report.sessions >= 0 ? report.sessions : 'Unavailable',
    toolCalls: Number.isSafeInteger(report?.toolCalls) && report.toolCalls >= 0 ? report.toolCalls : 'Unavailable',
    unreadMessages: safeCount(report?.verification?.counts?.unreadMessages),
    missingReceipts: safeCount(report?.verification?.counts?.missingReceipts),
    unreadableRepos: safeCount(report?.git?.unreadable),
    skippedOutside: safeCount(report?.skipped?.outsideConfiguredRepos),
    statusUnchecked: safeCount(report?.statusCounts?.unchecked),
    statusUndetectable: safeCount(report?.statusCounts?.undetectable),
    rows,
    evidence,
    followUps: followUpGroups(report, rows, evidence),
    judgments,
  };
}

function outcomeFor(item) {
  if (item.qualification) return item.qualification.note;
  if (item.retry === 'failed') return 'The latest matching retry also failed.';
  if (item.retry === 'stale') return 'A matching retry passed before a later edit.';
  if (item.retry === 'unread') return 'The latest matching retry had no readable result.';
  return FOLLOW_UP_OUTCOME[item.state];
}

function actionFor(item) {
  if (item.qualification) return item.qualification.next;
  if (item.state === 'recovered') return 'Retain the later passing result with the original observation.';
  if (item.retry === 'failed') return 'Inspect the repeated failures and verify a correction.';
  if (item.retry === 'stale') return 'Recheck the edited work before relying on the earlier pass.';
  if (item.retry === 'unread') return 'Collect the final output of the retry.';
  if (item.state === 'uncertain' && item.kind === 'failed-recovery') return 'Check which run, if any, tested the same work.';
  return FOLLOW_UP[item.kind].action;
}
const failedChecks = (data) => data.rows.filter((r) => r.kind === 'test-result' && r.state === 'failed').length;
const stateCount = (data, state) => data.rows.filter((row) => row.state === state).length;
const activeFollowUps = (data) => data.followUps.filter((item) => item.state !== 'recovered').reduce((sum, item) => sum + item.count, 0);
const allFollowUps = (data) => data.followUps.reduce((sum, item) => sum + item.count, 0);
const followUpCount = (data, state) => data.followUps.filter((item) => item.state === state).reduce((sum, item) => sum + item.count, 0);
const refs = (values) => values.length ? values.join(', ') : 'None';

function limitations(data) {
  const lines = [
    'This is an offline snapshot of local records. It does not read current remote CI or production state.',
    'Missing, unreadable, stale, or unlinked proof is not evidence that work failed.',
    'The failed test count covers test summaries. Separate follow-ups can also include a recorded build, lint or type check. A matching later pass must cover work without a subsequent recorded edit.',
    'Counts describe this period only. Earlier concerns remain in the private review when a comparison is available.',
    'Observations can overlap. A failed run can also be linked to a claim. A later pass does not validate the original claim.',
    'Detector accuracy and severity are separate. Human judgment remains necessary before acting on a finding.',
    'This export omits source identifiers, raw notes, transcript text, paths, commit hashes, client information, and detector version identifiers.',
    'Report-local evidence references point to aggregate receipt groups. Source-level review stays in the private dashboard.',
    'Some follow-ups are event-only traces in the private review. This export references only verification-row receipts, so those cases show no verification link.',
  ];
  if (data.limited) lines.push('The configured review window was partial, so its counts are not a complete period estimate.');
  if (data.unreadMessages) lines.push(data.unreadMessages + ' messages lacked readable text and could not contribute claim evidence.');
  if (data.missingReceipts) lines.push(data.missingReceipts + ' observations lacked a usable receipt and were excluded from evidence groups.');
  if (data.unreadableRepos) lines.push(data.unreadableRepos + ' configured repositories were unavailable to the local Git census.');
  if (data.skippedOutside) lines.push(data.skippedOutside + ' source logs outside configured repositories were skipped.');
  if (data.statusUnchecked || data.statusUndetectable) lines.push(data.statusUnchecked + ' checks did not run and ' + data.statusUndetectable + ' conditions cannot be established from logs.');
  return lines;
}

function markdownTable(headers, rows) {
  const out = ['| ' + headers.join(' | ') + ' |', '| ' + headers.map(() => '---').join(' | ') + ' |'];
  for (const row of rows) out.push('| ' + row.join(' | ') + ' |');
  return out.join('\n');
}

function teamMarkdown(data) {
  const judgmentRows = [
    ['Reviewer labeled useful', data.judgments.useful],
    ['Reviewer labeled routine', data.judgments.routine],
    ['Reviewer labeled wrong', data.judgments.wrong],
    ['Unjudged or reviewer unsure', data.judgments.unsure + data.judgments.unjudged],
  ];
  const evidenceRows = data.evidence.map((item) => [item.ref, ROW_LABEL[item.kind], STATE_LABEL[item.state], item.observations, item.receipts, item.latest ?? 'Date unavailable']);
  const actionRows = data.followUps.map((item) => [FOLLOW_UP[item.kind].label, outcomeFor(item), item.count, actionFor(item), refs(item.refs), item.linkage]);
  const lines = ['# ' + (data.demo ? 'Made-up example: ' : '') + 'Engineering verification report', '', '**Review period:** ' + data.period,
    '', 'This sanitized report summarizes ' + allFollowUps(data) + ' follow-up observations and ' + data.rows.length + ' receipt-bearing evidence rows. It contains no source-level text or identifiers.',
    '', '## Measures', '', markdownTable(['Measure', 'Count'], [
      ['Sessions checked', data.sessions], ['Tool calls checked', data.toolCalls], ['Open or uncertain observations', activeFollowUps(data)],
      ['Current evidence rows', stateCount(data, 'current')], ['Stale evidence rows', stateCount(data, 'stale')],
      ['Failed test runs', failedChecks(data)], ['Unread or unlinked rows', stateCount(data, 'unread') + stateCount(data, 'unlinked')],
    ]), '', '## Action and recovery', ''];
  lines.push(actionRows.length ? markdownTable(['Observation', 'Outcome', 'Items', 'Action', 'Local evidence', 'Verification linkage'], actionRows)
    : 'No allowlisted follow-up observations were present. This does not establish a clean run.');
  lines.push('', '## Factual accuracy and actionability', '', markdownTable(['Recorded reviewer decision', 'Findings'], judgmentRows),
    '', 'These are recorded reviewer labels, not independent truth. A finding labeled real can still be routine. An unresolved finding is not counted as either correct or wrong.',
    '', '## Aggregated evidence receipts', '');
  lines.push(evidenceRows.length ? markdownTable(['Reference', 'Record type', 'State', 'Observations', 'Distinct receipts', 'Latest (UTC)'], evidenceRows)
    : 'No receipt-bearing event rows were available.');
  lines.push('', 'References in this report are local aggregate labels, not source identifiers.', '', '## Limitations', '', ...limitations(data).map((line) => '- ' + line), '');
  return lines.join('\n');
}

function leadershipMarkdown(data) {
  const reviewerLabeled = data.judgments.useful + data.judgments.routine + data.judgments.wrong;
  const lines = ['# ' + (data.demo ? 'Made-up example: ' : '') + 'Leadership verification brief', '', '**Review period:** ' + data.period,
    '', followUpCount(data, 'open') + ' follow-up items are open, ' + followUpCount(data, 'uncertain') + ' are uncertain, and ' + followUpCount(data, 'recovered') + ' have a matching pass that is still current.',
    '', '## Outcome measures', '', markdownTable(['Measure', 'Count'], [
      ['Sessions checked', data.sessions], ['Receipt-bearing evidence rows', data.rows.length],
      ['Open follow-ups', followUpCount(data, 'open')], ['Uncertain follow-ups', followUpCount(data, 'uncertain')],
      ['Failed test runs', failedChecks(data)], ['Historical or stale evidence rows', stateCount(data, 'stale')],
      ['Findings with a recorded reviewer label', reviewerLabeled], ['Unjudged or reviewer unsure', data.judgments.unsure + data.judgments.unjudged],
    ]), '', '## What changes next', ''];
  const active = data.followUps.filter((item) => item.state !== 'recovered');
  lines.push(active.length ? active.map((item) => '- ' + outcomeFor(item) + ' ' + actionFor(item) + ' (' + item.count + ' items; ' + item.linkage.toLowerCase() + '.)').join('\n')
    : 'No allowlisted follow-up action is recorded. This does not establish that the reviewed work is complete.');
  lines.push('', '## Confidence boundary', '', 'The verifier reports what local records support. It cannot guarantee intent, business impact, current remote state, or the absence of problems outside its checks.',
    '', ...limitations(data).map((line) => '- ' + line), '');
  return lines.join('\n');
}

function renderHtml(title, subtitle, data, audience) {
  const actionRows = data.followUps.map((item) => `<tr><td><strong>${esc(FOLLOW_UP[item.kind].label)}</strong><span>${esc(outcomeFor(item))}</span></td><td>${item.count}</td><td>${esc(actionFor(item))}</td><td>${esc(refs(item.refs))}<span>${esc(item.linkage)}</span></td></tr>`).join('');
  const evidenceRows = data.evidence.map((item) => `<tr><td><strong>${esc(item.ref)}</strong></td><td>${esc(ROW_LABEL[item.kind])}</td><td>${esc(STATE_LABEL[item.state])}</td><td>${item.observations}</td><td>${item.receipts}</td><td>${esc(item.latest ?? 'Date unavailable')}</td></tr>`).join('');
  const leadership = audience === 'leadership';
  const cards = leadership
    ? [['Open follow-ups', followUpCount(data, 'open')], ['Uncertain follow-ups', followUpCount(data, 'uncertain')], ['Current matching passes', followUpCount(data, 'recovered')], ['Evidence rows', data.rows.length]]
    : [['Sessions checked', data.sessions], ['Open follow-ups', followUpCount(data, 'open')], ['Uncertain follow-ups', followUpCount(data, 'uncertain')], ['Failed test runs', failedChecks(data)]];
  const cardHtml = cards.map(([label, value]) => `<div class="card"><strong>${value}</strong><span>${esc(label)}</span></div>`).join('');
  const details = leadership ? `<section><h2>What changes next</h2>${data.followUps.filter((x) => x.state !== 'recovered').length
    ? `<ul>${data.followUps.filter((x) => x.state !== 'recovered').map((item) => `<li>${esc(outcomeFor(item))} ${esc(actionFor(item))} <span>${item.count} items; ${esc(item.linkage.toLowerCase())}.</span></li>`).join('')}</ul>`
    : '<p>No allowlisted follow-up action is recorded. This does not establish that the reviewed work is complete.</p>'}</section>`
    : `<section><h2>Action and recovery</h2>${actionRows ? `<div class="table"><table><thead><tr><th>Observation</th><th>Items</th><th>Action</th><th>Local evidence</th></tr></thead><tbody>${actionRows}</tbody></table></div>` : '<p>No allowlisted follow-up observations were present. This does not establish a clean run.</p>'}</section>
      <section><h2>Factual accuracy and actionability</h2><div class="cards small"><div class="card"><strong>${data.judgments.useful + data.judgments.routine}</strong><span>Reviewer labeled useful or routine</span></div><div class="card"><strong>${data.judgments.wrong}</strong><span>Reviewer labeled wrong</span></div><div class="card"><strong>${data.judgments.useful}</strong><span>Reviewer labeled useful</span></div><div class="card"><strong>${data.judgments.unsure + data.judgments.unjudged}</strong><span>Unjudged or reviewer unsure</span></div></div><p>These are recorded reviewer labels, not independent truth. An unresolved finding is not counted as either correct or wrong.</p></section>
      <section><h2>Aggregated evidence receipts</h2>${evidenceRows ? `<div class="table"><table><thead><tr><th>Reference</th><th>Record type</th><th>State</th><th>Rows</th><th>Receipts</th><th>Latest (UTC)</th></tr></thead><tbody>${evidenceRows}</tbody></table></div>` : '<p>No receipt-bearing event rows were available.</p>'}<p>References are local aggregate labels, not source identifiers.</p></section>`;
  const limitHtml = limitations(data).map((line) => `<li>${esc(line)}</li>`).join('');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>${esc(title)}</title><style>
:root{color-scheme:light;--ink:#13231d;--muted:#5d6d66;--paper:#f7f8f3;--card:#fff;--line:#d8ded8;--accent:#176b50;--soft:#e6f2ec}*{box-sizing:border-box}body{margin:0;background:var(--paper);color:var(--ink);font:15px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif}main{max-width:1100px;margin:auto;padding:56px 28px 80px}header{border-top:6px solid var(--accent);padding:28px 0 34px}p{max-width:75ch}h1{font-size:clamp(2rem,5vw,4.2rem);line-height:1.02;letter-spacing:-.04em;margin:.15em 0}h2{font-size:1.35rem;margin:0 0 18px}section{margin:38px 0}.eyebrow,.period{color:var(--accent);font-weight:700;text-transform:uppercase;letter-spacing:.08em;font-size:.78rem}.lede{font-size:1.15rem;color:var(--muted)}.cards{display:grid;grid-template-columns:repeat(4,1fr);gap:12px}.cards.small{grid-template-columns:repeat(4,1fr)}.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:20px}.card strong{display:block;font-size:2rem;line-height:1}.card span,td span,li span{display:block;color:var(--muted);font-size:.88rem;margin-top:6px}.table{overflow:auto;background:var(--card);border:1px solid var(--line);border-radius:14px}table{width:100%;border-collapse:collapse;min-width:680px}th,td{text-align:left;padding:14px 16px;border-bottom:1px solid var(--line);vertical-align:top}th{background:var(--soft);font-size:.76rem;text-transform:uppercase;letter-spacing:.06em}tr:last-child td{border-bottom:0}ul{padding-left:1.2rem}li{margin:.65rem 0}.foot{border-top:1px solid var(--line);padding-top:22px;color:var(--muted);font-size:.9rem}.print-note{display:none}
@media(max-width:760px){main{padding:30px 18px 60px}.cards,.cards.small{grid-template-columns:repeat(2,1fr)}h1{font-size:2.6rem}}
@media print{body{background:#fff;font-size:10pt}main{max-width:none;padding:0}header{padding-top:18px}.card,.table{break-inside:avoid;border-color:#aaa}.cards{grid-template-columns:repeat(4,1fr)}section{margin:24px 0}.print-note{display:block}.no-print{display:none}a{color:inherit}}
</style></head><body><main><header><div class="eyebrow">${esc(subtitle)}</div><h1>${esc(title)}</h1><p class="period">${esc(data.period)}</p><p class="lede">${leadership ? `${activeFollowUps(data)} follow-up observations are open or uncertain. The report separates local evidence from claims the record cannot settle.` : `This sanitized report summarizes ${allFollowUps(data)} follow-up observations and ${data.rows.length} receipt-bearing evidence rows.`}</p></header>
<section aria-label="Key measures"><div class="cards">${cardHtml}</div></section>${details}
<section><h2>${leadership ? 'Confidence boundary' : 'Limitations'}</h2>${leadership ? '<p>The verifier reports what local records support. It cannot guarantee intent, business impact, current remote state, or the absence of problems outside its checks.</p>' : ''}<ul>${limitHtml}</ul></section>
<p class="foot">Prepared as a local sanitized preview. Printing uses the same content.</p></main></body></html>`;
}

export function shareReports(report) {
  const team = normalized(report, 'E');
  const leadership = normalized(report, 'L');
  const teamMd = teamMarkdown(team);
  const leadershipMd = leadershipMarkdown(leadership);
  const teamTitle = (team.demo ? 'Made-up example: ' : '') + 'Engineering verification report';
  const leadershipTitle = (leadership.demo ? 'Made-up example: ' : '') + 'Leadership verification brief';
  const teamSubtitle = team.demo ? 'Made-up example | Sanitized technical report' : 'Sanitized technical report';
  const leadershipSubtitle = leadership.demo ? 'Made-up example | Sanitized decision brief' : 'Sanitized decision brief';
  return [
    { id: 'team', label: 'Engineering team', markdown: teamMd,
      html: renderHtml(teamTitle, teamSubtitle, team, 'team') },
    { id: 'leadership', label: 'Leadership', markdown: leadershipMd,
      html: renderHtml(leadershipTitle, leadershipSubtitle, leadership, 'leadership') },
  ];
}
