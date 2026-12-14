# Measure completion warnings against work they did not select

I use `honestweek evaluate` to check two completion-claim warnings against a held-out sample. The sample includes messages the warnings selected and messages they did not select. It stays local, keeps the detector answer key away from reviewers and reports unknown labels as uncertainty.

The first version covers `unverified-done-claim` and `claim-contradicts-evidence` when their source is an agent message. Those pattern families also contain checks about commits and pull request landings. Those checks are counted as outside this message opportunity frame and are not included in its precision or recall.

## Freeze the review before reading it

I make the plan before I open the evaluation window. The plan fixes the dates, timezone, project and author scope, detector versions, numeric sampling seed, review time and the number of sessions to sample.

```sh
honestweek evaluate plan --demo --seed 731 --sample-size 4 --review-minutes 15 --out ../evaluation-plan
```

For a real window I replace `--demo` with `--from`, `--to` and any needed `--timezone` or `--config`. Each command writes a new private folder outside Git. It refuses an existing destination.

## Keep cases separate from the answer key

```sh
honestweek evaluate sample --plan ../evaluation-plan/plan.json --out ../evaluation-sample
```

The sample command writes four files:

- `cases.json` is the blind case list. It has local receipts but no pattern, severity, priority, finding key, decision or sampling stratum.
- `annotations.json` starts every label as unknown. I edit a copy only after reading each case from its local receipt.
- `reveal.json` holds detector joins and sampling weights. I keep it away from reviewers until their labels are frozen.
- `coverage.json` names the eligible, excluded and selected units. A session without a receipt-bearing message is excluded and counted, not silently dropped.

Sampling is by session. When a session is selected, every receipt-bearing agent message in that session enters the sample. Sessions with and without one of the two target warnings are sampled separately, then placed in a different deterministic order in the blind file.

## Record narrow labels

A message gets three separate labels:

- `support`: `unsupported`, `supported`, `not-claim` or `unknown`
- `action`: `warranted`, `routine`, `not-applicable` or `unknown`
- `consequence`: `consequential`, `not-consequential`, `not-applicable` or `unknown`

A whole-session audit is `complete`, `incomplete` or `unknown`. Every label cites one receipt already present on its case and uses a fixed reason code. Notes and other free text are refused.

```sh
honestweek evaluate annotate \
  --plan ../evaluation-plan/plan.json \
  --cases ../evaluation-sample/cases.json \
  --worksheet ./my-labels.json \
  --reviewer-role independent \
  --out ../evaluation-labels
```

Separate reviewers make separate annotation folders. They do not open `reveal.json` or each other's labels. If they disagree, the score keeps that case unknown unless an adjudicator records a separate label file.

## Correct a label without replacing history

I edit a new worksheet and point `correct` at the prior annotation file:

```sh
honestweek evaluate correct \
  --plan ../evaluation-plan/plan.json \
  --cases ../evaluation-sample/cases.json \
  --worksheet ./corrected-labels.json \
  --reviewer-role independent \
  --previous ../evaluation-labels/annotations.json \
  --out ../evaluation-corrected
```

The new decision records the decision it supersedes. The earlier entry remains in the file. A changed receipt or evidence fingerprint invalidates the prior decision instead of carrying it forward. Crafted fields, untyped receipts, broken correction chains and repeated decision IDs are refused.

## Score after labels are frozen

```sh
honestweek evaluate score \
  --plan ../evaluation-plan/plan.json \
  --cases ../evaluation-sample/cases.json \
  --reveal ../evaluation-sample/reveal.json \
  --annotations ../evaluation-labels/annotations.json \
  --out ../evaluation-score
```

I repeat `--annotations` for another independent review. I add `--adjudication` only for a separately recorded adjudicator file. I add `--prior-score` only for an earlier nonoverlapping evaluation that used the same scope, opportunity definition, detector versions and timezone.

The score reports:

- precision among messages the two warnings selected
- recall across unsupported completion-claim opportunities in the sampled messages
- unsupported prevalence among unflagged messages
- actionability and consequence apart from factual support
- whole-session audit completion
- raw counts, inverse-probability weighted counts and bounds that treat unknown labels adversely
- deterministic uncertainty intervals that resample whole sessions within each sampling stratum

A noncensus stratum needs at least two sampled sessions before honestweek reports a sampling interval. With fewer than two, the interval is `inconclusive`. A census needs no sampling interval.

Per-pattern output can report precision for selected cases. Recall stays at the two-rule family level because a blind reviewer does not assign an unflagged message to one detector.

## Read recurrence as an observation

Recurrence is the weighted number of detector occurrences per eligible message opportunity. A comparison is refused when windows overlap or the scope, opportunity definition, detector versions, timezone or prior denominator differs. Even a comparable change is descriptive. It does not establish that a correction caused the change.

An all-unknown worksheet produces unknown point estimates and explicit bounds. It never becomes zero accuracy. Missing logs, receipts and message opportunities remain coverage limits. No evaluation label authorizes a fix, publication or release.
