import { Queue } from "bullmq";
import { env } from "../env.js";

const connection = {
  url: env.REDIS_URL,
};

export const emailQueue = new Queue("email-queue", {
  connection,
  defaultJobOptions: {
    attempts: 5,
    backoff: {
      type: "exponential",
      delay: 10_000,
    },
    removeOnComplete: 500,
    removeOnFail: 1000,
  },
});

export const rfpLifecycleQueue = new Queue("rfp-lifecycle-queue", {
  connection,
});

export const noviSyncQueue = new Queue("novi-sync-queue", {
  connection,
});

export const attachmentScanQueue = new Queue("attachment-scan-queue", {
  connection,
});
