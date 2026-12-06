import type { AIMessage } from "@langchain/core/messages";
import { ChatOpenRouter } from "@langchain/openrouter";
import { buildMessages } from "./prompt";
import type { Analysis } from "./schema";
import { PROVIDER_JSON_SCHEMA, validateRawOutput } from "./validate";

export type AnalysisFailureKind = "provider_error" | "timeout" | "invalid_json" | "schema_violation";

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
}

interface CallMetadata {
  usage?: TokenUsage;
  providerRequestId?: string;
}

export type AnalysisOutcome =
  | ({ ok: true; analysis: Analysis; raw: string } & CallMetadata)
  | ({ ok: false; kind: AnalysisFailureKind; message: string; raw: string | null } & CallMetadata);

export interface Analyzer {
  readonly model: string;
  analyze(content: string, options: { signal: AbortSignal }): Promise<AnalysisOutcome>;
}

export interface OpenRouterAnalyzerOptions {
  apiKey: string;
  model: string;
  maxRetries?: number;
  maxTokens?: number;
}

const MAX_ERROR_MESSAGE_LENGTH = 500;

function callMetadata(message: AIMessage): CallMetadata {
  const usage = message.usage_metadata;
  return {
    usage: usage ? { inputTokens: usage.input_tokens, outputTokens: usage.output_tokens } : undefined,
    providerRequestId: message.id,
  };
}

function truncationNote(message: AIMessage): string {
  return message.response_metadata?.finish_reason === "length" ? " (output hit the max token limit)" : "";
}

export function createOpenRouterAnalyzer(options: OpenRouterAnalyzerOptions): Analyzer {
  const chat = new ChatOpenRouter({
    apiKey: options.apiKey,
    model: options.model,
    // No temperature: the default model's endpoints do not accept it, and with
    // require_parameters OpenRouter would then find no endpoint at all.
    maxTokens: options.maxTokens ?? 1000,
    maxRetries: options.maxRetries ?? 2,
    provider: { require_parameters: true },
    siteName: "feedback-insights",
  });

  return {
    model: options.model,

    async analyze(content, { signal }) {
      let message: AIMessage;
      try {
        message = await chat.invoke(buildMessages(content), {
          signal,
          response_format: {
            type: "json_schema",
            json_schema: { name: "feedback_analysis", strict: true, schema: PROVIDER_JSON_SCHEMA },
          },
        });
      } catch (err) {
        if (signal.aborted) {
          return { ok: false, kind: "timeout", message: `aborted: ${String(signal.reason)}`, raw: null };
        }
        const text = err instanceof Error ? err.message : String(err);
        return { ok: false, kind: "provider_error", message: text.slice(0, MAX_ERROR_MESSAGE_LENGTH), raw: null };
      }

      const raw = message.text;
      const metadata = callMetadata(message);
      const validation = validateRawOutput(raw);
      if (validation.ok) return { ok: true, analysis: validation.analysis, raw, ...metadata };
      return {
        ok: false,
        kind: validation.kind,
        message: (validation.message + truncationNote(message)).slice(0, MAX_ERROR_MESSAGE_LENGTH),
        raw,
        ...metadata,
      };
    },
  };
}
