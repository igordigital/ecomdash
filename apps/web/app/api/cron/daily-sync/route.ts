/**
 * Triggered by a tiny Railway cron service whose only job is a scheduled
 * curl to this URL (rather than a second full Railway service running its
 * own copy of the sync script) -- this way the actual sync executes inside
 * the already-running main app, which already has every credential it
 * needs, so the cron service itself only needs one shared secret
 * (CRON_SECRET), not a duplicate of DATABASE_URL/META_APP_SECRET/etc.
 *
 * Fire-and-forget after auth, not awaited: an earlier version awaited the
 * full runDailySync() before responding, reasoning that Railway's `next
 * start` is a persistent process so a multi-minute response was "safe".
 * That was true for the server, but not for the caller -- confirmed live
 * that a single run across just two clients (one with WooCommerce) takes
 * 5+ minutes end to end, and zero daily-sync ingest_jobs rows had been
 * created in over three weeks despite the cron reportedly "running" on
 * schedule the whole time. Whatever's timing out first (the cron
 * service's own curl, a Railway proxy) doesn't matter -- no external HTTP
 * caller should be expected to hold a connection open for minutes. The web
 * service is the same persistent process either way, so background work
 * here survives exactly like every "Run X now" button's fire-and-forget
 * call already does; the only change is not making the caller wait for it.
 */

import { NextResponse, type NextRequest } from "next/server";
import { runDailyReports } from "@/lib/daily-report-runner";
import { runDailySync } from "@/lib/daily-sync-runner";

export async function POST(request: NextRequest): Promise<NextResponse> {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    console.error("[cron/daily-sync] CRON_SECRET is not configured on this deployment");
    return NextResponse.json({ error: "Not configured" }, { status: 500 });
  }
  if (request.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  void runDailySync()
    .then((summary) => {
      console.log(`[cron/daily-sync] ${summary.clientsProcessed} of ${summary.clientsTotal} active client(s) processed.`, summary.results);
    })
    .catch((err) => {
      console.error("[cron/daily-sync] Fatal error", err);
    })
    // Reports go out even if the sync blew up: the agency copy then says what is
    // missing, and the client copy is held.
    .then(() => runDailyReports())
    .then((outcomes) => {
      console.log("[cron/daily-sync] email reports", outcomes);
    })
    .catch((err) => {
      console.error("[cron/daily-sync] Email reports failed", err);
    });

  return NextResponse.json({ started: true });
}
