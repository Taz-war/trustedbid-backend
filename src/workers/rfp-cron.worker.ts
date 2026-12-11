import { Worker } from "bullmq";
import { and, eq, lt, isNull } from "drizzle-orm";
import { db } from "../db/index.js";
import { rfps } from "../db/schema/index.js";
import { env } from "../env.js";

export function startRfpCronWorker() {
  return new Worker(
    "rfp-lifecycle-queue",
    async () => {
      const now = new Date();

      // Auto-close expired active RFPs
      await db
        .update(rfps)
        .set({ status: "closed", closedAt: now, updatedAt: now })
        .where(and(eq(rfps.status, "active"), lt(rfps.dueDate, now)));
    },
    { connection: { url: env.REDIS_URL } }
  );
}
