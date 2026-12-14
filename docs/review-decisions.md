# Review decisions and evidence

I want to find the next question I can settle, trace it back to a record and leave the rest available for review. A shorter list alone won't tell me whether this helped.

## Requirements and design review

The current review already ranks concerns, picks examples of three kinds, shows 50 cases at a time and offers a separate worksheet. Those are useful exploration tools. A later repeated failure can sit beyond the opening page. One session can contain routine observations alongside a different, consequential warning. I need direct access to every matching decision and a way back to the full record.

1. **Attention.** Offer independent, reversible controls for targeting cases and folding repeat findings. Include every same-session, unambiguous latest failed retry and distinguish claim warnings from recorded contradictions. Keep gaps, stale passes, earlier concerns and recoveries reachable. Fold only cache misses, oversized output and overthinking within a snapshot, session, pattern, version, severity and current decision. Show count and range. Expand, search, filter, inspect, return focus, edit one judgment, regroup and round-trip the worksheet without changing any other key. Unknown input falls back to full records. No bulk decisions.
2. **Independent evaluation.** Cover quiet sessions, unflagged events in busy sessions, notes and priorities. Separate source accuracy, usefulness, consequence, abstentions, corrections and later recurrence. Bind labels to the reviewed evidence. Keep a blinded first pass and a separate answer key. Measure flagged and missed work with explicit units, sampling probabilities and uncertainty. No self-labeled benchmark.
3. **Check history.** Keep claim-time evidence distinct from later results. A retry must match the intended check, session, agent and working context and start after the failure completes. A skipped component, partial result, changed revision, intervening edit, overlapping run or unclear result cannot establish full recovery. Distinguish historical remote checks from local evidence. Preserve typed reasons and receipts. Never execute transcript commands.
4. **First investigation.** Add an explicitly synthetic find walkthrough. Resolve a real demo pull request through lookup, then use replay for the prompt, edit, check and recorded outcome. Explain the limits of inferred links, show a scoped follow-up and stop at missing evidence. Preserve normal search, including separate repositories with the same number. Exercise dates across midnight, missing sessions and file paths without inferring a rename from a shared name. No user log access in the demo.
5. **Recipient verification.** Preserve the two separately generated allowlisted exports. Show the exact Markdown alongside the HTML preview. Reconcile source rows with included and omitted observations and provide a private reference map. Reject ambiguous links. Keep project filters and raw records out of both downloads. Make client repository scope explicit for shared configurations, refuse out-of-scope items before writing, keep the full redactor and check the period. Keep the weekly coverage receipt and verify-or-abort behavior. A person still reviews free text and decides what to send.

**Review decisions.** Grouping by session alone can hide unrelated evidence. Inferring a root cause, automatically judging every alert, fuzzy file matching and external model calls would introduce new error modes. Keep those out. A later matching pass answers only the recorded check. A narrower run cannot settle the whole suite. A previously saved review lacks the raw opportunities needed for an independent sample. Generate that sample from the configured sources. Compare changes on unseen work before considering a new default.

## Implementation and evaluation order

1. Freeze the requirements and create the evaluation fixtures first. Run the new scenarios on the existing product. Capture the expected failures and retain existing passing cases as controls. No product edits before this gate.
2. Build pure attention selection and repeat membership over the redacted snapshot. Wire them into an opt-in dashboard with accessible controls. Verify a failure beyond the first page, duplicate project labels, a warning beside many repeats, partial and empty windows, keyboard navigation and unchanged worksheet and recipient bytes.
3. Build the audit sampler, correction and scoring path. Use a known synthetic population to check inclusions, exclusions, weights, missing labels, stale judgments, disagreement and denominator arithmetic. Keep the answer key and the reviewer's work outside git.
4. Extend coverage, follow-up, comparison and trace together. Evaluate changed filters, partial summaries, missing timestamps, concurrent finishes, revision changes, unrelated edits, historical checks, fail-pass-edit and fail-pass-fail. The evidence tests decide the result independently of display text.
5. Add the guided demo to find and validate it through the executable and replay. Exercise the existing lookup and client fixtures. Add recipient accounting, exact previews and client scope tests using synthetic secrets and conflicting projects.
6. Run the whole suite, then exercise the generated page offline at desktop and phone widths. Verify focus return, a member-only worksheet edit and exact download bytes. Check production-sized counts privately, without copying logs into tests. Review the integrated diff and run supported CI before landing. A release and a change of default remain separate decisions.

## What would justify a new default

Freeze author and project scope, source versions, rule versions, seed, time budget, acceptable error bounds and minimum useful improvement before opening a later nonoverlapping period. Keep related work together. Blind independent reviewers to detection and ordering. Review source context first, including a random set of whole sessions to catch parser omissions. Keep unresolved cases visible. Reconcile disagreements independently. Use matched disjoint blocks, alternate reviewers and view order, keep time equal and measure verified actions per minute, first correct action, abandonment, wrong actions and consequential misses. Compare each control separately. Use group-level uncertainty intervals and report sparse groups as inconclusive. A lost receipt, private disclosure, false recovery or hidden consequential case blocks promotion. Synthetic tests establish behavior only. Independent human results require a future window and authorized local review.

## Try the review locally

Run these in a folder outside Git. Every output directory must be new and its parent must already exist.

```sh
honestweek find --demo --walkthrough
honestweek problems --demo --review --attention --review-out review
```

Open `review/review.html`. In Cases, open a decision, inspect the timeline and use Escape to return. Check Judgments for repeated findings. A group describes a pattern in one session, never an established common cause. Edit an individual finding and download the worksheet. To apply it, run the review again with the same scope and `--judgments <saved file>`. The recipient previews reflect the saved snapshot. They don't change while you edit the worksheet. Compare the private receipt map to the Evidence list before sharing a downloaded copy. Keep the dashboard and assessment folders private.

For a client report over a subset of configured repositories, set `"repositories": ["your-project"]` inside the existing `client` object. The list must contain distinct, readable-role labels. This confines Git totals and rejects items from other repositories. Leaving it out preserves the existing configuration's scope. Check authored text and links yourself. Repository selection can't tell which client a sentence belongs to.

## Audit completion claims

```sh
honestweek evaluate plan --demo --seed 731 --sample-size 4 --review-minutes 15 --out plan
honestweek evaluate sample --plan plan/plan.json --out sample
honestweek evaluate annotate --plan plan/plan.json --cases sample/cases.json --worksheet sample/annotations.json --reviewer-role independent --out labels
honestweek evaluate score --plan plan/plan.json --cases sample/cases.json --reveal sample/reveal.json --annotations labels/annotations.json --out score
```

For a real plan replace `--demo` with `--from YYYY-MM-DD --to YYYY-MM-DD`. Give both plan and sample the same optional `--config`. The example seed, session cap and time budget are illustrations. The seed fixes the sample. The budget records the intended review time, without measuring attention. Sampling splits the cap across sessions with and without completion warnings. A session can have many messages. The unit is a receipt-bearing assistant message, including messages in busy sessions that drew no warning. Delivery actions and commits are outside this denominator.

Before annotating, keep the reveal and coverage files away from the reviewer. Read each case's session with `honestweek replay <session> --demo` or the same real dates, timezone and configuration. Match the event to the step and inspect what was known at the time. Read whole sessions for missing records. Edit a copy of the blank worksheet, keeping the exact receipt. A blank worksheet is deliberately all unknown. It cannot establish accuracy.

For a correction, use `evaluate correct` with the annotation options and `--previous labels/annotations.json`. Give it a new output folder and only the changed rows. For a second review, start independently from the blank worksheet. Repeat `--annotations` at scoring and use `--adjudication` for a separate reader's decisions. Use `--prior-score` to check a previous window for comparability. Review score.md alongside score.json. A change in warning frequency alone cannot show that a correction worked.
