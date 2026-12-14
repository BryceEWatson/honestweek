# Review what the logs can support

I use this when I want to check a week before I rely on an agent's summary. It reads fresh logs and local Git for configured repositories. It doesn't contact a service, run a suggested fix or publish anything.

```sh
honestweek problems --demo --review
honestweek problems --review --from 2026-11-30 --to 2026-12-06 --review-out ../private-week
```

Pick a new folder with an existing parent outside any Git checkout. Without `--review-out` the command just prints Markdown, or JSON with `--json`. The demo uses made-up data. Use the same config and timezone each time. A large week can require [more memory](checking-a-week.md). Check the dates printed at the top before treating a review as a full week.

## Review and share

I open `review.html` in a browser. It works offline. I can also open Problems in `honestweek view` and choose **Download private Review dashboard** for a snapshot of the full loaded window. The download uses the redacted build even when Show private text is on. If the window includes saved sessions, I run the terminal command above to read the original logs. For a comparison or a judgment sheet I can apply later, I use the terminal command with `--review-out`.

I keep the dashboard private. It includes project labels, local references and evidence that can identify work. I can filter it by project, trace a finding to its session and save my judgments. A selection in the browser doesn't change the original files. I use the downloaded sheet with `--judgments` on the same dates.

In **Share**, I choose the engineering team or leadership view and read the recipient preview. I export only the copy I reviewed. I can save HTML or Markdown, or print the recipient copy to PDF. Before printing I turn off the browser's headers and footers so the local file location stays private. Even a date range and small counts may identify a project to someone who knows the work. Nothing is sent.

The recipient copy uses fixed descriptions and counts. It leaves out project labels, prompts, paths, session identifiers and verbatim notes. I keep the underlying receipts locally. A reader can check the arithmetic but can't independently replay a private session from that copy.

## What happened next

I check possible contradictions first. A commit command after a failed run doesn't prove the commit succeeded or that the same test applies to its contents. A turn can look like a success claim even when a branch or folder change rules out linking it to a particular check. The dashboard keeps these cases uncertain. A landing with no test in its linked sessions might have passed remote checks.

I count failed test runs from test summaries. I also follow up separately on standalone build, lint and type checks with a recorded result. A retry must start after the failure and match the agent, session and single check command, with a matching branch or working folder and no recorded disagreement. I treat the latest completed matching retry as recovery only if it passed and the record shows no later edit. A passing retry doesn't make an earlier claim true. A failure without enough context to match a retry stays uncertain. Multiple failed runs can belong to one case.

I look for interruptions, open tasks and edits after a question or outside the working folder. These are reasons to inspect a replay. The log alone can't tell me whether someone authorized a change elsewhere, intentionally paused the work or finished in a different session. A case can overlap a priority finding or include several kinds of claim. I don't add those counts to estimate mistakes.

## Read the report

Start with `review.md`. It groups the priority findings, gives you a suggested change and describes how to check it. Each finding carries a key and the session and event behind it. Use the command in the report with the key you want. To inspect a session, run `honestweek replay SESSION --from 2026-11-30 --to 2026-12-06` for those same dates. The final section lists the individual verification results. The companion `review.json` contains all findings, including routine notes, the rule versions and the receipts. Keep all four files private. Someone with the report alone can check its arithmetic, but needs the original local records to replay the evidence.

- **Current** means a recorded pass still holds as far as the linked history shows. It can't tell you whether a remote branch changed afterward.
- **Stale** means the check predates later work or the only evidence is historical. **Failed** means the linked check reported failure. A later fix may exist.
- **Unread** means the result couldn't be settled. **Unlinked** means there wasn't enough evidence to connect a check. Neither establishes a false claim.
- The counts cover the messages, test runs and merge records the readers recognized. One message can make several kinds of claims. An unknown record, an unconfigured repository or a missing local branch can leave work out. A week with zero recognized merges doesn't establish that none landed.

## Record your judgment

In `judgments.txt`, edit the middle word of a finding's line. I use `useful` for a correct reading that deserved attention, `routine` for a correct reading that didn't, `wrong` for a misreading, `unsure` when I can't settle it and `unjudged` when I haven't looked. Priority usefulness divides useful findings by the settled priority judgments only. Those judgments are yours. Checking a box doesn't authorize a fix.

To record a miss, append a line with `miss`, the pattern ID, session ID and event ID separated by spaces. Choose a real event in this window. The report suggests up to five sessions with no findings for a spot check. They're chosen by a reproducible ordering of session keys and the start date. A few examples can't tell you the overall miss rate.

```sh
honestweek problems --review --from 2026-11-30 --to 2026-12-06 --since ../private-week/review.json --judgments ../private-week/judgments.txt --review-out ../judged
honestweek problems --review --from 2026-12-07 --to 2026-12-13 --since ../judged/review.json --review-out ../next-week
```

Apply the edited sheet to the original dates first. A missing key or a changed version rejects the sheet. Use the resulting JSON for the next comparison. Earlier unresolved priority findings stay visible when their evidence drops out. A change of rule starts a new comparison. For separate full windows the report shows sessions with a finding out of all checked sessions, only for matching rules that ran in both windows. The workload may have changed. Treat these as observations.

To test a remedy, use **Check the fix works** on the relevant Problems page. The review reads the resulting tagged session. A matching hook firing without another finding is evidence for that test alone. A later finding of the same pattern warrants another look. It can't establish that the same cause returned. No tagged test means the fix is untested here.

## Review the review

To see whether the [pull request brief](review-brief.md) helps, give independent reviewers the same changes, one with the brief and one without it. Decide in advance what evidence settles each disputed claim. Count confirmed issues caught, false alarms, unresolved disagreements and time spent in each group. Keep the examples used to tune a rule separate from those used to evaluate it. The weekly report doesn't measure review speed or detect mistakes that left no record.
