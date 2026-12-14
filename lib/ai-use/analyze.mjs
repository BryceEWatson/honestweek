// lib/ai-use/analyze.mjs: turns the records the readers return into the AI-use report's facts:
// what the AI system can reach, counts and patterns by week, warning-sign flags and a ranked fix
// list. Every flag carries the record lines behind it.
//
// The flags follow the behavioural signs in the FBI's FLASH-20261113-001 on ARTEX (13 November
// 2026, https://www.ic3.gov/CSA/2026/261113.pdf), where these records can show them, plus two
// detections Microsoft records itself. Each says how it's known:
//
// - recorded: the record says it (a record type, a detection flag);
// - derived: counted from recorded fields by a stated rule;
// - inferred: a pattern that fits the sign but has ordinary causes too.
//
// The thresholds are my own cuts, not the FBI's (the FLASH gives none), and they're named here so
// the report can state them.
//
// People, addresses, threads and resources are keyed by opaque values the readers kept in memory;
// the result names them only as "person 3" and the like, and mostly not at all.
//
// Zero runtime dependencies: Node built-ins only.

import { createPseudonyms } from './scrub.mjs';
import { buildCoverage, prepareCoverage, sharedSpend } from './coverage.mjs';


/** Spend totals as written numbers (150,000,000): a bare run of 9 or more digits reads as an
 *  identifier to the report's scrub, and a real organisation's token counts reach that. */
const shownTotals = (t) => Object.fromEntries(Object.entries(t ?? {}).map(([k, v]) => [k, typeof v === 'number' ? v.toLocaleString('en-US', { maximumFractionDigits: 2 }) : v]));

/** "1 interaction", "3 interactions". */
const many = (n, one, other = `${one}s`) => `${n} ${n === 1 ? one : other}`;
export const FLASH = Object.freeze({ id: 'FBI FLASH-20261113-001', url: 'https://www.ic3.gov/CSA/2026/261113.pdf' });

export const THRESHOLDS = Object.freeze({
  /** A week counts as a jump at this many times the median of the weeks before it. */
  jumpRatio: 3,
  /** ...and with at least this many records that week, so a quiet start isn't a jump. */
  jumpMinRecords: 30,
  /** ...and at least this many earlier weeks to compare with. */
  jumpMinWeeks: 2,
  /** One AI interaction touching this many distinct resources reads as record after record. */
  resourcesPerInteraction: 25,
  /** One person touching this many distinct resources within the window below. */
  resourcesPerHour: 100,
  resourceWindowMs: 60 * 60 * 1000,
  /** Interactions on one thread (or one app, with no thread) this close together, this many times. */
  burstGapMs: 5000,
  burstMin: 3,
  /** The same audit event by one person this many times within the window below. */
  eventBurstMin: 10,
  eventBurstWindowMs: 60 * 1000,
  /** Events people make many of at once by hand (picking ten files to upload, adding a folder of
   *  documents to a project) need this many in the same window instead. */
  bulkEvents: Object.freeze(['file_uploaded', 'project_document_created']),
  bulkEventsName: 'file uploads and project documents',
  /** A chosen cut, not measured on real exports: well above a hand-picked batch of files. */
  bulkEventBurstMin: 50,
  /** A person's first days in the records, which set what addresses are usual for them. */
  baselineDays: 7,
  /** At or above this share of resources without a sensitivity label, the fix list says so. */
  unlabelledShare: 0.5,
  /** The most record lines a flag lists; the rest are counted. */
  maxLines: 200,
});

const DAY = 86400000;
/** The Monday that starts t's week, in UTC, as YYYY-MM-DD. */
export function weekOf(t) {
  const d = new Date(t);
  const back = (d.getUTCDay() + 6) % 7;
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - back)).toISOString().slice(0, 10);
}
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  if (!s.length) return 0;
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const refOf = (r) => ({ file: r.file, line: r.line });
const bump = (o, k, n = 1) => {
  o[k] = (o[k] ?? 0) + n;
  return o;
};

/** Which AI system the inputs describe: 'claude' or 'copilot'. Mixed inputs are refused upstream. */
export const systemOf = (inputs) => (inputs.some((i) => i.kind === 'purview') ? 'copilot' : 'claude');

/**
 * analyze(inputs, { from, to }) -> the report's facts (see renderers in lib/ai-use/render.mjs)
 *
 * `inputs` are what the readers returned. `from` and `to` (YYYY-MM-DD, inclusive, UTC) limit the
 * records read; without them every record counts.
 */
export function analyze(rawInputs, { from = null, to = null, coverage = false } = {}) {
  const prepared = coverage ? prepareCoverage(rawInputs, { from, to }) : null;
  const inputs = prepared?.inputs ?? rawInputs;
  const lo = from ? Date.parse(`${from}T00:00:00Z`) : -Infinity;
  const hi = to ? Date.parse(`${to}T00:00:00Z`) + DAY : Infinity;
  const inWin = (t) => t >= lo && t < hi;
  const system = systemOf(inputs);
  const all = inputs.flatMap((i) => i.records ?? []).filter((r) => inWin(r.t)).sort((a, b) => a.t - b.t || String(a.line).localeCompare(String(b.line)));
  // A spend period counts only when it overlaps the window: --from and --to narrow it like a record.
  const overlaps = (i) => (!to || i.from <= to) && (!from || i.to >= from);
  // A spend report is one total for its dates, so a period only partly inside the window can't be
  // cut down to it: it counts whole, and the report says so beside that file.
  const partly = (i) => overlaps(i) && ((from && i.from < from) || (to && i.to > to));
  const spend = inputs.filter((i) => i.kind === 'claude-spend' && !i._coverageIgnore && overlaps(i)).sort((a, b) => a.from.localeCompare(b.from));
  const people = createPseudonyms('person');
  for (const r of all) if (r.actor) people.key(r.actor);

  // ---- counts and patterns by week
  const weeks = new Map();
  for (const r of all) {
    const w = weekOf(r.t);
    const row = weeks.get(w) ?? weeks.set(w, { week: w, records: 0, people: new Set(), groups: {} }).get(w);
    row.records++;
    if (r.actor) row.people.add(r.actor);
    bump(row.groups, r.group ?? 'other');
  }
  const weekly = [...weeks.values()].sort((a, b) => a.week.localeCompare(b.week)).map((w) => ({ week: w.week, records: w.records, people: w.people.size, groups: w.groups }));

  // ---- what it can reach
  const reach = [];
  const purview = all.filter((r) => r.source === 'purview');
  const audit = all.filter((r) => r.source === 'claude-audit');
  if (purview.length) {
    const apps = {};
    const contexts = {};
    const types = {};
    const distinct = new Set();
    let resourceUses = 0;
    let unlabelled = 0;
    let web = 0;
    let plugins = 0;
    let agents = 0;
    for (const r of purview) {
      if (r.app) bump(apps, r.app);
      for (const [k, n] of Object.entries(r.contexts ?? {})) bump(contexts, k, n);
      for (const x of r.resources ?? []) {
        resourceUses++;
        if (x.key) distinct.add(x.key);
        bump(types, x.type);
        if (!x.labelled) unlabelled++;
      }
      if (r.web) web++;
      if (r.plugins) plugins++;
      if (r.agent) agents++;
    }
    reach.push({ id: 'apps', what: 'Microsoft 365 apps Copilot was used in', items: apps, evidence: 'recorded' });
    if (Object.keys(contexts).length) reach.push({ id: 'contexts', what: 'Where people were when they used it (documents, meetings, chats)', items: contexts, evidence: 'recorded' });
    reach.push({ id: 'resources', what: 'Files, mail and other resources Copilot read to answer', items: types, total: resourceUses, distinct: distinct.size, unlabelled, evidence: 'recorded' });
    reach.push({ id: 'web', what: 'Interactions that searched the public web', count: web, evidence: 'recorded' });
    reach.push({ id: 'plugins', what: 'Interactions that used a plugin or connector other than web search', count: plugins, evidence: 'recorded' });
    reach.push({ id: 'agents', what: 'Interactions with a Copilot agent', count: agents, evidence: 'recorded' });
    reach.push({ id: 'third-party', what: 'Interactions with third-party AI apps', count: purview.filter((r) => r.thirdParty).length, evidence: 'recorded' });
  }
  if (audit.length) {
    const entities = {};
    for (const r of audit) if (r.entityType) bump(entities, r.entityType);
    const ev = (name) => audit.filter((r) => r.event === name).length;
    reach.push({ id: 'entities', what: 'What the audit log shows people acting on', items: entities, evidence: 'recorded' });
    reach.push({ id: 'uploads', what: 'Files uploaded to Claude', count: ev('file_uploaded'), evidence: 'recorded' });
    reach.push({ id: 'projects', what: 'Project documents added', count: ev('project_document_created'), evidence: 'recorded' });
    reach.push({ id: 'identity', what: 'Sign-in and directory links changed (SSO, Entra tenant, domains)', count: audit.filter((r) => r.group === 'identity').length, evidence: 'recorded' });
  }
  const exportInputs = inputs.filter((i) => i.kind === 'claude-export');
  for (const e of exportInputs) reach.push({ id: 'export-files', what: 'Files in the organisation data export, and the records each top-level list holds', files: e.files, mapped: e.mapped, evidence: 'recorded' });

  // ---- flags
  const flags = [];
  const add = (f) => {
    const refs = f.records.map(refOf);
    flags.push({ ...f, count: f.count ?? refs.length, records: refs.slice(0, THRESHOLDS.maxLines), more: Math.max(0, refs.length - THRESHOLDS.maxLines) });
  };

  // Outbound calls to AI services (FLASH: "Outbound connections to LLM API endpoints").
  const thirdParty = purview.filter((r) => r.thirdParty);
  if (thirdParty.length) {
    add({ id: 'ai-service', sign: 'Outbound calls to AI services', severity: 'look', evidence: 'recorded', basis: `${FLASH.id}: outbound connections to LLM API endpoints and unfamiliar LLM proxies`, says: `${many(thirdParty.length, 'interaction')} with third-party AI apps (Microsoft's AIAppInteraction and ConnectedAIAppInteraction records), by ${many(new Set(thirdParty.map((r) => r.actor)).size, 'person', 'people')}.`, records: thirdParty });
  }

  // Token use or billing that jumps.
  for (let i = 1; i < spend.length; i++) {
    const [a, b] = [spend[i - 1], spend[i]];
    const pair = coverage ? sharedSpend(a, b) : null;
    if (coverage && !pair) continue;
    const tok = pair?.tok ?? ((s) => ((s.totals.total_prompt_tokens ?? 0) + (s.totals.total_completion_tokens ?? 0)) / s.days);
    const cost = pair?.usd ?? ((s) => (s.totals.total_net_spend_usd ?? s.totals.total_gross_spend_usd ?? 0) / s.days);
    const tokJump = tok(a) > 0 && tok(b) >= THRESHOLDS.jumpRatio * tok(a);
    const costJump = cost(a) > 0 && cost(b) >= THRESHOLDS.jumpRatio * cost(a);
    if (tokJump || costJump) {
      const ratio = Math.round((tokJump ? tok(b) / tok(a) : cost(b) / cost(a)) * 10) / 10;
      add({ id: 'usage-jump', sign: 'Token use or billing that jumps', severity: 'look', evidence: 'derived', basis: `${FLASH.id}: token consumption patterns or API billing anomalies`, says: `${tokJump ? 'Tokens' : 'Spend'} per day in ${b.from} to ${b.to} were ${ratio} times ${a.from} to ${a.to}, from the spend reports' documented totals.`, records: [{ file: b.file, line: b.lines ? `${b.lines[0]}-${b.lines[1]}` : 'whole file' }, { file: a.file, line: a.lines ? `${a.lines[0]}-${a.lines[1]}` : 'whole file' }], count: 1 });
    }
  }
  weekly.forEach((w, i) => {
    const before = weekly.slice(0, i).map((x) => x.records);
    if (before.length < THRESHOLDS.jumpMinWeeks || w.records < THRESHOLDS.jumpMinRecords) return;
    const m = median(before);
    if (m > 0 && w.records >= THRESHOLDS.jumpRatio * m) {
      add({ id: 'activity-jump', sign: 'Token use or billing that jumps', severity: 'note', evidence: 'derived', basis: `${FLASH.id}: token consumption patterns or API billing anomalies, and compressed bursts of activity`, says: `The week of ${w.week} had ${w.records} records, ${Math.round((w.records / m) * 10) / 10} times the median of the weeks before it. These records don't hold tokens or cost, so activity stands in for them here.`, records: all.filter((r) => weekOf(r.t) === w.week), count: w.records });
    }
  });

  // Record after record (FLASH: "sequential lookups or unusually high numbers of records accessed per session").
  const heavy = purview.filter((r) => new Set((r.resources ?? []).map((x) => x.key).filter(Boolean)).size >= THRESHOLDS.resourcesPerInteraction);
  if (heavy.length) add({ id: 'many-records', sign: 'Record-after-record reads', severity: 'look', evidence: 'derived', basis: `${FLASH.id}: unusually high numbers of records accessed per session`, says: `${many(heavy.length, 'interaction')} each read ${THRESHOLDS.resourcesPerInteraction} or more distinct resources.`, records: heavy });
  const sweepPeople = [];
  const byActor = new Map();
  for (const r of purview) if (r.actor && r.resources?.length) (byActor.get(r.actor) ?? byActor.set(r.actor, []).get(r.actor)).push(r);
  for (const [actor, rs] of byActor) {
    let j = 0;
    for (let i = 0; i < rs.length; i++) {
      while (rs[i].t - rs[j].t > THRESHOLDS.resourceWindowMs) j++;
      const win = rs.slice(j, i + 1);
      const keys = new Set(win.flatMap((r) => r.resources.map((x) => x.key)).filter(Boolean));
      if (keys.size >= THRESHOLDS.resourcesPerHour) {
        sweepPeople.push({ actor, records: win });
        break;
      }
    }
  }
  if (sweepPeople.length) add({ id: 'record-sweep', sign: 'Record-after-record reads', severity: 'look', evidence: 'derived', basis: `${FLASH.id}: sequential lookups or unusually high numbers of records accessed per session`, says: `${sweepPeople.length} ${sweepPeople.length === 1 ? 'person' : 'people'} had Copilot read ${THRESHOLDS.resourcesPerHour} or more distinct resources within an hour (${sweepPeople.map((p) => people.key(p.actor)).join(', ')}).`, records: sweepPeople.flatMap((p) => p.records) });

  // Duplicate requests (FLASH: "multiple sub-agents overwriting each other or generating duplicate requests").
  const bursts = [];
  const byThread = new Map();
  for (const r of purview) {
    // A record with no person, or with neither a thread nor an app, has nothing to group it by:
    // keyed together, different people's records would read as one run.
    if (!r.actor || (!r.thread && !r.app)) continue;
    const k = `${r.actor}|${r.thread ? `thread:${r.thread}` : `app:${r.app}`}`;
    (byThread.get(k) ?? byThread.set(k, []).get(k)).push(r);
  }
  for (const rs of byThread.values()) {
    let run = [rs[0]];
    const close = () => {
      if (run.length >= THRESHOLDS.burstMin) bursts.push(run);
    };
    for (let i = 1; i < rs.length; i++) {
      if (rs[i].t - rs[i - 1].t <= THRESHOLDS.burstGapMs) run.push(rs[i]);
      else {
        close();
        run = [rs[i]];
      }
    }
    close();
  }
  const auditBursts = [];
  const byEvent = new Map();
  for (const r of audit) {
    // An event outside Anthropic's list has no name here, so two different ones can't be told
    // apart: they're never counted as the same event.
    if (!r.actor || !r.event) continue;
    const k = `${r.actor}|${r.event}`;
    (byEvent.get(k) ?? byEvent.set(k, []).get(k)).push(r);
  }
  for (const rs of byEvent.values()) {
    const min = THRESHOLDS.bulkEvents.includes(rs[0].event) ? THRESHOLDS.bulkEventBurstMin : THRESHOLDS.eventBurstMin;
    let j = 0;
    for (let i = 0; i < rs.length; i++) {
      while (rs[i].t - rs[j].t > THRESHOLDS.eventBurstWindowMs) j++;
      if (i - j + 1 >= min) {
        auditBursts.push(rs.slice(j, i + 1));
        break;
      }
    }
  }
  if (bursts.length || auditBursts.length) {
    const recs = [...bursts.flat(), ...auditBursts.flat()];
    const parts = [];
    if (bursts.length) parts.push(`${many(bursts.length, 'run')} of ${THRESHOLDS.burstMin} or more interactions by one person on one thread (or, with no thread, in one app), each within ${THRESHOLDS.burstGapMs / 1000} seconds of the last`);
    if (auditBursts.length) parts.push(`${many(auditBursts.length, 'run')} of the same audit event by one person, ${THRESHOLDS.eventBurstMin} or more within ${THRESHOLDS.eventBurstWindowMs / 1000} seconds (${THRESHOLDS.bulkEventBurstMin} or more for ${THRESHOLDS.bulkEventsName}, which people add many at a time)`);
    add({ id: 'duplicate-requests', sign: 'Duplicate or machine-speed requests', severity: 'look', evidence: 'inferred', basis: `${FLASH.id}: sub-agents generating duplicate requests, and compressed bursts of activity`, says: `${parts.join('; ')}. A person clicking retry, or an automation they set up, reads the same.`, records: recs, count: bursts.length + auditBursts.length });
  }

  // Sign-ins from an address not seen before for that person (FLASH: "authentication from previously unseen infrastructure").
  const addressRecords = system === 'claude' ? audit.filter((r) => r.group === 'sign-in') : purview;
  const firstSeen = new Map();
  const known = new Map();
  const fresh = [];
  for (const r of addressRecords) {
    if (!r.actor || !r.ip) continue;
    if (!firstSeen.has(r.actor)) firstSeen.set(r.actor, r.t);
    const set = known.get(r.actor) ?? known.set(r.actor, new Set()).get(r.actor);
    if (!set.has(r.ip) && r.t - firstSeen.get(r.actor) > THRESHOLDS.baselineDays * DAY) fresh.push(r);
    set.add(r.ip);
  }
  if (fresh.length) add({ id: 'new-address', sign: system === 'claude' ? 'Sign-ins from addresses not seen before' : 'Use from addresses not seen before', severity: 'note', evidence: 'inferred', basis: `${FLASH.id}: evidence of authentication from previously unseen infrastructure`, says: `${many(fresh.length, system === 'claude' ? 'sign-in' : 'interaction')} by ${many(new Set(fresh.map((r) => r.actor)).size, 'person', 'people')} came from an address that person hadn't used in their first ${THRESHOLDS.baselineDays} days in the records. Travel, a new network or a VPN reads the same. The addresses aren't shown.`, records: fresh });

  // Microsoft's own detections.
  const flagged = purview.filter((r) => r.jailbreaks > 0 || (r.resources ?? []).some((x) => x.xpia));
  if (flagged.length) add({ id: 'jailbreak', sign: 'Jailbreak or prompt injection Microsoft detected', severity: 'look', evidence: 'recorded', basis: "Microsoft Purview's JailbreakDetected and XPIADetected fields", says: `${many(flagged.length, 'interaction')} where Microsoft recorded a jailbreak attempt in a message or a cross-prompt injection in a resource Copilot read.`, records: flagged });
  const blocked = purview.filter((r) => (r.resources ?? []).some((x) => x.blocked));
  if (blocked.length) add({ id: 'blocked', sign: 'Access a policy blocked', severity: 'note', evidence: 'recorded', basis: "Microsoft Purview's PolicyDetails and Status fields", says: `${many(blocked.length, 'interaction')} where a policy blocked or restricted a resource Copilot tried to read. The protection worked; the pattern says what people ask for.`, records: blocked });

  // Claude's own administrative records.
  const exports = audit.filter((r) => r.event === 'org_data_export_started');
  if (exports.length) add({ id: 'data-export', sign: 'An organisation data export', severity: 'look', evidence: 'recorded', basis: `${FLASH.id}: types and volumes of data accessed or exfiltrated`, says: exportSays(exports), records: exports });
  const ssoOff = audit.filter((r) => r.event === 'org_sso_toggled' && r.ssoEnforced === false);
  if (ssoOff.length) add({ id: 'sso-off', sign: 'Single sign-on enforcement turned off', severity: 'look', evidence: 'recorded', basis: `${FLASH.id}: changes to authentication methods and Conditional Access`, says: `Single sign-on enforcement was turned off ${ssoOff.length === 1 ? 'once' : `${ssoOff.length} times`}.`, records: ssoOff });

  // ---- what these records can't show
  const cantSee = cantSeeFor(inputs, { thirdParty: thirdParty.length, spend: spend.length });

  // ---- the fix list
  const fixes = rankFixes({ flags, reach, inputs, system, purview });

  const span = all.length ? { first: new Date(all[0].t).toISOString().slice(0, 10), last: new Date(all.at(-1).t).toISOString().slice(0, 10) } : null;
  const facts = {
    system,
    window: { from, to, span },
    inputs: inputs.map((i) => ({ kind: i.kind, file: i.file, records: i.records?.length ?? (i.rows ?? 0), skipped: i.skipped ?? 0, other: i.other ?? 0, ...(i.ragged ? { ragged: i.ragged } : {}), ...(i.kind === 'claude-spend' ? { from: i.from, to: i.to, inWindow: overlaps(i), ...(partly(i) ? { partly: true } : {}), totals: shownTotals(i.totals), missing: i.missing } : {}), ...(i.kind === 'claude-audit' ? { missingColumns: i.columns.missing, unknownEvents: i.unknownEvents } : {}) })),
    totals: { records: all.length, people: people.size(), weeks: weekly.length },
    weekly,
    reach,
    flags,
    fixes,
    cantSee,
    thresholds: THRESHOLDS,
  };
  if (coverage) facts.coverage = buildCoverage({ rawInputs, prepared, facts, from, to });
  return facts;
}

/**
 * The data-export flag's words, by export type: the reader's kind ('all', 'other' or null, see
 * exportKind in claude-org.mjs) picks fixed words, and the raw export_type is never shown.
 * Without a type, an export is "of unknown type", since an export isn't always the whole
 * organisation's.
 */
const EXPORT_WORDS = { all: 'of all organisation data', other: "of a type Anthropic doesn't describe", null: 'of unknown type' };
export function exportSays(exports) {
  const byType = new Map();
  for (const r of exports) {
    const kind = r.exportType === 'all' || r.exportType === 'other' ? r.exportType : 'null';
    byType.set(kind, (byType.get(kind) ?? 0) + 1);
  }
  const parts = ['all', 'other', 'null']
    .filter((kind) => byType.has(kind))
    .map((kind) => `${byType.get(kind) === 1 ? 'an export' : `${byType.get(kind)} exports`} ${EXPORT_WORDS[kind]}`);
  const list = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : parts[0];
  const anthropic = exports.filter((r) => r.byAnthropic).length;
  const who = anthropic ? ` The records say Anthropic, not anyone in the organisation, started ${anthropic === exports.length ? (exports.length === 1 ? 'it' : 'all of them') : `${anthropic} of them`}.` : '';
  return `${exports.length === 1 ? 'One organisation data export was' : `${exports.length} organisation data exports were`} started: ${list}.${who} Depending on its type, an export can hold the organisation's conversations and user data.`;
}

/** What the given inputs can't show, said per input and for the system. */
export function cantSeeFor(inputs, { thirdParty = 0, spend = 0 } = {}) {
  const kinds = new Set(inputs.map((i) => i.kind));
  const out = [];
  if (kinds.has('purview')) {
    out.push('The text of prompts and answers. Microsoft keeps it in a hidden mailbox folder, reachable through eDiscovery, not in the audit log, so nothing here reads what anyone asked.');
    out.push('Tokens and cost. Copilot audit records hold neither, so a jump in use is measured as a jump in records.');
    if (!thirdParty) out.push("Third-party AI apps, when none appear. Microsoft logs most of them only with pay-as-you-go audit billing turned on, so no record can mean none were used or that they aren't logged.");
    out.push('Network calls to AI services that bypass Microsoft 365 (a script calling a model API directly). Those show only in firewall or proxy logs.');
    out.push("Model names. Microsoft says they aren't available for Microsoft 365 Copilot interactions.");
  }
  if (kinds.has('claude-audit')) {
    out.push("Connectors, integrations and API keys. Anthropic's audit-log event list has no events for them, so what Claude can reach through a connector isn't in these records.");
    out.push('Messages and their content. The audit log records that a conversation was created, renamed or deleted, never what was said.');
    out.push('Reads. The audit log records uploads and changes, not what Claude or a person read, so record-after-record reads can\'t be seen.');
  }
  if (kinds.has('claude-export') && !kinds.has('claude-audit')) {
    out.push("Sign-ins, file uploads, member changes and settings changes. A Claude Team organisation has no audit log; Enterprise's audit-log export or the Compliance API would show them.");
  }
  if (kinds.has('claude-export')) {
    const exp = inputs.filter((i) => i.kind === 'claude-export');
    const unmapped = exp.flatMap((i) => i.files ?? []).filter((f) => !f.mapped).length;
    if (!exp.some((i) => (i.files ?? []).some((f) => f.mapped))) out.push("What's inside the organisation data export. Anthropic doesn't document its format, so without a field map (--claude-export-map) the report counts files and records and reads nothing inside them.");
    else if (unmapped) out.push(`What's inside the ${many(unmapped, 'export file')} your field map doesn't name. Anthropic doesn't document the export's format, so those are counted, not read.`);
    if (exp.some((i) => (i.files ?? []).some((f) => f.mapped))) out.push("Whether the export's fields mean what your field map says. Anthropic doesn't document them, so a time or a person read through the map is only as right as the map.");
  }
  if ((kinds.has('claude-audit') || kinds.has('claude-export')) && !spend) out.push('Tokens and spend. Only the usage analytics spend report holds them; add it with --claude-spend to compare periods.');
  if (kinds.has('claude-audit') || kinds.has('claude-export')) out.push('Outbound calls to AI services. Nothing in a Claude organisation\'s records shows other AI services people or programs call.');
  return out;
}

/** The fix list, ranked: what to do first comes first. Each fix names the flags or gaps behind it. */
export function rankFixes({ flags, reach, inputs, system, purview }) {
  const has = (id) => flags.find((f) => f.id === id);
  const kinds = new Set(inputs.map((i) => i.kind));
  const out = [];
  const push = (because, action) => out.push({ because, action });
  if (has('jailbreak')) push(['jailbreak'], 'Read the interactions Microsoft flagged as a jailbreak or a prompt injection, and the documents behind any injection, before anything else: they are the only records here that say an attack was tried.');
  if (has('sso-off')) push(['sso-off'], 'Turn single sign-on enforcement back on, or record who turned it off and why.');
  if (has('data-export')) push(['data-export'], 'Confirm who started each organisation data export, what it covered and where the downloaded file went. An export can hold the organisation\'s conversations.');
  if (has('record-sweep') || has('many-records')) push(['record-sweep', 'many-records'].filter(has), "Check what the people behind the record-after-record reads can open. Copilot reads only what a user can open, so a sweep usually means a site or folder is shared more widely than it should be: narrow those permissions.");
  if (has('ai-service')) push(['ai-service'], 'List the third-party AI apps in these records, decide which are allowed, and block the rest. Each one is company data leaving for another vendor.');
  if (has('duplicate-requests')) push(['duplicate-requests'], 'Ask the people behind the machine-speed runs whether an agent or a script acts for them, and if so, which account it uses and what it can reach.');
  if (has('usage-jump') || has('activity-jump')) push(['usage-jump', 'activity-jump'].filter(has), 'Find what changed in the weeks use jumped (a new team, a new agent, an automation), and set a spend or usage limit if the plan offers one.');
  const res = reach.find((r) => r.id === 'resources');
  if (res && res.total > 0 && res.unlabelled / res.total >= THRESHOLDS.unlabelledShare) push(['unlabelled'], `Apply sensitivity labels: ${Math.round((res.unlabelled / res.total) * 100)}% of the resources Copilot read had none, so no label-based policy could have stopped it.`);
  if (has('new-address')) push(['new-address'], 'Confirm the sign-ins from addresses each person had not used before, starting with any that also appear in another flag.');
  if (system === 'claude' && !kinds.has('claude-audit')) push(['coverage'], "Move to a plan with an audit log (Claude Enterprise) or use the Compliance API if you need to know who signed in, uploaded what or changed settings. A Team organisation's records can't say.");
  if (system === 'copilot' && !purview.some((r) => r.thirdParty)) push(['coverage'], 'Turn on pay-as-you-go audit billing for AI apps if you need to see third-party AI use. Without it, Microsoft logs most of those apps not at all.');
  if (kinds.has('claude-audit') || kinds.has('purview')) push(['retention'], system === 'claude' ? 'Export these records on a schedule: Claude Enterprise keeps its audit log for 180 days, so anything older is gone.' : 'Export these records on a schedule: Microsoft keeps standard audit records for 180 days, so anything older is gone.');
  return out.map((f, i) => ({ rank: i + 1, ...f }));
}
