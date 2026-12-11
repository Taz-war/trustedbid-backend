import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { env } from "../env.js";

let _supabase: SupabaseClient | null = null;

function getSupabase(): SupabaseClient {
  if (!_supabase) {
    if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) {
      throw new Error("Supabase Storage credentials are not configured");
    }
    _supabase = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
      auth: { persistSession: false },
    });
  }
  return _supabase;
}

export async function uploadAttachment(
  storageKey: string,
  buffer: Buffer,
  mimeType: string
): Promise<void> {
  const supabase = getSupabase();
  const { error } = await supabase.storage
    .from(env.SUPABASE_STORAGE_BUCKET)
    .upload(storageKey, buffer, {
      contentType: mimeType,
      upsert: false,
    });
  if (error) {
    throw new Error(`Storage upload failed: ${error.message}`);
  }
}

export async function getSignedDownloadUrl(
  storageKey: string,
  expiresInSeconds = 60
): Promise<string> {
  const supabase = getSupabase();
  const { data, error } = await supabase.storage
    .from(env.SUPABASE_STORAGE_BUCKET)
    .createSignedUrl(storageKey, expiresInSeconds);
  if (error || !data?.signedUrl) {
    throw new Error(`Signed URL generation failed: ${error?.message ?? "unknown"}`);
  }
  return data.signedUrl;
}

export async function deleteStoredAttachment(storageKey: string): Promise<void> {
  const supabase = getSupabase();
  const { error } = await supabase.storage
    .from(env.SUPABASE_STORAGE_BUCKET)
    .remove([storageKey]);
  if (error) {
    throw new Error(`Storage delete failed: ${error.message}`);
  }
}
