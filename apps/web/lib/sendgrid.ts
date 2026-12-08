/**
 * SendGrid v3 mail send over plain fetch (one endpoint, no SDK needed).
 * SENDGRID_API_KEY needs only the "Mail Send" permission, and
 * REPORT_FROM_EMAIL must be a verified sender or on an authenticated domain
 * in that SendGrid account, or SendGrid rejects the message.
 */

import type { RenderedEmail } from "./report-email";

export function missingMailConfig(): string[] {
  return ["SENDGRID_API_KEY", "REPORT_FROM_EMAIL"].filter((name) => !process.env[name]);
}

export async function sendEmail(to: string, email: RenderedEmail): Promise<void> {
  const missing = missingMailConfig();
  if (missing.length > 0) throw new Error(`Email is not configured: set ${missing.join(" and ")}.`);

  const res = await fetch("https://api.sendgrid.com/v3/mail/send", {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.SENDGRID_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      personalizations: [{ to: [{ email: to }] }],
      from: { email: process.env.REPORT_FROM_EMAIL, name: process.env.REPORT_FROM_NAME || "The Lean Commerce Data Room" },
      subject: email.subject,
      content: [
        { type: "text/plain", value: email.text },
        { type: "text/html", value: email.html },
      ],
      // Keeps the dashboard link as written instead of a SendGrid redirect URL.
      tracking_settings: { click_tracking: { enable: false, enable_text: false } },
    }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`SendGrid rejected the email: ${res.status} ${(await res.text()).slice(0, 300)}`);
}
