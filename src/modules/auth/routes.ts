import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { and, eq, isNull, gt, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db/index.js";
import {
  users,
  organizations,
  tenants,
  accessRequests,
  authTokens,
} from "../../db/schema/index.js";
import { env } from "../../env.js";
import { Errors } from "../../lib/errors.js";
import { verifyPassword, hashPassword } from "../../lib/password.js";
import { generateOpaqueToken, hashToken } from "../../lib/crypto.js";
import {
  createSession,
  deleteSession,
  revokeAllUserSessions,
  SESSION_COOKIE_NAME,
} from "../../lib/session.js";
import { redis } from "../../lib/redis.js";
import { emailQueue } from "../../lib/queues.js";

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
  role: z.enum(["PM", "VENDOR", "BOMA_TEAM", "OPERATOR"]),
});

const requestAccessSchema = z.object({
  company_name: z.string().min(2).max(200),
  contact_name: z.string().min(2).max(200),
  email: z.string().email(),
  requested_role: z.enum(["PM", "VENDOR"]),
  service_area: z.string().max(300).optional(),
  tenant_slug: z.string().optional().default("boma-suburban-chicago"),
});

const forgotPasswordSchema = z.object({
  email: z.string().email(),
});

const resetPasswordSchema = z.object({
  token: z.string().min(1),
  password: z.string().min(8).max(128),
});

const verifyEmailSchema = z.object({
  token: z.string().min(1),
});

export async function authRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();

  r.post(
    "/login",
    {
      schema: { body: loginSchema },
      config: {
        rateLimit: { max: 20, timeWindow: "1 minute" },
      },
    },
    async (request, reply) => {
      const { email, password, role } = request.body;
      const normalizedEmail = email.trim().toLowerCase();
      const rlKey = `rl:login:${request.ip}:${normalizedEmail}`;

      const attempts = Number((await redis.get(rlKey)) ?? 0);
      if (attempts >= 5) {
        throw Errors.rateLimited(
          "Too many failed login attempts. Please try again in 15 minutes."
        );
      }

      const [user] = await db
        .select()
        .from(users)
        .where(sql`lower(${users.email}) = ${normalizedEmail}`)
        .limit(1);

      if (
        !user ||
        !user.passwordHash ||
        user.status !== "active" ||
        user.role !== role ||
        !user.emailVerifiedAt
      ) {
        await redis.multi().incr(rlKey).expire(rlKey, 900).exec();
        throw Errors.invalidCredentials();
      }

      const valid = await verifyPassword(user.passwordHash, password);
      if (!valid) {
        await redis.multi().incr(rlKey).expire(rlKey, 900).exec();
        throw Errors.invalidCredentials();
      }

      await redis.del(rlKey);

      const isFirstLogin = user.lastLoginAt === null;
      await db
        .update(users)
        .set({ lastLoginAt: new Date(), updatedAt: new Date() })
        .where(eq(users.id, user.id));

      if (isFirstLogin) {
        await emailQueue
          .add("member_activated", {
            tenantId: user.tenantId,
            eventKey: "member_activated",
            recipientEmail: user.email,
            variables: {
              recipient_name: `${user.firstName} ${user.lastName}`,
            },
          })
          .catch(() => {});
      }

      const token = await createSession({
        userId: user.id,
        tenantId: user.tenantId,
        orgId: user.organizationId,
        role: user.role,
      });

      reply.setCookie(SESSION_COOKIE_NAME, token, {
        httpOnly: true,
        secure: env.NODE_ENV === "production",
        sameSite: env.NODE_ENV === "production" ? "none" : "lax",
        path: "/",
        maxAge: env.SESSION_TTL_SECONDS,
      });

      const [org] = await db
        .select({ name: organizations.name, type: organizations.type })
        .from(organizations)
        .where(eq(organizations.id, user.organizationId))
        .limit(1);

      return {
        user: {
          id: user.id,
          email: user.email,
          first_name: user.firstName,
          last_name: user.lastName,
          role: user.role,
          organization_id: user.organizationId,
          organization_name: org?.name ?? "",
          tenant_id: user.tenantId,
        },
      };
    }
  );

  r.post("/logout", async (request, reply) => {
    const token = request.cookies[SESSION_COOKIE_NAME];
    if (token) {
      await deleteSession(token);
    }
    reply.clearCookie(SESSION_COOKIE_NAME, { path: "/" });
    return reply.status(204).send();
  });

  r.get("/session", async (request) => {
    if (!request.session) {
      throw Errors.unauthorized();
    }
    const [user] = await db
      .select({
        id: users.id,
        email: users.email,
        first_name: users.firstName,
        last_name: users.lastName,
        role: users.role,
        organization_id: users.organizationId,
        tenant_id: users.tenantId,
      })
      .from(users)
      .where(eq(users.id, request.session.userId))
      .limit(1);

    if (!user) {
      throw Errors.unauthorized();
    }

    const [org] = await db
      .select({ name: organizations.name })
      .from(organizations)
      .where(eq(organizations.id, user.organization_id))
      .limit(1);

    return {
      user: {
        ...user,
        organization_name: org?.name ?? "",
      },
    };
  });

  r.post(
    "/request-access",
    { schema: { body: requestAccessSchema } },
    async (request, reply) => {
      const { company_name, contact_name, email, requested_role, service_area, tenant_slug } =
        request.body;

      const [tenant] = await db
        .select({ id: tenants.id })
        .from(tenants)
        .where(eq(tenants.slug, tenant_slug))
        .limit(1);

      if (!tenant) {
        throw Errors.notFound("Chapter");
      }

      const [created] = await db
        .insert(accessRequests)
        .values({
          tenantId: tenant.id,
          companyName: company_name,
          contactName: contact_name,
          email: email.trim().toLowerCase(),
          requestedRole: requested_role,
          serviceArea: service_area ?? null,
        })
        .returning();

      return reply.status(201).send(created);
    }
  );

  r.post(
    "/forgot-password",
    { schema: { body: forgotPasswordSchema } },
    async (request, reply) => {
      const normalizedEmail = request.body.email.trim().toLowerCase();
      const [user] = await db
        .select()
        .from(users)
        .where(sql`lower(${users.email}) = ${normalizedEmail}`)
        .limit(1);

      if (user && user.status === "active") {
        const rawToken = generateOpaqueToken();
        const tokenHash = hashToken(rawToken);
        const expiresAt = new Date(Date.now() + 60 * 60 * 1000);

        await db.insert(authTokens).values({
          tenantId: user.tenantId,
          userId: user.id,
          type: "password_reset",
          tokenHash,
          expiresAt,
        });

        await emailQueue
          .add("password_reset", {
            tenantId: user.tenantId,
            eventKey: "password_reset",
            recipientEmail: user.email,
            variables: {
              recipient_name: `${user.firstName} ${user.lastName}`,
              reset_url: `${env.FRONTEND_URL}/reset-password?token=${rawToken}`,
            },
          })
          .catch(() => {});
      }

      // Always 204 to prevent account enumeration
      return reply.status(204).send();
    }
  );

  r.post(
    "/reset-password",
    { schema: { body: resetPasswordSchema } },
    async (request, reply) => {
      const tokenHash = hashToken(request.body.token);
      const now = new Date();

      const [record] = await db
        .select()
        .from(authTokens)
        .where(
          and(
            eq(authTokens.tokenHash, tokenHash),
            eq(authTokens.type, "password_reset"),
            isNull(authTokens.usedAt),
            gt(authTokens.expiresAt, now)
          )
        )
        .limit(1);

      if (!record) {
        throw Errors.badRequest("Invalid or expired reset token");
      }

      const newHash = await hashPassword(request.body.password);

      await db.transaction(async (tx) => {
        await tx
          .update(users)
          .set({ passwordHash: newHash, updatedAt: now })
          .where(eq(users.id, record.userId));
        await tx
          .update(authTokens)
          .set({ usedAt: now })
          .where(eq(authTokens.id, record.id));
      });

      await revokeAllUserSessions(record.userId);
      return reply.status(204).send();
    }
  );

  r.post(
    "/verify-email",
    { schema: { body: verifyEmailSchema } },
    async (request, reply) => {
      const tokenHash = hashToken(request.body.token);
      const now = new Date();

      const [record] = await db
        .select()
        .from(authTokens)
        .where(
          and(
            eq(authTokens.tokenHash, tokenHash),
            eq(authTokens.type, "email_verify"),
            isNull(authTokens.usedAt),
            gt(authTokens.expiresAt, now)
          )
        )
        .limit(1);

      if (!record) {
        throw Errors.badRequest("Invalid or expired verification token");
      }

      await db.transaction(async (tx) => {
        await tx
          .update(users)
          .set({ emailVerifiedAt: now, updatedAt: now })
          .where(eq(users.id, record.userId));
        await tx
          .update(authTokens)
          .set({ usedAt: now })
          .where(eq(authTokens.id, record.id));
      });

      return reply.status(204).send();
    }
  );
}
