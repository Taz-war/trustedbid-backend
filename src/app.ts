import Fastify, { type FastifyError } from "fastify";
import {
  serializerCompiler,
  validatorCompiler,
  hasZodFastifySchemaValidationErrors,
} from "fastify-type-provider-zod";
import { sql } from "drizzle-orm";
import { env } from "./env.js";
import { db } from "./db/index.js";
import { redis } from "./lib/redis.js";
import { AppError } from "./lib/errors.js";
import { registerSecurityPlugins } from "./plugins/security.js";
import { loadSession } from "./plugins/auth.js";
import { authRoutes } from "./modules/auth/routes.js";
import { pmRoutes } from "./modules/pm/routes.js";
import { vendorRoutes } from "./modules/vendor/routes.js";
import { sharedRoutes } from "./modules/shared/routes.js";
import { adminRoutes } from "./modules/admin/routes.js";
import { operatorRoutes } from "./modules/operator/routes.js";
import { webhookRoutes } from "./modules/webhooks/routes.js";

export async function buildApp() {
  const app = Fastify({
    logger: {
      level: env.LOG_LEVEL,
      redact: [
        "req.headers.authorization",
        "req.headers.cookie",
        "*.password",
        "*.passwordHash",
        "*.novi_api_key",
      ],
    },
  });

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  await registerSecurityPlugins(app);

  app.decorateRequest("session", null);
  app.addHook("onRequest", loadSession);

  app.setErrorHandler((error: FastifyError, _request, reply) => {
    if (error instanceof AppError) {
      return reply.status(error.statusCode).send({
        code: error.code,
        message: error.message,
        ...(error.fieldErrors ? { fieldErrors: error.fieldErrors } : {}),
      });
    }

    if (hasZodFastifySchemaValidationErrors(error)) {
      const fieldErrors: Record<string, string[]> = {};
      for (const issue of error.validation) {
        const key = issue.instancePath.replace(/^\//, "") || "body";
        fieldErrors[key] = fieldErrors[key] ?? [];
        fieldErrors[key].push(issue.message ?? "Invalid value");
      }
      return reply.status(400).send({
        code: "VALIDATION_ERROR",
        message: "Invalid request payload",
        fieldErrors,
      });
    }

    app.log.error(error);
    const statusCode = error.statusCode ?? 500;
    return reply.status(statusCode).send({
      code: statusCode === 429 ? "RATE_LIMITED" : "INTERNAL_ERROR",
      message:
        statusCode < 500 ? error.message : "An unexpected error occurred",
    });
  });

  // Health checks
  app.get("/health/live", async () => ({ status: "ok" }));

  app.get("/health/ready", async (_request, reply) => {
    try {
      await db.execute(sql`SELECT 1`);
      await redis.ping();
      return { status: "ready", db: "ok", redis: "ok" };
    } catch (err) {
      return reply.status(503).send({
        status: "not_ready",
        error: err instanceof Error ? err.message : "Health check failed",
      });
    }
  });

  // API v1 routes
  await app.register(authRoutes, { prefix: "/api/v1/auth" });
  await app.register(pmRoutes, { prefix: "/api/v1/pm" });
  await app.register(vendorRoutes, { prefix: "/api/v1/vendor" });
  await app.register(sharedRoutes, { prefix: "/api/v1" });
  await app.register(adminRoutes, { prefix: "/api/v1/admin" });
  await app.register(operatorRoutes, { prefix: "/api/v1/operator" });
  await app.register(webhookRoutes, { prefix: "/api/v1/webhooks" });

  return app;
}
