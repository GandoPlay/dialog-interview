import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import type { FeedbackRepository } from "../feedback/repository";
import { decodeCursor, encodeCursor } from "./cursor";
import {
  ErrorBody,
  errorBody,
  FeedbackDetail,
  FeedbackItem,
  FeedbackPage,
  IdParams,
  ListQuery,
  SubmitBody,
  toDetail,
  toItem,
} from "./schemas";

export function registerFeedbackRoutes(
  app: FastifyInstance,
  deps: { repo: FeedbackRepository; wake: () => void },
): void {
  const routes = app.withTypeProvider<ZodTypeProvider>();
  const { repo, wake } = deps;

  routes.post(
    "/feedback",
    { schema: { body: SubmitBody, response: { 200: FeedbackItem, 201: FeedbackItem, 400: ErrorBody } } },
    async (request, reply) => {
      const { item, created } = await repo.insertOrGet(request.body.content);
      request.log.info({ event: "feedback_submitted", feedbackId: item.id, duplicate: !created }, "feedback submitted");
      if (!created) return reply.code(200).send(toItem(item));
      wake();
      return reply.code(201).header("location", `/feedback/${item.id}`).send(toItem(item));
    },
  );

  routes.get(
    "/feedback",
    { schema: { querystring: ListQuery, response: { 200: FeedbackPage, 400: ErrorBody } } },
    async (request, reply) => {
      const { status, limit, cursor } = request.query;
      const after = cursor === undefined ? undefined : decodeCursor(cursor);
      if (cursor !== undefined && !after) {
        return reply.code(400).send(errorBody("VALIDATION_ERROR", "cursor is not valid"));
      }
      const page = await repo.list({ status, limit, after });
      const last = page.items.at(-1);
      return {
        items: page.items.map(toItem),
        next_cursor: page.hasMore && last ? encodeCursor({ createdAt: last.createdAt, id: last.id }) : null,
      };
    },
  );

  routes.get(
    "/feedback/:id",
    { schema: { params: IdParams, response: { 200: FeedbackDetail, 400: ErrorBody, 404: ErrorBody } } },
    async (request, reply) => {
      const row = await repo.getById(request.params.id);
      if (!row) return reply.code(404).send(errorBody("NOT_FOUND", "feedback not found"));
      return toDetail(row);
    },
  );

  routes.post(
    "/feedback/:id/retry",
    {
      schema: {
        params: IdParams,
        response: { 202: FeedbackItem, 400: ErrorBody, 404: ErrorBody, 409: ErrorBody },
      },
    },
    async (request, reply) => {
      const retried = await repo.retry(request.params.id);
      if (retried) {
        wake();
        return reply.code(202).send(toItem(retried));
      }
      const current = await repo.getById(request.params.id);
      if (!current) return reply.code(404).send(errorBody("NOT_FOUND", "feedback not found"));
      return reply
        .code(409)
        .send(errorBody("INVALID_STATE", `only FAILED items can be retried, this item is ${current.status}`));
    },
  );
}
