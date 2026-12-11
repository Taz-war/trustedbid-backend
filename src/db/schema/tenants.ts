import {
  pgTable,
  uuid,
  text,
  integer,
  timestamp,
  index,
} from "drizzle-orm/pg-core";
import { billingStatusEnum } from "./enums";

export const tenants = pgTable(
  "tenants",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    name: text("name").notNull(),
    slug: text("slug").notNull().unique(),
    noviDomain: text("novi_domain"),
    noviApiKeyEncrypted: text("novi_api_key_encrypted"),
    stripeCustomerId: text("stripe_customer_id"),
    subscriptionPriceId: text("subscription_price_id"),
    monthlyAmountCents: integer("monthly_amount_cents").notNull().default(49900),
    billingStatus: billingStatusEnum("billing_status")
      .notNull()
      .default("active"),
    gracePeriodDays: integer("grace_period_days").notNull().default(7),
    timezone: text("timezone").notNull().default("America/Chicago"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [index("idx_tenants_slug").on(table.slug)]
);

export const subscriptions = pgTable(
  "subscriptions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    stripeSubscriptionId: text("stripe_subscription_id").notNull().unique(),
    status: billingStatusEnum("status").notNull().default("active"),
    currentPeriodEnd: timestamp("current_period_end", { withTimezone: true }),
    graceUntil: timestamp("grace_until", { withTimezone: true }),
    cancelRequestedAt: timestamp("cancel_requested_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [index("idx_subs_tenant").on(table.tenantId)]
);
