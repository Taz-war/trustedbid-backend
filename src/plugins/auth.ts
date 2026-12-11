import type { FastifyReply, FastifyRequest } from "fastify";
import { eq } from "drizzle-orm";
import { db } from "../db/index.js";
import { tenants } from "../db/schema/index.js";
import { Errors } from "../lib/errors.js";
import { getCached, setCached } from "../lib/redis.js";
import {
  getSession,
  SESSION_COOKIE_NAME,
  type SessionData,
  type UserRole,
} from "../lib/session.js";

declare module "fastify" {
  interface FastifyRequest {
    session: SessionData | null;
  }
}

export async function loadSession(request: FastifyRequest) {
  const token = request.cookies[SESSION_COOKIE_NAME];
  if (!token) {
    request.session = null;
    return;
  }
  request.session = await getSession(token);
}

export async function requireAuth(
  request: FastifyRequest,
  _reply: FastifyReply
) {
  if (!request.session) {
    throw Errors.unauthorized();
  }
}

export function requireRole(allowedRoles: UserRole[]) {
  return async (request: FastifyRequest, _reply: FastifyReply) => {
    if (!request.session) {
      throw Errors.unauthorized();
    }
    if (!allowedRoles.includes(request.session.role)) {
      throw Errors.forbidden();
    }
  };
}

interface TenantConfigCache {
  id: string;
  billingStatus: string;
  gracePeriodDays: number;
  timezone: string;
}

export async function requireActiveTenant(
  request: FastifyRequest,
  _reply: FastifyReply
) {
  if (!request.session) {
    throw Errors.unauthorized();
  }
  // BOMA_TEAM and OPERATOR are not locked out by suspended tenant billing
  if (
    request.session.role === "BOMA_TEAM" ||
    request.session.role === "OPERATOR"
  ) {
    return;
  }

  const cacheKey = `tenant:${request.session.tenantId}:config`;
  let config = await getCached<TenantConfigCache>(cacheKey);

  if (!config) {
    const [row] = await db
      .select({
        id: tenants.id,
        billingStatus: tenants.billingStatus,
        gracePeriodDays: tenants.gracePeriodDays,
        timezone: tenants.timezone,
      })
      .from(tenants)
      .where(eq(tenants.id, request.session.tenantId))
      .limit(1);

    if (!row) {
      throw Errors.unauthorized("Tenant not found");
    }
    config = row;
    await setCached(cacheKey, config, 300);
  }

  if (config.billingStatus === "suspended") {
    throw Errors.tenantSuspended();
  }
}
