import Fastify, { type FastifyError, type FastifyServerOptions } from "fastify";
import {
  hasZodFastifySchemaValidationErrors,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from "fastify-type-provider-zod";
import type { Pool } from "pg";
import type { FeedbackRepository } from "./feedback/repository";
import { registerFeedbackRoutes } from "./http/routes";
import { errorBody } from "./http/schemas";

export interface AppDeps {
  pool: Pool;
  repo: FeedbackRepository;
  wake: () => void;
  logger?: FastifyServerOptions["logger"];
}

export function buildApp(deps: AppDeps) {
  const app = Fastify({ logger: deps.logger ?? false }).withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  app.setErrorHandler<FastifyError>((err, request, reply) => {
    if (hasZodFastifySchemaValidationErrors(err)) {
      const message = err.validation
        .map((issue) => `${err.validationContext}${issue.instancePath}: ${issue.message}`)
        .join("; ");
      return reply.code(400).send(errorBody("VALIDATION_ERROR", message));
    }
    const status = typeof err.statusCode === "number" ? err.statusCode : 500;
    if (status < 500) return reply.code(status).send(errorBody("VALIDATION_ERROR", err.message));
    request.log.error({ err }, "unhandled error");
    return reply.code(500).send(errorBody("INTERNAL", "internal server error"));
  });

  app.setNotFoundHandler((_request, reply) => reply.code(404).send(errorBody("NOT_FOUND", "route not found")));

  app.get("/healthz", async (_request, reply) => {
    try {
      await deps.pool.query("SELECT 1");
      return { status: "ok" };
    } catch {
      return reply.code(503).send({ status: "unavailable" });
    }
  });

  registerFeedbackRoutes(app, { repo: deps.repo, wake: deps.wake });
  return app;
}

export type App = ReturnType<typeof buildApp>;
