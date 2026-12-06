# AI Collaboration Log: full session notes

The README has the required summary. This file is the full record, kept section by section during planning and build notes during implementation.

Tools: Claude Code (Claude Opus 5.5) for planning, ADRs, code, tests and evals. Codex for second-opinion review and research.

The complete chat with Claude Code is in [`claude-chat-log.md`](claude-chat-log.md).

## Section 1: Foundation

- **Prompt.** "Read the challenge PDF. We need a TypeScript backend, LangChain for the agent features, Postgres, OpenRouter as the provider, a dedup guardrail and an eval. Before building, split the work into main points and plan each one with me. Write an ADR for each section we decide."
- **Steering.** The AI challenged the premise that the system needs an agent. The spec needs one extraction call against a strict schema. We kept LangChain as the model client and structured-output layer only. See ADR-0001.
- **Process.** Planning happens section by section with an ADR per section, so a new session can resume from `docs/adr/` without the chat history.

## Section 2: Data model and state machine

- **AI output that needed correcting.** The AI proposed a second table, `analysis_attempts`, with one row per LLM call, to keep the raw output of failed attempts across retries.
- **How it was corrected.** Prompts: "What is the reason you push to add another table?" and then "Should this be stored in a table, or can we log it in OTel and let the data team use it?" The AI agreed the history is analytics rather than application state. The design became one `feedback` table holding the latest attempt, plus one structured log event per attempt.
- **Verification.** Before accepting, we asked whether the one-table design still made the later sections easier. The AI walked each section and checked the hardest case, a late worker overwriting a newer result. `attempt_count` in the final UPDATE's WHERE clause covers it. See ADR-0002.

## Section 3: Dedup guardrail

- **AI output that needed correcting.** The AI proposed a `submission_count` column and claimed it would tell the product team how many people asked for a feature.
- **How it was corrected.** Prompt: "If someone says 'add. dark mode' and 'Add dark mode please', will submission_count be 2 or two separate rows?" The answer was two rows, which showed the column only counts exact repeats after normalization. Follow-up: "So the product team will not get the data they actually need." We dropped the column, log duplicates as events instead, and listed real demand counting (grouping feature requests by meaning) as future work. See ADR-0003.

## Section 4: Async processing

- **AI output that needed correcting.** The AI assumed a single process and proposed resetting every `ANALYZING` row at startup.
- **How it was corrected.** Prompt: "Explain the workers more clearly, and of course no in-memory queue. Two pods of the same backend would break horribly." With two pods, one pod's restart would reset rows the other was still analyzing. The design moved to a lease on `claimed_at`, fenced finishes, and releasing owned rows on SIGTERM. See ADR-0004.
- **Probing question.** "If workers from two pods access the table, is there a need to lock in a transaction or a mutex?" The AI explained that a mutex is process-local, and walked each race (claim, retry, finish vs lease, duplicate POST) to show that row locks plus conditional UPDATEs cover them without explicit transactions. The race table went into ADR-0004.
- **Clarification.** "Why are you talking about LangChain? Didn't we say not to use it?" The AI pointed out that only the agent was dropped, laid out LangChain against the plain OpenAI SDK, and recommended the SDK. The user chose to keep LangChain.

## Section 5: LLM analysis

- **Verification before design.** The AI read the installed source of `@langchain/core` 1.5.2 and `@langchain/openrouter` 0.4.27 instead of relying on memory. It found that `withStructuredOutput` with `includeRaw` sets `parsed: null` and discards the parse error. That would have made `invalid_json` and `schema_violation` indistinguishable, so the design sends the JSON schema through LangChain and parses and validates in our code.
- **Probing question.** "In terms of scaling, should an LLM fill the JSON, or a classifier such as Jev fill columns like sentiment?" The AI read the Jev docs the user linked. Jev returns typed decisions with probabilities but cannot write the insight or the feature list, so the LLM call stays and Jev became a "with more time" cross-check.
- **Human-written prompt.** The user supplied prompt v1. The AI kept the content and flagged three mechanical issues: literal JSON braces break LangChain's f-string templates, the `</feedback>` tag needs escaping so user text cannot close it, and instructions belong in the system message. See ADR-0005.

## Section 6: HTTP API

- **Probing questions.** "Is `POST /feedback/:id/retry` needed?" and "When does the worker encounter this route?" The AI showed that earlier decisions (no automatic retries, POST never changes an existing item) make the endpoint the only path out of `FAILED`, and that routes and workers only meet through the table: routes write, workers claim. See ADR-0006.

## Section 7: Evals

- **Widening the scope.** Prompt: "Let's make it a bit wider. I want to build the playbook and world of evals for these scenarios." The eval plan grew from one quality dataset to five layers plus a playbook.
- **AI output that needed correcting.** The AI placed adversarial cases in the same layer as analysis quality, as if the prompt's SECURITY section were the defense under test.
- **How it was corrected.** Prompt: "Adversarial is more for guardrails tests rather than the main prompt." The layer became Guardrails: deterministic guard tests without the model, plus attack evals scored on containment across the whole stack. New rule: a failing attack gets a code guard, not more prompt text. This added personal-data redaction before the LLM call. See ADR-0007.
- **Narrowing the scope.** Prompt, during the build: "On second thought, I would narrow the evals down since it's a 3-hour task." The plan went from about 45 cases plus generated robustness transforms to 15 quality cases and 6 attack cases, with layer 2 deferred. ADR-0007 records the cost: one case now moves a score by about 7 points, so the evals catch large regressions only.

## Build notes

- **B2, security review.** An automated review flagged Postgres published on every interface with a committed dev password, while the server log showed the machine on a LAN. Postgres and the API now bind to 127.0.0.1 by default.
- **B3, pagination bug caught before it shipped.** Postgres timestamps have microsecond precision, JavaScript `Date` has millisecond precision, so a cursor built from a `Date` skips rows created within the same millisecond. The first version of the test set all rows to the same millisecond and would have passed with the bug. After spreading rows across microseconds, the test returned 3 of 7 rows on a microsecond column and 7 of 7 after migrating timestamps to millisecond precision.
- **B4, redaction regex bugs found by its own tests.** The first phone pattern missed a number at the end of a sentence, because the trailing period failed the lookahead, and it left the "(" of "(415) 555-0134" behind. The guard tests caught both before the commit.
- **B5, a test that could not fail.** The first "frozen pod" scenario let the stale worker resume after the item was already `DONE`, so the status check alone rejected its write and the `attempt_count` fence was never exercised. The test was rebuilt so the newer attempt is still in flight when the frozen pod resumes. With the fence removed from the query, the test now fails.
- **B5, security review kept as designed.** An automated review flagged that failed attempts log up to 2,000 characters of raw model output. This is the trade-off ADR-0002 accepted. A retry overwrites `raw_response`, so the log is the only record of earlier failures. The model only sees redacted text, and the feedback text itself is never logged.
- **B6, removing a call to prove the test.** Removing the `wake()` call from `POST /feedback` failed three tests, including the end-to-end one, whose worker poll interval is 60 seconds. That shows the submit, not the poll, starts the analysis.
- **B4, the first real call failed where the stubbed tests passed.** OpenRouter answered "No endpoints found that can handle the requested parameters". Its endpoint list showed that no host of `anthropic/claude-haiku-5.5` accepts `temperature`, and `require_parameters` filtered out every host. We kept `require_parameters`, because strict JSON output is what validation relies on, and dropped temperature. The stubbed tests could not catch this, since they mock the provider. ADR-0005 records it.
- **B7, baseline run twice.** Without temperature, one run is one sample. Prompt v1 scored 13/14 on dev in both runs, with the same failing case, so the failure was a prompt gap and not noise.
- **B8, one prompt iteration.** The only failing case was the question "Can I export my reports to CSV?", labeled by the user as no request. One sentence in STEP 2 fixed it in both v2 runs with no category dropping, and v2 then passed the holdout split once, 7/7.
- **B7b, AI output that needed correcting: an eval that could not see a reversal.** The user asked: "A user asks to add post scheduling. The model recommends removing it. Would your evaluation pass that answer?" They had already tried it with a fabricated answer, and it passed. The AI predicted the same before running anything, then confirmed it with three fabricated answers: a reversed insight, a reversed title and insight, and a polite refusal. All three passed with zero failures. The scorer matched topic words, so "Remove post scheduling" counted as naming the topic. The earlier scorer tests had used only correct answers and an obvious injection, never right words with the wrong meaning. This was the second time the same lesson came up (lesson 2), so it is now structural: every eval check gets a negative-control test that must fail.
- **How it was corrected.** The user chose a calibrated LLM judge over a list of reversal verbs. A word list would miss paraphrases such as "Keep publishing manual". The judge must sort 16 labeled good and reversed analyses with 100% accuracy before its Direction score counts. Two candidate judges were measured rather than picked by reputation: `openai/gpt-6-luna` scored 16/16 in three runs, and `mistralai/mistral-large-4-0` scored 5/16 because it returned broken JSON. Disabling the gate made the rubber-stamp test fail. Reading all 21 real v2 outputs found no reversal, and the judge agreed: Direction 8/8 on dev and 5/5 on holdout.

