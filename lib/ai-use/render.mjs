// lib/ai-use/render.mjs: writes the AI-use report as Markdown, as one self-contained HTML page
// (no script, no outside file), or as JSON. All three come from the same facts (analyze.mjs), and
// every flag links to the list of record lines behind it.
//
// Zero runtime dependencies: Node built-ins only.

import { FLASH } from './analyze.mjs';

const SYSTEM_NAME = { claude: 'Claude', copilot: 'Microsoft 365 Copilot' };
const KIND_NAME = { 'claude-audit': 'Claude audit-log export', 'claude-export': 'Claude organisation data export', 'claude-spend': 'Claude usage spend report', purview: 'Microsoft Purview audit-log export' };
const SEVERITY = { look: 'worth a look', note: 'a note' };
const ENTITY_NAME = { account: 'accounts', invite: 'invitations', chat_project: 'projects', chat_project_document: 'project documents', chat_conversation: 'conversations', file: 'files', sso_connection: 'single sign-on connections', other: 'other things' };
const GROUP_NAME = { 'sign-in': 'sign-ins', 'sign-out': 'sign-outs', account: 'account changes', conversation: 'conversation events', file: 'file uploads', project: 'project changes', member: 'member changes', identity: 'sign-in settings', 'sensitivity-label': 'label settings', 'data-export': 'data exports', other: 'other events', record: 'export records', item: 'export items', Copilot: 'Copilot interactions', 'third-party AI app': 'third-party AI app interactions' };

const n = (x) => Number(x ?? 0).toLocaleString('en-US');
const plural = (k, one, many = `${one}s`) => `${n(k)} ${k === 1 ? one : many}`;
const anchor = (id) => `records-${id}`;
const lineRef = (r) => (typeof r.line === 'number' ? `${r.file} line ${r.line}` : /^\d+-\d+$/.test(String(r.line)) ? `${r.file} lines ${r.line}` : `${r.file}, ${r.line}`);

function itemsText(items, names = {}) {
  const e = Object.entries(items ?? {}).sort((a, b) => b[1] - a[1]);
  return e.length ? e.map(([k, v]) => `${names[k] ?? k} ${n(v)}`).join(', ') : 'none';
}
function reachLine(r) {
  if (r.id === 'resources') return `${r.what}: ${plural(r.total, 'read')} of ${plural(r.distinct, 'distinct resource')} (${itemsText(r.items)}); ${n(r.unlabelled)} had no sensitivity label.`;
  if (r.id === 'entities') return `${r.what}: ${itemsText(r.items, ENTITY_NAME)}.`;
  if (r.id === 'export-files') return `${r.what}: ${r.files.length ? r.files.map((f) => `${f.name} ${f.unreadable ? '(not readable as JSON)' : f.records === null ? '(not a list)' : plural(f.records, 'record')}${f.mapped ? ', fields read through your map' : ''}`).join('; ') : 'no JSON files'}.`;
  if (r.items) return `${r.what}: ${itemsText(r.items)}.`;
  return `${r.what}: ${n(r.count)}.`;
}
function weekGroups(groups) {
  return itemsText(groups, GROUP_NAME);
}
function plainTerms(f) {
  const looks = f.flags.filter((x) => x.severity === 'look').length;
  const read = f.window.span
    ? `This report reads ${SYSTEM_NAME[f.system]}'s own records from ${f.window.span.first} to ${f.window.span.last}: ${plural(f.totals.records, 'record')} from ${plural(f.totals.people, 'person', 'people')} over ${plural(f.totals.weeks, 'week')}.`
    : `This report reads ${SYSTEM_NAME[f.system]}'s own records, but none it was given carry a date and a person it can read in the window, so it has no activity to count by week.`;
  return `${read} It counts what the AI system was used for and what it could reach, and checks the records for the warning signs in the FBI's November 2026 alert on AI-driven intrusions. ${looks ? `${plural(looks, 'sign')} ${looks === 1 ? 'is' : 'are'} worth a look, and the fix list below is ranked.` : 'No sign is worth a look; the fix list below is still ranked.'} It shows counts and patterns only: no names, addresses or message contents.`;
}

function coverageMarkdown(c) {
  const L = ['## Evidence coverage', '', c.scope.statement, '', c.aggregation.statement, ''];
  const a = c.aggregation;
  L.push(`Aggregation check: ${plural(a.duplicateInputs, 'duplicate input')}, ${plural(a.overlappingInputs, 'overlapping input')}, ${plural(a.recordsSuppressed, 'overlapping record')} left out, ${plural(a.spendReportsSuppressed, 'overlapping spend report')} left out.`, '');
  L.push('### Inputs and limitations', '');
  for (const i of c.inputs) {
    const span = i.observed ? `; observed dates ${i.observed.first} to ${i.observed.last}` : '; no readable observed dates';
    const limits = i.limitations.length ? ` ${i.limitations.join(' ')}` : ' No additional input limitation was detected.';
    L.push(`- ${i.file}: ${plural(i.recordsUsed, 'record')} used${span}.${limits}`);
  }
  L.push('', '### Questions these inputs can answer', '', '| Question | Availability | Answer | Why |', '|---|---|---|---|');
  for (const q of c.questions) L.push(`| ${q.question} | ${q.availability} | ${q.answer} | ${q.detail} |`);
  L.push('', '“No matching activity” means no match appeared in the readable records. It is not reassurance where availability is limited.', '');
  L.push('### Ranked follow-up checks with receipts', '');
  if (!c.followUps.length) L.push('No receipt-backed follow-up was proposed. Coverage-only gaps remain limitations, not evidence that an event occurred.');
  for (const x of c.followUps) L.push(`${x.rank}. ${x.action} Receipts: ${x.records.map(lineRef).join(', ')}.`);
  L.push('');
  return L;
}

/** The report as Markdown. */
export function renderMarkdown(f) {
  const L = [];
  L.push(`# How ${SYSTEM_NAME[f.system]} was used${f.window.span ? `: ${f.window.span.first} to ${f.window.span.last}` : ''}`, '');
  L.push('## In plain terms', '', plainTerms(f), '');
  if (f.coverage) L.push(...coverageMarkdown(f.coverage));
  L.push('## What it can reach', '');
  for (const r of f.reach) L.push(`- ${reachLine(r)} (${r.evidence})`);
  if (!f.reach.length) L.push('- Nothing in these records says what it can reach.');
  L.push('');
  L.push('## Activity by week', '', 'Weeks start on Monday, in UTC.', '', '| Week of | Records | People | What they were |', '|---|---|---|---|');
  for (const w of f.weekly) L.push(`| ${w.week} | ${n(w.records)} | ${n(w.people)} | ${weekGroups(w.groups)} |`);
  if (!f.weekly.length) L.push('| none | 0 | 0 | |');
  L.push('');
  L.push('## Warning signs', '');
  if (!f.flags.length) L.push('None of the signs these records can show turned up. That covers only what the records hold: see what they can\'t show, below.', '');
  f.flags.forEach((x, i) => {
    L.push(`### ${i + 1}. ${x.sign} (${SEVERITY[x.severity]}, ${x.evidence})`, '', x.says, '', `Why it's a sign: ${x.basis}.`, '', `[The ${plural(x.records.length + x.more, 'record line')} behind it](#${anchor(x.id)})`, '');
  });
  L.push('## What to fix, in order', '');
  for (const x of f.fixes) L.push(`${x.rank}. ${x.action}`);
  L.push('');
  L.push("## What these records can't show", '');
  for (const x of f.cantSee) L.push(`- ${x}`);
  L.push('');
  L.push('## Records behind each flag', '');
  for (const x of f.flags) {
    L.push(`<a id="${anchor(x.id)}"></a>`, '', `**${x.sign}** (${x.id}): ${x.records.map(lineRef).join(', ')}${x.more ? `, and ${plural(x.more, 'more line')}` : ''}.`, '');
  }
  if (!f.flags.length) L.push('No flags, so no lines.', '');
  L.push('## How this was made', '');
  for (const i of f.inputs) L.push(`- ${KIND_NAME[i.kind]}, ${i.file}: ${plural(i.records, 'record')} read${i.skipped ? `, ${plural(i.skipped, 'row')} without a readable time or event skipped` : ''}${i.other ? `, ${plural(i.other, 'record')} of other kinds left out` : ''}${i.ragged ? `, ${plural(i.ragged, 'row')} with a different number of cells from the header (a stray quote or a damaged file can do that), read as far as they go` : ''}${i.kind === 'claude-audit' ? ", people told apart by the uuid inside actor_info where it has one (a field Anthropic doesn't document, so it's assumed to be the person's account)" : ''}${i.missingColumns?.length ? `, documented columns missing: ${i.missingColumns.join(', ')}` : ''}${i.unknownEvents ? `, ${plural(i.unknownEvents, 'event')} not in Anthropic's documented list counted as other` : ''}${i.kind === 'claude-spend' ? `, covering ${i.from} to ${i.to}${i.partly ? ', only partly inside the dates asked for, so counted whole (a spend report is one total)' : ''}${i.inWindow === false ? ', outside the dates asked for, so left out' : ''}` : ''}.`);
  L.push("- Inputs are numbered (input 1, input 2 and so on) instead of named, because a file's name can carry a person's or a client's name. When it read your files, the command printed which file each number stands for in the terminal, and only there.");
  L.push(`- Warning signs follow the ${FLASH.id} (${FLASH.url}). Its thresholds aren't the FBI's: a jump is ${f.thresholds.jumpRatio} times the median of earlier weeks with at least ${f.thresholds.jumpMinRecords} records; record after record is ${f.thresholds.resourcesPerInteraction} distinct resources in one interaction or ${f.thresholds.resourcesPerHour} in an hour; a burst is ${f.thresholds.burstMin} or more interactions by one person on one thread (or, with no thread, in one app) each within ${f.thresholds.burstGapMs / 1000} seconds, or ${f.thresholds.eventBurstMin} or more of one audit event by one person within ${f.thresholds.eventBurstWindowMs / 1000} seconds (${f.thresholds.bulkEventBurstMin} or more for ${f.thresholds.bulkEventsName}, which people add many at a time); a new address is one a person hadn't used in their first ${f.thresholds.baselineDays} days.`);
  L.push('- How each line is known: recorded means the record says it, derived means counted from recorded fields, inferred means a pattern with ordinary causes too.');
  L.push('- Made by honestweek on this machine, with no network call. Nothing was sent anywhere.', '');
  return L.join('\n');
}

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** The report as one HTML page with its own styles and no script. */
export function renderHtml(f) {
  const title = `How ${SYSTEM_NAME[f.system]} was used${f.window.span ? `: ${f.window.span.first} to ${f.window.span.last}` : ''}`;
  const H = [];
  H.push('<!DOCTYPE html>', '<html lang="en">', '<head>', '<meta charset="utf-8">', '<meta name="viewport" content="width=device-width, initial-scale=1">', "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'\">", `<title>${esc(title)}</title>`);
  H.push('<style>body{font:16px/1.55 system-ui,sans-serif;max-width:52rem;margin:2rem auto;padding:0 1rem;color:#1d1d1f}h1{font-size:1.6rem}h2{margin-top:2.2rem;border-bottom:1px solid #ddd;padding-bottom:.2rem}table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #eee;padding:.35rem .5rem;text-align:left;vertical-align:top}.look{border-left:4px solid #b54708;padding-left:.8rem}.note{border-left:4px solid #8e8e93;padding-left:.8rem}.tag{font-size:.85rem;color:#555}.lines{font:13px/1.5 ui-monospace,monospace;word-break:break-word}@media (prefers-color-scheme:dark){body{background:#151515;color:#eee}td,th{border-color:#333}h2{border-color:#333}.tag{color:#aaa}}</style>', '</head>', '<body>');
  if (f.coverage) H.splice(H.length - 2, 0, `<style>
@media(max-width:38rem){
  body{overflow-wrap:anywhere}
  table,tbody,tr,td{display:block}
  thead{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
  tr{border-top:1px solid #8888;padding:.8rem 0}
  td{padding:.1rem 0;border:0}
  td:first-child{font-weight:650;margin-bottom:.35rem}
  td:nth-child(2)::before{content:"Records: "}
  td:nth-child(3)::before{content:"People: "}
  .questions td:nth-child(2)::before{content:"Availability: "}
  .questions td:nth-child(3)::before{content:"Answer: "}
  td:last-child{margin-top:.35rem}
}
</style>`);
  H.push(`<h1>${esc(title)}</h1>`, '<h2>In plain terms</h2>', `<p>${esc(plainTerms(f))}</p>`);
  if (f.coverage) {
    const c = f.coverage;
    H.push('<h2>Evidence coverage</h2>', `<p>${esc(c.scope.statement)}</p>`, `<p>${esc(c.aggregation.statement)}</p>`, `<p class="tag">Aggregation check: ${esc(plural(c.aggregation.duplicateInputs, 'duplicate input'))}, ${esc(plural(c.aggregation.overlappingInputs, 'overlapping input'))}, ${esc(plural(c.aggregation.recordsSuppressed, 'overlapping record'))} left out, ${esc(plural(c.aggregation.spendReportsSuppressed, 'overlapping spend report'))} left out.</p>`);
    H.push('<h3>Inputs and limitations</h3>', '<ul>', ...c.inputs.map((i) => `<li><strong>${esc(i.file)}</strong>: ${esc(plural(i.recordsUsed, 'record'))} used; ${i.observed ? `observed dates ${esc(i.observed.first)} to ${esc(i.observed.last)}` : 'no readable observed dates'}. ${esc(i.limitations.length ? i.limitations.join(' ') : 'No additional input limitation was detected.')}</li>`), '</ul>');
    H.push('<h3>Questions these inputs can answer</h3>', '<table class="questions"><thead><tr><th>Question</th><th>Availability</th><th>Answer</th><th>Why</th></tr></thead><tbody>', ...c.questions.map((q) => `<tr><td>${esc(q.question)}</td><td>${esc(q.availability)}</td><td>${esc(q.answer)}</td><td>${esc(q.detail)}</td></tr>`), '</tbody></table>', '<p class="tag">“No matching activity” means no match appeared in the readable records. It is not reassurance where availability is limited.</p>');
    H.push('<h3>Ranked follow-up checks with receipts</h3>');
    if (c.followUps.length) H.push('<ol>', ...c.followUps.map((x) => `<li>${esc(x.action)} <span class="lines">Receipts: ${esc(x.records.map(lineRef).join(', '))}.</span></li>`), '</ol>');
    else H.push('<p>No receipt-backed follow-up was proposed. Coverage-only gaps remain limitations, not evidence that an event occurred.</p>');
  }
  H.push('<h2>What it can reach</h2>', '<ul>', ...(f.reach.length ? f.reach.map((r) => `<li>${esc(reachLine(r))} <span class="tag">(${esc(r.evidence)})</span></li>`) : ['<li>Nothing in these records says what it can reach.</li>']), '</ul>');
  H.push('<h2>Activity by week</h2>', '<p class="tag">Weeks start on Monday, in UTC.</p>', '<table><thead><tr><th>Week of</th><th>Records</th><th>People</th><th>What they were</th></tr></thead><tbody>', ...f.weekly.map((w) => `<tr><td>${esc(w.week)}</td><td>${n(w.records)}</td><td>${n(w.people)}</td><td>${esc(weekGroups(w.groups))}</td></tr>`), '</tbody></table>');
  H.push('<h2>Warning signs</h2>');
  if (!f.flags.length) H.push("<p>None of the signs these records can show turned up. That covers only what the records hold: see what they can't show, below.</p>");
  f.flags.forEach((x, i) => {
    H.push(`<div class="${x.severity === 'look' ? 'look' : 'note'}"><h3>${i + 1}. ${esc(x.sign)}</h3><p class="tag">${esc(SEVERITY[x.severity])}, ${esc(x.evidence)}</p><p>${esc(x.says)}</p><p class="tag">Why it's a sign: ${esc(x.basis)}.</p><p><a href="#${anchor(x.id)}">The ${esc(plural(x.records.length + x.more, 'record line'))} behind it</a></p></div>`);
  });
  H.push('<h2>What to fix, in order</h2>', '<ol>', ...f.fixes.map((x) => `<li>${esc(x.action)}</li>`), '</ol>');
  H.push("<h2>What these records can't show</h2>", '<ul>', ...f.cantSee.map((x) => `<li>${esc(x)}</li>`), '</ul>');
  H.push('<h2>Records behind each flag</h2>');
  for (const x of f.flags) H.push(`<p id="${anchor(x.id)}"><strong>${esc(x.sign)}</strong> <span class="tag">(${esc(x.id)})</span></p><p class="lines">${esc(x.records.map(lineRef).join(', '))}${x.more ? esc(`, and ${plural(x.more, 'more line')}`) : ''}</p>`);
  if (!f.flags.length) H.push('<p>No flags, so no lines.</p>');
  H.push('<h2>How this was made</h2>', '<ul>');
  for (const line of renderMarkdown(f).split('## How this was made')[1].trim().split('\n')) if (line.startsWith('- ')) H.push(`<li>${esc(line.slice(2))}</li>`);
  H.push('</ul>', '</body>', '</html>', '');
  return H.join('\n');
}

/** The report as JSON: the facts themselves, without the opaque keys (which never leave memory). */
export function renderJson(f) {
  return `${JSON.stringify({ report: 'ai-use', system: SYSTEM_NAME[f.system], ...f }, null, 2)}\n`;
}
