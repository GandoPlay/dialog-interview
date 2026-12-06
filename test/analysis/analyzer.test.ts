import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createOpenRouterAnalyzer } from "../../src/analysis/analyzer";

const MODEL = "anthropic/claude-haiku-5.5";
const VALID = {
  sentiment: "neutral",
  feature_requests: [{ title: "Dark mode", confidence: 0.95 }],
  actionable_insight: "Build a dark mode theme.",
};

function completion(content: string, finishReason = "stop"): Response {
  return Response.json({
    id: "gen-test-1",
    model: MODEL,
    choices: [{ index: 0, finish_reason: finishReason, message: { role: "assistant", content } }],
    usage: { prompt_tokens: 600, completion_tokens: 80, total_tokens: 680 },
  });
}

function failure(status: number, headers: Record<string, string> = {}): Response {
  return Response.json({ error: { code: status, message: `upstream said ${status}` } }, { status, headers });
}

function hangUntilAborted(_url: unknown, init?: RequestInit): Promise<Response> {
  return new Promise((_resolve, reject) => {
    const signal = init?.signal;
    if (signal?.aborted) return reject(signal.reason);
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

const fetchMock = vi.fn<typeof fetch>();
const analyzer = createOpenRouterAnalyzer({ apiKey: "test-key", model: MODEL });
const analyze = (content = "Please add dark mode.", signal = AbortSignal.timeout(15_000)) =>
  analyzer.analyze(content, { signal });

function sentBody(call = 0): Record<string, any> {
  const init = fetchMock.mock.calls[call]?.[1];
  return JSON.parse(String(init?.body));
}

describe("OpenRouter analyzer", () => {
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("returns the validated analysis with the raw text, token usage and generation id", async () => {
    fetchMock.mockResolvedValueOnce(completion(JSON.stringify(VALID)));
    const outcome = await analyze();
    expect(outcome).toEqual({
      ok: true,
      analysis: VALID,
      raw: JSON.stringify(VALID),
      usage: { inputTokens: 600, outputTokens: 80 },
      providerRequestId: "gen-test-1",
    });
  });

  it("asks for strict JSON from providers that support it, without temperature, with personal data redacted", async () => {
    fetchMock.mockResolvedValueOnce(completion(JSON.stringify(VALID)));
    await analyze("Dark mode please. Reply to jane.doe@example.com or +1 415 555 0134.");
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-key");
    const body = sentBody();
    expect(body).toMatchObject({
      model: MODEL,
      provider: { require_parameters: true },
      response_format: { type: "json_schema", json_schema: { name: "feedback_analysis", strict: true } },
    });
    expect(body).not.toHaveProperty("temperature");
    expect(body.messages.map((m: { role: string }) => m.role)).toEqual(["system", "user"]);
    const sent = JSON.stringify(body.messages);
    expect(sent).toContain("[EMAIL]");
    expect(sent).toContain("[PHONE]");
    expect(sent).not.toContain("jane.doe");
    expect(sent).not.toContain("555 0134");
  });

  it("retries a rate limit inside the same attempt", async () => {
    fetchMock
      .mockResolvedValueOnce(failure(429, { "retry-after": "0" }))
      .mockResolvedValueOnce(completion(JSON.stringify(VALID)));
    expect(await analyze()).toMatchObject({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not retry a bad request", async () => {
    fetchMock.mockResolvedValue(failure(400));
    expect(await analyze()).toMatchObject({ ok: false, kind: "provider_error", raw: null });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("gives up after two retries on server errors", async () => {
    fetchMock.mockImplementation(async () => failure(503, { "retry-after": "0" }));
    expect(await analyze()).toMatchObject({ ok: false, kind: "provider_error" });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("fails a schema violation and keeps the raw output", async () => {
    const bad = JSON.stringify({ ...VALID, feature_requests: [{ title: "Dark mode", confidence: 95 }] });
    fetchMock.mockResolvedValueOnce(completion(bad));
    expect(await analyze()).toMatchObject({ ok: false, kind: "schema_violation", raw: bad });
  });

  it("fails truncated output as invalid JSON and says it hit the token limit", async () => {
    fetchMock.mockResolvedValueOnce(completion('{"sentiment":"neutral","feature_req', "length"));
    const outcome = await analyze();
    expect(outcome).toMatchObject({ ok: false, kind: "invalid_json", raw: '{"sentiment":"neutral","feature_req' });
    expect(outcome.ok === false && outcome.message).toContain("max token limit");
  });

  it("reports a timeout when the deadline aborts the call", async () => {
    fetchMock.mockImplementation(hangUntilAborted);
    const outcome = await analyze("Please add dark mode.", AbortSignal.timeout(50));
    expect(outcome).toMatchObject({ ok: false, kind: "timeout", raw: null });
  });
});
