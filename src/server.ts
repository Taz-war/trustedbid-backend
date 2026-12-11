import { env } from "./env.js";
import { buildApp } from "./app.js";
import { sqlClient } from "./db/index.js";
import { redis } from "./lib/redis.js";

async function start() {
  await redis.connect();
  const app = await buildApp();

  const shutdown = async (signal: string) => {
    app.log.info(`Received ${signal}, shutting down gracefully...`);
    await app.close();
    await redis.quit();
    await sqlClient.end();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  await app.listen({ port: env.PORT, host: env.HOST });
}

start().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
