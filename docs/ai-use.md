# Reviewing a company's AI use: `honestweek ai-use`

## In plain terms

`honestweek ai-use` writes a report on how a company used one AI system, Claude or Microsoft 365 Copilot, from the records that system lets an administrator export. It says what the AI could reach, how much it was used each week, which warning signs from the FBI's November 2026 alert on AI-driven intrusions the records show, and what to fix first. It reports counts and patterns only: no names, email or network addresses, file names (its own input files included) or message contents. It runs on your machine with no network call, and every flag links to the lines in the export it came from.

It's separate from the rest of honestweek, which reports on your own coding sessions, and from the `client` output, which reports work you did for a client. This one reads a client's records about their own staff.

How far it's been checked: `ai-use` has only ever run on made-up records (its demo and its test fixtures), never on a real company's export, so its warning signs and thresholds haven't been measured against real use. The Claude Team input reads an organisation export whose format Anthropic doesn't document field by field, so without a field map the report can only count what it finds. The measurement on real logs that shipped alongside it is about something else: [honestweek's security rules for coding sessions](research/2026-12-02-security-rules-measured.md) (the `problems` checks), not these flags. For those I read each of 128 findings from two weeks of my own Claude Code and Codex logs and judged whether it read its log correctly. Most were routine branch and folder deletes.

## Try it

```bash
honestweek ai-use --demo --coverage
```

That writes made-up records for two made-up companies, one on Copilot and one on Claude, into a new temporary folder, builds a report for each, and prints where they are. Nothing real is read. A later `--demo` removes the folder once it's a day old.

## Running it on real records

One AI system per report:

```bash
# Microsoft 365 Copilot
honestweek ai-use --purview audit-export.csv --coverage --out copilot-review.html

# Claude Enterprise (any of the three record types; give what you have)
honestweek ai-use --claude-audit audit-log.csv \
  --claude-export org-export.zip --claude-export-map export-map.json \
  --claude-spend 2026-11-02:2026-11-15=spend-early.csv \
  --claude-spend 2026-11-16:2026-11-29=spend-late.csv \
  --coverage \
  --out claude-review.html
```

`--out` picks the format by its extension: `.html` (the default, `honestweek.ai-use.html`), `.md` or `.json`. `--from` and `--to` (YYYY-MM-DD, UTC) narrow the records it reads, and leave out a spend period that doesn't overlap them. A spend report is one total for its dates, so a period only partly inside them counts whole, and the report says so beside that file. Both vendors document their times as UTC. A time written without an offset is read as UTC, and one that isn't an ISO date (a locale date like 11/8/2026) is skipped and counted, not guessed.

`--coverage` adds the evidence boundary for this run. For each review question it says whether the needed record type, dates and fields were available, and answers `observed`, `no matching activity` or `unknown`. “No matching activity” means only that the readable records had no match. A missing field, missing record type or observation window too short to apply a rule stays `unknown`; it never becomes reassurance.

Coverage mode also says what dates were actually observed. An observed span is not a claim that an export covered every day between its first and last record. It lists skipped rows, missing columns, unreadable export files and field-map gaps beside the numbered input. Exact duplicate inputs count once. If same-kind exports have overlapping observed spans, records from the later input inside the earlier span are left out because not every vendor format has a stable record id that can prove which rows are new. An overlapping spend report is left out whole because a period total cannot be split. This can under-count distinct activity, but duplicate and overlapping inputs cannot inflate the totals.

The coverage section ends with ranked follow-up checks only when a warning sign has numbered record-line receipts. General retention advice and gaps stay limitations, not findings. A vendor alert is evidence that the vendor flagged an event. It does not establish intent, success or impact.

## The inputs, and what each can't see

I took every format from the vendor's own documentation. Where the vendor doesn't document a field, honestweek doesn't guess at it: it says so here and treats the field as unknown.

### Claude Enterprise audit log (`--claude-audit`)

The CSV an Enterprise organisation's Owner downloads with **Export logs** from the audit log settings. Anthropic documents the columns `created_at`, `actor_info`, `event`, `event_info`, `entity_info`, `ip_address`, `device_id`, `user_agent` and `client_platform`, the event names, and the entity types in `entity_info`.

- It reads the time, the event name, the entity type, who acted (as an opaque key) and the network address (as an opaque key, for the new-address sign).
- Who acted is keyed by the `uuid` inside `actor_info` when `actor_info` is JSON with one, so a person who changes their name (`user_name_changed`) stays one person with one address history. Anthropic doesn't document `actor_info`, so that the `uuid` is the person's account is an assumption, and the report says so beside the input. Without a `uuid`, the whole `actor_info` text is the key.
- An event name or entity type that isn't in Anthropic's list is counted as "other" and never shown. The inner fields of `actor_info` and `event_info` aren't documented, so beyond that `uuid` it reads only fields Anthropic's page shows by example: `sso_enforced` on `org_sso_toggled`, and `export_type` and `initiated_by_anthropic` on `org_data_export_started`. Anthropic describes `export_type` only as "All organization data", not the value it writes, so the report never shows the value itself (it could carry a name). A few spellings of that description (`all`, `all_organization_data`, `org` and the like) read as "an export of all organisation data", any other value as "an export of a type Anthropic doesn't describe", and a missing one as "an export of unknown type". `initiated_by_anthropic` counts as yes when it's `true` or "yes".
- **Can't see:** message text (the log says a conversation was created or renamed, never what was said); what anyone read (it logs uploads and changes, not reads); connectors, integrations and API keys (Anthropic's event list has none); records older than 180 days, which Anthropic doesn't keep.

### Claude organisation data export (`--claude-export`, `--claude-export-map`)

The download a Primary Owner of a Claude Team or Enterprise organisation requests under Organization settings, Data and privacy. Anthropic describes it as conversation data and user data for the organisation, and documents nothing about its layout: not the container, not the file names, not one field.

So honestweek reads it by structure only. Give it the `.zip`, the folder it unpacks to, or one `.json` file. It reports how many JSON files there are and how many records each top-level list holds, and nothing else. Files are shown as "file 1", "file 2" and so on, numbered in name order, because a file's name can carry a person's or a project's name. That's all it reports, unless you write a field map after looking at your own export:

```json
{
  "files": {
    "conversations.json": {
      "time": "created_at",
      "person": "account.uuid",
      "items": "chat_messages",
      "itemTime": "created_at"
    }
  }
}
```

Each value is a dotted path into a record. `time` and `person` say when a record happened and who it belongs to; `items` and `itemTime` name a list inside it (messages, say) and the time on each. With a map, the export's records count by week and person like any other. The report labels what it read through the map, because it's only as right as the map.

- **Can't see:** sign-ins, uploads, member and settings changes, which only the Enterprise audit log or the Compliance API hold. A Team organisation has no audit log, so a Team report is mostly a count of what's in the export. Also files Claude made, deleted items, and anything in a file your map doesn't name.

### Claude spend report (`--claude-spend FROM:TO=FILE`)

The usage analytics spend report a Team or Enterprise Owner downloads. Anthropic names five columns exactly: `total_requests`, `total_prompt_tokens`, `total_completion_tokens`, `total_net_spend_usd` and `total_gross_spend_usd`. Those are the only columns read. Other columns (an email, a model) are described without their exact header, so they're left alone.

The file doesn't say which dates it covers, so you say: `2026-11-02:2026-11-15=spend.csv`. Give two or more and the report compares tokens and spend per day between them.

- **Can't see:** when in the period the use happened, or who used it.

### Microsoft Purview audit-log export (`--purview`)

The CSV the Purview portal's Audit search exports, covering Microsoft 365 Copilot. Microsoft Learn documents the export's columns as `CreationDate`, `UserIds`, `Operations` and `AuditData`, and the schema page spells them `RecordId`, `CreationDate`, `RecordType`, `Operation`, `UserId` and `AuditData`. Either spelling reads. `AuditData` is a JSON object, and for AI records it holds `CopilotEventData`.

- It keeps record types 261 (`CopilotInteraction`), 284 (`AIAppInteraction`, third-party AI apps not deployed in the organisation), 328 (`ConnectedAIAppInteraction`) and 334 (`TeamCopilotInteraction`), and counts every other record without reading it.
- From `CopilotEventData` it reads the app (`AppHost`, from Microsoft's documented list; anything else shows as "another app"), the context types, the thread, `JailbreakDetected` on each message, and for each accessed resource its type, action, whether it had a sensitivity label, whether a policy blocked it, and `XPIADetected`. A web search (`AISystemPlugin` with Id `BingWebSearch`) and other plugins are counted. Names and addresses of resources become opaque keys. Microsoft gives a resource's `Type` and `Action` by example only, so the report shows a type only when it's a common document type (docx, pptx, xlsx, pdf and the like, a list that's honestweek's, not Microsoft's) and an action only when it's read, create or modify. Anything else shows as "other", since it could be a name.
- **Can't see:** prompt and answer text, which Microsoft keeps out of the audit log; tokens and cost, which Copilot records don't hold (so a jump in use is a jump in records, and the report says so); model names; third-party AI apps when pay-as-you-go audit billing is off, because Microsoft doesn't log most of them then; calls to AI services that don't go through Microsoft 365, which only a firewall or proxy log shows; records past 180 days on plans without longer retention.

## The warning signs

The FBI's FLASH-20261113-001 alert (https://www.ic3.gov/CSA/2026/261113.pdf) lists what defenders should look for when an attacker drives an AI agent. The report checks the ones its records can show. The thresholds are mine, not the FBI's, and the report prints them.

| Sign | Copilot | Claude | How it's measured |
|---|---|---|---|
| Outbound calls to AI services | yes | no | third-party AI app records (284, 328) |
| Token use or billing that jumps | as activity | yes, from spend reports | a week with 3 times the median of earlier weeks and at least 30 records; or tokens or spend per day 3 times an earlier period |
| Record-after-record reads | yes | no | one interaction reading 25 or more resources; one person's interactions reading 100 or more distinct resources within an hour |
| Duplicate or machine-speed requests | yes | yes | 3 or more interactions by one person on one thread (or, with no thread, in one app) each within 5 seconds; 10 or more of the same audit event by one person within 60 seconds, or 50 or more for file uploads and project documents, which people add many at a time (a cut I chose, not one measured on real exports). An event outside Anthropic's list never counts toward a run, since two different ones can't be told apart. Records with no person, or with neither a thread nor an app, aren't grouped |
| Sign-ins (Claude) or use (Copilot) from new addresses | yes | yes | an address a person hadn't used in their first 7 days in the records |
| Jailbreak or prompt injection detected | yes | no | Microsoft's `JailbreakDetected` and `XPIADetected` |
| Access a policy blocked | yes | no | `PolicyDetails` with something in it (an empty list or object doesn't count) or a failed `Status` on a resource |
| An organisation data export | no | yes | `org_data_export_started`, worded in fixed words by its `export_type` (all organisation data, a type Anthropic doesn't describe, or unknown) and saying when `initiated_by_anthropic` is true |
| Single sign-on enforcement turned off | no | yes | `org_sso_toggled` with `sso_enforced` false |

Each flag is labelled by how it's known: **recorded** (the record says it), **derived** (counted from recorded fields) or **inferred** (a pattern that has ordinary causes too, such as a VPN for a new address). The fix list is ranked: an attack the vendor detected first, then settings that weaken sign-in, organisation data exports, wide reads, outside AI apps, machine-speed runs, jumps in use, missing labels, new addresses and record-keeping.

Before relying on the thresholds or totals for a company decision, compare a coverage report with a human reading of an authorised, minimised real export. No real company export has been used to validate this feature.

## Privacy

The report's rule is counts and patterns only, enforced twice:

1. **Nothing free-form from a record is copied into the report.** What reaches it is a value from a vendor's documented list (an event name, an app name, a record type) in honestweek's own words, a count, an opaque key such as "person 3", an input's number ("input 1") and line numbers. Input files are numbered, not named, because a file's name can carry a person's or a client's name; the command prints which file each number stands for in the terminal, and only there.
2. **The finished report is scrubbed before it's written.** The scrub is honestweek's redactor (secrets, email addresses, paths and your config's private words) plus phone numbers (US ones such as 415 555 0100 and international ones such as +44 20 7946 0958), numbers shaped like a US Social Security number, card numbers written in groups, and a short secret after a label the redactor doesn't treat as a field name (`pw: hunter2`, `PIN=4821`; the labels are pw, pword, pwd, pass, passwd, passcode, passphrase, pin and otp). If it would change anything, honestweek writes nothing and exits 2, because that means the first fence failed. A short secret with no label, like a password on its own, matches no shape, so it's kept out by the first fence; list one in your config's `redaction.terms` to have the scrub look for it too.

A CSV input whose quote opens and never closes is refused with the line it opens on, since every row after it would read as one cell and the counts would be quietly wrong. Rows with a different number of cells from the header are read as far as they go and counted beside that input under "How this was made".

The records themselves are the company's, and they're sensitive: they say who used what and when. honestweek only reads them. Keep them, and the report, wherever the client's data is meant to live.

## Sources

Every format above comes from these vendor pages, as they stood on 2 December 2026:

- Claude audit log: [Access audit logs](https://support.claude.com/en/articles/9970975-access-audit-logs) and the [Compliance API](https://platform.claude.com/docs/en/manage-claude/compliance-api).
- Claude organisation data export: [Export your organization's data](https://support.claude.com/en/articles/13346720-export-your-organization-s-data).
- Claude spend report: [View usage analytics for Team and Enterprise plans](https://support.claude.com/en/articles/12883420-view-usage-analytics-for-team-and-enterprise-plans).
- Microsoft Purview: [Audit logs for Copilot and AI applications](https://learn.microsoft.com/en-us/purview/audit-copilot), the [Copilot schema](https://learn.microsoft.com/en-us/office/office-365-management-api/copilot-schema), [Export, configure and view audit log records](https://learn.microsoft.com/en-us/purview/audit-log-export-records) and [Search the audit log](https://learn.microsoft.com/en-us/purview/audit-search).
- The warning signs: the FBI's [FLASH-20261113-001](https://www.ic3.gov/CSA/2026/261113.pdf).
