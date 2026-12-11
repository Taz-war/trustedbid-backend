import {
  pgTable,
  uuid,
  text,
  timestamp,
  jsonb,
  index,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import {
  orgTypeEnum,
  recordStatusEnum,
  userRoleEnum,
  accessRequestStatusEnum,
  authTokenTypeEnum,
} from "./enums";
import { tenants } from "./tenants";

export const organizations = pgTable(
  "organizations",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    type: orgTypeEnum("type").notNull(),
    description: text("description"),
    serviceGeography: text("service_geography"),
    noviMemberId: text("novi_member_id"),
    noviMemberType: text("novi_member_type"),
    noviJoinedAt: timestamp("novi_joined_at", { withTimezone: true }),
    noviRenewalAt: timestamp("novi_renewal_at", { withTimezone: true }),
    status: recordStatusEnum("status").notNull().default("active"),
    deactivatedAt: timestamp("deactivated_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("uq_org_tenant_novi")
      .on(table.tenantId, table.noviMemberId)
      .where(sql`${table.noviMemberId} IS NOT NULL`),
    index("idx_org_vendor_dir").on(
      table.tenantId,
      table.type,
      table.status,
      table.name
    ),
  ]
);

export const users = pgTable(
  "users",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    authProviderId: text("auth_provider_id"),
    email: text("email").notNull(),
    passwordHash: text("password_hash"),
    firstName: text("first_name").notNull(),
    lastName: text("last_name").notNull(),
    phone: text("phone"),
    jobTitle: text("job_title"),
    role: userRoleEnum("role").notNull(),
    status: recordStatusEnum("status").notNull().default("active"),
    emailVerifiedAt: timestamp("email_verified_at", { withTimezone: true }),
    lastLoginAt: timestamp("last_login_at", { withTimezone: true }),
    notificationPrefs: jsonb("notification_prefs")
      .$type<Record<string, boolean>>()
      .notNull()
      .default({}),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("uq_users_tenant_email").on(
      table.tenantId,
      sql`lower(${table.email})`
    ),
    index("idx_users_org").on(table.organizationId),
    index("idx_users_active_90d").on(
      table.tenantId,
      table.role,
      table.lastLoginAt
    ),
  ]
);

export const accessRequests = pgTable(
  "access_requests",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    companyName: text("company_name").notNull(),
    contactName: text("contact_name").notNull(),
    email: text("email").notNull(),
    requestedRole: userRoleEnum("requested_role").notNull(),
    serviceArea: text("service_area"),
    status: accessRequestStatusEnum("status").notNull().default("pending"),
    reviewedBy: uuid("reviewed_by").references(() => users.id, {
      onDelete: "set null",
    }),
    reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("idx_access_req_queue").on(
      table.tenantId,
      table.status,
      table.createdAt
    ),
  ]
);

export const authTokens = pgTable(
  "auth_tokens",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    type: authTokenTypeEnum("type").notNull(),
    tokenHash: text("token_hash").notNull().unique(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [index("idx_auth_tokens_user").on(table.userId, table.type)]
);
