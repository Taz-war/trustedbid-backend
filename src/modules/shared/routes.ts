import crypto from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { and, asc, eq, ilike, inArray, or } from "drizzle-orm";
import { fileTypeFromBuffer } from "file-type";
import { z } from "zod";
import { db } from "../../db/index.js";
import {
  serviceCategories,
  trainingResources,
  users,
  organizations,
  vendorCategories,
  attachments,
} from "../../db/schema/index.js";
import { Errors } from "../../lib/errors.js";
import { getCached, setCached, invalidateCache } from "../../lib/redis.js";
import { hashPassword, verifyPassword } from "../../lib/password.js";
import { revokeAllUserSessions, SESSION_COOKIE_NAME } from "../../lib/session.js";
import {
  uploadAttachment,
  getSignedDownloadUrl,
  deleteStoredAttachment,
} from "../../lib/storage.js";
import { attachmentScanQueue } from "../../lib/queues.js";
import { requireAuth } from "../../plugins/auth.js";

const ALLOWED_MIME_TYPES = new Set([
  "application/pdf",
  "image/png",
  "image/jpeg",
  "image/webp",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
]);

const updateProfileSchema = z.object({
  first_name: z.string().min(1).max(100).optional(),
  last_name: z.string().min(1).max(100).optional(),
  phone: z.string().max(40).optional().nullable(),
  job_title: z.string().max(100).optional().nullable(),
  notification_prefs: z.record(z.boolean()).optional(),
  // Vendor-only org fields
  description: z.string().max(2000).optional().nullable(),
  service_geography: z.string().max(500).optional().nullable(),
  category_ids: z.array(z.string().uuid()).optional(),
});

const changePasswordSchema = z.object({
  current_password: z.string().min(1),
  new_password: z.string().min(8).max(128),
});

export async function sharedRoutes(app: FastifyInstance) {
  app.addHook("preHandler", requireAuth);
  const r = app.withTypeProvider<ZodTypeProvider>();

  r.get("/categories", async (request) => {
    const ctx = request.session!;
    const cacheKey = `tenant:${ctx.tenantId}:categories:active`;
    const cached = await getCached(cacheKey);
    if (cached) return cached;

    const rows = await db
      .select()
      .from(serviceCategories)
      .where(
        and(
          eq(serviceCategories.tenantId, ctx.tenantId),
          eq(serviceCategories.isActive, true)
        )
      )
      .orderBy(asc(serviceCategories.sortOrder), asc(serviceCategories.name));

    await setCached(cacheKey, rows, 600);
    return rows;
  });

  r.get(
    "/training",
    {
      schema: {
        querystring: z.object({
          q: z.string().optional(),
        }),
      },
    },
    async (request) => {
      const ctx = request.session!;
      const audiences: Array<"PM" | "VENDOR" | "BOTH"> =
        ctx.role === "PM"
          ? ["PM", "BOTH"]
          : ctx.role === "VENDOR"
            ? ["VENDOR", "BOTH"]
            : ["PM", "VENDOR", "BOTH"];

      const conditions = [
        eq(trainingResources.tenantId, ctx.tenantId),
        eq(trainingResources.isActive, true),
        inArray(trainingResources.audience, audiences),
      ];

      if (request.query.q) {
        const pattern = `%${request.query.q}%`;
        conditions.push(
          or(
            ilike(trainingResources.title, pattern),
            ilike(trainingResources.description, pattern)
          )!
        );
      }

      return db
        .select()
        .from(trainingResources)
        .where(and(...conditions))
        .orderBy(asc(trainingResources.sortOrder));
    }
  );

  r.patch(
    "/profile",
    { schema: { body: updateProfileSchema } },
    async (request) => {
      const ctx = request.session!;
      const body = request.body;

      await db.transaction(async (tx) => {
        await tx
          .update(users)
          .set({
            ...(body.first_name !== undefined && { firstName: body.first_name }),
            ...(body.last_name !== undefined && { lastName: body.last_name }),
            ...(body.phone !== undefined && { phone: body.phone }),
            ...(body.job_title !== undefined && { jobTitle: body.job_title }),
            ...(body.notification_prefs !== undefined && {
              notificationPrefs: body.notification_prefs,
            }),
            updatedAt: new Date(),
          })
          .where(eq(users.id, ctx.userId));

        if (ctx.role === "VENDOR") {
          if (
            body.description !== undefined ||
            body.service_geography !== undefined
          ) {
            await tx
              .update(organizations)
              .set({
                ...(body.description !== undefined && {
                  description: body.description,
                }),
                ...(body.service_geography !== undefined && {
                  serviceGeography: body.service_geography,
                }),
                updatedAt: new Date(),
              })
              .where(eq(organizations.id, ctx.orgId));
          }

          if (body.category_ids !== undefined) {
            await tx
              .delete(vendorCategories)
              .where(
                and(
                  eq(vendorCategories.tenantId, ctx.tenantId),
                  eq(vendorCategories.organizationId, ctx.orgId)
                )
              );

            if (body.category_ids.length > 0) {
              await tx.insert(vendorCategories).values(
                body.category_ids.map((categoryId) => ({
                  tenantId: ctx.tenantId,
                  organizationId: ctx.orgId,
                  categoryId,
                }))
              );
            }
          }
        }
      });

      if (ctx.role === "VENDOR") {
        await invalidateCache(`tenant:${ctx.tenantId}:vendors:dir`);
      }

      return { ok: true };
    }
  );

  r.post(
    "/profile/password",
    { schema: { body: changePasswordSchema } },
    async (request, reply) => {
      const ctx = request.session!;
      const [user] = await db
        .select({ id: users.id, passwordHash: users.passwordHash })
        .from(users)
        .where(eq(users.id, ctx.userId))
        .limit(1);

      if (!user || !user.passwordHash) {
        throw Errors.unauthorized();
      }

      const valid = await verifyPassword(
        user.passwordHash,
        request.body.current_password
      );
      if (!valid) {
        throw Errors.badRequest("Current password is incorrect");
      }

      const newHash = await hashPassword(request.body.new_password);
      await db
        .update(users)
        .set({ passwordHash: newHash, updatedAt: new Date() })
        .where(eq(users.id, ctx.userId));

      await revokeAllUserSessions(ctx.userId);
      reply.clearCookie(SESSION_COOKIE_NAME, { path: "/" });
      return reply.status(204).send();
    }
  );

  r.post("/attachments", async (request, reply) => {
    const ctx = request.session!;
    const data = await request.file();
    if (!data) {
      throw Errors.badRequest("No file uploaded");
    }

    const ownerType =
      (data.fields.owner_type as { value?: string } | undefined)?.value ?? "rfp";
    const ownerId =
      (data.fields.owner_id as { value?: string } | undefined)?.value ??
      crypto.randomUUID();

    if (!["rfp", "bid", "training"].includes(ownerType)) {
      throw Errors.badRequest("Invalid owner_type");
    }

    const buffer = await data.toBuffer();
    if (buffer.length > 25 * 1024 * 1024) {
      throw Errors.badRequest("File exceeds 25MB limit");
    }

    const detected = await fileTypeFromBuffer(buffer);
    const mimeType = detected?.mime ?? data.mimetype;
    if (!ALLOWED_MIME_TYPES.has(mimeType)) {
      throw Errors.badRequest(`Unsupported file type: ${mimeType}`);
    }

    const safeFilename = data.filename.replace(/[^a-zA-Z0-9._-]/g, "_");
    const storageKey = `tenant/${ctx.tenantId}/${ownerType}/${ownerId}/${crypto.randomUUID()}-${safeFilename}`;

    await uploadAttachment(storageKey, buffer, mimeType);

    const [created] = await db
      .insert(attachments)
      .values({
        tenantId: ctx.tenantId,
        ownerType: ownerType as "rfp" | "bid" | "training",
        ownerId,
        storageKey,
        filename: safeFilename,
        mimeType,
        sizeBytes: buffer.length,
        uploadedBy: ctx.userId,
        scanStatus: "pending",
      })
      .returning();

    await attachmentScanQueue
      .add("scan", { attachmentId: created!.id, storageKey })
      .catch(() => {});

    return reply.status(201).send(created);
  });

  r.get(
    "/attachments/:id/download",
    { schema: { params: z.object({ id: z.string().uuid() }) } },
    async (request) => {
      const ctx = request.session!;
      const [att] = await db
        .select()
        .from(attachments)
        .where(
          and(
            eq(attachments.id, request.params.id),
            eq(attachments.tenantId, ctx.tenantId)
          )
        )
        .limit(1);

      if (!att) throw Errors.notFound("Attachment");

      const url = await getSignedDownloadUrl(att.storageKey, 60);
      return { url };
    }
  );

  r.delete(
    "/attachments/:id",
    { schema: { params: z.object({ id: z.string().uuid() }) } },
    async (request, reply) => {
      const ctx = request.session!;
      const [att] = await db
        .select()
        .from(attachments)
        .where(
          and(
            eq(attachments.id, request.params.id),
            eq(attachments.tenantId, ctx.tenantId)
          )
        )
        .limit(1);

      if (!att) throw Errors.notFound("Attachment");
      if (att.uploadedBy !== ctx.userId && ctx.role !== "BOMA_TEAM") {
        throw Errors.forbidden();
      }

      await deleteStoredAttachment(att.storageKey).catch(() => {});
      await db.delete(attachments).where(eq(attachments.id, att.id));

      return reply.status(204).send();
    }
  );
}
