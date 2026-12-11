import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { desc, eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db/index.js";
import { tenants } from "../../db/schema/index.js";
import { encryptSecret } from "../../lib/crypto.js";
import { Errors } from "../../lib/errors.js";
import { invalidateCache } from "../../lib/redis.js";
import { requireRole } from "../../plugins/auth.js";

const createTenantSchema = z.object({
  name: z.string().min(2).max(200),
  slug: z.string().min(2).max(100).regex(/^[a-z0-9-]+$/),
  novi_domain: z.string().optional().nullable(),
  novi_api_key: z.string().optional().nullable(),
  monthly_amount_cents: z.number().int().positive().default(49900),
  grace_period_days: z.number().int().nonnegative().default(7),
  timezone: z.string().default("America/Chicago"),
});

const updateTenantSchema = createTenantSchema.partial().extend({
  billing_status: z
    .enum(["active", "past_due", "suspended", "trialing", "canceled"])
    .optional(),
});

export async function operatorRoutes(app: FastifyInstance) {
  app.addHook("preHandler", requireRole(["OPERATOR"]));
  const r = app.withTypeProvider<ZodTypeProvider>();

  r.get("/tenants", async () => {
    const rows = await db
      .select({
        id: tenants.id,
        name: tenants.name,
        slug: tenants.slug,
        novi_domain: tenants.noviDomain,
        monthly_amount_cents: tenants.monthlyAmountCents,
        billing_status: tenants.billingStatus,
        grace_period_days: tenants.gracePeriodDays,
        timezone: tenants.timezone,
        created_at: tenants.createdAt,
      })
      .from(tenants)
      .orderBy(desc(tenants.createdAt));

    return rows;
  });

  r.post(
    "/tenants",
    { schema: { body: createTenantSchema } },
    async (request, reply) => {
      const b = request.body;
      const [created] = await db
        .insert(tenants)
        .values({
          name: b.name,
          slug: b.slug,
          noviDomain: b.novi_domain ?? null,
          noviApiKeyEncrypted: b.novi_api_key
            ? encryptSecret(b.novi_api_key)
            : null,
          monthlyAmountCents: b.monthly_amount_cents,
          gracePeriodDays: b.grace_period_days,
          timezone: b.timezone,
        })
        .returning({
          id: tenants.id,
          name: tenants.name,
          slug: tenants.slug,
          billing_status: tenants.billingStatus,
        });

      return reply.status(201).send(created);
    }
  );

  r.patch(
    "/tenants/:id",
    {
      schema: {
        params: z.object({ id: z.string().uuid() }),
        body: updateTenantSchema,
      },
    },
    async (request) => {
      const b = request.body;
      const [updated] = await db
        .update(tenants)
        .set({
          ...(b.name !== undefined && { name: b.name }),
          ...(b.slug !== undefined && { slug: b.slug }),
          ...(b.novi_domain !== undefined && { noviDomain: b.novi_domain }),
          ...(b.novi_api_key !== undefined && {
            noviApiKeyEncrypted: b.novi_api_key
              ? encryptSecret(b.novi_api_key)
              : null,
          }),
          ...(b.monthly_amount_cents !== undefined && {
            monthlyAmountCents: b.monthly_amount_cents,
          }),
          ...(b.grace_period_days !== undefined && {
            gracePeriodDays: b.grace_period_days,
          }),
          ...(b.timezone !== undefined && { timezone: b.timezone }),
          ...(b.billing_status !== undefined && {
            billingStatus: b.billing_status,
          }),
          updatedAt: new Date(),
        })
        .where(eq(tenants.id, request.params.id))
        .returning({
          id: tenants.id,
          name: tenants.name,
          slug: tenants.slug,
          billing_status: tenants.billingStatus,
        });

      if (!updated) throw Errors.notFound("Tenant");
      await invalidateCache(`tenant:${updated.id}:config`);
      return updated;
    }
  );
}
