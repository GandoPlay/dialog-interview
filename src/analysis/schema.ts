import { z } from "zod";

export const AnalysisSchema = z
  .object({
    sentiment: z.enum(["positive", "neutral", "negative"]),
    feature_requests: z
      .array(
        z
          .object({
            title: z.string().min(1).max(120),
            confidence: z.number().min(0).max(1),
          })
          .strict(),
      )
      .max(10),
    actionable_insight: z.string().min(1).max(500),
  })
  .strict();

export type Analysis = z.infer<typeof AnalysisSchema>;
