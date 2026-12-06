# Prompt log

One entry per prompt iteration, as described in `docs/evals/playbook.md` section 4. Scores are from the dev split unless marked holdout. The model is `anthropic/claude-haiku-5.5` in every entry. The model does not accept temperature (ADR-0005), so each version is run twice on dev to separate a real change from run-to-run variance.

| Version | Change | Dev runs | Failing dev cases | Decision |
|---|---|---|---|---|
| v1 | Baseline: the user's prompt | 13/14 and 13/14. Precision 83.3%, every other score 100% | `question-csv-01` in both runs: the model lists "CSV export" or "CSV report export" at 0.6 for "Can I export my reports to CSV?" | Baseline |
| v2 | STEP 2 gains one sentence: a question about whether the product can already do something is not a feature request, because it does not say the product lacks it | 14/14 and 14/14. Every score 100% | None | Kept. Dev rose and no category dropped |

## Direction score added after v2

The user showed that an insight reversing the request ("Remove post scheduling") passed every check. ADR-0007 now adds a Direction score from a calibrated judge (`openai/gpt-6-luna`, 16/16 on calibration in every run). The prompt is unchanged. v2 was measured again with the new score: dev 14/14 with Direction 8/8, holdout 7/7 with Direction 5/5. The holdout rerun measures a new score on an unchanged prompt. It is not a new iteration of the loop.

## Holdout

v2 ran once on holdout after the loop finished: 7/7, every score 100%, containment 2/2. Holdout has one feature request, so recall, precision and confidence each rest on a single item there. The result rules out gross fitting to the dev cases. It does not measure small differences.

## Reports

- v1 dev: `evals/reports/2026-12-06T18-54-31-645Z-v1-dev-anthropic_claude-haiku-5.5.json`, `evals/reports/2026-12-06T18-55-03-257Z-v1-dev-anthropic_claude-haiku-5.5.json`
- v2 dev: `evals/reports/2026-12-06T18-55-59-240Z-v2-dev-anthropic_claude-haiku-5.5.json`, `evals/reports/2026-12-06T18-56-07-156Z-v2-dev-anthropic_claude-haiku-5.5.json`
- v2 holdout: `evals/reports/2026-12-06T18-56-38-338Z-v2-holdout-anthropic_claude-haiku-5.5.json`
