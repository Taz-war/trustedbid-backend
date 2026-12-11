import { decryptSecret } from "./crypto.js";

export interface NoviMember {
  id: string;
  name: string;
  memberType?: string;
  status?: string;
  email?: string;
  firstName?: string;
  lastName?: string;
  phone?: string;
  joinedAt?: string;
  renewalAt?: string;
}

export async function fetchNoviMembers(
  noviDomain: string,
  encryptedApiKey: string,
  offset = 0,
  limit = 100
): Promise<{ results: NoviMember[]; hasMore: boolean }> {
  const apiKey = decryptSecret(encryptedApiKey);
  const url = `https://${noviDomain}/api/members?offset=${offset}&limit=${limit}`;

  let attempt = 0;
  const maxAttempts = 5;

  while (attempt < maxAttempts) {
    const res = await fetch(url, {
      headers: {
        Authorization: `Basic ${apiKey}`,
        Accept: "application/json",
      },
    });

    if (res.status === 429) {
      attempt++;
      const retryAfter = Number(res.headers.get("retry-after") ?? 2 ** attempt);
      await new Promise((r) => setTimeout(r, retryAfter * 1000));
      continue;
    }

    if (!res.ok) {
      throw new Error(`Novi API error ${res.status}: ${await res.text()}`);
    }

    const data = (await res.json()) as {
      Results?: NoviMember[];
      TotalCount?: number;
    };
    const results = data.Results ?? [];
    const hasMore = offset + results.length < (data.TotalCount ?? 0);
    return { results, hasMore };
  }

  throw new Error("Novi API rate limit exceeded after max retries");
}
