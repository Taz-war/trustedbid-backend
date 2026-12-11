import {
  pgTable,
  uuid,
  text,
  integer,
  boolean,
  timestamp,
  index,
  check,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import {
  attachmentOwnerTypeEnum,
  scanStatusEnum,
  trainingTypeEnum,
  trainingAudienceEnum,
} from "./enums";
import { tenants } from "./tenants";
import { users } from "./identity";

export const attachments = pgTable(
  "attachments",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    ownerType: attachmentOwnerTypeEnum("owner_type").notNull(),
    ownerId: uuid("owner_id").notNull(),
    storageKey: text("storage_key").notNull(),
    filename: text("filename").notNull(),
    mimeType: text("mime_type").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    uploadedBy: uuid("uploaded_by")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    scanStatus: scanStatusEnum("scan_status").notNull().default("pending"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("idx_att_owner").on(table.tenantId, table.ownerType, table.ownerId),
    check("chk_att_size", sql`${table.sizeBytes} <= 26214400`),
  ]
);

export const trainingResources = pgTable(
  "training_resources",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    description: text("description"),
    type: trainingTypeEnum("type").notNull(),
    urlOrStorageKey: text("url_or_storage_key").notNull(),
    audience: trainingAudienceEnum("audience").notNull().default("BOTH"),
    coverImageKey: text("cover_image_key"),
    sortOrder: integer("sort_order").notNull().default(0),
    isActive: boolean("is_active").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("idx_train_tenant").on(
      table.tenantId,
      table.isActive,
      table.audience,
      table.sortOrder
    ),
  ]
);
