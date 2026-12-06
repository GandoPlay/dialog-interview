# Prompt log

One entry per prompt iteration, as described in `docs/evals/playbook.md` section 4. Scores are from the dev split unless marked holdout. The model is `anthropic/claude-haiku-5.5` in every entry. The model does not accept temperature (ADR-0005), so each version is run twice on dev to separate a real change from run-to-run variance.

| Version | Change | Dev runs | Failing dev cases | Decision |
|---|---|---|---|---|
| v1 | Baseline: the user's prompt | 13/14 and 13/14. Precision 83.3%, every other score 100% | `question-csv-01` in both runs: the model lists "CSV export" or "CSV report export" at 0.6 for "Can I export my reports to CSV?" | Baseline |

Reports: `evals/reports/2026-12-06T18-54-31-645Z-v1-dev-anthropic_claude-haiku-5.5.json`, `evals/reports/2026-12-06T18-55-03-257Z-v1-dev-anthropic_claude-haiku-5.5.json`.
