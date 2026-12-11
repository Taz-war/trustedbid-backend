# TrustedBid — Backend Implementation Plan

**Target Stack:** Fastify (TypeScript) · Supabase (PostgreSQL + Storage) · Redis (Sessions, Caching, Rate Limiting, BullMQ Queues) · Drizzle ORM · Zod (`fastify-type-provider-zod`)  
**Frontend Counterpart:** `trustedbid-web` (Next.js 16 App Router)  
**Sources:** SOW v2.0 · ERD (17 tables) · Audited Frontend API Contract (`src/lib/api/`)

> **Goal:** Build a low-latency, strictly isolated, production-grade API for a private commercial real estate **sealed-bid marketplace** where cross-PM, cross-vendor, and cross-tenant data leakage is architecturally impossible.

---

## 1. High-Level Architecture

```mermaid
flowchart LR
  FE["Next.js Frontend<br/>(credentials: include)"] -->|"HTTPS + httpOnly Cookie"| API["Fastify API<br/>(Zod + Helmet + Rate Limit)"]
  API -->|"Drizzle ORM / Supavisor"| DB[("Supabase PostgreSQL<br/>(17+ tables + RLS)")]
  API -->|"ioredis"| REDIS[("Redis<br/>(Sessions, Cache, Rate Limits)")]
  API -->|"Signed URLs / Streams"| STORAGE[("Supabase Storage<br/>(Private Tenant Buckets)")]
  API -->|"Enqueue Jobs"| Q["BullMQ Workers<br/>(Redis-backed)"]
  Q --> EMAIL["Postmark / Resend / SES"]
  Q --> NOVI["Novi AMS REST API"]
  Q --> SCAN["Attachment Scanner"]
  STRIPE["Stripe Billing & Webhooks"] <--> API
```

### Recommended Backend Stack & Packages

| Layer | Package / Tool | Why |
|---|---|---|
| Runtime & Language | Node.js 22 LTS + TypeScript (`strict: true`) | Native performance, shared Zod contracts with frontend |
| HTTP Framework | `fastify` v5 + `fastify-type-provider-zod` | High throughput, low overhead, 1:1 Zod schema reuse from `trustedbid-web` |
| Database & ORM | Supabase PostgreSQL + `drizzle-orm` + `postgres` | Type-safe SQL, zero runtime overhead, easy composite indexes & transactions |
| Cache, Sessions, Locks | `ioredis` (Upstash Redis or managed Redis) | Sub-millisecond session lookups, dashboard/directory caching, sliding rate limits |
| Background Jobs | `bullmq` (backed by Redis) | Reliable retries for emails, 7d/48h due-date reminders, auto-close RFPs, Novi AMS sync |
| Security Plugins | `@fastify/cookie`, `@fastify/cors`, `@fastify/helmet`, `@fastify/rate-limit`, `argon2`, `sanitize-html`, `file-type` | Hardened headers, Argon2id password hashing, XSS sanitization, magic-byte file checks |
| File Storage | `@supabase/supabase-js` (service role, private bucket) or S3/R2 | Per-tenant scoped paths, short-lived signed download URLs |
| Payments | `stripe` SDK + `@fastify/raw-body` | Stripe Billing + Elements SetupIntent + verified webhook signatures |
| Email | `postmark` (recommended) or `resend` / `@aws-sdk/client-ses` | High deliverability, plain-text fallback, message ID tracking for `email_log` |
| Testing | `vitest` + `fastify.inject()` + Testcontainers / Supabase local | Fast in-memory HTTP integration tests + mandatory role-isolation security suite |

---

## 2. Project Directory Structure (`trustedbid-api/`)

```text
trustedbid-api/
├── src/
│   ├── app.ts                     # Fastify factory (plugins, error handler, routes)
│   ├── server.ts                  # Entrypoint + graceful shutdown (DB, Redis, BullMQ)
│   ├── env.ts                     # Zod-validated environment variables
│   ├── db/
│   │   ├── index.ts               # Drizzle + postgres.js client (Supavisor pooling)
│   │   ├── schema/                # One Drizzle schema file per domain
│   │   │   ├── enums.ts
│   │   │   ├── tenants.ts         # tenants, subscriptions
│   │   │   ├── identity.ts        # organizations, users, access_requests, tokens
│   │   │   ├── catalog.ts         # service_categories, vendor_categories, properties
│   │   │   ├── bidding.ts         # rfps, rfp_notifications, bids, bid_declines
│   │   │   ├── content.ts         # attachments, training_resources, email_templates
│   │   │   └── telemetry.ts       # sync_runs, sync_errors, email_log, activity_events
│   │   ├── migrations/            # Drizzle SQL migrations + RLS policies
│   │   └── seed.ts                # BOMA/Suburban Chicago initial seed
│   ├── lib/
│   │   ├── redis.ts               # ioredis client + typed cache helper
│   │   ├── session.ts             # Redis session store + httpOnly cookie signing
│   │   ├── password.ts            # Argon2id hash & verify
│   │   ├── crypto.ts              # AES-256-GCM encryption for per-tenant Novi API keys
│   │   ├── sanitize.ts            # HTML sanitizer for description_html & scope_html
│   │   ├── storage.ts             # Supabase Storage upload / signed URL / delete
│   │   ├── stripe.ts              # Stripe Billing helpers
│   │   ├── novi.ts                # Novi AMS REST client with 429 exponential backoff
│   │   └── errors.ts              # Standardized AppError -> { code, message, fieldErrors }
│   ├── plugins/
│   │   ├── auth.ts                # Session loader + requireRole(...) + requireActiveTenant()
│   │   └── security.ts            # Helmet, CORS (credentials: true), Rate Limits
│   ├── schemas/                   # Copied/shared directly from trustedbid-web/src/lib/api/schemas/
│   │   ├── common.ts
│   │   ├── entities.ts
│   │   └── dto.ts
│   ├── modules/
│   │   ├── auth/                  # login, logout, session, request-access, reset, verify
│   │   ├── pm/                    # rfps, bid-comparison, award, properties, vendors
│   │   ├── vendor/                # opportunities, bids, declines, my-categories
│   │   ├── shared/                # categories, training, profile, attachments
│   │   ├── admin/                 # dashboard, members, csv-import, categories, training, billing, sync, templates
│   │   ├── operator/              # global tenant provisioning & config
│   │   └── webhooks/              # Stripe webhook handler
│   └── workers/
│       ├── index.ts               # BullMQ worker runner (can run in same or separate process)
│       ├── email.worker.ts        # Transactional email dispatch + email_log
│       ├── rfp-cron.worker.ts     # Auto-close expired RFPs + 7d & 48h reminders
│       ├── novi-sync.worker.ts    # Nightly + manual Novi AMS sync
│       └── scan.worker.ts         # Async attachment scan
├── tests/
│   ├── isolation.spec.ts          # CRITICAL: cross-PM, cross-Vendor, cross-Tenant leak tests
│   ├── poc-loop.spec.ts           # RFP -> Publish -> Bid/Decline -> Compare -> Award
│   └── billing-lockout.spec.ts    # Past-due grace period -> suspended lockout tests
└── package.json
```

---

## 3. Security Architecture (Critical for a Sealed-Bid Platform)

Because TrustedBid handles **confidential commercial bid pricing**, security must be enforced across **every layer**—never trusted to the frontend.

### 3.1 Session & Authentication Security
- **Opaque Redis Sessions (Not Stateless JWTs):**
  - On `POST /api/v1/auth/login`, verify password with **Argon2id**, verify `user.status === 'active'`, verify `user.role === body.role` (enforcing the separate `/pm/login`, `/vendor/login`, `/admin/login`, `/operator/login` portals), and verify `email_verified_at IS NOT NULL`.
  - Generate a 32-byte cryptographically random token (`crypto.randomBytes(32).toString('base64url')`). Store only `SHA-256(token)` as the Redis key `sess:{hash}` holding `{ userId, tenantId, orgId, role }`.
  - Set cookie `tb_session`: `httpOnly: true`, `secure: true` (in prod), `sameSite: 'lax'` (use `'none'` only if frontend & backend are on different root domains, and pair with CSRF `Origin`/`Referer` verification), `path: '/'`, configurable `maxAge` (default 8h sliding window).
  - **Instant Revocation:** Deactivating a user, changing password, or logging out immediately deletes `sess:{hash}` (and all sessions in `user_sessions:{userId}`) from Redis.
- **Brute-Force Protection:** Redis sliding-window rate limiter on `/api/v1/auth/login` (e.g., max 5 failed attempts per IP + email per 15 minutes → `429 RATE_LIMITED`) and `/api/v1/auth/forgot-password` / `/request-access`.
- **No Account Enumeration:** `/forgot-password` always returns `204`. `/login` returns a uniform `401 INVALID_CREDENTIALS` for wrong email, wrong password, or wrong portal role.

### 3.2 Mandatory Data Isolation Matrix (Enforced in Service Layer + Postgres RLS)

| Rule | Enforcement in Fastify Queries | Secondary Defense (DB Constraint / RLS) |
|---|---|---|
| **Single-Tenant Future-Proofing** | Every query includes `WHERE tenant_id = $ctx.tenantId` | Postgres Row-Level Security (RLS) policy on every table via `SET LOCAL app.tenant_id` |
| **PM Isolation** | `GET/PATCH/POST /api/v1/pm/rfps/:id` joins `properties` and asserts `properties.organization_id = $ctx.orgId`. Returns `404` (not `403`, to prevent ID probing) if owned by another PM. | Foreign key `rfps.property_id -> properties.id` + `properties.organization_id` |
| **Vendor Sealed-Bid Isolation** | `GET /api/v1/vendor/opportunities` filters `rfps.status = 'active'` AND `rfps.category_id IN (SELECT category_id FROM vendor_categories WHERE organization_id = $ctx.orgId)`. `GET /api/v1/vendor/opportunities/:id` returns ONLY `my_bid` / `my_decline` for `$ctx.orgId` and **zeroes/omits** `bids_count`, `declines_count`, and other vendors' bids. | `UNIQUE (rfp_id, vendor_org_id)` on `bids` and `bid_declines`. Server transaction rejects bidding if a decline exists (and vice versa). |
| **Bid Privacy in Vendor Directory** | `GET /api/v1/pm/vendors` queries ONLY `organizations`, `vendor_categories`, `service_categories`, and primary `users` contact fields. Never joins `bids` or `bid_declines`. | Strict Zod response serializer strips any undeclared properties before sending JSON. |
| **Role Route Guards** | Fastify `preHandler` hook `requireRole(['PM'])`, `requireRole(['VENDOR'])`, `requireRole(['BOMA_TEAM'])`, `requireRole(['OPERATOR'])` mounted at plugin prefix level. | Unit/integration test suite verifies cross-role requests always return `403`. |
| **Subscription Paywall Lockout** | `requireActiveTenant()` hook checks Redis `tenant:{id}:config`. If `billing_status === 'suspended'`, blocks all `PM` and `VENDOR` endpoints with `403 { code: "TENANT_SUSPENDED" }`. `BOMA_TEAM` retains access to `/admin/billing` and `/auth/*`. | Updated automatically via Stripe webhooks + grace period cron. |

### 3.3 Input, File & Secret Hardening
- **XSS Prevention:** Sanitize `rfps.description_html`, `bids.scope_html`, and `email_templates.body_html` using `sanitize-html` (allowlist: `p, br, strong, em, ul, ol, li, h2, h3, a[href]`) on write.
- **File Upload Security:**
  - Validate file size (`<= 25MB`), count (`<= 10` per owner), extension AND **magic bytes** (`file-type` library) so a renamed `.exe`/`.svg` cannot impersonate a `.pdf`/`.png`.
  - Store in **private** Supabase Storage bucket under `tenant/{tenant_id}/{owner_type}/{owner_id}/{uuid}-{safeFilename}`.
  - Serve downloads ONLY through an authenticated endpoint (`GET /api/v1/attachments/:id/download`) that checks tenant + org + RFP/bid ownership, then issues a 60-second signed URL.
- **Sensitive Credentials at Rest:** Encrypt per-tenant Novi AMS API keys in `tenants.novi_api_key_encrypted` using AES-256-GCM with an environment master key (`ENCRYPTION_KEY`). Never log keys, tokens, or `password_hash` (configure Pino `redact`).
- **Standardized Error Format:** Match `trustedbid-web/src/lib/api/client.ts` exactly:
  ```json
  {
    "code": "VALIDATION_ERROR",
    "message": "Invalid request payload",
    "fieldErrors": { "total_amount": ["Must be greater than 0"] }
  }
  ```

---

## 4. Database Schema (Supabase PostgreSQL)

Use **Supabase PostgreSQL** via Drizzle ORM (`postgres.js` connecting to the Supabase Transaction/Session pooler URL). All 17 ERD tables + required columns for SOW/frontend parity:

### 4.1 Schema Additions Beyond Raw ERD Image
Make sure to include these columns so the frontend and auth flows work seamlessly:
1. `users.password_hash` (`text`, nullable until user sets password via invite/verification)
2. `rfps.notes` (`text`, nullable) — present in SOW §3 and frontend RFP form
3. `rfps.award_note` (`text`, nullable) — sent by frontend `POST /api/v1/pm/rfps/:id/award`
4. `access_requests.created_at` (`timestamptz`, default `now()`)
5. `activity_events.summary` (`text`, not null) — displayed directly in Admin Dashboard feed
6. `tenants.novi_api_key_encrypted` (`text`, nullable) — encrypted Novi Basic auth key
7. `tenants.monthly_amount_cents` (`integer`, default `49900`) — operator-configured subscription price (SOW §6.4)
8. `organizations.novi_joined_at` & `novi_renewal_at` (`timestamptz`, nullable) — SOW §9.1
9. **Auth Token Tables:** `auth_tokens (id, tenant_id, user_id, type ['email_verify' | 'password_reset' | 'invite'], token_hash UNIQUE, expires_at, used_at, created_at)`

### 4.2 All Tables & Critical Indexes

| Table | Key Columns & Constraints | High-Performance Indexes |
|---|---|---|
| `tenants` | `id`, `name`, `slug UNIQUE`, `novi_domain`, `novi_api_key_encrypted`, `stripe_customer_id`, `subscription_price_id`, `monthly_amount_cents`, `billing_status`, `grace_period_days`, `timezone` | `idx_tenants_slug (slug)` |
| `subscriptions` | `id`, `tenant_id`, `stripe_subscription_id UNIQUE`, `status`, `current_period_end`, `grace_until`, `cancel_requested_at` | `idx_subs_tenant (tenant_id)` |
| `organizations` | `id`, `tenant_id`, `name`, `type`, `description`, `service_geography`, `novi_member_id`, `novi_member_type`, `status`, `deactivated_at` | `uq_org_tenant_novi UNIQUE (tenant_id, novi_member_id) WHERE novi_member_id IS NOT NULL`, `idx_org_vendor_dir (tenant_id, type, status, name)` |
| `users` | `id`, `tenant_id`, `organization_id`, `auth_provider_id`, `email`, `password_hash`, `first_name`, `last_name`, `phone`, `job_title`, `role`, `status`, `email_verified_at`, `last_login_at`, `notification_prefs jsonb` | `uq_users_tenant_email UNIQUE (tenant_id, lower(email))`, `idx_users_org (organization_id)`, `idx_users_active_90d (tenant_id, role, last_login_at)` |
| `access_requests` | `id`, `tenant_id`, `company_name`, `contact_name`, `email`, `requested_role`, `service_area`, `status`, `reviewed_by`, `reviewed_at`, `created_at` | `idx_access_req_queue (tenant_id, status, created_at DESC)` |
| `service_categories` | `id`, `tenant_id`, `name`, `is_active`, `sort_order` | `idx_cat_tenant_active (tenant_id, is_active, sort_order)` |
| `vendor_categories` | `organization_id`, `category_id`, `tenant_id` (`PK (organization_id, category_id)`) | `idx_vc_category (tenant_id, category_id)` — critical for instant vendor fan-out on RFP publish! |
| `properties` | `id`, `tenant_id`, `organization_id`, `name`, `address`, `type`, `rentable_sf`, `building_count`, `deleted_at` | `idx_prop_org (tenant_id, organization_id) WHERE deleted_at IS NULL` |
| `rfps` | `id`, `tenant_id`, `property_id`, `category_id`, `created_by`, `contact_user_id`, `title varchar(120)`, `description_html`, `notes`, `due_date`, `open_budget`, `budget_min numeric(14,2)`, `budget_max numeric(14,2)`, `union_pref`, `site_visit_required`, `site_visit_at`, `status`, `published_at`, `closed_at`, `awarded_bid_id`, `awarded_at`, `award_note` | `idx_rfp_tenant_status_due (tenant_id, status, due_date)`, `idx_rfp_property (property_id)`, `idx_rfp_category_active (tenant_id, category_id) WHERE status = 'active'` |
| `rfp_notifications` | `id`, `tenant_id`, `rfp_id`, `vendor_org_id`, `sent_at`, `reminder_7d_sent_at`, `reminder_48h_sent_at`, `responded_at` | `uq_rfp_notif UNIQUE (rfp_id, vendor_org_id)`, `idx_rfp_notif_pending (tenant_id, responded_at) WHERE responded_at IS NULL` |
| `bids` | `id`, `tenant_id`, `rfp_id`, `vendor_org_id`, `submitted_by`, `total_amount numeric(14,2)`, `scope_html`, `inclusions`, `exclusions`, `timeline`, `warranty`, `notes`, `status`, `submitted_at` | `uq_bids_rfp_vendor UNIQUE (rfp_id, vendor_org_id)`, `idx_bids_vendor (tenant_id, vendor_org_id, submitted_at DESC)` |
| `bid_declines` | `id`, `tenant_id`, `rfp_id`, `vendor_org_id`, `declined_by`, `reason`, `explanation`, `declined_at` | `uq_declines_rfp_vendor UNIQUE (rfp_id, vendor_org_id)` |
| `attachments` | `id`, `tenant_id`, `owner_type`, `owner_id`, `storage_key`, `filename`, `mime_type`, `size_bytes CHECK (size_bytes <= 26214400)`, `uploaded_by`, `scan_status` | `idx_att_owner (tenant_id, owner_type, owner_id)` |
| `training_resources` | `id`, `tenant_id`, `title`, `description`, `type`, `url_or_storage_key`, `audience`, `cover_image_key`, `sort_order`, `is_active` | `idx_train_tenant (tenant_id, is_active, audience, sort_order)` |
| `sync_runs` & `sync_errors` | Run metrics & row-level error messages | `idx_sync_runs_tenant (tenant_id, started_at DESC)`, `idx_sync_err_run (sync_run_id)` |
| `email_templates` & `email_log` | Per-tenant editable templates & delivery audit trail | `uq_tpl_tenant_event UNIQUE (tenant_id, event_key)`, `idx_email_log_tenant (tenant_id, sent_at DESC)` |
| `activity_events` | `id`, `tenant_id`, `actor_user_id`, `event_type`, `entity_type`, `entity_id`, `summary`, `created_at` | `idx_activity_feed (tenant_id, created_at DESC)` |

> **Numeric Note:** Postgres returns `numeric(14,2)` as strings in `node-postgres`/`postgres.js`. Always convert `total_amount`, `budget_min`, and `budget_max` to JS `number` (or use a custom Drizzle column mapper) so they match the frontend Zod `z.number()` schemas.

---

## 5. Redis Caching, Rate Limiting & BullMQ Strategy

### 5.1 Cache Key Design & Invalidation

| Redis Key | Data Cached | TTL | Invalidated On |
|---|---|---|---|
| `sess:{tokenHash}` | `{ userId, tenantId, orgId, role }` | 8h (sliding) | Logout, password change, user deactivation |
| `user_sessions:{userId}` | Redis Set of active `tokenHash`es | 8h | Password change / deactivate (revokes all devices) |
| `tenant:{id}:config` | `Tenant` row (`billing_status`, `grace_period_days`, `timezone`) | 5 min | Stripe webhook, Operator `PATCH /operator/tenants/:id` |
| `tenant:{id}:categories:active` | Active `ServiceCategory[]` sorted by `sort_order` | 10 min | Admin `POST/PATCH /admin/categories` |
| `tenant:{id}:vendors:dir` | Base `VendorDirectoryItem[]` (filtered/sorted in memory or SQL) | 2 min | Vendor profile update, member approve/deactivate, Novi sync |
| `tenant:{id}:admin:dashboard` | Aggregated `AdminDashboardResponse` | 60 sec | RFP publish, bid submit, award, member activation |
| `rl:login:{ip}:{email}` | Failed login counter | 15 min | Successful login resets key |

> **Never cache private bid data in shared keys.** If caching per-PM RFPs or bid matrices, always include `orgId` in the key, or rely on indexed Postgres queries (which take < 5ms for typical chapter sizes) and reserve Redis caching for sessions, categories, tenant config, vendor directory, and expensive Admin Dashboard aggregations.

### 5.2 BullMQ Background Queues
1. **`email-queue`**:
   - Handles all 11 SOW §8 triggers (`rfp_published`, `bid_submitted`, `bid_declined`, `bid_received`, `due_7d_reminder`, `due_48h_reminder`, `rfp_cancelled`, `bid_awarded`, `payment_succeeded`, `payment_failed`, `member_activated`).
   - Renders tenant's `email_templates` row (with fallback defaults), attaches `.ics` calendar file for `rfp_published` & reminders, includes CAN-SPAM unsubscribe link, sends via Postmark/Resend/SES, records result in `email_log`.
   - Retries: 5 attempts with exponential backoff (`10s, 30s, 2m, 10m, 30m`).
2. **`rfp-lifecycle-queue` (Repeatable Cron — every 15 minutes)**:
   - **Auto-Close:** Finds `rfps` where `status = 'active' AND due_date < NOW()`, updates `status = 'closed', closed_at = NOW()`.
   - **7-Day & 48-Hour Reminders:** Finds `rfp_notifications` where `responded_at IS NULL` on `active` RFPs within 7 days / 48 hours of `due_date`, atomically stamps `reminder_7d_sent_at` / `reminder_48h_sent_at`, and enqueues reminder emails.
3. **`novi-sync-queue` (Repeatable Cron — nightly at 2:00 AM tenant timezone + Manual trigger)**:
   - Uses a Redis distributed lock (`lock:novi-sync:{tenantId}`) so two syncs never overlap.
   - Fetches members from `https://{novi_domain}/api` with `Authorization: Basic {key}`.
   - Respects HTTP `429` with exponential backoff and saves cursor/checkpoint so sync is restartable.
   - Upserts `organizations` and `users` matched by `novi_member_id` / email.
   - **Conflict rule (SOW §9.1):** Never overwrites member-edited `organizations.description`, `service_geography`, or `vendor_categories`.
   - **Lapsed members:** Sets `status = 'inactive', deactivated_at = NOW()` and revokes Redis sessions — **never deletes** historical RFPs or bids.
4. **`attachment-scan-queue`**:
   - Triggered after upload to scan files asynchronously and update `attachments.scan_status` (`pending` → `clean` | `flagged`).

---

## 6. Complete Fastify REST API Checklist (Aligned 1:1 with Frontend)

All endpoints live under `/api/v1`. Copy `trustedbid-web/src/lib/api/schemas/{common,entities,dto}.ts` directly into `trustedbid-api/src/schemas/` and wire them into `fastify-type-provider-zod`.

### 6.1 Auth & Public
- `POST /api/v1/auth/login` — Validates `{ email, password, role }`, checks role match + Argon2id + active status, creates Redis session, sets `httpOnly` cookie, updates `users.last_login_at`, emits `member_activated` email on first login, returns `SessionResponse`.
- `POST /api/v1/auth/logout` — Deletes Redis session, clears cookie, returns `204`.
- `GET /api/v1/auth/session` — Reads Redis session, returns `SessionResponse` or `401`.
- `POST /api/v1/auth/request-access` — Inserts `access_requests` (`pending`), returns `201 AccessRequest`.
- `POST /api/v1/auth/forgot-password` — Generates 1-hour token in `auth_tokens`, enqueues reset email, returns `204`.
- `POST /api/v1/auth/reset-password` — Validates token, hashes new password with Argon2id, revokes all Redis sessions for user, returns `204`.
- `POST /api/v1/auth/verify-email` — Validates token, sets `email_verified_at = NOW()`, returns `204`.

### 6.2 Property Manager (`requireRole(['PM'])` + `requireActiveTenant()`)
- `GET /api/v1/pm/rfps?status=` — Returns `RfpListItem[]` scoped to PM's `organization_id` with aggregated `bids_count`, `declines_count`, `notified_count`.
- `POST /api/v1/pm/rfps` — Validates `RfpFormInput`, verifies `property_id` belongs to PM's org, sanitizes `description_html`, inserts `draft` RFP, links `attachment_ids`, returns `201 RfpDetail`.
- `GET /api/v1/pm/rfps/:id` — Org-scoped `RfpDetail` (with `property`, `category`, `contact_user`, `attachments`).
- `PATCH /api/v1/pm/rfps/:id` — Allows editing `draft` RFPs only; sanitizes HTML; updates attachments.
- `POST /api/v1/pm/rfps/:id/publish` — Atomic transaction: sets `status = 'active', published_at = NOW()`, inserts `rfp_notifications` for all active vendors matching `category_id`, logs `activity_events`, enqueues `rfp_published` emails via BullMQ, invalidates dashboard cache.
- `POST /api/v1/pm/rfps/:id/close` — Sets `status = 'closed', closed_at = NOW()`.
- `POST /api/v1/pm/rfps/:id/cancel` — Sets `status = 'cancelled'`, enqueues `rfp_cancelled` email to all notified vendors.
- `GET /api/v1/pm/rfps/:id/bids` — Org-scoped `BidComparisonResponse` (`rfp`, `bids[]` with vendor/submitter/attachments, `declines[]`, `stats: { low, high, average, spread }`).
- `POST /api/v1/pm/rfps/:id/award` — Body `{ bid_id, note? }`. Atomic transaction: verifies `bid_id` belongs to `:id`, sets `rfps.awarded_bid_id = bid_id, awarded_at = NOW(), award_note = note, status = 'closed'`, updates winning bid to `awarded` and all other bids on `:id` to `not_selected`, logs `activity_events`, enqueues `bid_awarded` outcome emails to all bidding vendors.
- `GET /api/v1/pm/properties`, `POST /api/v1/pm/properties`, `PATCH /api/v1/pm/properties/:id`, `DELETE /api/v1/pm/properties/:id` (soft delete `deleted_at = NOW()`).
- `GET /api/v1/pm/vendors?q=&category_id=&geography=&sort=name|recent` & `GET /api/v1/pm/vendors/:id` — Active vendor directory (cached in Redis, strictly zero bid data).

### 6.3 Vendor (`requireRole(['VENDOR'])` + `requireActiveTenant()`)
- `GET /api/v1/vendor/opportunities` — Returns `active` `RfpListItem[]` whose `category_id` is in the vendor's `vendor_categories` (never leaks other vendors' bids).
- `GET /api/v1/vendor/opportunities/:id` — Verifies RFP is `active` (or vendor previously bid/declined) and matches vendor category; returns `RfpDetail` with `my_bid` and `my_decline`.
- `POST /api/v1/vendor/opportunities/:id/bid` — Atomic transaction: verifies RFP is `active` and `due_date > NOW()`, verifies no prior bid or decline for `(rfp_id, vendor_org_id)`, sanitizes `scope_html`, inserts `bids`, stamps `rfp_notifications.responded_at = NOW()`, links `attachment_ids`, logs `activity_events`, enqueues `bid_submitted` (to PM) + `bid_received` (to Vendor).
- `POST /api/v1/vendor/opportunities/:id/decline` — Validates `DeclineBidInput` (enforces `explanation` if `reason === 'other'`), verifies no prior bid/decline, inserts `bid_declines`, stamps `responded_at`, enqueues `bid_declined` (to PM).
- `GET /api/v1/vendor/bids` — Returns vendor's own bids joined with `rfp_title`, `property_name`, `due_date`.
- `GET /api/v1/vendor/my-categories` — Returns `string[]` of `category_id`s assigned to the vendor's organization.

### 6.4 Shared Member Endpoints (Any Authenticated User)
- `GET /api/v1/categories` — Cached active `ServiceCategory[]`.
- `GET /api/v1/training?q=` — Active `TrainingResource[]` filtered by role (`PM`/`BOTH` or `VENDOR`/`BOTH`).
- `PATCH /api/v1/profile` — Updates user contact fields & `notification_prefs`. If email changed, triggers re-verification token. If `VENDOR`, also updates `organizations.description`, `service_geography`, and replaces `vendor_categories` in a transaction + invalidates vendor directory cache.
- `POST /api/v1/profile/password` — Verifies `current_password` via Argon2id, updates `password_hash`, revokes other sessions, returns `204`.
- `POST /api/v1/attachments` — Multipart upload (`file`, `owner_type`, `owner_id`), validates size/MIME/count, uploads to Supabase Storage, inserts `attachments` row, enqueues scan job, returns `201 Attachment`.
- `GET /api/v1/attachments/:id/download` — Verifies ownership/access, redirects or returns 60s signed URL.
- `DELETE /api/v1/attachments/:id` — Verifies uploader/owner, deletes from Storage + DB, returns `204`.

### 6.5 BOMA Team Admin (`requireRole(['BOMA_TEAM'])`)
- `GET /api/v1/admin/dashboard` — Cached 60s in Redis: 90-day active PMs/Vendors, MTD/YTD RFPs/Bids/Awards, 90-day response rate (`bids / notifications`), total `$` transacted, top companies, top services, last 20 `activity_events`, 12-month engagement chart.
- `GET /api/v1/admin/access-requests?status=` — Pending/approved/declined/all queue.
- `POST /api/v1/admin/access-requests/:id/approve` — Transaction: marks request `approved`, creates/links `organization` + `user`, generates invite/password-setup token, enqueues welcome email.
- `POST /api/v1/admin/access-requests/:id/decline` — Marks request `declined`.
- `GET /api/v1/admin/members`, `POST /api/v1/admin/members`, `PATCH /api/v1/admin/members/:id`, `POST /api/v1/admin/members/:id/deactivate` (toggles active/inactive, revokes Redis sessions on deactivate, never deletes data).
- `POST /api/v1/admin/members/import-csv` — Parses CSV server-side (`csv-parse`), deduplicates by email, returns `{ created, updated, skipped, errors: [{ row, message }] }`.
- `GET /api/v1/admin/categories`, `POST /api/v1/admin/categories`, `PATCH /api/v1/admin/categories/:id` (never hard-delete; invalidates Redis category cache).
- `GET /api/v1/admin/training`, `POST /api/v1/admin/training`, `PATCH /api/v1/admin/training/:id`, `POST /api/v1/admin/training/reorder`.
- `GET /api/v1/admin/billing` — Reads local `subscriptions` + fetches payment method & invoices (with `invoice_pdf` links) from Stripe API.
- `POST /api/v1/admin/billing/setup-intent` — Creates Stripe `SetupIntent` for Elements card update.
- `POST /api/v1/admin/billing/cancel` — Calls `stripe.subscriptions.update(id, { cancel_at_period_end: true })`, records `cancel_requested_at`.
- `GET /api/v1/admin/sync` & `POST /api/v1/admin/sync/run` — Returns `sync_runs` + latest `sync_errors`, or enqueues immediate BullMQ Novi sync job (`202`).
- `GET /api/v1/admin/email-templates` & `PATCH /api/v1/admin/email-templates/:id`.

### 6.6 Operator (`requireRole(['OPERATOR'])`) & Webhooks
- `GET /api/v1/operator/tenants`, `POST /api/v1/operator/tenants`, `PATCH /api/v1/operator/tenants/:id` (invalidates `tenant:{id}:config` in Redis).
- `POST /api/v1/webhooks/stripe` — Verified with `stripe.webhooks.constructEvent(rawBody, sig, secret)`:
  - `invoice.payment_succeeded` → set `billing_status = 'active'`, clear `grace_until`, enqueue receipt email.
  - `invoice.payment_failed` → set `billing_status = 'past_due'`, set `grace_until = NOW() + grace_period_days`, enqueue failure alert.
  - `customer.subscription.deleted` / grace period expired → set `billing_status = 'suspended'`, invalidate tenant cache.

---

## 7. Step-by-Step Build Milestones

| Milestone | Scope | Verification Gate |
|---|---|---|
| **B0: Core Scaffold** | Initialize `trustedbid-api` (Fastify v5, TS strict, `fastify-type-provider-zod`, Pino, Helmet, CORS, Cookie, Rate Limit), Supabase Postgres pool, `ioredis`, `/health/live`, `/health/ready` | Server boots cleanly; `/health/ready` verifies Postgres + Redis connectivity |
| **B1: Database & Seed** | Drizzle schemas for all 17 ERD tables + `auth_tokens`, SQL migrations, composite indexes, RLS policies, BOMA/Suburban Chicago seed script | `drizzle-kit migrate` + `seed.ts` run cleanly against Supabase |
| **B2: Auth & Isolation Guards** | Argon2id hashing, Redis opaque sessions, role-pinned `/auth/login`, `/logout`, `/session`, `/request-access`, `/forgot-password`, `/reset-password`, `/verify-email`, `requireRole()`, `requireActiveTenant()` | Automated tests prove wrong-role login fails, logout revokes Redis session, suspended tenant blocks PM/Vendor |
| **B3: POC Core Loop** | Properties CRUD, Categories, RFPs CRUD + Publish/Close/Cancel, Supabase Storage Attachments, Vendor Opportunities, Bid Submit + Decline, CSV Roster Import | Full POC loop passes end-to-end via `fastify.inject()` |
| **B4: Member MVP** | Bid Comparison stats + atomic Award, Find Vendors directory (Redis cached), Profile + Vendor Categories update, Training Hub | **Security Test Suite (`isolation.spec.ts`) passes:** PM A cannot view PM B's RFPs/bids; Vendor A cannot view Vendor B's bids or non-matching RFPs; Find Vendors leaks zero bid data |
| **B5: BOMA Team Admin & Operator** | Admin Dashboard SQL aggregations + 60s Redis cache, Member Access Approve/Decline, Training Admin + Reorder, Email Templates CRUD, Operator Tenant Config | All Admin & Operator routes pass contract tests against frontend Zod schemas |
| **B6: Workers & External Integrations** | BullMQ workers: Postmark/Resend Email + `.ics`, 15-min Auto-Close & 7d/48h Reminder cron, Stripe Billing + Elements + Webhooks, Novi AMS Sync worker with 429 backoff | Stripe CLI webhook tests pass; Novi sync handles 429 + conflict preservation + lapsed deactivation |
| **B7: Frontend Cutover & Hardening** | Connect `trustedbid-web` to live Fastify API, run Playwright smoke tests, load-test hot endpoints, audit logs & error tracking (Sentry) | Zero 4xx/5xx regressions; sub-100ms p95 on cached reads |

---

## 8. Frontend → Backend Cutover Checklist

When your Fastify backend is ready to connect to `trustedbid-web`:

1. **Environment Variables (`trustedbid-web/.env.local` & Vercel):**
   ```env
   NEXT_PUBLIC_API_MOCKING=off
   NEXT_PUBLIC_API_URL=https://api.your-trustedbid-domain.com
   ```
2. **Small Frontend Fix Needed for Attachments:**
   In `trustedbid-web/src/components/shared/FileUpload.tsx`, update the raw `fetch("/api/v1/attachments", ...)` and `fetch("/api/v1/attachments/${id}", ...)` calls to use `apiClient.post("/api/v1/attachments", form)` and `apiClient.delete(...)` so they automatically prepend `NEXT_PUBLIC_API_URL`.
3. **CORS & Cookies (Production):**
   - Configure Fastify `@fastify/cors` with `origin: [process.env.FRONTEND_URL]` (exact origin, never `*`) and `credentials: true`.
   - Prefer deploying the API on a subdomain of the frontend (e.g., `app.trustedbid.com` + `api.trustedbid.com`) so `httpOnly` session cookies work cleanly with `SameSite=Lax` and `Domain=.trustedbid.com` without third-party cookie blocking in Safari.
4. **Stripe Elements Integration:**
   - Wire `@stripe/react-stripe-js` into `trustedbid-web/src/app/(app)/admin/billing/page.tsx` using the `client_secret` returned by `POST /api/v1/admin/billing/setup-intent`.
