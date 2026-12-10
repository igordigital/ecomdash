/**
 * Sends the daily email reports. Runs right after the daily sync (see
 * app/api/cron/daily-sync/route.ts), so it reports on data that was just
 * pulled. Safe to run again: report_sends stops a second copy going to the
 * same address, while failed and held sends are retried.
 */

import { sql } from "kysely";
import { getClient, getClients, getUsers, startBackfill, type AdminClient } from "./admin-store";
import { getDb } from "./db";
import { buildReport, metaDayReadyForRepull, type ReportModel } from "./report-data";
import { getLatestDate } from "./dashboard-data";
import { runPendingMetaJobs } from "./meta-ingest";
import { renderReport, type Audience } from "./report-email";
import { missingMailConfig, sendEmail } from "./sendgrid";

export const dashboardUrl = () => process.env.APP_URL || "https://dashboard.igor.digital";

/** REPORT_AGENCY_EMAIL (comma separated) if set, otherwise every admin user's address. */
export async function getAgencyRecipients(): Promise<string[]> {
  const configured = (process.env.REPORT_AGENCY_EMAIL ?? "").split(",").map((e) => e.trim()).filter(Boolean);
  if (configured.length > 0) return configured;
  return (await getUsers()).filter((u) => u.role === "admin").map((u) => u.email);
}

export interface ReportSettings {
  enabled: boolean;
  recipients: string[];
  recentSends: { date: string; recipient: string; status: string; error: string | null }[];
}

export async function getReportSettings(clientId: string): Promise<ReportSettings> {
  const row = await getDb()
    .selectFrom("dim_client")
    .select(["report_enabled", "report_recipients"])
    .where("client_id", "=", clientId)
    .executeTakeFirst();
  const sends = await getDb()
    .selectFrom("report_sends")
    .select(["report_date", "recipient", "status", "error"])
    .where("client_id", "=", clientId)
    .orderBy("report_date", "desc")
    .orderBy("updated_at", "desc")
    .limit(8)
    .execute();
  return {
    enabled: row?.report_enabled ?? false,
    recipients: row?.report_recipients ?? [],
    recentSends: sends.map((s) => ({ date: s.report_date, recipient: s.recipient, status: s.status, error: s.error })),
  };
}

export async function saveReportSettings(clientId: string, enabled: boolean, recipients: string[]): Promise<void> {
  await getDb()
    .updateTable("dim_client")
    .set({ report_enabled: enabled, report_recipients: recipients })
    .where("client_id", "=", clientId)
    .execute();
}

/** Reserves this (client, day, recipient). False when it was already sent or another run is sending it. */
async function claim(clientId: string, date: string, recipient: string): Promise<boolean> {
  const { rows } = await sql`
    insert into report_sends (client_id, report_date, recipient, status)
    values (${clientId}::uuid, ${date}::date, ${recipient}, 'sending')
    on conflict (client_id, report_date, recipient) do update
      set status = 'sending', error = null, updated_at = now()
      where report_sends.status in ('failed', 'held')
        or (report_sends.status = 'sending' and report_sends.updated_at < now() - interval '15 minutes')
    returning recipient
  `.execute(getDb());
  return rows.length > 0;
}

async function record(clientId: string, date: string, recipient: string, status: "sent" | "failed" | "held", error: string | null) {
  await sql`
    insert into report_sends (client_id, report_date, recipient, status, error, sent_at)
    values (${clientId}::uuid, ${date}::date, ${recipient}, ${status}, ${error}, ${status === "sent" ? new Date() : null})
    on conflict (client_id, report_date, recipient) do update
      set status = excluded.status, error = excluded.error, sent_at = excluded.sent_at, updated_at = now()
      where report_sends.status <> 'sent'
  `.execute(getDb());
}

export interface ReportOutcome {
  client: string;
  sent: string[];
  held: string[];
  alreadySent: string[];
  failed: { recipient: string; error: string }[];
}

async function deliver(client: AdminClient, model: ReportModel, audience: Audience, recipient: string, outcome: ReportOutcome) {
  if (!(await claim(client.id, model.date, recipient))) {
    outcome.alreadySent.push(recipient);
    return;
  }
  try {
    await sendEmail(recipient, renderReport(model, audience, dashboardUrl()));
    await record(client.id, model.date, recipient, "sent", null);
    outcome.sent.push(recipient);
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    await record(client.id, model.date, recipient, "failed", error);
    outcome.failed.push({ recipient, error });
  }
}

export async function sendClientReport(clientId: string, prebuilt?: ReportModel): Promise<ReportOutcome> {
  const client = await getClient(clientId);
  if (!client) throw new Error("Client not found.");
  const missing = missingMailConfig();
  if (missing.length > 0) throw new Error(`Email is not configured: set ${missing.join(" and ")} in Railway.`);

  const outcome: ReportOutcome = { client: client.name, sent: [], held: [], alreadySent: [], failed: [] };
  const model = prebuilt ?? (await buildReport(client));
  const agency = await getAgencyRecipients();
  for (const recipient of agency) await deliver(client, model, "agency", recipient, outcome);

  const settings = await getReportSettings(client.id);
  if (!settings.enabled) return outcome;
  for (const recipient of settings.recipients.filter((r) => !agency.includes(r))) {
    if (model.blocking.length > 0) {
      await record(client.id, model.date, recipient, "held", model.blocking.join(" ").slice(0, 500));
      outcome.held.push(recipient);
    } else {
      await deliver(client, model, "client", recipient, outcome);
    }
  }
  return outcome;
}

export async function runDailyReports(): Promise<ReportOutcome[]> {
  const missing = missingMailConfig();
  if (missing.length > 0) {
    console.warn(`[daily-report] skipped: ${missing.join(" and ")} not set`);
    return [];
  }
  const outcomes: ReportOutcome[] = [];
  for (const client of (await getClients()).filter((c) => c.status === "active")) {
    try {
      outcomes.push(await sendClientReport(client.id));
    } catch (err) {
      // One client's broken report must not stop the others.
      console.error(`[daily-report] ${client.name} failed`, err);
    }
  }
  return outcomes;
}

/**
 * Client copies held at the 06:00 run, usually because an ad account on a
 * timezone behind Israel (Sneakers' Meta runs on Los Angeles time, whose day
 * ends at 10:00 Israel time) hadn't finished the day yet. Runs every few
 * minutes from instrumentation.ts: once that day has ended it re-pulls Meta,
 * sends the client their copy, and sends the agency an "[Updated]" copy so
 * you always see exactly what the client got.
 *
 * Only today's report (the client's latest complete day) is retried, so a
 * report that never resolves is never sent a day late.
 */
export async function retryHeldReports(): Promise<ReportOutcome[]> {
  if (missingMailConfig().length > 0) return [];
  const held = await getDb()
    .selectFrom("report_sends")
    .select(["client_id", "report_date"])
    .distinct()
    .where("status", "=", "held")
    .where(sql<boolean>`updated_at > now() - interval '2 days'`)
    .execute();

  const outcomes: ReportOutcome[] = [];
  for (const { client_id, report_date } of held) {
    try {
      const client = await getClient(client_id);
      if (!client || client.status !== "active" || getLatestDate(client.timezone) !== report_date) continue;

      if (await metaDayReadyForRepull(client, report_date)) {
        await startBackfill(client.id, ["meta"], { start: report_date, end: report_date });
        await runPendingMetaJobs(client.id);
      }
      const model = await buildReport(client);
      if (model.blocking.length > 0) continue; // Still incomplete: stays held, checked again next time.

      const outcome = await sendClientReport(client.id, model);
      if (outcome.sent.length > 0) {
        const email = renderReport(model, "agency", dashboardUrl());
        for (const recipient of await getAgencyRecipients()) {
          await sendEmail(recipient, { ...email, subject: `[Updated] ${email.subject}` });
        }
      }
      outcomes.push(outcome);
    } catch (err) {
      console.error(`[daily-report] retry for client ${client_id} failed`, err);
    }
  }
  return outcomes;
}
