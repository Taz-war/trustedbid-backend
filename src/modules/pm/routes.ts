import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { and, desc, eq, ilike, inArray, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db/index.js";
import {
  rfps,
  rfpNotifications,
  bids,
  bidDeclines,
  properties,
  serviceCategories,
  vendorCategories,
  organizations,
  users,
  attachments,
  activityEvents,
} from "../../db/schema/index.js";
import { Errors } from "../../lib/errors.js";
import { sanitizeRichHtml } from "../../lib/sanitize.js";
import { getCached, setCached, invalidateCache } from "../../lib/redis.js";
import { emailQueue } from "../../lib/queues.js";
import { requireRole, requireActiveTenant } from "../../plugins/auth.js";

const rfpFormSchema = z.object({
  property_id: z.string().uuid(),
  category_id: z.string().uuid(),
  contact_user_id: z.string().uuid().optional().nullable(),
  title: z.string().min(3).max(120),
  description_html: z.string().min(1),
  notes: z.string().optional().nullable(),
  due_date: z.coerce.date(),
  open_budget: z.boolean().default(false),
  budget_min: z.number().nonnegative().optional().nullable(),
  budget_max: z.number().nonnegative().optional().nullable(),
  union_pref: z
    .enum(["union_only", "non_union", "no_preference"])
    .default("no_preference"),
  site_visit_required: z.boolean().default(false),
  site_visit_at: z.coerce.date().optional().nullable(),
  attachment_ids: z.array(z.string().uuid()).optional(),
});

const propertyFormSchema = z.object({
  name: z.string().min(2).max(200),
  address: z.string().min(3).max(300),
  type: z.string().max(100).optional().nullable(),
  rentable_sf: z.number().nonnegative().optional().nullable(),
  building_count: z.number().int().positive().optional().default(1),
});

export async function pmRoutes(app: FastifyInstance) {
  app.addHook("preHandler", requireRole(["PM"]));
  app.addHook("preHandler", requireActiveTenant);

  const r = app.withTypeProvider<ZodTypeProvider>();

  // --- RFPs ---
  r.get(
    "/rfps",
    {
      schema: {
        querystring: z.object({
          status: z.enum(["draft", "active", "closed", "cancelled"]).optional(),
        }),
      },
    },
    async (request) => {
      const ctx = request.session!;
      const conditions = [
        eq(rfps.tenantId, ctx.tenantId),
        eq(properties.organizationId, ctx.orgId),
      ];
      if (request.query.status) {
        conditions.push(eq(rfps.status, request.query.status));
      }

      const rows = await db
        .select({
          id: rfps.id,
          title: rfps.title,
          status: rfps.status,
          due_date: rfps.dueDate,
          published_at: rfps.publishedAt,
          created_at: rfps.createdAt,
          property_id: rfps.propertyId,
          property_name: properties.name,
          category_id: rfps.categoryId,
          category_name: serviceCategories.name,
          bids_count: sql<number>`(SELECT count(*)::int FROM bids WHERE bids.rfp_id = ${rfps.id})`,
          declines_count: sql<number>`(SELECT count(*)::int FROM bid_declines WHERE bid_declines.rfp_id = ${rfps.id})`,
          notified_count: sql<number>`(SELECT count(*)::int FROM rfp_notifications WHERE rfp_notifications.rfp_id = ${rfps.id})`,
        })
        .from(rfps)
        .innerJoin(properties, eq(rfps.propertyId, properties.id))
        .innerJoin(serviceCategories, eq(rfps.categoryId, serviceCategories.id))
        .where(and(...conditions))
        .orderBy(desc(rfps.createdAt));

      return rows;
    }
  );

  r.post("/rfps", { schema: { body: rfpFormSchema } }, async (request, reply) => {
    const ctx = request.session!;
    const body = request.body;

    // Verify property belongs to PM's org
    const [prop] = await db
      .select({ id: properties.id })
      .from(properties)
      .where(
        and(
          eq(properties.id, body.property_id),
          eq(properties.tenantId, ctx.tenantId),
          eq(properties.organizationId, ctx.orgId),
          isNull(properties.deletedAt)
        )
      )
      .limit(1);

    if (!prop) {
      throw Errors.notFound("Property");
    }

    const cleanHtml = sanitizeRichHtml(body.description_html);

    const [created] = await db
      .insert(rfps)
      .values({
        tenantId: ctx.tenantId,
        propertyId: body.property_id,
        categoryId: body.category_id,
        createdBy: ctx.userId,
        contactUserId: body.contact_user_id ?? ctx.userId,
        title: body.title,
        descriptionHtml: cleanHtml,
        notes: body.notes ?? null,
        dueDate: body.due_date,
        openBudget: body.open_budget,
        budgetMin: body.budget_min != null ? String(body.budget_min) : null,
        budgetMax: body.budget_max != null ? String(body.budget_max) : null,
        unionPref: body.union_pref,
        siteVisitRequired: body.site_visit_required,
        siteVisitAt: body.site_visit_at ?? null,
        status: "draft",
      })
      .returning();

    if (body.attachment_ids?.length) {
      await db
        .update(attachments)
        .set({ ownerId: created!.id })
        .where(
          and(
            eq(attachments.tenantId, ctx.tenantId),
            eq(attachments.ownerType, "rfp"),
            inArray(attachments.id, body.attachment_ids)
          )
        );
    }

    return reply.status(201).send({
      ...created,
      budget_min: created!.budgetMin ? Number(created!.budgetMin) : null,
      budget_max: created!.budgetMax ? Number(created!.budgetMax) : null,
    });
  });

  r.get(
    "/rfps/:id",
    { schema: { params: z.object({ id: z.string().uuid() }) } },
    async (request) => {
      const ctx = request.session!;
      const [row] = await db
        .select({
          rfp: rfps,
          property: properties,
          category: serviceCategories,
        })
        .from(rfps)
        .innerJoin(properties, eq(rfps.propertyId, properties.id))
        .innerJoin(serviceCategories, eq(rfps.categoryId, serviceCategories.id))
        .where(
          and(
            eq(rfps.id, request.params.id),
            eq(rfps.tenantId, ctx.tenantId),
            eq(properties.organizationId, ctx.orgId)
          )
        )
        .limit(1);

      if (!row) {
        throw Errors.notFound("RFP");
      }

      const rfpAttachments = await db
        .select()
        .from(attachments)
        .where(
          and(
            eq(attachments.tenantId, ctx.tenantId),
            eq(attachments.ownerType, "rfp"),
            eq(attachments.ownerId, row.rfp.id)
          )
        );

      return {
        ...row.rfp,
        budget_min: row.rfp.budgetMin ? Number(row.rfp.budgetMin) : null,
        budget_max: row.rfp.budgetMax ? Number(row.rfp.budgetMax) : null,
        property: row.property,
        category: row.category,
        attachments: rfpAttachments,
      };
    }
  );

  r.patch(
    "/rfps/:id",
    {
      schema: {
        params: z.object({ id: z.string().uuid() }),
        body: rfpFormSchema.partial(),
      },
    },
    async (request) => {
      const ctx = request.session!;
      const [existing] = await db
        .select({ rfp: rfps })
        .from(rfps)
        .innerJoin(properties, eq(rfps.propertyId, properties.id))
        .where(
          and(
            eq(rfps.id, request.params.id),
            eq(rfps.tenantId, ctx.tenantId),
            eq(properties.organizationId, ctx.orgId)
          )
        )
        .limit(1);

      if (!existing) {
        throw Errors.notFound("RFP");
      }
      if (existing.rfp.status !== "draft") {
        throw Errors.badRequest("Only draft RFPs can be edited");
      }

      const body = request.body;
      const [updated] = await db
        .update(rfps)
        .set({
          ...(body.title !== undefined && { title: body.title }),
          ...(body.description_html !== undefined && {
            descriptionHtml: sanitizeRichHtml(body.description_html),
          }),
          ...(body.notes !== undefined && { notes: body.notes }),
          ...(body.due_date !== undefined && { dueDate: body.due_date }),
          ...(body.open_budget !== undefined && { openBudget: body.open_budget }),
          ...(body.budget_min !== undefined && {
            budgetMin: body.budget_min != null ? String(body.budget_min) : null,
          }),
          ...(body.budget_max !== undefined && {
            budgetMax: body.budget_max != null ? String(body.budget_max) : null,
          }),
          ...(body.union_pref !== undefined && { unionPref: body.union_pref }),
          ...(body.site_visit_required !== undefined && {
            siteVisitRequired: body.site_visit_required,
          }),
          ...(body.site_visit_at !== undefined && {
            siteVisitAt: body.site_visit_at,
          }),
          updatedAt: new Date(),
        })
        .where(eq(rfps.id, existing.rfp.id))
        .returning();

      return {
        ...updated,
        budget_min: updated!.budgetMin ? Number(updated!.budgetMin) : null,
        budget_max: updated!.budgetMax ? Number(updated!.budgetMax) : null,
      };
    }
  );

  r.post(
    "/rfps/:id/publish",
    { schema: { params: z.object({ id: z.string().uuid() }) } },
    async (request) => {
      const ctx = request.session!;
      const rfpId = request.params.id;

      const [existing] = await db
        .select({ rfp: rfps })
        .from(rfps)
        .innerJoin(properties, eq(rfps.propertyId, properties.id))
        .where(
          and(
            eq(rfps.id, rfpId),
            eq(rfps.tenantId, ctx.tenantId),
            eq(properties.organizationId, ctx.orgId)
          )
        )
        .limit(1);

      if (!existing) {
        throw Errors.notFound("RFP");
      }
      if (existing.rfp.status !== "draft") {
        throw Errors.badRequest("Only draft RFPs can be published");
      }

      const now = new Date();
      const matchingVendors = await db
        .select({
          orgId: organizations.id,
          email: users.email,
          firstName: users.firstName,
          lastName: users.lastName,
        })
        .from(vendorCategories)
        .innerJoin(
          organizations,
          eq(vendorCategories.organizationId, organizations.id)
        )
        .innerJoin(users, eq(users.organizationId, organizations.id))
        .where(
          and(
            eq(vendorCategories.tenantId, ctx.tenantId),
            eq(vendorCategories.categoryId, existing.rfp.categoryId),
            eq(organizations.status, "active"),
            eq(users.status, "active")
          )
        );

      const uniqueOrgIds = [...new Set(matchingVendors.map((v) => v.orgId))];

      await db.transaction(async (tx) => {
        await tx
          .update(rfps)
          .set({ status: "active", publishedAt: now, updatedAt: now })
          .where(eq(rfps.id, rfpId));

        if (uniqueOrgIds.length > 0) {
          await tx
            .insert(rfpNotifications)
            .values(
              uniqueOrgIds.map((vendorOrgId) => ({
                tenantId: ctx.tenantId,
                rfpId,
                vendorOrgId,
                sentAt: now,
              }))
            )
            .onConflictDoNothing();
        }

        await tx.insert(activityEvents).values({
          tenantId: ctx.tenantId,
          actorUserId: ctx.userId,
          eventType: "rfp_published",
          entityType: "rfp",
          entityId: rfpId,
          summary: `Published RFP "${existing.rfp.title}" to ${uniqueOrgIds.length} vendors`,
        });
      });

      await invalidateCache(`tenant:${ctx.tenantId}:admin:dashboard`);

      for (const v of matchingVendors) {
        await emailQueue
          .add("rfp_published", {
            tenantId: ctx.tenantId,
            eventKey: "rfp_published",
            recipientEmail: v.email,
            variables: {
              recipient_name: `${v.firstName} ${v.lastName}`,
              rfp_title: existing.rfp.title,
            },
          })
          .catch(() => {});
      }

      return { status: "active", notified_count: uniqueOrgIds.length };
    }
  );

  r.post(
    "/rfps/:id/close",
    { schema: { params: z.object({ id: z.string().uuid() }) } },
    async (request) => {
      const ctx = request.session!;
      const [existing] = await db
        .select({ rfp: rfps })
        .from(rfps)
        .innerJoin(properties, eq(rfps.propertyId, properties.id))
        .where(
          and(
            eq(rfps.id, request.params.id),
            eq(rfps.tenantId, ctx.tenantId),
            eq(properties.organizationId, ctx.orgId)
          )
        )
        .limit(1);

      if (!existing) throw Errors.notFound("RFP");

      const now = new Date();
      await db
        .update(rfps)
        .set({ status: "closed", closedAt: now, updatedAt: now })
        .where(eq(rfps.id, existing.rfp.id));

      return { status: "closed" };
    }
  );

  r.post(
    "/rfps/:id/cancel",
    { schema: { params: z.object({ id: z.string().uuid() }) } },
    async (request) => {
      const ctx = request.session!;
      const [existing] = await db
        .select({ rfp: rfps })
        .from(rfps)
        .innerJoin(properties, eq(rfps.propertyId, properties.id))
        .where(
          and(
            eq(rfps.id, request.params.id),
            eq(rfps.tenantId, ctx.tenantId),
            eq(properties.organizationId, ctx.orgId)
          )
        )
        .limit(1);

      if (!existing) throw Errors.notFound("RFP");

      await db
        .update(rfps)
        .set({ status: "cancelled", updatedAt: new Date() })
        .where(eq(rfps.id, existing.rfp.id));

      return { status: "cancelled" };
    }
  );

  r.get(
    "/rfps/:id/bids",
    { schema: { params: z.object({ id: z.string().uuid() }) } },
    async (request) => {
      const ctx = request.session!;
      const [existing] = await db
        .select({ rfp: rfps })
        .from(rfps)
        .innerJoin(properties, eq(rfps.propertyId, properties.id))
        .where(
          and(
            eq(rfps.id, request.params.id),
            eq(rfps.tenantId, ctx.tenantId),
            eq(properties.organizationId, ctx.orgId)
          )
        )
        .limit(1);

      if (!existing) throw Errors.notFound("RFP");

      const rfpBids = await db
        .select({
          id: bids.id,
          vendor_org_id: bids.vendorOrgId,
          vendor_name: organizations.name,
          submitted_by: bids.submittedBy,
          total_amount: bids.totalAmount,
          scope_html: bids.scopeHtml,
          inclusions: bids.inclusions,
          exclusions: bids.exclusions,
          timeline: bids.timeline,
          warranty: bids.warranty,
          notes: bids.notes,
          status: bids.status,
          submitted_at: bids.submittedAt,
        })
        .from(bids)
        .innerJoin(organizations, eq(bids.vendorOrgId, organizations.id))
        .where(and(eq(bids.rfpId, existing.rfp.id), eq(bids.tenantId, ctx.tenantId)));

      const rfpDeclines = await db
        .select({
          id: bidDeclines.id,
          vendor_org_id: bidDeclines.vendorOrgId,
          vendor_name: organizations.name,
          reason: bidDeclines.reason,
          explanation: bidDeclines.explanation,
          declined_at: bidDeclines.declinedAt,
        })
        .from(bidDeclines)
        .innerJoin(organizations, eq(bidDeclines.vendorOrgId, organizations.id))
        .where(
          and(
            eq(bidDeclines.rfpId, existing.rfp.id),
            eq(bidDeclines.tenantId, ctx.tenantId)
          )
        );

      const amounts = rfpBids.map((b) => Number(b.total_amount));
      const low = amounts.length ? Math.min(...amounts) : null;
      const high = amounts.length ? Math.max(...amounts) : null;
      const average = amounts.length
        ? amounts.reduce((a, b) => a + b, 0) / amounts.length
        : null;
      const spread = low !== null && high !== null ? high - low : null;

      return {
        rfp: {
          ...existing.rfp,
          budget_min: existing.rfp.budgetMin ? Number(existing.rfp.budgetMin) : null,
          budget_max: existing.rfp.budgetMax ? Number(existing.rfp.budgetMax) : null,
        },
        bids: rfpBids.map((b) => ({
          ...b,
          total_amount: Number(b.total_amount),
        })),
        declines: rfpDeclines,
        stats: { low, high, average, spread },
      };
    }
  );

  r.post(
    "/rfps/:id/award",
    {
      schema: {
        params: z.object({ id: z.string().uuid() }),
        body: z.object({
          bid_id: z.string().uuid(),
          note: z.string().max(1000).optional(),
        }),
      },
    },
    async (request) => {
      const ctx = request.session!;
      const rfpId = request.params.id;
      const { bid_id, note } = request.body;

      const [existing] = await db
        .select({ rfp: rfps })
        .from(rfps)
        .innerJoin(properties, eq(rfps.propertyId, properties.id))
        .where(
          and(
            eq(rfps.id, rfpId),
            eq(rfps.tenantId, ctx.tenantId),
            eq(properties.organizationId, ctx.orgId)
          )
        )
        .limit(1);

      if (!existing) throw Errors.notFound("RFP");

      const [winningBid] = await db
        .select()
        .from(bids)
        .where(
          and(
            eq(bids.id, bid_id),
            eq(bids.rfpId, rfpId),
            eq(bids.tenantId, ctx.tenantId)
          )
        )
        .limit(1);

      if (!winningBid) {
        throw Errors.notFound("Bid");
      }

      const now = new Date();
      await db.transaction(async (tx) => {
        await tx
          .update(rfps)
          .set({
            awardedBidId: bid_id,
            awardedAt: now,
            awardNote: note ?? null,
            status: "closed",
            closedAt: existing.rfp.closedAt ?? now,
            updatedAt: now,
          })
          .where(eq(rfps.id, rfpId));

        await tx
          .update(bids)
          .set({ status: "awarded" })
          .where(eq(bids.id, bid_id));

        await tx
          .update(bids)
          .set({ status: "not_selected" })
          .where(and(eq(bids.rfpId, rfpId), sql`${bids.id} != ${bid_id}`));

        await tx.insert(activityEvents).values({
          tenantId: ctx.tenantId,
          actorUserId: ctx.userId,
          eventType: "bid_awarded",
          entityType: "rfp",
          entityId: rfpId,
          summary: `Awarded RFP "${existing.rfp.title}"`,
        });
      });

      await invalidateCache(`tenant:${ctx.tenantId}:admin:dashboard`);

      return { status: "closed", awarded_bid_id: bid_id };
    }
  );

  // --- Properties ---
  r.get("/properties", async (request) => {
    const ctx = request.session!;
    const rows = await db
      .select()
      .from(properties)
      .where(
        and(
          eq(properties.tenantId, ctx.tenantId),
          eq(properties.organizationId, ctx.orgId),
          isNull(properties.deletedAt)
        )
      )
      .orderBy(properties.name);

    return rows.map((p) => ({
      ...p,
      rentable_sf: p.rentableSf ? Number(p.rentableSf) : null,
    }));
  });

  r.post(
    "/properties",
    { schema: { body: propertyFormSchema } },
    async (request, reply) => {
      const ctx = request.session!;
      const body = request.body;
      const [created] = await db
        .insert(properties)
        .values({
          tenantId: ctx.tenantId,
          organizationId: ctx.orgId,
          name: body.name,
          address: body.address,
          type: body.type ?? null,
          rentableSf: body.rentable_sf != null ? String(body.rentable_sf) : null,
          buildingCount: body.building_count,
        })
        .returning();

      return reply.status(201).send({
        ...created,
        rentable_sf: created!.rentableSf ? Number(created!.rentableSf) : null,
      });
    }
  );

  r.patch(
    "/properties/:id",
    {
      schema: {
        params: z.object({ id: z.string().uuid() }),
        body: propertyFormSchema.partial(),
      },
    },
    async (request) => {
      const ctx = request.session!;
      const body = request.body;
      const [updated] = await db
        .update(properties)
        .set({
          ...(body.name !== undefined && { name: body.name }),
          ...(body.address !== undefined && { address: body.address }),
          ...(body.type !== undefined && { type: body.type }),
          ...(body.rentable_sf !== undefined && {
            rentableSf:
              body.rentable_sf != null ? String(body.rentable_sf) : null,
          }),
          ...(body.building_count !== undefined && {
            buildingCount: body.building_count,
          }),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(properties.id, request.params.id),
            eq(properties.tenantId, ctx.tenantId),
            eq(properties.organizationId, ctx.orgId),
            isNull(properties.deletedAt)
          )
        )
        .returning();

      if (!updated) throw Errors.notFound("Property");
      return {
        ...updated,
        rentable_sf: updated.rentableSf ? Number(updated.rentableSf) : null,
      };
    }
  );

  r.delete(
    "/properties/:id",
    { schema: { params: z.object({ id: z.string().uuid() }) } },
    async (request, reply) => {
      const ctx = request.session!;
      const [deleted] = await db
        .update(properties)
        .set({ deletedAt: new Date(), updatedAt: new Date() })
        .where(
          and(
            eq(properties.id, request.params.id),
            eq(properties.tenantId, ctx.tenantId),
            eq(properties.organizationId, ctx.orgId),
            isNull(properties.deletedAt)
          )
        )
        .returning({ id: properties.id });

      if (!deleted) throw Errors.notFound("Property");
      return reply.status(204).send();
    }
  );

  // --- Vendor Directory (Strictly ZERO bid data) ---
  r.get(
    "/vendors",
    {
      schema: {
        querystring: z.object({
          q: z.string().optional(),
          category_id: z.string().uuid().optional(),
          geography: z.string().optional(),
          sort: z.enum(["name", "recent"]).optional().default("name"),
        }),
      },
    },
    async (request) => {
      const ctx = request.session!;
      const cacheKey = `tenant:${ctx.tenantId}:vendors:dir`;
      let baseList = await getCached<
        Array<{
          id: string;
          name: string;
          description: string | null;
          service_geography: string | null;
          created_at: string;
          category_ids: string[];
        }>
      >(cacheKey);

      if (!baseList) {
        const orgs = await db
          .select({
            id: organizations.id,
            name: organizations.name,
            description: organizations.description,
            service_geography: organizations.serviceGeography,
            created_at: organizations.createdAt,
          })
          .from(organizations)
          .where(
            and(
              eq(organizations.tenantId, ctx.tenantId),
              eq(organizations.type, "vendor"),
              eq(organizations.status, "active")
            )
          );

        const vcs = await db
          .select({
            organizationId: vendorCategories.organizationId,
            categoryId: vendorCategories.categoryId,
          })
          .from(vendorCategories)
          .where(eq(vendorCategories.tenantId, ctx.tenantId));

        const catMap = new Map<string, string[]>();
        for (const vc of vcs) {
          const arr = catMap.get(vc.organizationId) ?? [];
          arr.push(vc.categoryId);
          catMap.set(vc.organizationId, arr);
        }

        baseList = orgs.map((o) => ({
          id: o.id,
          name: o.name,
          description: o.description,
          service_geography: o.service_geography,
          created_at: o.created_at.toISOString(),
          category_ids: catMap.get(o.id) ?? [],
        }));

        await setCached(cacheKey, baseList, 120);
      }

      const { q, category_id, geography, sort } = request.query;
      let filtered = baseList;
      if (q) {
        const ql = q.toLowerCase();
        filtered = filtered.filter(
          (v) =>
            v.name.toLowerCase().includes(ql) ||
            (v.description ?? "").toLowerCase().includes(ql)
        );
      }
      if (category_id) {
        filtered = filtered.filter((v) => v.category_ids.includes(category_id));
      }
      if (geography) {
        const gl = geography.toLowerCase();
        filtered = filtered.filter((v) =>
          (v.service_geography ?? "").toLowerCase().includes(gl)
        );
      }
      if (sort === "recent") {
        filtered = [...filtered].sort((a, b) =>
          b.created_at.localeCompare(a.created_at)
        );
      } else {
        filtered = [...filtered].sort((a, b) => a.name.localeCompare(b.name));
      }

      return filtered;
    }
  );

  r.get(
    "/vendors/:id",
    { schema: { params: z.object({ id: z.string().uuid() }) } },
    async (request) => {
      const ctx = request.session!;
      const [org] = await db
        .select({
          id: organizations.id,
          name: organizations.name,
          description: organizations.description,
          service_geography: organizations.serviceGeography,
        })
        .from(organizations)
        .where(
          and(
            eq(organizations.id, request.params.id),
            eq(organizations.tenantId, ctx.tenantId),
            eq(organizations.type, "vendor"),
            eq(organizations.status, "active")
          )
        )
        .limit(1);

      if (!org) throw Errors.notFound("Vendor");

      const contacts = await db
        .select({
          id: users.id,
          first_name: users.firstName,
          last_name: users.lastName,
          email: users.email,
          phone: users.phone,
          job_title: users.jobTitle,
        })
        .from(users)
        .where(
          and(
            eq(users.organizationId, org.id),
            eq(users.tenantId, ctx.tenantId),
            eq(users.status, "active")
          )
        );

      return { ...org, contacts };
    }
  );
}
