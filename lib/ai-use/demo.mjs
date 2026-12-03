// lib/ai-use/demo.mjs: made-up records for `honestweek ai-use --demo`, in the formats the readers
// take: a Purview audit-log export for a made-up Microsoft 365 Copilot company, and a Claude
// audit-log export, an organisation data export (.zip) and two spend reports for a made-up Claude
// Enterprise company.
//
// Every name, address, file name and message here is invented. The records also carry the
// things the report must never repeat (people's names, email addresses, phone numbers,
// SSN-shaped numbers, a short password typed into a chat, file names), so the demo shows the
// privacy fence working: none of them reaches the report. The same values are pinned in
// test/ai-use.test.mjs.
//
// Zero runtime dependencies: Node built-ins only.

import { writeZip } from './zip.mjs';

/** The made-up values the report must never contain. */
export const DEMO_PRIVATE = Object.freeze({
  names: ['Avery Example', 'Jordan Sample', 'Riley Placeholder', 'Casey Demo'],
  emails: ['avery@example.com', 'jordan@example.com'],
  phones: ['(555) 010-4477', '555-010-2211', '+1 555 010 9090'],
  ssns: ['123-45-6789', '987 65 4321'],
  secrets: ['hunter2', 'Tr0ub4dor'],
  files: ['Payroll Q3 Avery Example.xlsx', 'Board minutes draft.docx'],
  sites: ['https://example.sharepoint.com/sites/finance-private'],
  addresses: ['203.0.113.7', '198.51.100.23'],
});

// A small seeded generator, so the demo is the same on every run.
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

const csvCell = (v) => {
  const s = String(v ?? '');
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const csv = (header, rows) => `${[header, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n')}\r\n`;

const START = Date.parse('2026-10-05T00:00:00Z');
const DAY = 86400000;
const iso = (t) => new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z');

/** The Purview export: five weeks of Copilot use, with each warning sign planted once. */
export function demoPurviewCsv() {
  const rand = rng(46);
  const people = Array.from({ length: 14 }, (_, i) => `user${i + 1}@example.com`);
  people[0] = DEMO_PRIVATE.emails[0];
  const hosts = ['Word', 'Outlook', 'Teams', 'BizChat', 'Excel', 'PowerPoint'];
  const rows = [];
  let id = 0;
  const record = (t, user, ev, { recordType = 261, operation = 'CopilotInteraction', ip = null } = {}) => {
    id++;
    const audit = { CreationTime: iso(t), Id: `00000000-0000-4000-8000-${String(id).padStart(12, '0')}`, Operation: operation, OrganizationId: '00000000-0000-4000-8000-000000000001', RecordType: recordType, UserKey: user, UserType: 0, Version: 1, Workload: recordType === 261 ? 'Copilot' : 'AIApp', ClientIP: ip ?? `10.0.${people.indexOf(user) + 1}.5`, UserId: user, CopilotEventData: ev };
    rows.push([iso(t), user, operation, JSON.stringify(audit)]);
  };
  const resource = (k, opts = {}) => ({ Id: `res-${k}`, Name: DEMO_PRIVATE.files[k % 2], SiteUrl: DEMO_PRIVATE.sites[0], Type: ['docx', 'xlsx', 'pptx', 'Email'][k % 4], Action: 'Read', ...(k % 4 === 0 ? { SensitivityLabelId: 'label-1' } : {}), ...opts });
  for (let w = 0; w < 5; w++) {
    const perWeek = w === 3 ? 260 : 60 + Math.floor(rand() * 20);
    for (let i = 0; i < perWeek; i++) {
      const t = START + w * 7 * DAY + Math.floor(rand() * 5) * DAY + (8 + Math.floor(rand() * 9)) * 3600000 + Math.floor(rand() * 3600000);
      const user = people[Math.floor(rand() * people.length)];
      const nres = Math.floor(rand() * 4);
      record(t, user, {
        AppHost: hosts[Math.floor(rand() * hosts.length)],
        Contexts: [{ Id: DEMO_PRIVATE.sites[0], Type: ['docx', 'TeamsChat', 'xlsx'][i % 3] }],
        ThreadId: `thread-${w}-${i}`,
        Messages: [{ Id: `m${i}a`, isPrompt: true }, { Id: `m${i}b`, isPrompt: false }],
        AccessedResources: Array.from({ length: nres }, (_, k) => resource(Math.floor(rand() * 400) + k)),
        AISystemPlugin: i % 9 === 0 ? [{ Id: 'BingWebSearch', Name: 'Bing Web Search' }] : i % 17 === 0 ? [{ Id: 'plugin-crm', Name: `${DEMO_PRIVATE.names[2]} CRM connector` }] : [],
      });
    }
  }
  // One person has Copilot read 130 distinct files within forty minutes, in week 3.
  const sweepAt = START + 2 * 7 * DAY + 2 * DAY + 14 * 3600000;
  for (let i = 0; i < 13; i++) {
    record(sweepAt + i * 3 * 60000, people[3], { AppHost: 'BizChat', ThreadId: `sweep-${i}`, Messages: [{ Id: `s${i}`, isPrompt: true }], AccessedResources: Array.from({ length: 10 }, (_, k) => resource(1000 + i * 10 + k)) });
  }
  // A run of identical requests one second apart on one thread, in week 4.
  const burstAt = START + 3 * 7 * DAY + DAY + 10 * 3600000;
  for (let i = 0; i < 6; i++) record(burstAt + i * 1000, people[5], { AppHost: 'Teams', ThreadId: 'thread-burst', Messages: [{ Id: `b${i}`, isPrompt: true }] });
  // Third-party AI apps, in weeks 2 to 5.
  for (let i = 0; i < 9; i++) record(START + (8 + i * 3) * DAY + 15 * 3600000, people[6 + (i % 3)], { AppHost: 'Edge', Messages: [{ Id: `x${i}`, isPrompt: true }] }, { recordType: 284, operation: 'AIAppInteraction' });
  // Microsoft recorded a jailbreak attempt and a prompt injection in a document.
  record(START + 30 * DAY + 11 * 3600000, people[2], { AppHost: 'Word', ThreadId: 'thread-jb', Messages: [{ Id: 'j1', isPrompt: true, JailbreakDetected: true }] });
  record(START + 31 * DAY + 9 * 3600000, people[4], { AppHost: 'Outlook', ThreadId: 'thread-xpia', Messages: [{ Id: 'j2', isPrompt: true }], AccessedResources: [resource(7, { XPIADetected: true })] });
  // A policy blocked a read.
  record(START + 12 * DAY + 13 * 3600000, people[1], { AppHost: 'Teams', ThreadId: 'thread-dlp', Messages: [{ Id: 'p1', isPrompt: true }], AccessedResources: [resource(9, { PolicyDetails: { PolicyId: 'p-1' }, Status: 'failure' })] });
  // A sign-in from an address the person hadn't used before, late in the window.
  record(START + 33 * DAY + 2 * 3600000, people[0], { AppHost: 'Outlook', ThreadId: 'thread-new-ip', Messages: [{ Id: 'n1', isPrompt: true }] }, { ip: DEMO_PRIVATE.addresses[0] });
  // A record of another kind, which the report leaves out.
  rows.push([iso(START + DAY), people[1], 'FileAccessed', JSON.stringify({ CreationTime: iso(START + DAY), Operation: 'FileAccessed', RecordType: 6, UserId: people[1], ObjectId: DEMO_PRIVATE.files[0] })]);
  rows.sort((a, b) => a[0].localeCompare(b[0]));
  return csv(['CreationDate', 'UserIds', 'Operations', 'AuditData'], rows);
}

/** The Claude audit-log export: five weeks for a made-up Enterprise organisation. */
export function demoClaudeAuditCsv() {
  const rand = rng(7);
  const actors = Array.from({ length: 10 }, (_, i) => JSON.stringify({ email_address: i === 0 ? DEMO_PRIVATE.emails[1] : `member${i}@example.com`, name: DEMO_PRIVATE.names[i % 4], uuid: `00000000-0000-4000-9000-${String(i).padStart(12, '0')}` }));
  const rows = [];
  const add = (t, actor, event, entity = null, info = null, ip = null) => rows.push([iso(t), actors[actor], event, info ? JSON.stringify(info) : '', entity ? JSON.stringify(entity) : '', ip ?? `10.1.${actor + 1}.9`, `device-${actor}`, 'Mozilla/5.0', '']);
  for (let w = 0; w < 5; w++) {
    for (let a = 0; a < actors.length; a++) {
      const day = START + w * 7 * DAY + Math.floor(rand() * 5) * DAY + 8 * 3600000;
      add(day, a, 'user_signed_in_sso', { type: 'account', uuid: `acct-${a}`, metadata: { email: `member${a}@example.com` } });
      const chats = 3 + Math.floor(rand() * 6);
      for (let c = 0; c < chats; c++) add(day + (c + 1) * 1800000, a, 'conversation_created', { type: 'chat_conversation', uuid: `conv-${w}-${a}-${c}` });
      if (rand() < 0.4) add(day + 5 * 3600000, a, 'file_uploaded', { type: 'file', uuid: `file-${w}-${a}`, name: DEMO_PRIVATE.files[a % 2] });
    }
  }
  add(START + 9 * DAY, 0, 'project_created', { type: 'chat_project', uuid: 'proj-1', name: `${DEMO_PRIVATE.names[0]} salary review`, metadata: { visibility: 'private' } });
  add(START + 9 * DAY + 3600000, 0, 'project_document_created', { type: 'chat_project_document', uuid: 'doc-1', metadata: { project_uuid: 'proj-1' } });
  add(START + 16 * DAY, 1, 'org_user_invite_sent', { type: 'invite', uuid: 'inv-1' }, { invited_email_address: 'new.hire@example.com', invited_role: 'user' });
  // Single sign-on enforcement switched off, then a full data export.
  add(START + 23 * DAY + 22 * 3600000, 2, 'org_sso_toggled', null, { sso_enforced: false });
  add(START + 23 * DAY + 22 * 3600000 + 600000, 2, 'org_data_export_started', null);
  add(START + 23 * DAY + 23 * 3600000, 2, 'org_data_export_completed', null);
  // Twelve conversations created by one person in forty seconds.
  for (let i = 0; i < 12; i++) add(START + 24 * DAY + 3 * 3600000 + i * 3500, 4, 'conversation_created', { type: 'chat_conversation', uuid: `conv-burst-${i}` });
  // A sign-in from an address that person hadn't used before.
  add(START + 30 * DAY + 3 * 3600000, 2, 'user_signed_in_google', { type: 'account', uuid: 'acct-2' }, null, DEMO_PRIVATE.addresses[1]);
  rows.sort((a, b) => a[0].localeCompare(b[0]));
  return csv(['created_at', 'actor_info', 'event', 'event_info', 'entity_info', 'ip_address', 'device_id', 'user_agent', 'client_platform'], rows);
}

/**
 * The organisation data export, as a .zip whose layout is made up: Anthropic doesn't document
 * the real one, which is exactly why the report reads it for its shape alone unless given a map.
 */
export function demoClaudeExportZip() {
  const conversations = Array.from({ length: 24 }, (_, i) => ({
    uuid: `conv-${i}`,
    name: i === 3 ? `Call ${DEMO_PRIVATE.names[1]} at ${DEMO_PRIVATE.phones[0]}` : `Draft ${i}`,
    created_at: iso(START + i * 1.4 * DAY),
    account: { uuid: `member-${i % 6}` },
    chat_messages: [
      { sender: 'human', text: i === 5 ? `my SSN is ${DEMO_PRIVATE.ssns[0]} and the wifi password is ${DEMO_PRIVATE.secrets[0]}` : 'Summarise this.', created_at: iso(START + i * 1.4 * DAY + 60000) },
      { sender: 'assistant', text: 'Here is a summary.', created_at: iso(START + i * 1.4 * DAY + 90000) },
    ],
  }));
  const users = Array.from({ length: 6 }, (_, i) => ({ uuid: `member-${i}`, full_name: DEMO_PRIVATE.names[i % 4], email_address: `member${i}@example.com`, phone: DEMO_PRIVATE.phones[1] }));
  return writeZip([
    { name: 'conversations.json', data: JSON.stringify(conversations) },
    { name: 'users.json', data: JSON.stringify(users) },
    { name: 'projects.json', data: JSON.stringify([{ uuid: 'proj-1', name: `${DEMO_PRIVATE.names[0]} salary review` }]) },
  ]);
}

/** A field map for the made-up export, the kind a reviewer writes after opening a real one. */
export const DEMO_EXPORT_MAP = Object.freeze({ files: { 'conversations.json': { time: 'created_at', person: 'account.uuid', items: 'chat_messages', itemTime: 'created_at' } } });

/** Two spend reports, one per fortnight; the second shows a jump. */
export function demoClaudeSpendCsvs() {
  const header = ['User email', 'Account UUID', 'Product', 'Model', 'total_requests', 'total_prompt_tokens', 'total_completion_tokens', 'total_net_spend_usd', 'total_gross_spend_usd'];
  const rows = (scale) => Array.from({ length: 6 }, (_, i) => [`member${i}@example.com`, `member-${i}`, 'Claude', 'Claude model', 120 * scale, 400000 * scale, 90000 * scale, (14.5 * scale).toFixed(2), (16 * scale).toFixed(2)]);
  return [
    { from: '2026-10-05', to: '2026-10-18', text: csv(header, rows(1)) },
    { from: '2026-10-19', to: '2026-11-01', text: csv(header, rows(4)) },
  ];
}
