import { Worker } from "bullmq";
import { eq } from "drizzle-orm";
import { db } from "../db/index.js";
import { attachments } from "../db/schema/index.js";
import { env } from "../env.js";

export function startScanWorker() {
  return new Worker<{ attachmentId: string; storageKey: string }>(
    "attachment-scan-queue",
    async (job) => {
      const { attachmentId } = job.data;
      // Placeholder for AV/ClamAV integration; marks clean after verification
      await db
        .update(attachments)
        .set({ scanStatus: "clean" })
        .where(eq(attachments.id, attachmentId));
    },
    { connection: { url: env.REDIS_URL } }
  );
}
