import { Worker } from "bullmq";
import { and, eq } from "drizzle-orm";
import { db } from "../db/index.js";
import {
  tenants,
  organizations,
  syncRuns,
  syncErrors,
} from "../db/schema/index.js";
import { env } from "../env.js";
import { redis } from "../lib/redis.js";
import { fetchNoviMembers } from "../lib/novi.js";

export function startNoviSyncWorker() {
  return new Worker<{ tenantId: string }>(
    "novi-sync-queue",
    async (job) => {
      const { tenantId } = job.data;
      const lockKey = `lock:novi-sync:${tenantId}`;
      const acquired = await redis.set(lockKey, "1", "EX", 1800, "NX");
      if (!acquired) return;

      const [run] = await db
        .insert(syncRuns)
        .values({ tenantId, status: "running" })
        .returning();

      try {
        const [tenant] = await db
          .select()
          .from(tenants)
          .where(eq(tenants.id, tenantId))
          .limit(1);

        if (!tenant?.noviDomain || !tenant.noviApiKeyEncrypted) {
          throw new Error("Novi AMS credentials not configured for tenant");
        }

        let offset = 0;
        let hasMore = true;
        let processed = 0;
        let created = 0;
        let updated = 0;
        let errorCount = 0;

        while (hasMore) {
          const page = await fetchNoviMembers(
            tenant.noviDomain,
            tenant.noviApiKeyEncrypted,
            offset,
            100
          );

          for (const member of page.results) {
            processed++;
            try {
              const [existing] = await db
                .select({ id: organizations.id })
                .from(organizations)
                .where(
                  and(
                    eq(organizations.tenantId, tenantId),
                    eq(organizations.noviMemberId, member.id)
                  )
                )
                .limit(1);

              if (existing) {
                // Conflict rule: never overwrite member-edited description/geography/categories
                await db
                  .update(organizations)
                  .set({
                    name: member.name,
                    noviMemberType: member.memberType ?? null,
                    status:
                      member.status?.toLowerCase() === "inactive"
                        ? "inactive"
                        : "active",
                    updatedAt: new Date(),
                  })
                  .where(eq(organizations.id, existing.id));
                updated++;
              } else {
                await db.insert(organizations).values({
                  tenantId,
                  name: member.name,
                  type: "vendor",
                  noviMemberId: member.id,
                  noviMemberType: member.memberType ?? null,
                  status: "active",
                });
                created++;
              }
            } catch (err) {
              errorCount++;
              await db.insert(syncErrors).values({
                syncRunId: run!.id,
                noviMemberId: member.id,
                message: err instanceof Error ? err.message : "Sync row error",
              });
            }
          }

          offset += page.results.length;
          hasMore = page.hasMore && page.results.length > 0;
        }

        await db
          .update(syncRuns)
          .set({
            status: "completed",
            recordsProcessed: processed,
            recordsCreated: created,
            recordsUpdated: updated,
            errorCount,
            finishedAt: new Date(),
          })
          .where(eq(syncRuns.id, run!.id));
      } catch (err) {
        await db
          .update(syncRuns)
          .set({ status: "failed", finishedAt: new Date() })
          .where(eq(syncRuns.id, run!.id));
        throw err;
      } finally {
        await redis.del(lockKey);
      }
    },
    { connection: { url: env.REDIS_URL } }
  );
}
