import type { FeedbackStatus } from "../db/schema";

export const TRANSITIONS = {
  RECEIVED: ["ANALYZING"],
  ANALYZING: ["DONE", "FAILED", "RECEIVED"],
  DONE: [],
  FAILED: ["RECEIVED"],
} as const satisfies Record<FeedbackStatus, readonly FeedbackStatus[]>;

type AllowedTarget<From extends FeedbackStatus> = (typeof TRANSITIONS)[From][number];

export interface Transition<From extends FeedbackStatus, To extends AllowedTarget<From>> {
  from: From;
  to: To;
}

export function transition<From extends FeedbackStatus, To extends AllowedTarget<From>>(
  from: From,
  to: To,
): Transition<From, To> {
  return { from, to };
}
