import "dotenv/config";
import argon2 from "argon2";
import { db, sqlClient } from "./index.js";
import {
  tenants,
  organizations,
  users,
  serviceCategories,
  vendorCategories,
  properties,
  emailTemplates,
  trainingResources,
} from "./schema/index.js";

async function seed() {
  console.log("Seeding TrustedBid database...");

  const [tenant] = await db
    .insert(tenants)
    .values({
      name: "BOMA Suburban Chicago",
      slug: "boma-suburban-chicago",
      billingStatus: "active",
      monthlyAmountCents: 49900,
      gracePeriodDays: 7,
      timezone: "America/Chicago",
    })
    .onConflictDoNothing()
    .returning();

  if (!tenant) {
    console.log("Tenant already seeded, skipping.");
    await sqlClient.end();
    return;
  }

  const passwordHash = await argon2.hash("Password123!", {
    type: argon2.argon2id,
  });

  // Organizations
  const [bomaOrg, pmOrgA, pmOrgB, vendorOrgA, vendorOrgB] = await db
    .insert(organizations)
    .values([
      {
        tenantId: tenant.id,
        name: "BOMA Suburban Chicago",
        type: "boma",
        status: "active",
      },
      {
        tenantId: tenant.id,
        name: "Midwest Commercial Properties",
        type: "pm",
        status: "active",
      },
      {
        tenantId: tenant.id,
        name: "Oakbrook Realty Group",
        type: "pm",
        status: "active",
      },
      {
        tenantId: tenant.id,
        name: "Apex HVAC & Mechanical",
        type: "vendor",
        description: "Commercial HVAC installation, maintenance, and retrofits.",
        serviceGeography: "Suburban Chicago, DuPage, Cook County",
        status: "active",
      },
      {
        tenantId: tenant.id,
        name: "Lakefront Roofing & Envelope",
        type: "vendor",
        description: "Commercial flat roofing, waterproofing, and facade repair.",
        serviceGeography: "Greater Chicago Metro",
        status: "active",
      },
    ])
    .returning();

  // Users
  const now = new Date();
  await db.insert(users).values([
    {
      tenantId: tenant.id,
      organizationId: bomaOrg!.id,
      email: "operator@trustedbid.com",
      passwordHash,
      firstName: "System",
      lastName: "Operator",
      role: "OPERATOR",
      status: "active",
      emailVerifiedAt: now,
    },
    {
      tenantId: tenant.id,
      organizationId: bomaOrg!.id,
      email: "admin@bomasuburbanchicago.com",
      passwordHash,
      firstName: "Sarah",
      lastName: "Jenkins",
      jobTitle: "Executive Director",
      role: "BOMA_TEAM",
      status: "active",
      emailVerifiedAt: now,
    },
    {
      tenantId: tenant.id,
      organizationId: pmOrgA!.id,
      email: "pm.a@midwestprop.com",
      passwordHash,
      firstName: "Alex",
      lastName: "Rivera",
      jobTitle: "Senior Property Manager",
      role: "PM",
      status: "active",
      emailVerifiedAt: now,
    },
    {
      tenantId: tenant.id,
      organizationId: pmOrgB!.id,
      email: "pm.b@oakbrookrealty.com",
      passwordHash,
      firstName: "Jordan",
      lastName: "Lee",
      jobTitle: "Property Manager",
      role: "PM",
      status: "active",
      emailVerifiedAt: now,
    },
    {
      tenantId: tenant.id,
      organizationId: vendorOrgA!.id,
      email: "vendor.a@apexhvac.com",
      passwordHash,
      firstName: "Marcus",
      lastName: "Vance",
      jobTitle: "VP of Commercial Sales",
      role: "VENDOR",
      status: "active",
      emailVerifiedAt: now,
    },
    {
      tenantId: tenant.id,
      organizationId: vendorOrgB!.id,
      email: "vendor.b@lakefrontroofing.com",
      passwordHash,
      firstName: "Elena",
      lastName: "Rostova",
      jobTitle: "Estimator",
      role: "VENDOR",
      status: "active",
      emailVerifiedAt: now,
    },
  ]);

  // Service Categories
  const categories = await db
    .insert(serviceCategories)
    .values([
      { tenantId: tenant.id, name: "HVAC & Mechanical", sortOrder: 1 },
      { tenantId: tenant.id, name: "Roofing & Waterproofing", sortOrder: 2 },
      { tenantId: tenant.id, name: "Janitorial & Cleaning", sortOrder: 3 },
      { tenantId: tenant.id, name: "Landscaping & Snow Removal", sortOrder: 4 },
      { tenantId: tenant.id, name: "Elevator & Escalator", sortOrder: 5 },
      { tenantId: tenant.id, name: "Security & Access Control", sortOrder: 6 },
    ])
    .returning();

  // Assign categories to vendors
  await db.insert(vendorCategories).values([
    {
      tenantId: tenant.id,
      organizationId: vendorOrgA!.id,
      categoryId: categories[0]!.id,
    },
    {
      tenantId: tenant.id,
      organizationId: vendorOrgB!.id,
      categoryId: categories[1]!.id,
    },
  ]);

  // Properties
  await db.insert(properties).values([
    {
      tenantId: tenant.id,
      organizationId: pmOrgA!.id,
      name: "Oakbrook Executive Plaza",
      address: "1900 Spring Rd, Oak Brook, IL 60523",
      type: "Office",
      rentableSf: "245000.00",
      buildingCount: 2,
    },
    {
      tenantId: tenant.id,
      organizationId: pmOrgB!.id,
      name: "Schaumburg Corporate Center",
      address: "1501 E Woodfield Rd, Schaumburg, IL 60173",
      type: "Office",
      rentableSf: "310000.00",
      buildingCount: 1,
    },
  ]);

  // Default Email Templates
  const defaultEvents = [
    ["rfp_published", "New RFP Published: {{rfp_title}}"],
    ["bid_submitted", "New Bid Received for {{rfp_title}}"],
    ["bid_declined", "Vendor Declined RFP: {{rfp_title}}"],
    ["bid_received", "Bid Confirmation: {{rfp_title}}"],
    ["due_7d_reminder", "Reminder: 7 Days Left to Bid on {{rfp_title}}"],
    ["due_48h_reminder", "Urgent: 48 Hours Left to Bid on {{rfp_title}}"],
    ["rfp_cancelled", "RFP Cancelled: {{rfp_title}}"],
    ["bid_awarded", "RFP Award Decision: {{rfp_title}}"],
    ["payment_succeeded", "TrustedBid Subscription Payment Succeeded"],
    ["payment_failed", "Action Required: TrustedBid Payment Failed"],
    ["member_activated", "Welcome to TrustedBid"],
  ] as const;

  await db.insert(emailTemplates).values(
    defaultEvents.map(([eventKey, subject]) => ({
      tenantId: tenant.id,
      eventKey,
      subject,
      bodyHtml: `<p>Hello {{recipient_name}},</p><p>This is a notification regarding <strong>${eventKey}</strong>.</p>`,
    }))
  );

  // Training Resources
  await db.insert(trainingResources).values([
    {
      tenantId: tenant.id,
      title: "Creating & Publishing Your First RFP",
      description: "Step-by-step guide for Property Managers.",
      type: "article",
      urlOrStorageKey: "https://docs.trustedbid.com/pm-quickstart",
      audience: "PM",
      sortOrder: 1,
    },
    {
      tenantId: tenant.id,
      title: "Submitting Competitive Sealed Bids",
      description: "Best practices for Vendors on TrustedBid.",
      type: "article",
      urlOrStorageKey: "https://docs.trustedbid.com/vendor-quickstart",
      audience: "VENDOR",
      sortOrder: 2,
    },
  ]);

  console.log("Seed completed successfully.");
  await sqlClient.end();
}

seed().catch((err) => {
  console.error("Seed failed:", err);
  process.exit(1);
});
