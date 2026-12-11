import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { and, asc, desc, eq, gte, sql } from "drizzle-orm";
import { parse } from "csv-parse/sync";
import { z } from "zod";
import { db } from "../../db/index.js";
import {
  users,
  organizations,
  accessRequests,
  authTokens,
  serviceCategories,
  trainingResources,
  subscriptions,
  tenants,
  syncRuns,
  syncErrors,
  emailTemplates,
  activityEvents,
  rfps,
  bids,
  rfpNotifications,
} from "../../db/schema/index.js";
import { env } from "../../env.js";
import { Errors } from "../../lib/errors.js";
import { generateOpaqueToken, hashToken } from "../../lib/crypto.js";
import { getCached, setCached, invalidateCache } from "../../lib/redis.js";
import { revokeAllUserSessions } from "../../lib/session.js";
import { sanitizeRichHtml } from "../../lib/sanitize.js";
import { getStripe } from "../../lib/stripe.js";
import { emailQueue, noviSyncQueue } from "../../lib/queues.js";
import { requireRole } from "../../plugins/auth.js";

export async function adminRoutes(app: FastifyInstance) {
  app.addHook("preHandler", requireRole(["BOMA_TEAM"]));
  const r = app.withTypeProvider<ZodTypeProvider>();

  // --- Dashboard (60s Redis cache) ---
  r.get("/dashboard", async (request) => {
    const ctx = request.session!;
    const cacheKey = `tenant:${ctx.tenantId}:admin:dashboard`;
    const cached = await getCached(cacheKey);
    if (cached) return cached;

    const ninetyDaysAgo = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);

    const [activePms] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(users)
      .where(
        and(
          eq(users.tenantId, ctx.tenantId),
          eq(users.role, "PM"),
          gte(users.lastLoginAt, ninetyDaysAgo)
        )
      );

    const [activeVendors] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(users)
      .where(
        and(
          eq(users.tenantId, ctx.tenantId),
          eq(users.role, "VENDOR"),
          gte(users.lastLoginAt, ninetyDaysAgo)
        )
      );

    const [rfpCount] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(rfps)
      .where(eq(rfps.tenantId, ctx.tenantId));

    const [bidStats] = await db
      .select({
        count: sql<number>`count(*)::int`,
        totalVolume: sql<string>`coalesce(sum(${bids.totalAmount}), 0)`,
      })
      .from(bids)
      .where(eq(bids.tenantId, ctx.tenantId));

    const [awardedCount] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(bids)
      .where(and(eq(bids.tenantId, ctx.tenantId), eq(bids.status, "awarded")));

    const [notifCount] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(rfpNotifications)
      .where(eq(rfpNotifications.tenantId, ctx.tenantId));

    const recentActivity = await db
      .select()
      .from(activityEvents)
      .where(eq(activityEvents.tenantId, ctx.tenantId))
      .orderBy(desc(activityEvents.createdAt))
      .limit(20);

    const responseRate =
      (notifCount?.count ?? 0) > 0
        ? Math.round(((bidStats?.count ?? 0) / notifCount!.count) * 100)
        : 0;

    const payload = {
      active_pms_90d: activePms?.count ?? 0,
      active_vendors_90d: activeVendors?.count ?? 0,
      total_rfps: rfpCount?.count ?? 0,
      total_bids: bidStats?.count ?? 0,
      total_awards: awardedCount?.count ?? 0,
      response_rate_pct: responseRate,
      total_volume: Number(bidStats?.totalVolume ?? 0),
      recent_activity: recentActivity,
    };

    await setCached(cacheKey, payload, 60);
    return payload;
  });

  // --- Access Requests ---
  r.get(
    "/access-requests",
    {
      schema: {
        querystring: z.object({
          status: z.enum(["pending", "approved", "declined", "all"]).optional(),
        }),
      },
    },
    async (request) => {
      const ctx = request.session!;
      const conditions = [eq(accessRequests.tenantId, ctx.tenantId)];
      if (request.query.status && request.query.status !== "all") {
        conditions.push(eq(accessRequests.status, request.query.status));
      }

      return db
        .select()
        .from(accessRequests)
        .where(and(...conditions))
        .orderBy(desc(accessRequests.createdAt));
    }
  );

  r.post(
    "/access-requests/:id/approve",
    { schema: { params: z.object({ id: z.string().uuid() }) } },
    async (request) => {
      const ctx = request.session!;
      const [reqRow] = await db
        .select()
        .from(accessRequests)
        .where(
          and(
            eq(accessRequests.id, request.params.id),
            eq(accessRequests.tenantId, ctx.tenantId)
          )
        )
        .limit(1);

      if (!reqRow) throw Errors.notFound("Access request");
      if (reqRow.status !== "pending") {
        throw Errors.badRequest("Request has already been reviewed");
      }

      const rawToken = generateOpaqueToken();
      const tokenHash = hashToken(rawToken);
      const now = new Date();
      const orgType = reqRow.requestedRole === "PM" ? "pm" : "vendor";

      await db.transaction(async (tx) => {
        const [org] = await tx
          .insert(organizations)
          .values({
            tenantId: ctx.tenantId,
            name: reqRow.companyName,
            type: orgType,
            serviceGeography: reqRow.serviceArea,
            status: "active",
          })
          .returning();

        const [firstName, ...rest] = reqRow.contactName.trim().split(/\s+/);
        const lastName = rest.join(" ") || "-";

        const [user] = await tx
          .insert(users)
          .values({
            tenantId: ctx.tenantId,
            organizationId: org!.id,
            email: reqRow.email.toLowerCase(),
            firstName: firstName || "Member",
            lastName,
            role: reqRow.requestedRole,
            status: "active",
            emailVerifiedAt: now,
          })
          .returning();

        await tx.insert(authTokens).values({
          tenantId: ctx.tenantId,
          userId: user!.id,
          type: "invite",
          tokenHash,
          expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        });

        await tx
          .update(accessRequests)
          .set({
            status: "approved",
            reviewedBy: ctx.userId,
            reviewedAt: now,
          })
          .where(eq(accessRequests.id, reqRow.id));
      });

      await invalidateCache(`tenant:${ctx.tenantId}:vendors:dir`);

      await emailQueue
        .add("member_activated", {
          tenantId: ctx.tenantId,
          eventKey: "member_activated",
          recipientEmail: reqRow.email,
          variables: {
            recipient_name: reqRow.contactName,
            invite_url: `${env.FRONTEND_URL}/reset-password?token=${rawToken}`,
          },
        })
        .catch(() => {});

      return { status: "approved" };
    }
  );

  r.post(
    "/access-requests/:id/decline",
    { schema: { params: z.object({ id: z.string().uuid() }) } },
    async (request) => {
      const ctx = request.session!;
      const [updated] = await db
        .update(accessRequests)
        .set({
          status: "declined",
          reviewedBy: ctx.userId,
          reviewedAt: new Date(),
        })
        .where(
          and(
            eq(accessRequests.id, request.params.id),
            eq(accessRequests.tenantId, ctx.tenantId)
          )
        )
        .returning();

      if (!updated) throw Errors.notFound("Access request");
      return updated;
    }
  );

  // --- Members ---
  r.get("/members", async (request) => {
    const ctx = request.session!;
    return db
      .select({
        id: users.id,
        email: users.email,
        first_name: users.firstName,
        last_name: users.lastName,
        role: users.role,
        status: users.status,
        organization_id: users.organizationId,
        organization_name: organizations.name,
        last_login_at: users.lastLoginAt,
        created_at: users.createdAt,
      })
      .from(users)
      .innerJoin(organizations, eq(users.organizationId, organizations.id))
      .where(eq(users.tenantId, ctx.tenantId))
      .orderBy(desc(users.createdAt));
  });

  r.post(
    "/members/:id/deactivate",
    { schema: { params: z.object({ id: z.string().uuid() }) } },
    async (request) => {
      const ctx = request.session!;
      const [user] = await db
        .select({ id: users.id, status: users.status })
        .from(users)
        .where(
          and(
            eq(users.id, request.params.id),
            eq(users.tenantId, ctx.tenantId)
          )
        )
        .limit(1);

      if (!user) throw Errors.notFound("Member");

      const nextStatus = user.status === "active" ? "inactive" : "active";
      await db
        .update(users)
        .set({ status: nextStatus, updatedAt: new Date() })
        .where(eq(users.id, user.id));

      if (nextStatus === "inactive") {
        await revokeAllUserSessions(user.id);
      }

      await invalidateCache(`tenant:${ctx.tenantId}:vendors:dir`);
      return { id: user.id, status: nextStatus };
    }
  );

  r.post("/members/import-csv", async (request) => {
    const ctx = request.session!;
    const file = await request.file();
    if (!file) throw Errors.badRequest("CSV file is required");

    const buf = await file.toBuffer();
    const records = parse(buf, {
      columns: true,
      skip_empty_lines: true,
      trim: true,
    }) as Array<Record<string, string>>;

    let created = 0;
    let updated = 0;
    let skipped = 0;
    const errors: Array<{ row: number; message: string }> = [];

    for (let i = 0; i < records.length; i++) {
      const row = records[i]!;
      const email = row.email?.trim().toLowerCase();
      const companyName = row.company_name?.trim();
      const role = (row.role?.trim().toUpperCase() ?? "VENDOR") as
        | "PM"
        | "VENDOR";

      if (!email || !companyName) {
        errors.push({ row: i + 1, message: "Missing email or company_name" });
        skipped++;
        continue;
      }

      try {
        const [existingUser] = await db
          .select({ id: users.id })
          .from(users)
          .where(
            and(
              eq(users.tenantId, ctx.tenantId),
              sql`lower(${users.email}) = ${email}`
            )
          )
          .limit(1);

        if (existingUser) {
          await db
            .update(users)
            .set({
              firstName: row.first_name ?? "Member",
              lastName: row.last_name ?? "-",
              updatedAt: new Date(),
            })
            .where(eq(users.id, existingUser.id));
          updated++;
        } else {
          const [org] = await db
            .insert(organizations)
            .values({
              tenantId: ctx.tenantId,
              name: companyName,
              type: role === "PM" ? "pm" : "vendor",
              status: "active",
            })
            .returning();

          await db.insert(users).values({
            tenantId: ctx.tenantId,
            organizationId: org!.id,
            email,
            firstName: row.first_name ?? "Member",
            lastName: row.last_name ?? "-",
            role,
            status: "active",
          });
          created++;
        }
      } catch (err) {
        errors.push({
          row: i + 1,
          message: err instanceof Error ? err.message : "Unknown error",
        });
        skipped++;
      }
    }

    await invalidateCache(`tenant:${ctx.tenantId}:vendors:dir`);
    return { created, updated, skipped, errors };
  });

  // --- Categories ---
  r.get("/categories", async (request) => {
    const ctx = request.session!;
    return db
      .select()
      .from(serviceCategories)
      .where(eq(serviceCategories.tenantId, ctx.tenantId))
      .orderBy(asc(serviceCategories.sortOrder), asc(serviceCategories.name));
  });

  r.post(
    "/categories",
    {
      schema: {
        body: z.object({
          name: z.string().min(2).max(120),
          sort_order: z.number().int().optional().default(0),
        }),
      },
    },
    async (request, reply) => {
      const ctx = request.session!;
      const [created] = await db
        .insert(serviceCategories)
        .values({
          tenantId: ctx.tenantId,
          name: request.body.name,
          sortOrder: request.body.sort_order,
        })
        .returning();

      await invalidateCache(`tenant:${ctx.tenantId}:categories:active`);
      return reply.status(201).send(created);
    }
  );

  r.patch(
    "/categories/:id",
    {
      schema: {
        params: z.object({ id: z.string().uuid() }),
        body: z.object({
          name: z.string().min(2).max(120).optional(),
          is_active: z.boolean().optional(),
          sort_order: z.number().int().optional(),
        }),
      },
    },
    async (request) => {
      const ctx = request.session!;
      const body = request.body;
      const [updated] = await db
        .update(serviceCategories)
        .set({
          ...(body.name !== undefined && { name: body.name }),
          ...(body.is_active !== undefined && { isActive: body.is_active }),
          ...(body.sort_order !== undefined && { sortOrder: body.sort_order }),
        })
        .where(
          and(
            eq(serviceCategories.id, request.params.id),
            eq(serviceCategories.tenantId, ctx.tenantId)
          )
        )
        .returning();

      if (!updated) throw Errors.notFound("Category");
      await invalidateCache(`tenant:${ctx.tenantId}:categories:active`);
      return updated;
    }
  );

  // --- Training ---
  r.get("/training", async (request) => {
    const ctx = request.session!;
    return db
      .select()
      .from(trainingResources)
      .where(eq(trainingResources.tenantId, ctx.tenantId))
      .orderBy(asc(trainingResources.sortOrder));
  });

  r.post(
    "/training",
    {
      schema: {
        body: z.object({
          title: z.string().min(2).max(200),
          description: z.string().optional().nullable(),
          type: z.enum(["video", "pdf", "article"]),
          url_or_storage_key: z.string().min(1),
          audience: z.enum(["PM", "VENDOR", "BOTH"]).default("BOTH"),
          sort_order: z.number().int().default(0),
        }),
      },
    },
    async (request, reply) => {
      const ctx = request.session!;
      const b = request.body;
      const [created] = await db
        .insert(trainingResources)
        .values({
          tenantId: ctx.tenantId,
          title: b.title,
          description: b.description ?? null,
          type: b.type,
          urlOrStorageKey: b.url_or_storage_key,
          audience: b.audience,
          sortOrder: b.sort_order,
        })
        .returning();

      return reply.status(201).send(created);
    }
  );

  // --- Billing ---
  r.get("/billing", async (request) => {
    const ctx = request.session!;
    const [tenant] = await db
      .select()
      .from(tenants)
      .where(eq(tenants.id, ctx.tenantId))
      .limit(1);

    const [sub] = await db
      .select()
      .from(subscriptions)
      .where(eq(subscriptions.tenantId, ctx.tenantId))
      .limit(1);

    return {
      billing_status: tenant?.billingStatus ?? "active",
      monthly_amount_cents: tenant?.monthlyAmountCents ?? 49900,
      grace_period_days: tenant?.gracePeriodDays ?? 7,
      subscription: sub ?? null,
    };
  });

  r.post("/billing/setup-intent", async (request) => {
    const ctx = request.session!;
    const [tenant] = await db
      .select({ stripeCustomerId: tenants.stripeCustomerId })
      .from(tenants)
      .where(eq(tenants.id, ctx.tenantId))
      .limit(1);

    if (!tenant?.stripeCustomerId) {
      throw Errors.badRequest("No Stripe customer configured for this chapter");
    }

    const stripe = getStripe();
    const intent = await stripe.setupIntents.create({
      customer: tenant.stripeCustomerId,
      payment_method_types: ["card"],
    });

    return { client_secret: intent.client_secret };
  });

  // --- Novi Sync ---
  r.get("/sync", async (request) => {
    const ctx = request.session!;
    const runs = await db
      .select()
      .from(syncRuns)
      .where(eq(syncRuns.tenantId, ctx.tenantId))
      .orderBy(desc(syncRuns.startedAt))
      .limit(10);

    const latestRun = runs[0];
    const latestErrors = latestRun
      ? await db
          .select()
          .from(syncErrors)
          .where(eq(syncErrors.syncRunId, latestRun.id))
          .limit(50)
      : [];

    return { runs, latest_errors: latestErrors };
  });

  r.post("/sync/run", async (request, reply) => {
    const ctx = request.session!;
    await noviSyncQueue.add("manual-sync", { tenantId: ctx.tenantId });
    return reply.status(202).send({ queued: true });
  });

  // --- Email Templates ---
  r.get("/email-templates", async (request) => {
    const ctx = request.session!;
    return db
      .select()
      .from(emailTemplates)
      .where(eq(emailTemplates.tenantId, ctx.tenantId))
      .orderBy(asc(emailTemplates.eventKey));
  });

  r.patch(
    "/email-templates/:id",
    {
      schema: {
        params: z.object({ id: z.string().uuid() }),
        body: z.object({
          subject: z.string().min(1).max(300).optional(),
          body_html: z.string().min(1).optional(),
        }),
      },
    },
    async (request) => {
      const ctx = request.session!;
      const body = request.body;
      const [updated] = await db
        .update(emailTemplates)
        .set({
          ...(body.subject !== undefined && { subject: body.subject }),
          ...(body.body_html !== undefined && {
            bodyHtml: sanitizeRichHtml(body.body_html),
          }),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(emailTemplates.id, request.params.id),
            eq(emailTemplates.tenantId, ctx.tenantId)
          )
        )
        .returning();

      if (!updated) throw Errors.notFound("Email template");
      return updated;
    }
  );
}
