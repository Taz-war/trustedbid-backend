import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { and, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db/index.js";
import {
  rfps,
  rfpNotifications,
  bids,
  bidDeclines,
  vendorCategories,
  properties,
  serviceCategories,
  attachments,
  activityEvents,
} from "../../db/schema/index.js";
import { Errors } from "../../lib/errors.js";
import { sanitizeRichHtml } from "../../lib/sanitize.js";
import { invalidateCache } from "../../lib/redis.js";
import { requireRole, requireActiveTenant } from "../../plugins/auth.js";

const submitBidSchema = z.object({
  total_amount: z.number().positive(),
  scope_html: z.string().min(1),
  inclusions: z.string().optional().nullable(),
  exclusions: z.string().optional().nullable(),
  timeline: z.string().optional().nullable(),
  warranty: z.string().optional().nullable(),
  notes: z.string().optional().nullable(),
  attachment_ids: z.array(z.string().uuid()).optional(),
});

const declineBidSchema = z
  .object({
    reason: z.enum([
      "capacity",
      "timeline",
      "scope_mismatch",
      "geography",
      "other",
    ]),
    explanation: z.string().max(1000).optional().nullable(),
  })
  .refine(
    (data) => data.reason !== "other" || Boolean(data.explanation?.trim()),
    {
      message: "Explanation is required when reason is 'other'",
      path: ["explanation"],
    }
  );

export async function vendorRoutes(app: FastifyInstance) {
  app.addHook("preHandler", requireRole(["VENDOR"]));
  app.addHook("preHandler", requireActiveTenant);

  const r = app.withTypeProvider<ZodTypeProvider>();

  r.get("/opportunities", async (request) => {
    const ctx = request.session!;

    const myCats = await db
      .select({ categoryId: vendorCategories.categoryId })
      .from(vendorCategories)
      .where(
        and(
          eq(vendorCategories.tenantId, ctx.tenantId),
          eq(vendorCategories.organizationId, ctx.orgId)
        )
      );

    const catIds = myCats.map((c) => c.categoryId);
    if (catIds.length === 0) return [];

    const rows = await db
      .select({
        id: rfps.id,
        title: rfps.title,
        status: rfps.status,
        due_date: rfps.dueDate,
        published_at: rfps.publishedAt,
        property_id: rfps.propertyId,
        property_name: properties.name,
        category_id: rfps.categoryId,
        category_name: serviceCategories.name,
        open_budget: rfps.openBudget,
        budget_min: rfps.budgetMin,
        budget_max: rfps.budgetMax,
        union_pref: rfps.unionPref,
        site_visit_required: rfps.siteVisitRequired,
      })
      .from(rfps)
      .innerJoin(properties, eq(rfps.propertyId, properties.id))
      .innerJoin(serviceCategories, eq(rfps.categoryId, serviceCategories.id))
      .where(
        and(
          eq(rfps.tenantId, ctx.tenantId),
          eq(rfps.status, "active"),
          inArray(rfps.categoryId, catIds)
        )
      )
      .orderBy(rfps.dueDate);

    // Strictly sealed: zero bids_count, declines_count, or other vendors' bids
    return rows.map((row) => ({
      ...row,
      budget_min: row.budget_min ? Number(row.budget_min) : null,
      budget_max: row.budget_max ? Number(row.budget_max) : null,
    }));
  });

  r.get(
    "/opportunities/:id",
    { schema: { params: z.object({ id: z.string().uuid() }) } },
    async (request) => {
      const ctx = request.session!;
      const rfpId = request.params.id;

      const myCats = await db
        .select({ categoryId: vendorCategories.categoryId })
        .from(vendorCategories)
        .where(
          and(
            eq(vendorCategories.tenantId, ctx.tenantId),
            eq(vendorCategories.organizationId, ctx.orgId)
          )
        );
      const catIds = myCats.map((c) => c.categoryId);

      const [myBid] = await db
        .select()
        .from(bids)
        .where(
          and(
            eq(bids.rfpId, rfpId),
            eq(bids.vendorOrgId, ctx.orgId),
            eq(bids.tenantId, ctx.tenantId)
          )
        )
        .limit(1);

      const [myDecline] = await db
        .select()
        .from(bidDeclines)
        .where(
          and(
            eq(bidDeclines.rfpId, rfpId),
            eq(bidDeclines.vendorOrgId, ctx.orgId),
            eq(bidDeclines.tenantId, ctx.tenantId)
          )
        )
        .limit(1);

      const [row] = await db
        .select({
          rfp: rfps,
          property: properties,
          category: serviceCategories,
        })
        .from(rfps)
        .innerJoin(properties, eq(rfps.propertyId, properties.id))
        .innerJoin(serviceCategories, eq(rfps.categoryId, serviceCategories.id))
        .where(and(eq(rfps.id, rfpId), eq(rfps.tenantId, ctx.tenantId)))
        .limit(1);

      if (!row) throw Errors.notFound("Opportunity");

      const hasMatchingCategory = catIds.includes(row.rfp.categoryId);
      const previouslyResponded = Boolean(myBid || myDecline);
      if (
        !previouslyResponded &&
        (row.rfp.status !== "active" || !hasMatchingCategory)
      ) {
        throw Errors.notFound("Opportunity");
      }

      const rfpAttachments = await db
        .select()
        .from(attachments)
        .where(
          and(
            eq(attachments.tenantId, ctx.tenantId),
            eq(attachments.ownerType, "rfp"),
            eq(attachments.ownerId, rfpId)
          )
        );

      return {
        ...row.rfp,
        budget_min: row.rfp.budgetMin ? Number(row.rfp.budgetMin) : null,
        budget_max: row.rfp.budgetMax ? Number(row.rfp.budgetMax) : null,
        property: row.property,
        category: row.category,
        attachments: rfpAttachments,
        my_bid: myBid
          ? { ...myBid, total_amount: Number(myBid.totalAmount) }
          : null,
        my_decline: myDecline ?? null,
      };
    }
  );

  r.post(
    "/opportunities/:id/bid",
    {
      schema: {
        params: z.object({ id: z.string().uuid() }),
        body: submitBidSchema,
      },
    },
    async (request, reply) => {
      const ctx = request.session!;
      const rfpId = request.params.id;
      const body = request.body;
      const now = new Date();

      const [rfp] = await db
        .select()
        .from(rfps)
        .where(and(eq(rfps.id, rfpId), eq(rfps.tenantId, ctx.tenantId)))
        .limit(1);

      if (!rfp || rfp.status !== "active" || rfp.dueDate <= now) {
        throw Errors.badRequest("This RFP is no longer accepting bids");
      }

      const [existingBid] = await db
        .select({ id: bids.id })
        .from(bids)
        .where(
          and(eq(bids.rfpId, rfpId), eq(bids.vendorOrgId, ctx.orgId))
        )
        .limit(1);
      if (existingBid) {
        throw Errors.conflict("You have already submitted a bid for this RFP");
      }

      const [existingDecline] = await db
        .select({ id: bidDeclines.id })
        .from(bidDeclines)
        .where(
          and(
            eq(bidDeclines.rfpId, rfpId),
            eq(bidDeclines.vendorOrgId, ctx.orgId)
          )
        )
        .limit(1);
      if (existingDecline) {
        throw Errors.conflict("You have already declined this RFP");
      }

      const cleanScope = sanitizeRichHtml(body.scope_html);

      const created = await db.transaction(async (tx) => {
        const [bid] = await tx
          .insert(bids)
          .values({
            tenantId: ctx.tenantId,
            rfpId,
            vendorOrgId: ctx.orgId,
            submittedBy: ctx.userId,
            totalAmount: String(body.total_amount),
            scopeHtml: cleanScope,
            inclusions: body.inclusions ?? null,
            exclusions: body.exclusions ?? null,
            timeline: body.timeline ?? null,
            warranty: body.warranty ?? null,
            notes: body.notes ?? null,
            status: "submitted",
            submittedAt: now,
          })
          .returning();

        await tx
          .update(rfpNotifications)
          .set({ respondedAt: now })
          .where(
            and(
              eq(rfpNotifications.rfpId, rfpId),
              eq(rfpNotifications.vendorOrgId, ctx.orgId)
            )
          );

        if (body.attachment_ids?.length) {
          await tx
            .update(attachments)
            .set({ ownerId: bid!.id })
            .where(
              and(
                eq(attachments.tenantId, ctx.tenantId),
                eq(attachments.ownerType, "bid"),
                inArray(attachments.id, body.attachment_ids)
              )
            );
        }

        await tx.insert(activityEvents).values({
          tenantId: ctx.tenantId,
          actorUserId: ctx.userId,
          eventType: "bid_submitted",
          entityType: "bid",
          entityId: bid!.id,
          summary: `Submitted bid on RFP "${rfp.title}"`,
        });

        return bid!;
      });

      await invalidateCache(`tenant:${ctx.tenantId}:admin:dashboard`);

      return reply.status(201).send({
        ...created,
        total_amount: Number(created.totalAmount),
      });
    }
  );

  r.post(
    "/opportunities/:id/decline",
    {
      schema: {
        params: z.object({ id: z.string().uuid() }),
        body: declineBidSchema,
      },
    },
    async (request, reply) => {
      const ctx = request.session!;
      const rfpId = request.params.id;
      const body = request.body;
      const now = new Date();

      const [rfp] = await db
        .select()
        .from(rfps)
        .where(and(eq(rfps.id, rfpId), eq(rfps.tenantId, ctx.tenantId)))
        .limit(1);

      if (!rfp || rfp.status !== "active") {
        throw Errors.badRequest("This RFP is not active");
      }

      const [existingBid] = await db
        .select({ id: bids.id })
        .from(bids)
        .where(and(eq(bids.rfpId, rfpId), eq(bids.vendorOrgId, ctx.orgId)))
        .limit(1);
      if (existingBid) {
        throw Errors.conflict("You have already submitted a bid for this RFP");
      }

      const [existingDecline] = await db
        .select({ id: bidDeclines.id })
        .from(bidDeclines)
        .where(
          and(
            eq(bidDeclines.rfpId, rfpId),
            eq(bidDeclines.vendorOrgId, ctx.orgId)
          )
        )
        .limit(1);
      if (existingDecline) {
        throw Errors.conflict("You have already declined this RFP");
      }

      const created = await db.transaction(async (tx) => {
        const [decline] = await tx
          .insert(bidDeclines)
          .values({
            tenantId: ctx.tenantId,
            rfpId,
            vendorOrgId: ctx.orgId,
            declinedBy: ctx.userId,
            reason: body.reason,
            explanation: body.explanation ?? null,
            declinedAt: now,
          })
          .returning();

        await tx
          .update(rfpNotifications)
          .set({ respondedAt: now })
          .where(
            and(
              eq(rfpNotifications.rfpId, rfpId),
              eq(rfpNotifications.vendorOrgId, ctx.orgId)
            )
          );

        return decline!;
      });

      return reply.status(201).send(created);
    }
  );

  r.get("/bids", async (request) => {
    const ctx = request.session!;
    const rows = await db
      .select({
        id: bids.id,
        rfp_id: bids.rfpId,
        rfp_title: rfps.title,
        property_name: properties.name,
        due_date: rfps.dueDate,
        total_amount: bids.totalAmount,
        status: bids.status,
        submitted_at: bids.submittedAt,
      })
      .from(bids)
      .innerJoin(rfps, eq(bids.rfpId, rfps.id))
      .innerJoin(properties, eq(rfps.propertyId, properties.id))
      .where(
        and(eq(bids.tenantId, ctx.tenantId), eq(bids.vendorOrgId, ctx.orgId))
      )
      .orderBy(desc(bids.submittedAt));

    return rows.map((row) => ({
      ...row,
      total_amount: Number(row.total_amount),
    }));
  });

  r.get("/my-categories", async (request) => {
    const ctx = request.session!;
    const rows = await db
      .select({ categoryId: vendorCategories.categoryId })
      .from(vendorCategories)
      .where(
        and(
          eq(vendorCategories.tenantId, ctx.tenantId),
          eq(vendorCategories.organizationId, ctx.orgId)
        )
      );

    return rows.map((r) => r.categoryId);
  });
}
