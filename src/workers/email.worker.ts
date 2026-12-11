import { Worker } from "bullmq";
import { and, eq } from "drizzle-orm";
import { ServerClient } from "postmark";
import { db } from "../db/index.js";
import { emailLog, emailTemplates } from "../db/schema/index.js";
import { env } from "../env.js";

interface EmailJobData {
  tenantId: string;
  eventKey: string;
  recipientEmail: string;
  variables?: Record<string, string>;
}

const postmarkClient = env.POSTMARK_SERVER_TOKEN
  ? new ServerClient(env.POSTMARK_SERVER_TOKEN)
  : null;

function renderTemplate(str: string, vars: Record<string, string>): string {
  return str.replace(/\{\{(\w+)\}\}/g, (_, key: string) => vars[key] ?? "");
}

export function startEmailWorker() {
  return new Worker<EmailJobData>(
    "email-queue",
    async (job) => {
      const { tenantId, eventKey, recipientEmail, variables = {} } = job.data;

      const [tpl] = await db
        .select()
        .from(emailTemplates)
        .where(
          and(
            eq(emailTemplates.tenantId, tenantId),
            eq(emailTemplates.eventKey, eventKey)
          )
        )
        .limit(1);

      const subject = renderTemplate(
        tpl?.subject ?? `TrustedBid Notification: ${eventKey}`,
        variables
      );
      const htmlBody = renderTemplate(
        tpl?.bodyHtml ?? `<p>Notification: ${eventKey}</p>`,
        variables
      );

      let providerMessageId: string | null = null;
      let status = "sent";
      let errorMessage: string | null = null;

      try {
        if (postmarkClient) {
          const res = await postmarkClient.sendEmail({
            From: env.EMAIL_FROM,
            To: recipientEmail,
            Subject: subject,
            HtmlBody: htmlBody,
          });
          providerMessageId = res.MessageID;
        } else {
          status = "skipped_no_provider";
        }
      } catch (err) {
        status = "failed";
        errorMessage = err instanceof Error ? err.message : "Unknown error";
        throw err;
      } finally {
        await db.insert(emailLog).values({
          tenantId,
          eventKey,
          recipientEmail,
          subject,
          providerMessageId,
          status,
          errorMessage,
        });
      }
    },
    { connection: { url: env.REDIS_URL } }
  );
}
