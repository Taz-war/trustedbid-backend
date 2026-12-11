import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { db } from "../../db/index.js";
import { tenants, subscriptions } from "../../db/schema/index.js";
import { env } from "../../env.js";
import { Errors } from "../../lib/errors.js";
import { getStripe } from "../../lib/stripe.js";
import { invalidateCache } from "../../lib/redis.js";

export async function webhookRoutes(app: FastifyInstance) {
  app.post(
    "/stripe",
    { config: { rawBody: true } },
    async (request, reply) => {
      const sig = request.headers["stripe-signature"];
      if (!sig || typeof sig !== "string" || !env.STRIPE_WEBHOOK_SECRET) {
        throw Errors.badRequest("Missing Stripe signature or webhook secret");
      }

      const stripe = getStripe();
      let event;
      try {
        event = stripe.webhooks.constructEvent(
          request.rawBody as string,
          sig,
          env.STRIPE_WEBHOOK_SECRET
        );
      } catch (err) {
        throw Errors.badRequest(
          `Webhook signature verification failed: ${err instanceof Error ? err.message : "unknown"}`
        );
      }

      switch (event.type) {
        case "invoice.payment_succeeded": {
          const invoice = event.data.object as { customer?: string };
          if (invoice.customer) {
            const [tenant] = await db
              .update(tenants)
              .set({ billingStatus: "active", updatedAt: new Date() })
              .where(eq(tenants.stripeCustomerId, invoice.customer))
              .returning({ id: tenants.id });

            if (tenant) {
              await db
                .update(subscriptions)
                .set({
                  status: "active",
                  graceUntil: null,
                  updatedAt: new Date(),
                })
                .where(eq(subscriptions.tenantId, tenant.id));
              await invalidateCache(`tenant:${tenant.id}:config`);
            }
          }
          break;
        }
        case "invoice.payment_failed": {
          const invoice = event.data.object as { customer?: string };
          if (invoice.customer) {
            const [tenant] = await db
              .update(tenants)
              .set({ billingStatus: "past_due", updatedAt: new Date() })
              .where(eq(tenants.stripeCustomerId, invoice.customer))
              .returning({
                id: tenants.id,
                gracePeriodDays: tenants.gracePeriodDays,
              });

            if (tenant) {
              const graceUntil = new Date(
                Date.now() + tenant.gracePeriodDays * 24 * 60 * 60 * 1000
              );
              await db
                .update(subscriptions)
                .set({
                  status: "past_due",
                  graceUntil,
                  updatedAt: new Date(),
                })
                .where(eq(subscriptions.tenantId, tenant.id));
              await invalidateCache(`tenant:${tenant.id}:config`);
            }
          }
          break;
        }
        case "customer.subscription.deleted": {
          const sub = event.data.object as { customer?: string };
          if (sub.customer) {
            const [tenant] = await db
              .update(tenants)
              .set({ billingStatus: "suspended", updatedAt: new Date() })
              .where(eq(tenants.stripeCustomerId, sub.customer))
              .returning({ id: tenants.id });

            if (tenant) {
              await invalidateCache(`tenant:${tenant.id}:config`);
            }
          }
          break;
        }
      }

      return reply.status(200).send({ received: true });
    }
  );
}
