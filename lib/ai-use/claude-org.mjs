// lib/ai-use/claude-org.mjs: reads a Claude organisation's own records for the AI-use report.
//
// Three inputs, each read as Anthropic documents it and no further (sources are listed in
// docs/ai-use.md):
//
// 1. The audit-log export (Claude Enterprise; Organization settings > Data and privacy > Export
//    logs; 180 days). A CSV with the columns created_at, actor_info, event, event_info,
//    entity_info, ip_address, device_id, user_agent and client_platform. Anthropic lists the
//    event names, and the fields of entity_info (type, uuid, name, metadata), but not what's
//    inside actor_info or most of event_info, so those are read only as opaque values. A person
//    is keyed by actor_info's uuid when actor_info parses as JSON with one, so a name change
//    (user_name_changed) doesn't split one person in two. That the uuid is the person's account
//    is an assumption (Anthropic doesn't document actor_info), and the report says so; otherwise two records with the same
//    actor_info text are the same person, and nothing more. Two event_info fields are read
//    because Anthropic's page shows them by example: sso_enforced on org_sso_toggled, and
//    export_type and initiated_by_anthropic on org_data_export_started.
// 2. The organisation data export (Team and Enterprise; Primary Owner; an emailed link).
//    Anthropic documents what it covers ("conversation data and the user data") but not its
//    file format, its file names or any field. So it's read for its shape alone: which JSON
//    files it holds and how many records each top-level list has. Its fields are read only
//    through a field map the reviewer writes after looking at a real export (--claude-export-map),
//    and the report says which fields came from that map.
// 3. The usage analytics spend report (Team and Enterprise Owners). Anthropic names five of its
//    columns exactly (total_requests, total_prompt_tokens, total_completion_tokens,
//    total_net_spend_usd, total_gross_spend_usd); only those are read, summed over the file.
//    The file carries no dates of its own, so each one is given with the period it covers.
//
// Nothing here keeps text from a record: people, addresses and conversations become opaque keys
// that stay in memory, and an event becomes its documented name.
//
// Zero runtime dependencies: Node built-ins only.

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, extname, join, relative } from 'node:path';

import { parseCsv, parseUtc, rowObject } from './csv.mjs';
import { readZip } from './zip.mjs';

/** The audit log's columns, as Anthropic's Compliance API page lists them. */
export const CLAUDE_AUDIT_COLUMNS = Object.freeze(['created_at', 'actor_info', 'event', 'event_info', 'entity_info', 'ip_address', 'device_id', 'user_agent', 'client_platform']);
/** The entity types Anthropic documents for entity_info. */
export const CLAUDE_ENTITY_TYPES = Object.freeze(['account', 'invite', 'chat_project', 'chat_project_document', 'chat_conversation', 'file', 'sso_connection']);

/** Every event name in Anthropic's audit-log list, by the group the report counts it in. */
export const CLAUDE_EVENT_GROUPS = Object.freeze({
  'sign-in': ['user_signed_in_sso', 'user_signed_in_google', 'user_signed_in_apple', 'user_requested_magic_link', 'user_attempted_magic_link_verification', 'user_sent_phone_code', 'user_verified_phone_code'],
  'sign-out': ['user_signed_out'],
  account: ['user_name_changed'],
  conversation: ['conversation_created', 'conversation_renamed', 'conversation_deleted'],
  file: ['file_uploaded'],
  project: ['project_created', 'project_deleted', 'project_renamed', 'project_visibility_changed', 'project_document_created', 'project_document_deleted'],
  member: ['org_user_invite_sent', 'org_user_invite_accepted', 'org_user_invite_rejected', 'org_user_invite_re_sent', 'org_user_invite_deleted', 'org_user_deleted'],
  identity: ['org_sso_toggled', 'org_sso_connection_deleted', 'org_sso_connection_deactivated', 'org_sso_connection_activated', 'org_sso_add_initiated', 'org_jit_toggled', 'org_entra_tenant_linked', 'org_entra_tenant_unlinked', 'org_domain_verified', 'org_domain_add_initiated'],
  'sensitivity-label': ['org_sensitivity_label_blocked', 'org_sensitivity_label_unblocked'],
  'data-export': ['org_data_export_started', 'org_data_export_completed'],
});
const GROUP_OF = new Map(Object.entries(CLAUDE_EVENT_GROUPS).flatMap(([g, list]) => list.map((e) => [e, g])));
export const CLAUDE_EVENTS = Object.freeze([...GROUP_OF.keys()]);

/** The spend report's columns Anthropic names exactly. */
export const CLAUDE_SPEND_COLUMNS = Object.freeze(['total_requests', 'total_prompt_tokens', 'total_completion_tokens', 'total_net_spend_usd', 'total_gross_spend_usd']);

/** A plain message for an input that can't be read: the command prints it and stops. */
export class InputError extends Error {}

const parseTime = parseUtc;
const parseJson = (v) => {
  const s = String(v ?? '').trim();
  if (!s.startsWith('{')) return null;
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
};

/**
 * The key a person is counted by: actor_info's uuid when actor_info is JSON with a non-empty
 * uuid, so the same account stays one person across a name change; otherwise the raw text.
 * Kept in memory only, never written.
 */
export function actorKey(actorInfo) {
  const raw = String(actorInfo ?? '').trim();
  if (!raw) return null;
  const o = parseJson(raw);
  const uuid = o && (typeof o.uuid === 'string' || typeof o.uuid === 'number') ? String(o.uuid).trim() : '';
  return uuid ? `uuid:${uuid}` : raw;
}

/**
 * exportKind(value) -> 'all' | 'other' | null
 *
 * Anthropic's audit-log page describes org_data_export_started's export_type only as "All
 * organization data", without the value it writes. The raw value never reaches the report (it
 * could carry a name): a few spellings of that one description read as 'all', any other value
 * as 'other' (a type Anthropic doesn't describe), and a missing one as null (unknown).
 */
const ALL_DATA = new Set(['all', 'all_data', 'all_organization_data', 'all_organisation_data', 'all_org_data', 'organization', 'organisation', 'org', 'organization_data', 'organisation_data', 'org_data', 'full', 'full_org', 'full_organization', 'full_organisation']);
export function exportKind(value) {
  if (value === undefined || value === null || (typeof value === 'string' && !value.trim())) return null;
  if (typeof value !== 'string') return 'other';
  return ALL_DATA.has(value.trim().toLowerCase().replace(/[\s-]+/g, '_')) ? 'all' : 'other';
}
/** initiated_by_anthropic, which Anthropic describes as yes or no. */
const yes = (v) => v === true || /^(true|yes)$/i.test(String(v ?? '').trim());

/**
 * parseCsvInput(text, what, name) -> parseCsv's result, or throws an InputError when a quote
 * never closes: every row after it would read as one cell, so the counts would be wrong without
 * saying so. The message goes to the terminal only, so it may name the file.
 */
export function parseCsvInput(text, what, name) {
  const parsed = parseCsv(text);
  if (parsed.unterminated) throw new InputError(`${what} ${name} has a quoted cell that opens on line ${parsed.openLine} and never closes, so the rows after it can't be told apart. Nothing was read from it; check the file wasn't cut short or edited by hand.`);
  return parsed;
}

/**
 * readClaudeAudit(path, { label }) -> { kind, file, records: [...], skipped, ragged, columns: { missing, extra }, unknownEvents }
 *
 * Each record: { source: 'claude-audit', file, line, t, actor, ip, event, group, entityType, ssoEnforced,
 * exportType, byAnthropic } where actor and ip are opaque values (kept in memory only, never
 * written). `file` is the label the report calls this input by ("input 1"), never its name.
 */
export function readClaudeAudit(path, { label = 'input 1' } = {}) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    throw new InputError(`the Claude audit log ${basename(path)} couldn't be read (${err.code ?? err.message})`);
  }
  const { header, rows, ragged } = parseCsvInput(text, 'the Claude audit log', basename(path));
  if (!header.includes('event') || !header.includes('created_at')) throw new InputError(`${basename(path)} doesn't look like a Claude audit-log export: it needs the documented columns created_at and event`);
  const file = label;
  const records = [];
  let skipped = 0;
  const unknownEvents = new Map();
  for (const r of rows) {
    const o = rowObject(header, r.cells);
    const t = parseTime(o.created_at);
    const event = String(o.event ?? '').trim();
    if (t === null || !event) {
      skipped++;
      continue;
    }
    const group = GROUP_OF.get(event) ?? null;
    if (!group) unknownEvents.set(event, (unknownEvents.get(event) ?? 0) + 1);
    const entity = parseJson(o.entity_info);
    const entityType = entity && CLAUDE_ENTITY_TYPES.includes(entity.type) ? entity.type : entity ? 'other' : null;
    // event_info's fields are documented only by example; org_sso_toggled's sso_enforced is one,
    // and org_data_export_started's export_type and initiated_by_anthropic are two more.
    const info = event === 'org_sso_toggled' || event === 'org_data_export_started' ? parseJson(o.event_info) : null;
    const exportType = event === 'org_data_export_started' ? exportKind(info?.export_type) : undefined;
    records.push({
      source: 'claude-audit',
      file,
      line: r.line,
      t,
      actor: actorKey(o.actor_info),
      ip: String(o.ip_address ?? '').trim() || null,
      event: group ? event : null,
      group: group ?? 'other',
      entityType,
      ...(info && typeof info.sso_enforced === 'boolean' ? { ssoEnforced: info.sso_enforced } : {}),
      ...(exportType !== undefined ? { exportType, byAnthropic: yes(info?.initiated_by_anthropic) } : {}),
    });
  }
  return {
    kind: 'claude-audit',
    file,
    records,
    skipped,
    ragged,
    columns: { missing: CLAUDE_AUDIT_COLUMNS.filter((c) => !header.includes(c)), extra: header.filter((h) => h && !CLAUDE_AUDIT_COLUMNS.includes(h)).length },
    unknownEvents: [...unknownEvents.values()].reduce((a, b) => a + b, 0),
  };
}

// ---- the organisation data export

/** The JSON files in an export folder or .zip, as [{ name, text }]. */
function exportFiles(path) {
  let st;
  try {
    st = statSync(path);
  } catch (err) {
    throw new InputError(`the Claude data export ${basename(path)} couldn't be read (${err.code ?? err.message})`);
  }
  if (st.isDirectory()) {
    const out = [];
    const walk = (dir, depth) => {
      if (depth > 4) return;
      for (const d of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, d.name);
        if (d.isDirectory()) walk(p, depth + 1);
        else if (d.isFile() && extname(d.name).toLowerCase() === '.json') out.push({ name: relative(path, p).replace(/\\/g, '/'), text: readFileSync(p, 'utf8') });
      }
    };
    walk(path, 0);
    return out;
  }
  if (extname(path).toLowerCase() === '.zip') {
    let entries;
    try {
      entries = readZip(readFileSync(path));
    } catch (err) {
      throw new InputError(`the Claude data export ${basename(path)} couldn't be unpacked: ${err.message}`);
    }
    return entries.filter((e) => extname(e.name).toLowerCase() === '.json').map((e) => ({ name: e.name.replace(/\\/g, '/'), text: e.data.toString('utf8') }));
  }
  if (extname(path).toLowerCase() === '.json') return [{ name: basename(path), text: readFileSync(path, 'utf8') }];
  throw new InputError(`the Claude data export should be the downloaded .zip, the folder it unpacks to, or one .json file from it; ${basename(path)} is none of those`);
}

/** A value at a dotted path ("account.uuid", "chat_messages") in a parsed record. */
export function atPath(obj, path) {
  let v = obj;
  for (const part of String(path).split('.')) {
    if (v === null || typeof v !== 'object') return undefined;
    v = v[part];
  }
  return v;
}

/**
 * readFieldMap(path) -> { files: { [name]: { time?, person?, items?, itemTime? } } }
 *
 * The reviewer's own statement of which field in an export file holds what, written after
 * opening a real export. Every path must be a dotted name; anything else is refused.
 */
export function readFieldMap(path) {
  let map;
  try {
    map = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new InputError(`the export field map ${basename(path)} couldn't be read as JSON (${err.code ?? err.message})`);
  }
  const files = map?.files;
  if (!files || typeof files !== 'object' || Array.isArray(files)) throw new InputError(`the export field map needs a "files" object, one entry per export file name`);
  const out = {};
  for (const [name, fields] of Object.entries(files)) {
    if (!fields || typeof fields !== 'object') throw new InputError(`the export field map's entry for ${JSON.stringify(name)} must be an object`);
    out[name] = {};
    for (const key of ['time', 'person', 'items', 'itemTime']) {
      if (fields[key] === undefined) continue;
      if (typeof fields[key] !== 'string' || !/^[A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*)*$/.test(fields[key])) throw new InputError(`the export field map's ${key} for ${JSON.stringify(name)} must be a dotted field name such as "created_at"`);
      out[name][key] = fields[key];
    }
  }
  return { files: out };
}

/**
 * readClaudeExport(path, { fieldMap, label }) -> { kind, file, files: [{ name, records, mapped }], records: [...] }
 * `file` is the input's label ("input 1"), never the export's name.
 *
 * Without a field map it reports each JSON file's name and, when its top level is a list, how
 * many records the list holds. With one, each mapped file's records become report records:
 * { source: 'claude-export', file, line: '<name>#<index>', t, actor, items } and, with itemTime,
 * one more per item: { ..., line: '<name>#<index>.<item>', t, actor, item: true }.
 */
export function readClaudeExport(path, { fieldMap = null, label = 'input 1' } = {}) {
  // A file's name can carry a person's or a project's name (a folder per user, a file per id), so
  // the report never shows it: files are numbered in name order, and the map is matched by name
  // in memory only.
  const raw = exportFiles(path).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const file = label;
  const files = [];
  const records = [];
  raw.forEach((f, n) => {
    const label = `file ${n + 1}`;
    let parsed;
    try {
      parsed = JSON.parse(f.text.replace(/^﻿/, ''));
    } catch {
      files.push({ name: label, records: null, unreadable: true });
      return;
    }
    const list = Array.isArray(parsed) ? parsed : null;
    const map = fieldMap?.files?.[f.name] ?? fieldMap?.files?.[basename(f.name)] ?? null;
    files.push({ name: label, records: list ? list.length : null, mapped: !!map });
    if (!list || !map) return;
    list.forEach((rec, i) => {
      const t = map.time ? parseTime(atPath(rec, map.time)) : null;
      const actorRaw = map.person ? atPath(rec, map.person) : undefined;
      const actor = actorRaw === undefined || actorRaw === null ? null : JSON.stringify(actorRaw);
      const items = map.items ? atPath(rec, map.items) : undefined;
      if (t !== null) records.push({ source: 'claude-export', file, line: `${label}, record ${i + 1}`, t, actor, group: 'record', items: Array.isArray(items) ? items.length : null });
      if (map.itemTime && Array.isArray(items)) {
        items.forEach((it, j) => {
          const ti = parseTime(atPath(it, map.itemTime));
          if (ti !== null) records.push({ source: 'claude-export', file, line: `${label}, record ${i + 1}, item ${j + 1}`, t: ti, actor, group: 'item', item: true });
        });
      }
    });
  });
  return { kind: 'claude-export', file, files, records, mapped: !!fieldMap };
}

// ---- the spend report

/**
 * parseSpendSpec("2026-11-02:2026-11-08=path.csv") -> { from, to, path }
 * The period is part of the argument because the file doesn't carry one.
 */
export function parseSpendSpec(spec) {
  const m = /^(\d{4}-\d{2}-\d{2}):(\d{4}-\d{2}-\d{2})=(.+)$/.exec(String(spec ?? ''));
  if (!m) throw new InputError(`--claude-spend takes FROM:TO=FILE, such as 2026-11-02:2026-11-08=spend.csv, since the spend report doesn't say which dates it covers`);
  const from = Date.parse(`${m[1]}T00:00:00Z`);
  const to = Date.parse(`${m[2]}T00:00:00Z`);
  if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) throw new InputError(`--claude-spend's dates ${m[1]}:${m[2]} aren't a period (the second date must be on or after the first)`);
  return { from: m[1], to: m[2], path: m[3] };
}

/**
 * readClaudeSpend({ from, to, path, label }) -> { kind, file, from, to, days, rows, ragged, totals: {...}, missing }
 * `file` is the input's label ("input 1"), never the file's name.
 *
 * Sums the five documented columns over every row. A cell that isn't a number counts as missing.
 */
export function readClaudeSpend({ from, to, path, label = 'input 1' }) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    throw new InputError(`the Claude spend report ${basename(path)} couldn't be read (${err.code ?? err.message})`);
  }
  const { header, rows, ragged } = parseCsvInput(text, 'the Claude spend report', basename(path));
  const present = CLAUDE_SPEND_COLUMNS.filter((c) => header.includes(c));
  if (!present.length) throw new InputError(`${basename(path)} doesn't look like a Claude spend report: it has none of the columns Anthropic names (${CLAUDE_SPEND_COLUMNS.join(', ')})`);
  const totals = Object.fromEntries(present.map((c) => [c, 0]));
  let unreadable = 0;
  for (const r of rows) {
    const o = rowObject(header, r.cells);
    for (const c of present) {
      const cell = String(o[c] ?? '').replace(/[$,\s]/g, '');
      const v = cell === '' ? NaN : Number(cell);
      if (Number.isFinite(v)) totals[c] += v;
      else unreadable++;
    }
  }
  const days = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000) + 1;
  return { kind: 'claude-spend', file: label, from, to, days, rows: rows.length, ragged, lines: rows.length ? [rows[0].line, rows.at(-1).line] : null, totals, missing: CLAUDE_SPEND_COLUMNS.filter((c) => !present.includes(c)), unreadable };
}
