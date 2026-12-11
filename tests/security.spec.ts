import { describe, it, expect } from "vitest";
import { hashPassword, verifyPassword } from "../src/lib/password.js";
import {
  encryptSecret,
  decryptSecret,
  hashToken,
  generateOpaqueToken,
} from "../src/lib/crypto.js";
import { sanitizeRichHtml } from "../src/lib/sanitize.js";
import { buildApp } from "../src/app.js";

describe("Security & Crypto Primitives", () => {
  it("hashes and verifies passwords with Argon2id", async () => {
    const hash = await hashPassword("SuperSecret123!");
    expect(hash).toContain("$argon2id$");
    expect(await verifyPassword(hash, "SuperSecret123!")).toBe(true);
    expect(await verifyPassword(hash, "WrongPassword")).toBe(false);
  });

  it("encrypts and decrypts Novi API keys with AES-256-GCM", () => {
    const secret = "novi-basic-auth-secret-key";
    const encrypted = encryptSecret(secret);
    expect(encrypted).not.toContain(secret);
    expect(decryptSecret(encrypted)).toBe(secret);
  });

  it("generates opaque tokens and deterministic SHA-256 hashes", () => {
    const t1 = generateOpaqueToken();
    const t2 = generateOpaqueToken();
    expect(t1).not.toBe(t2);
    expect(hashToken(t1)).toHaveLength(64);
  });

  it("sanitizes XSS payloads from rich HTML", () => {
    const dirty =
      '<p>Scope</p><script>alert(1)</script><a href="https://example.com" onclick="evil()">Link</a>';
    const clean = sanitizeRichHtml(dirty);
    expect(clean).not.toContain("<script>");
    expect(clean).not.toContain("onclick");
    expect(clean).toContain("<p>Scope</p>");
    expect(clean).toContain('rel="noopener noreferrer"');
  });
});

describe("Fastify App & Route Guards", () => {
  it("returns 200 on /health/live", async () => {
    const app = await buildApp();
    const res = await app.inject({ method: "GET", url: "/health/live" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "ok" });
    await app.close();
  });

  it("blocks unauthenticated access to PM, Vendor, Admin, and Operator routes", async () => {
    const app = await buildApp();
    const endpoints = [
      "/api/v1/pm/rfps",
      "/api/v1/vendor/opportunities",
      "/api/v1/admin/dashboard",
      "/api/v1/operator/tenants",
    ];
    for (const url of endpoints) {
      const res = await app.inject({ method: "GET", url });
      expect(res.statusCode).toBe(401);
      expect(res.json().code).toBe("UNAUTHORIZED");
    }
    await app.close();
  });
});
