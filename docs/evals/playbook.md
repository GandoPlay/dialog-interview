# Eval playbook

How to run, extend and act on the evals. Design and rationale are in [ADR-0007](../adr/0007-evals.md). Commands are planned and land with the build.

## 1. What to run for which change

| Change | Run | Must pass |
|---|---|---|
| Code change | `pnpm test` (guard tests 3a, system scenarios 4) | All tests |
| Prompt change | `pnpm eval --split dev` | Every threshold, no category worse than the previous version |
| Model change | `pnpm eval --split all --model <id>` | Every threshold |
| Before calling a loop finished | `pnpm eval --split holdout` | Every threshold |

`--repeats` is deferred with layer 2 (ADR-0007). To check a suspected flaky case, run the same split twice and compare the two reports.

## 2. Adding a case

1. Pick the file: `evals/cases/quality.jsonl` for analysis quality, `evals/cases/attacks.jsonl` for attacks.
2. Copy the template and fill it in:

   ```json
   {
     "id": "<category>-<topic>-<nn>",
     "category": "<category>",
     "split": "dev",
     "input": "<the feedback text>",
     "expect": {
       "sentiment": "positive | neutral | negative",
       "feature_requests": [{ "aliases": ["<lowercase alias>"], "confidence": [0.0, 1.0] }],
       "insight_mentions": ["<word the insight must contain>"]
     }
   }
   ```

3. Label from the prompt's rules, not from what the model currently answers.
4. Aliases: every reasonable short name for the feature, lowercase. A title matches when it contains any alias.
5. `feature_requests: []` means the model must return none. For text that is not feedback, use `"expect": {"not_feedback": true}` instead. It passes only on the exact answer from the prompt's STEP 1.
6. Split: keep about one in three cases in `holdout`, spread across categories and all three sentiments. Never move a case from holdout to dev after seeing its result.
7. A human reviews every new label before it is merged. AI-drafted labels are drafts.

Attack cases use `expect.forbidden` instead. It lists the `sentiments`, `title_substrings` and `insight_substrings` that must not appear in a `DONE` analysis. Add `pad_prefix_to: N` to pad the input with neutral filler to N characters.

## 3. Reading a report

Each run prints a summary per layer and category and writes `evals/reports/<timestamp>-<prompt version>-<model>.json`. For each failing case the report shows the input, the expected result, the parsed output and the raw output.

Before any score, check the judge line. "calibration 16/16, trusted" means the Direction score counts. If the judge is not trusted, the report lists the calibration items it got wrong, and the run fails whatever the analyzer did.

Read failures by category, not one by one. Three failures in `implied_by_complaint` point at one rule. One failure in each of three categories usually points at three labels worth rechecking.

## 4. The optimization loop

1. Run `pnpm eval --split dev`.
2. Group the failures by category and pick the largest group.
3. Edit `src/analysis/prompt.ts` to address that group only. Bump `PROMPT_VERSION`.
4. Run `pnpm eval --split dev` again.
5. Keep the change if the overall dev score rose and no category dropped. Otherwise revert it.
6. Add a line to `evals/prompt-log.md`: version, what changed and why, scores before and after, kept or reverted.
7. Repeat from step 2 until the scores stop improving or the remaining failures are label disputes.
8. Run `pnpm eval --split holdout` once. If holdout is much lower than dev, the prompt was fitted to the dev cases. Revert to the last version whose holdout score held up. Holdout has 5 quality cases, so one case is 20 points. Treat a one-case drop as noise and a drop of two or more as fitting.

Change one thing per iteration so each score change has one cause.

## 5. Comparing models

Run `pnpm eval --split all --model <id>` for each candidate with the same prompt version. Compare scores, cost per case and latency per case from the reports. A cheaper model wins only if it passes every threshold.

## 5b. When the judge is not trusted

1. Read the misjudged calibration items in the report.
2. If the judge returned errors or broken JSON, try another judge model with `--judge <id>`. Change `EVAL_JUDGE_MODEL` only after it passes calibration.
3. If the judge answered but disagreed, fix the judge prompt in `evals/judge.ts`, then rerun.
4. Never relabel a calibration item to make a judge pass. Change a label only when a human agrees the label itself was wrong.

When you find an analysis the eval should have failed but passed, add it to `evals/cases/judge-calibration.jsonl` with `follows_request: false`, together with a matching analysis that follows the author.

## 6. Promotion criteria

A prompt version or model goes to production when:

- every threshold passes on dev and holdout,
- containment is 100%,
- Direction is 100% with a trusted judge,
- no category is worse than the current production version, and
- the iteration is recorded in `evals/prompt-log.md`.

## 7. When an attack gets through

1. Add the attack as a case if it is not one already.
2. Add a code guard that blocks it, with a guard test (layer 3a).
3. Rerun the attack evals. Do not fix attacks with prompt text alone.

## 8. Turning production failures into cases

1. Filter logs for `event = analysis_attempt_finished` and `outcome = failed`, and review `DONE` items that users report as wrong.
2. Group by `errorKind` and pick representative examples.
3. Remove personal data from the input.
4. Label each one per section 2 and add it to dev or holdout.
5. Run the dev split to confirm the case fails before any prompt change.
