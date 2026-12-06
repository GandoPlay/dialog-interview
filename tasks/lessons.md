# Lessons

Patterns from user corrections. Review at the start of each session.

1. **Ask "does the app need this to run?" before adding state.** History kept for people analyzing the system belongs in logs or telemetry, not in another table. (Section 2: `analysis_attempts` table dropped.)
2. **Test a metric on a near-miss example before claiming what it measures.** "add. dark mode" vs "Add dark mode please" showed `submission_count` only counted exact repeats, not demand. (Section 3.) **Repeated in B7.** The eval scorer matched topic words, so "Remove post scheduling" passed every check for a request to add scheduling, and so did a title "Remove scheduling". Because this happened twice, the rule is now structural: every eval check ships with a negative-control test, an answer with the right words and the wrong meaning, and that test must fail the check.
3. **Design backends for several instances by default.** Never propose recovery or queues that assume one process. Ask "what happens with two pods?" for every piece of state. (Section 4: startup reset replaced by a lease.)
4. **Keep safety out of the prompt-quality layer.** Adversarial cases test code guards and containment across the stack. A failing attack gets a code guard, not more prompt text. (Section 7.)
5. **Name exactly what is being dropped.** "No agent" was read as "no LangChain". State what stays and what goes in the same sentence. (Section 1.)
