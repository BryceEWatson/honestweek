// lib/ai-use/coverage.mjs: the opt-in evidence coverage for an AI-use report.
//
// Coverage mode is deliberately conservative. A repeated input is read once. When two exports of
// the same kind cover the same observed time, records from the later input inside the first input's
// span are left out: without a vendor record id common to every format, honestweek cannot prove
// which overlapping rows are new. Overlapping spend periods are left out whole because one period
// total cannot be split. The report says what was left out and may therefore under-count; it never
// silently adds overlapping exports together.

const DAY = 86400000;
const date = (t) => new Date(t).toISOString().slice(0, 10);
const refOf = (r) => ({ file: r.file, line: r.line });

const recordShape = (r) => JSON.stringify(Object.fromEntries(Object.entries(r).filter(([k]) => k !== 'file' && k !== 'line')));
const exactKey = (i) => i._sourceKey ?? (i.kind === 'claude-spend'
  ? `${i.kind}|${i.from}|${i.to}|${JSON.stringify(i.totals)}`
  : `${i.kind}|${(i.records ?? []).map(recordShape).join('\n')}`);
const recordSpan = (i, lo, hi) => {
  let first = Infinity;
  let last = -Infinity;
  for (const r of i.records ?? []) {
    if (r.t < lo || r.t >= hi) continue;
    if (r.t < first) first = r.t;
    if (r.t > last) last = r.t;
  }
  return Number.isFinite(first) ? { first, last } : null;
};
const intersects = (a, b) => a.first <= b.last && b.first <= a.last;
const spendSpan = (i) => ({ first: Date.parse(`${i.from}T00:00:00Z`), last: Date.parse(`${i.to}T00:00:00Z`) + DAY - 1 });

/**
 * De-duplicates inputs and conservatively removes later overlapping records for coverage mode.
 * Returned inputs are clones; the readers' results are not changed.
 */
export function prepareCoverage(rawInputs, { from = null, to = null } = {}) {
  const lo = from ? Date.parse(`${from}T00:00:00Z`) : -Infinity;
  const hi = to ? Date.parse(`${to}T00:00:00Z`) + DAY : Infinity;
  const seen = new Map();
  const prior = new Map();
  const inputs = [];
  const diagnostics = [];
  let duplicateInputs = 0;
  let overlappingInputs = 0;
  let recordsSuppressed = 0;
  let spendReportsSuppressed = 0;

  for (let index = 0; index < rawInputs.length; index++) {
    const source = rawInputs[index];
    const input = { ...source, ...(source.records ? { records: source.records.filter((r) => r.t >= lo && r.t < hi) } : {}) };
    const d = { file: source.file, kind: source.kind, recordsGiven: source.records?.length ?? source.rows ?? 0, recordsUsed: 0, limitations: [] };
    const key = exactKey(source);
    if (seen.has(key)) {
      duplicateInputs++;
      const first = seen.get(key);
      d.duplicateOf = first.file;
      d.limitations.push(`Exact duplicate of ${first.file}; it was not counted again.`);
      if (input.records) input.records = [];
      if (input.kind === 'claude-spend') input._coverageIgnore = true;
      inputs.push(input);
      diagnostics.push(d);
      continue;
    }
    seen.set(key, d);

    const outside = source.kind === 'claude-spend' && ((from && source.to < from) || (to && source.from > to));
    if (outside) {
      input._coverageIgnore = true;
      d.limitations.push('This spend period is outside the requested dates.');
    }
    const span = outside ? null : source.kind === 'claude-spend' ? spendSpan(source) : recordSpan(source, lo, hi);
    if (span) {
      d.observed = { first: date(span.first), last: date(span.last) };
      const earlier = prior.get(source.kind) ?? [];
      const overlap = earlier.filter((x) => intersects(span, x.span));
      if (overlap.length) {
        overlappingInputs++;
        d.overlaps = overlap.map((x) => x.file);
        if (source.kind === 'claude-spend') {
          input._coverageIgnore = true;
          spendReportsSuppressed++;
          d.limitations.push(`Its declared period overlaps ${d.overlaps.join(', ')}; the whole period was left out because its total cannot be split.`);
        } else {
          const before = input.records.length;
          input.records = input.records.filter((r) => !overlap.some((x) => r.t >= x.span.first && r.t <= x.span.last));
          const removed = before - input.records.length;
          recordsSuppressed += removed;
          d.suppressed = removed;
          d.limitations.push(`${removed} record${removed === 1 ? '' : 's'} inside ${d.overlaps.join(', ')}'s observed span ${removed === 1 ? 'was' : 'were'} left out; the remaining records may under-count distinct activity in the overlap.`);
        }
      }
      if (!input._coverageIgnore) earlier.push({ file: source.file, span });
      prior.set(source.kind, earlier);
    }
    if (source.skipped) d.limitations.push(`${source.skipped} row${source.skipped === 1 ? '' : 's'} lacked a readable time or event.`);
    if (source.ragged) d.limitations.push(`${source.ragged} row${source.ragged === 1 ? '' : 's'} had a different number of cells from the header.`);
    if (source.other) d.limitations.push(`${source.other} non-AI record${source.other === 1 ? '' : 's'} ${source.other === 1 ? 'was' : 'were'} not read.`);
    if (source.kind === 'claude-audit' && source.columns?.missing?.length) d.limitations.push(`Documented columns missing: ${source.columns.missing.join(', ')}.`);
    if (source.kind === 'claude-export') {
      const files = source.files ?? [];
      const unreadable = files.filter((f) => f.unreadable).length;
      const unmapped = files.filter((f) => !f.mapped).length;
      if (unreadable) d.limitations.push(`${unreadable} export file${unreadable === 1 ? ' was' : 's were'} not readable as JSON.`);
      if (unmapped) d.limitations.push(`${unmapped} export file${unmapped === 1 ? ' had' : 's had'} no field map, so its contents were counted but not read.`);
    }
    if (source.kind === 'claude-spend') {
      if (source.missing?.length) d.limitations.push(`Documented columns missing: ${source.missing.join(', ')}.`);
      if (source.unreadable) d.limitations.push(`${source.unreadable} numeric cell${source.unreadable === 1 ? ' was' : 's were'} unreadable.`);
    }
    d.recordsUsed = input._coverageIgnore ? 0 : input.records?.length ?? input.rows ?? 0;
    inputs.push(input);
    diagnostics.push(d);
  }
  return { inputs, diagnostics, aggregation: { duplicateInputs, overlappingInputs, recordsSuppressed, spendReportsSuppressed } };
}

const availability = (available, limited = false) => !available ? 'unavailable' : limited ? 'limited' : 'available';
const references = (flags) => {
  const out = [];
  const seen = new Set();
  for (const f of flags) for (const r of f.records ?? []) {
    const key = `${r.file}|${r.line}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(refOf(r));
    }
  }
  return out.slice(0, 50);
};

function question({ id, text, available, limited = false, flags = [], observed = false, eligible = true, detail }) {
  const state = availability(available, limited);
  const answer = flags.length || observed ? 'observed' : state === 'unavailable' || !eligible ? 'unknown' : 'no matching activity';
  return { id, question: text, availability: state, answer, detail, ...(flags.length ? { records: references(flags) } : {}) };
}

// Only compare measures actually present on both sides of the same adjacent pair.
// In particular, net spend and gross spend aren't interchangeable.
export function sharedSpend(a, b) {
  if ([a,b].some((s) => s.unreadable || s.ragged || !(s.rows > 0) || !(s.days > 0))) return null;
  const shared = (k) => Number.isFinite(a.totals[k]) && Number.isFinite(b.totals[k]);
  const tokens = ['total_prompt_tokens','total_completion_tokens'].filter(shared);
  const cost = ['total_net_spend_usd','total_gross_spend_usd'].find(shared);
  const tok = (s) => tokens.reduce((sum, k) => sum + s.totals[k], 0) / s.days;
  const usd = (s) => cost ? s.totals[cost] / s.days : 0;
  return tok(a) > 0 || usd(a) > 0 ? { tok, usd } : null;
}

/** Builds the coverage section after the ordinary analysis has finished. */
export function buildCoverage({ rawInputs, prepared, facts, from = null, to = null }) {
  const flags = (...ids) => facts.flags.filter((f) => ids.includes(f.id));
  const usable = prepared.inputs.filter((i) => !i._coverageIgnore && (i.kind === 'claude-spend' || i.records?.length));
  const kinds = new Set(usable.map((i) => i.kind));
  const purview = usable.filter((i) => i.kind === 'purview');
  const audits = usable.filter((i) => i.kind === 'claude-audit');
  const spend = usable.filter((i) => i.kind === 'claude-spend');
  const records = usable.flatMap((i) => i.records ?? []);
  const hasRecords = records.length > 0;
  const actorRecords = records.filter((r) => r.actor).length;
  const addressRows = records.filter((r) => r.actor && r.ip && (r.source !== 'purview' || r._fields?.address));
  const addressRecords = addressRows.length;
  const addressBaselineDays = facts.thresholds?.baselineDays ?? 7;
  const addressByActor = new Map();
  for (const r of addressRows) {
    const span = addressByActor.get(r.actor) ?? { first: r.t, last: r.t };
    span.first = Math.min(span.first, r.t);
    span.last = Math.max(span.last, r.t);
    addressByActor.set(r.actor, span);
  }
  const addressBaselinesComplete = addressByActor.size > 0 &&
    [...addressByActor.values()].every((span) => span.last - span.first > addressBaselineDays * DAY);
  const purviewRecords = purview.flatMap((i) => i.records ?? []);
  const resourceRecords = purviewRecords.filter((r) => r._fields?.resources).length;
  const vendorSignalRecords = purviewRecords.filter((r) => r._fields?.vendorSignals).length;
  const groupingRecords = facts.system === 'copilot'
    ? purviewRecords.filter((r) => r.actor && r._fields?.grouping && (r.thread || r.app)).length
    : audits.flatMap((i) => i.records ?? []).filter((r) => r.actor && r.event).length;
  const auditEventInfo = audits.every((i) => !i.columns?.missing?.includes('event_info'));
  spend.sort((a,b) => a.from.localeCompare(b.from));
  const enoughJump = facts.system === 'copilot' ? facts.weekly.length >= 3 :
    spend.some((s, i) => i > 0 && sharedSpend(spend[i-1], s));

  const questions = [
    question({ id: 'activity', text: 'What activity was recorded in the requested time?', available: rawInputs.length > 0, limited: !hasRecords || rawInputs.some((i) => i.skipped || i.ragged) || prepared.aggregation.recordsSuppressed > 0, observed: hasRecords, eligible: hasRecords, detail: hasRecords ? `${facts.totals.records} dated records were usable. This is the observed record span, not proof the export covers every day.` : 'No readable dated record was available in the requested window, so no-activity cannot be concluded.' }),
    question({ id: 'reach', text: 'What could the AI system reach?', available: facts.system === 'copilot' ? purview.length > 0 : kinds.has('claude-audit') || kinds.has('claude-export'), limited: facts.system === 'claude' || resourceRecords < purviewRecords.length, observed: facts.reach.length > 0 && (facts.system !== 'copilot' || resourceRecords > 0), eligible: facts.reach.length > 0 && (facts.system !== 'copilot' || resourceRecords > 0), detail: facts.system === 'copilot' ? 'Purview resource fields can show resources attached to recorded interactions; absent fields and activity outside Microsoft 365 remain unknown.' : 'Claude records show selected uploads, projects and export structure, but do not record connector reach or reads.' }),
    question({ id: 'third-party', text: 'Did the records show third-party AI use?', available: facts.system === 'copilot', limited: true, flags: flags('ai-service'), eligible: purview.length > 0, detail: facts.system === 'copilot' ? 'No matching activity means only that no third-party AI record appeared. Microsoft may omit most such use when pay-as-you-go audit billing is off.' : 'Claude organisation records do not show calls to other AI services.' }),
    question({ id: 'usage-jump', text: 'Could a jump in use or spend be compared?', available: facts.system === 'copilot' ? purview.length > 0 : kinds.has('claude-spend'), limited: facts.system === 'copilot' || !enoughJump || prepared.aggregation.spendReportsSuppressed > 0, flags: flags('usage-jump', 'activity-jump'), eligible: enoughJump, detail: facts.system === 'copilot' ? 'At least three observed weeks are needed; records stand in for tokens and cost.' : 'Two adjacent non-overlapping periods need the same readable token or spend measure and a positive baseline.' }),
    question({ id: 'record-reads', text: 'Did the records show record-after-record reads?', available: facts.system === 'copilot' && purview.length > 0, limited: facts.system === 'copilot' && resourceRecords < purviewRecords.length, flags: flags('many-records', 'record-sweep'), eligible: resourceRecords > 0, detail: facts.system === 'copilot' ? 'This needs AccessedResources on dated Purview interactions.' : 'Claude audit and organisation exports do not record reads.' }),
    question({ id: 'duplicate-requests', text: 'Did the records show duplicate or machine-speed requests?', available: hasRecords, limited: groupingRecords < records.length || actorRecords < records.length, flags: flags('duplicate-requests'), eligible: groupingRecords > 0, detail: 'This needs a readable time, person and event or thread/app grouping. Records missing those fields cannot reassure.' }),
    question({ id: 'new-address', text: 'Did use come from addresses not seen before?', available: hasRecords, limited: addressRecords < records.length || !addressBaselinesComplete, flags: flags('new-address'), eligible: addressRecords === records.length && addressBaselinesComplete, detail: `This needs a person, address and more than ${addressBaselineDays} observed days for every person to establish the report-local baseline.` }),
    question({ id: 'vendor-alerts', text: 'Did the vendor flag a jailbreak, prompt injection or policy block?', available: facts.system === 'copilot' && purview.length > 0, limited: facts.system === 'copilot' && vendorSignalRecords < purviewRecords.length, flags: flags('jailbreak', 'blocked'), eligible: vendorSignalRecords > 0, detail: facts.system === 'copilot' ? 'A vendor flag shows that Microsoft flagged an event. It does not establish intent, success or impact, and absent optional fields cannot reassure.' : 'Claude audit and organisation exports have no equivalent fields used by this report.' }),
    question({ id: 'identity-export', text: 'Did the records show weakened sign-in settings or an organisation data export?', available: facts.system === 'claude' && audits.length > 0, limited: facts.system === 'claude' && !auditEventInfo, flags: flags('sso-off', 'data-export'), eligible: audits.length > 0 && auditEventInfo, detail: facts.system === 'claude' ? 'This needs the Claude audit event and event_info columns. An export event says one was started, not what was downloaded or where it went.' : 'Purview Copilot interaction exports do not answer this Claude administration question.' }),
  ];

  const followUps = [];
  for (const fix of facts.fixes) {
    const behind = facts.flags.filter((f) => fix.because.includes(f.id));
    const refs = references(behind);
    if (refs.length) followUps.push({ rank: followUps.length + 1, action: fix.action, flags: behind.map((f) => f.id), records: refs });
  }

  const observed = facts.window.span ? { ...facts.window.span } : null;
  const requested = from || to ? { from, to } : null;
  return {
    scope: {
      requested,
      observed,
      statement: observed
        ? `Readable dated records were observed from ${observed.first} to ${observed.last}. This is not proof the export covered every day${requested ? ' requested' : ''}.`
        : `No readable dated record was observed${requested ? ' in the requested period' : ''}; missing input and no matching activity cannot be distinguished.`,
    },
    aggregation: {
      ...prepared.aggregation,
      statement: 'Exact duplicate inputs were counted once. For overlapping same-kind exports, later records inside an earlier input\'s observed span were left out. Overlapping spend totals were left out whole. This prevents inflation but can under-count distinct activity.',
    },
    inputs: prepared.diagnostics,
    questions,
    followUps,
  };
}
