import { env } from "../env.js";
import { generateOpaqueToken, hashToken } from "./crypto.js";
import { redis } from "./redis.js";

export type UserRole = "PM" | "VENDOR" | "BOMA_TEAM" | "OPERATOR";

export interface SessionData {
  userId: string;
  tenantId: string;
  orgId: string;
  role: UserRole;
}

export const SESSION_COOKIE_NAME = "tb_session";

function sessionKey(tokenHash: string): string {
  return `sess:${tokenHash}`;
}

function userSessionsKey(userId: string): string {
  return `user_sessions:${userId}`;
}

export async function createSession(data: SessionData): Promise<string> {
  const token = generateOpaqueToken();
  const tokenHash = hashToken(token);
  const ttl = env.SESSION_TTL_SECONDS;

  const pipeline = redis.pipeline();
  pipeline.set(sessionKey(tokenHash), JSON.stringify(data), "EX", ttl);
  pipeline.sadd(userSessionsKey(data.userId), tokenHash);
  pipeline.expire(userSessionsKey(data.userId), ttl);
  await pipeline.exec();

  return token;
}

export async function getSession(token: string): Promise<SessionData | null> {
  const tokenHash = hashToken(token);
  const key = sessionKey(tokenHash);
  const raw = await redis.get(key);
  if (!raw) return null;

  try {
    const data = JSON.parse(raw) as SessionData;
    // Sliding window refresh
    await redis.expire(key, env.SESSION_TTL_SECONDS);
    return data;
  } catch {
    return null;
  }
}

export async function deleteSession(token: string): Promise<void> {
  const tokenHash = hashToken(token);
  const raw = await redis.get(sessionKey(tokenHash));
  const pipeline = redis.pipeline();
  pipeline.del(sessionKey(tokenHash));
  if (raw) {
    try {
      const data = JSON.parse(raw) as SessionData;
      pipeline.srem(userSessionsKey(data.userId), tokenHash);
    } catch {
      // ignore
    }
  }
  await pipeline.exec();
}

export async function revokeAllUserSessions(userId: string): Promise<void> {
  const uKey = userSessionsKey(userId);
  const hashes = await redis.smembers(uKey);
  if (hashes.length > 0) {
    const pipeline = redis.pipeline();
    for (const h of hashes) {
      pipeline.del(sessionKey(h));
    }
    pipeline.del(uKey);
    await pipeline.exec();
  }
}
