import "dotenv/config";
import { rfpLifecycleQueue } from "../lib/queues.js";
import { startEmailWorker } from "./email.worker.js";
import { startRfpCronWorker } from "./rfp-cron.worker.js";
import { startNoviSyncWorker } from "./novi-sync.worker.js";
import { startScanWorker } from "./scan.worker.js";

async function main() {
  console.log("Starting TrustedBid BullMQ workers...");

  await rfpLifecycleQueue.upsertJobScheduler(
    "rfp-lifecycle-15m",
    { every: 15 * 60 * 1000 },
    { name: "rfp-lifecycle-check" }
  );

  const workers = [
    startEmailWorker(),
    startRfpCronWorker(),
    startNoviSyncWorker(),
    startScanWorker(),
  ];

  const shutdown = async () => {
    console.log("Shutting down workers...");
    await Promise.all(workers.map((w) => w.close()));
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

main().catch((err) => {
  console.error("Worker startup failed:", err);
  process.exit(1);
});
