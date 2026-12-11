import {
  pgTable,
  uuid,
  varchar,
  text,
  boolean,
  numeric,
  timestamp,
  index,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import {
  rfpStatusEnum,
  unionPrefEnum,
  bidStatusEnum,
  declineReasonEnum,
} from "./enums";
import { tenants } from "./tenants";
import { organizations, users } from "./identity";
import { properties, serviceCategories } from "./catalog";

export const rfps = pgTable(
  "rfps",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    propertyId: uuid("property_id")
      .notNull()
      .references(() => properties.id, { onDelete: "restrict" }),
    categoryId: uuid("category_id")
      .notNull()
      .references(() => serviceCategories.id, { onDelete: "restrict" }),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    contactUserId: uuid("contact_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    title: varchar("title", { length: 120 }).notNull(),
    descriptionHtml: text("description_html").notNull(),
    notes: text("notes"),
    dueDate: timestamp("due_date", { withTimezone: true }).notNull(),
    openBudget: boolean("open_budget").notNull().default(false),
    budgetMin: numeric("budget_min", { precision: 14, scale: 2 }),
    budgetMax: numeric("budget_max", { precision: 14, scale: 2 }),
    unionPref: unionPrefEnum("union_pref").notNull().default("no_preference"),
    siteVisitRequired: boolean("site_visit_required").notNull().default(false),
    siteVisitAt: timestamp("site_visit_at", { withTimezone: true }),
    status: rfpStatusEnum("status").notNull().default("draft"),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    closedAt: timestamp("closed_at", { withTimezone: true }),
    awardedBidId: uuid("awarded_bid_id"),
    awardedAt: timestamp("awarded_at", { withTimezone: true }),
    awardNote: text("award_note"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("idx_rfp_tenant_status_due").on(
      table.tenantId,
      table.status,
      table.dueDate
    ),
    index("idx_rfp_property").on(table.propertyId),
    index("idx_rfp_category_active")
      .on(table.tenantId, table.categoryId)
      .where(sql`${table.status} = 'active'`),
  ]
);

export const rfpNotifications = pgTable(
  "rfp_notifications",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    rfpId: uuid("rfp_id")
      .notNull()
      .references(() => rfps.id, { onDelete: "cascade" }),
    vendorOrgId: uuid("vendor_org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    sentAt: timestamp("sent_at", { withTimezone: true }).notNull().defaultNow(),
    reminder7dSentAt: timestamp("reminder_7d_sent_at", { withTimezone: true }),
    reminder48hSentAt: timestamp("reminder_48h_sent_at", { withTimezone: true }),
    respondedAt: timestamp("responded_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("uq_rfp_notif").on(table.rfpId, table.vendorOrgId),
    index("idx_rfp_notif_pending")
      .on(table.tenantId, table.respondedAt)
      .where(sql`${table.respondedAt} IS NULL`),
  ]
);

export const bids = pgTable(
  "bids",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    rfpId: uuid("rfp_id")
      .notNull()
      .references(() => rfps.id, { onDelete: "cascade" }),
    vendorOrgId: uuid("vendor_org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    submittedBy: uuid("submitted_by")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    totalAmount: numeric("total_amount", { precision: 14, scale: 2 }).notNull(),
    scopeHtml: text("scope_html").notNull(),
    inclusions: text("inclusions"),
    exclusions: text("exclusions"),
    timeline: text("timeline"),
    warranty: text("warranty"),
    notes: text("notes"),
    status: bidStatusEnum("status").notNull().default("submitted"),
    submittedAt: timestamp("submitted_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("uq_bids_rfp_vendor").on(table.rfpId, table.vendorOrgId),
    index("idx_bids_vendor").on(
      table.tenantId,
      table.vendorOrgId,
      table.submittedAt
    ),
  ]
);

export const bidDeclines = pgTable(
  "bid_declines",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    rfpId: uuid("rfp_id")
      .notNull()
      .references(() => rfps.id, { onDelete: "cascade" }),
    vendorOrgId: uuid("vendor_org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    declinedBy: uuid("declined_by")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    reason: declineReasonEnum("reason").notNull(),
    explanation: text("explanation"),
    declinedAt: timestamp("declined_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("uq_declines_rfp_vendor").on(table.rfpId, table.vendorOrgId),
  ]
);
