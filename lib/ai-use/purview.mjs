// lib/ai-use/purview.mjs: reads a Microsoft Purview audit-log export (CSV) for the AI-use report.
//
// Read as Microsoft Learn documents it (sources in docs/ai-use.md). The portal's export has the
// columns CreationDate, UserIds, Operations and AuditData, and AuditData is a JSON object. The
// Copilot schema page lists the fields as RecordId, CreationDate, RecordType, Operation, UserId
// and AuditData, so either spelling of a column is read. Inside AuditData:
//
// - the common fields: CreationTime, Id, Operation, RecordType, UserId, UserKey, ClientIP, Workload;
// - a Copilot interaction (RecordType 261, CopilotInteraction) adds CopilotEventData: AppHost,
//   Contexts (Id, Type), ThreadId, Messages (Id, isPrompt, JailbreakDetected), AccessedResources
//   (Id, SiteUrl, Type, Name, SensitivityLabelId, Action, PolicyDetails, Status, XPIADetected),
//   AISystemPlugin (Name, Id, Version; Id BingWebSearch means the public web) and AgentId;
// - third-party AI apps log as AIAppInteraction (284, apps not deployed in the organisation)
//   and ConnectedAIAppInteraction (328, apps deployed in the tenant).
//
// What a record names (a file's name, a site address, a person, an agent's or plugin's name) is
// never kept as text: a resource becomes an opaque key, a person and an address become opaque
// keys, and only values from Microsoft's documented lists (AppHost, a context's Type, a record
// type) reach the report, as honestweek's own words for them.
//
// Zero runtime dependencies: Node built-ins only.

import { readFileSync } from 'node:fs';
import { basename } from 'node:path';

import { parseUtc, rowObject } from './csv.mjs';
import { InputError, parseCsvInput } from './claude-org.mjs';

/** The AppHost values Microsoft documents (audit-copilot and the copilot schema page). */
export const APP_HOSTS = Object.freeze(['Bing', 'BizChat', 'Bookings', 'Copilot in Azure', 'Copilot in Defender', 'Copilot in Intune', 'Designer', 'Edge', 'Excel', 'Forms', 'Logic App', 'Loop', 'M365AdminCenter', 'M365App', 'Microsoft Purview', 'Office', 'OfficeCopilotNotebook', 'OfficeCopilotSearchAnswer', 'OneDrive', 'OneNote', 'OneNoteCopilotNotebook', 'Outlook', 'OutlookOnCanvas', 'OutlookSidepane', 'Planner', 'Power BI', 'PowerPoint', 'PowerPointOnCanvas', 'Security Copilot Standalone', 'SharePoint', 'Stream', 'Teams', 'TeamsAdminPortal', 'VivaEngage', 'VivaGoals', 'VivaPulse', 'Whiteboard', 'Word', 'WordOnCanvas', 'DevUI', 'BashTool', 'VivaCopilot', 'Assist365']);
/** Context types the copilot schema page gives as examples. */
export const CONTEXT_TYPES = Object.freeze(['docx', 'pptx', 'xlsx', 'TeamsMeeting', 'TeamsChannel', 'TeamsChat']);
/** A resource's Type, shown only when it's one of these file types. Microsoft documents Type by
 *  example only ("values like the filetype extension (pptx, docx, etc.)", or a resource type for
 *  non-SharePoint resources), so any other value, which could be a name, reads as "other". The
 *  list is honestweek's, of common document types, not Microsoft's. */
export const RESOURCE_TYPES = Object.freeze(['docx', 'doc', 'docm', 'pptx', 'ppt', 'xlsx', 'xls', 'xlsm', 'pdf', 'txt', 'csv', 'one', 'loop', 'vsdx', 'md', 'html', 'htm', 'msg', 'eml']);
/** A resource's Action, from the values Microsoft gives as common ("read, create, modify"). */
export const RESOURCE_ACTIONS = Object.freeze(['read', 'create', 'modify']);
/** Record types that are AI interactions, by Microsoft's number and name. */
export const AI_RECORD_TYPES = Object.freeze({ 261: 'CopilotInteraction', 284: 'AIAppInteraction', 328: 'ConnectedAIAppInteraction', 334: 'TeamCopilotInteraction' });
const AI_NAMES = new Set(Object.values(AI_RECORD_TYPES));
const THIRD_PARTY = new Set(['AIAppInteraction', 'ConnectedAIAppInteraction']);

const pick = (o, ...names) => {
  for (const n of names) if (o[n] !== undefined && o[n] !== '') return o[n];
  return undefined;
};
const recordTypeName = (v) => {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  if (Number.isInteger(n)) return AI_RECORD_TYPES[n] ?? `type ${n}`;
  return /^[A-Za-z]{2,60}$/.test(String(v)) ? String(v) : null;
};
const list = (v) => (Array.isArray(v) ? v : []);
const flag = (v) => v === true || v === 'true' || v === 'True';
const owns = (o, k) => !!o && Object.prototype.hasOwnProperty.call(o, k);
/** Whether a PolicyDetails value says a policy applied: an empty array, object or string, a
 *  JSON string of one, or one holding only empty values, is no policy at all. */
export function hasPolicy(v) {
  if (v === null || v === undefined || v === false) return false;
  if (Array.isArray(v)) return v.some(hasPolicy);
  if (typeof v === 'object') return Object.values(v).some(hasPolicy);
  const s = String(v).trim();
  if (!s || s === 'null') return false;
  if (/^[[{]/.test(s)) {
    try {
      return hasPolicy(JSON.parse(s));
    } catch {
      // Damaged JSON says nothing for sure, so it isn't read as a block.
      return false;
    }
  }
  return true;
}

/**
 * readPurview(path, { label }) -> { kind, file, records, skipped, ragged, other, columns }
 * `file` is the input's label ("input 1"), never the file's name.
 *
 * Each AI record: { source: 'purview', file, line, t, actor, ip, recordType, thirdParty, app,
 *   thread, contexts: {type: n}, resources: [{ key, type, action, labelled, blocked, xpia }],
 *   web, plugins, agent, jailbreaks, prompts }.
 * `other` counts records of other kinds in the same export, which the report doesn't read.
 */
export function readPurview(path, { label = 'input 1' } = {}) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    throw new InputError(`the Purview audit export ${basename(path)} couldn't be read (${err.code ?? err.message})`);
  }
  const { header, rows, ragged } = parseCsvInput(text, 'the Purview audit export', basename(path));
  if (!header.includes('AuditData')) throw new InputError(`${basename(path)} doesn't look like a Purview audit-log export: it needs the documented AuditData column`);
  const file = label;
  const records = [];
  let skipped = 0;
  let other = 0;
  for (const r of rows) {
    const o = rowObject(header, r.cells);
    let a;
    try {
      a = JSON.parse(o.AuditData);
    } catch {
      skipped++;
      continue;
    }
    if (!a || typeof a !== 'object') {
      skipped++;
      continue;
    }
    const recordType = recordTypeName(a.RecordType ?? pick(o, 'RecordType'));
    const operation = String(a.Operation ?? pick(o, 'Operations', 'Operation') ?? '');
    const kind = AI_NAMES.has(recordType) ? recordType : AI_NAMES.has(operation) ? operation : null;
    if (!kind) {
      other++;
      continue;
    }
    // Microsoft documents both times as UTC; CreationTime is written without an offset.
    const t = parseUtc(a.CreationTime) ?? parseUtc(pick(o, 'CreationDate'));
    if (t === null) {
      skipped++;
      continue;
    }
    const ev = a.CopilotEventData && typeof a.CopilotEventData === 'object' ? a.CopilotEventData : {};
    const contexts = {};
    for (const c of list(ev.Contexts)) {
      const type = CONTEXT_TYPES.includes(c?.Type) ? c.Type : 'other';
      contexts[type] = (contexts[type] ?? 0) + 1;
    }
    const resources = list(ev.AccessedResources).map((x) => ({
      key: String(x?.Id ?? x?.SiteUrl ?? x?.Name ?? '') || null,
      type: RESOURCE_TYPES.includes(String(x?.Type ?? '').toLowerCase()) ? String(x.Type).toLowerCase() : 'other',
      action: RESOURCE_ACTIONS.includes(String(x?.Action ?? '').toLowerCase()) ? String(x.Action).toLowerCase() : x?.Action ? 'other' : null,
      labelled: !!x?.SensitivityLabelId,
      blocked: hasPolicy(x?.PolicyDetails) || /fail|block|denied/i.test(String(x?.Status ?? '')),
      xpia: flag(x?.XPIADetected),
    }));
    const plugins = list(ev.AISystemPlugin);
    records.push({
      source: 'purview',
      file,
      line: r.line,
      t,
      actor: String(a.UserKey ?? a.UserId ?? pick(o, 'UserIds', 'UserId') ?? '').trim() || null,
      ip: String(a.ClientIP ?? '').trim() || null,
      recordType: kind,
      thirdParty: THIRD_PARTY.has(kind),
      app: APP_HOSTS.includes(ev.AppHost) ? ev.AppHost : ev.AppHost ? 'another app' : null,
      thread: String(ev.ThreadId ?? '').trim() || null,
      contexts,
      resources,
      web: plugins.some((p) => p?.Id === 'BingWebSearch'),
      plugins: plugins.filter((p) => p?.Id !== 'BingWebSearch').length,
      agent: !!(ev.AgentId ?? a.AgentId),
      jailbreaks: list(ev.Messages).filter((m) => flag(m?.JailbreakDetected)).length,
      prompts: list(ev.Messages).filter((m) => flag(m?.isPrompt ?? m?.IsPrompt)).length,
      group: THIRD_PARTY.has(kind) ? 'third-party AI app' : 'Copilot',
      // Coverage-only field presence. The ordinary report never emits this object. An empty
      // documented list is different from an omitted field when deciding whether "nothing found"
      // is an answer or an unknown.
      _fields: {
        resources: owns(ev, 'AccessedResources') && Array.isArray(ev.AccessedResources),
        messages: owns(ev, 'Messages') && Array.isArray(ev.Messages),
        address: owns(a, 'ClientIP'),
        grouping: owns(ev, 'ThreadId') || owns(ev, 'AppHost'),
        vendorSignals: (owns(ev, 'Messages') && Array.isArray(ev.Messages) && ev.Messages.some((m) => owns(m, 'JailbreakDetected'))) || (owns(ev, 'AccessedResources') && Array.isArray(ev.AccessedResources) && ev.AccessedResources.some((x) => owns(x, 'XPIADetected') || owns(x, 'PolicyDetails') || owns(x, 'Status'))),
      },
    });
  }
  return { kind: 'purview', file, records, skipped, ragged, other, columns: { hasCreationDate: header.includes('CreationDate'), hasUser: header.includes('UserIds') || header.includes('UserId') } };
}
