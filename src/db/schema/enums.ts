import { pgEnum } from "drizzle-orm/pg-core";

export const billingStatusEnum = pgEnum("billing_status", [
  "active",
  "past_due",
  "suspended",
  "trialing",
  "canceled",
]);

export const orgTypeEnum = pgEnum("org_type", ["pm", "vendor", "boma"]);

export const recordStatusEnum = pgEnum("record_status", ["active", "inactive"]);

export const userRoleEnum = pgEnum("user_role", [
  "PM",
  "VENDOR",
  "BOMA_TEAM",
  "OPERATOR",
]);

export const accessRequestStatusEnum = pgEnum("access_request_status", [
  "pending",
  "approved",
  "declined",
]);

export const authTokenTypeEnum = pgEnum("auth_token_type", [
  "email_verify",
  "password_reset",
  "invite",
]);

export const rfpStatusEnum = pgEnum("rfp_status", [
  "draft",
  "active",
  "closed",
  "cancelled",
]);

export const unionPrefEnum = pgEnum("union_pref", [
  "union_only",
  "non_union",
  "no_preference",
]);

export const bidStatusEnum = pgEnum("bid_status", [
  "submitted",
  "awarded",
  "not_selected",
]);

export const declineReasonEnum = pgEnum("decline_reason", [
  "capacity",
  "timeline",
  "scope_mismatch",
  "geography",
  "other",
]);

export const attachmentOwnerTypeEnum = pgEnum("attachment_owner_type", [
  "rfp",
  "bid",
  "training",
]);

export const scanStatusEnum = pgEnum("scan_status", [
  "pending",
  "clean",
  "flagged",
]);

export const trainingTypeEnum = pgEnum("training_type", [
  "video",
  "pdf",
  "article",
]);

export const trainingAudienceEnum = pgEnum("training_audience", [
  "PM",
  "VENDOR",
  "BOTH",
]);

export const syncStatusEnum = pgEnum("sync_status", [
  "running",
  "completed",
  "failed",
]);
