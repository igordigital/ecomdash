"use server";

import { cookies } from "next/headers";
import { getClient } from "./admin-store";
import { SESSION_COOKIE, verifySession } from "./auth";
import { dashboardUrl, getAgencyRecipients, saveReportSettings, sendClientReport } from "./daily-report-runner";
import { buildReport } from "./report-data";
import { renderReport } from "./report-email";
import { sendEmail } from "./sendgrid";

export interface ReportActionResult {
  ok: boolean;
  message: string;
}

/** Server actions are reachable by direct POST, so each one that can send mail checks the caller itself. */
async function requireStaff(): Promise<void> {
  const jar = await cookies();
  const session = await verifySession(jar.get(SESSION_COOKIE)?.value);
  if (!session || session.role === "client") throw new Error("Not allowed.");
}

const EMAIL = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;

const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

export async function saveReportSettingsAction(clientId: string, enabled: boolean, rawRecipients: string): Promise<ReportActionResult> {
  await requireStaff();
  const recipients = [...new Set(rawRecipients.split(/[\s,;]+/).map((e) => e.trim().toLowerCase()).filter(Boolean))];
  const invalid = recipients.filter((r) => !EMAIL.test(r));
  if (invalid.length > 0) return { ok: false, message: `Not a valid email address: ${invalid.join(", ")}` };
  if (recipients.length > 10) return { ok: false, message: "Up to 10 client addresses." };
  if (enabled && recipients.length === 0) return { ok: false, message: "Add at least one client address first." };

  await saveReportSettings(clientId, enabled, recipients);
  return {
    ok: true,
    message: enabled
      ? `Saved. ${recipients.length} client address(es) will get the report after each daily sync.`
      : "Saved. Only you get the report; nothing goes to the client.",
  };
}

/** Sends the agency version to the agency addresses only, without touching the send log. */
export async function sendTestReportAction(clientId: string): Promise<ReportActionResult> {
  await requireStaff();
  try {
    const client = await getClient(clientId);
    if (!client) return { ok: false, message: "Client not found." };
    const email = renderReport(await buildReport(client), "agency", dashboardUrl());
    const recipients = await getAgencyRecipients();
    for (const recipient of recipients) await sendEmail(recipient, { ...email, subject: `[Test] ${email.subject}` });
    return { ok: true, message: `Test sent to ${recipients.join(", ")}.` };
  } catch (err) {
    return { ok: false, message: errorMessage(err) };
  }
}

export async function sendReportNowAction(clientId: string): Promise<ReportActionResult> {
  await requireStaff();
  try {
    const { sent, held, alreadySent, failed } = await sendClientReport(clientId);
    const parts = [
      sent.length ? `Sent to ${sent.join(", ")}.` : "",
      alreadySent.length ? `Already sent earlier to ${alreadySent.join(", ")}.` : "",
      held.length ? `Held for ${held.join(", ")} because data is incomplete (see the preview).` : "",
      failed.length ? `Failed: ${failed.map((f) => `${f.recipient} (${f.error})`).join("; ")}` : "",
    ];
    return { ok: failed.length === 0, message: parts.filter(Boolean).join(" ") || "Nothing to send." };
  } catch (err) {
    return { ok: false, message: errorMessage(err) };
  }
}
