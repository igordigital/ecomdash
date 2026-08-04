import { getDb } from "./db";

const STALE_RUNNING_MINUTES = 15;

/**
 * Reclaims ingest_jobs rows stuck at status='running' because the process
 * that was working on them died mid-run before marking them
 * succeeded/failed (a killed dev server, a Railway deploy restart) -- there
 * is no separate worker or heartbeat, so nothing else ever notices or
 * recovers this on its own. Real per-day processing takes seconds, not
 * minutes, so anything still "running" after STALE_RUNNING_MINUTES is
 * abandoned, not legitimately in progress; resetting it to pending lets the
 * very next run pick it back up instead of it blocking that source's
 * backfill status forever.
 */
export async function reclaimStaleRunningJobs(clientId: string, source: string): Promise<void> {
  const staleBefore = new Date(Date.now() - STALE_RUNNING_MINUTES * 60_000);
  await getDb()
    .updateTable("ingest_jobs")
    .set({ status: "pending", started_at: null })
    .where("client_id", "=", clientId)
    .where("source", "=", source)
    .where("status", "=", "running")
    .where("started_at", "<", staleBefore)
    .execute();
}

/**
 * Every runPendingXJobs() does setup before its per-day loop even starts --
 * credential lookup, minting/refreshing an access token, an account-currency
 * fetch, syncing the product catalog -- none of which was ever wrapped in a
 * try/catch. A failure there (a transient network blip, a rate limit, or a
 * Railway deploy restart killing the fire-and-forget process mid-await)
 * throws before the loop ever marks a single job "running", so every
 * already-queued job for that client+source is left stuck at
 * status='pending'/attempts=0 forever -- silently, since the only trace was
 * a console.error in Railway's ephemeral runtime logs, nothing queryable via
 * the admin Logs page. Root cause of a real incident: Meta backfill jobs for
 * a client sat pending for 9+ days across two separate attempts with zero
 * visibility into why. This marks every currently-pending job for that
 * client+source 'failed' with the real error message before rethrowing, so
 * the failure is visible (and distinguishable from "never even tried") the
 * same way a real per-day failure already is.
 */
export async function runSetupOrFailPending<T>(clientId: string, source: string, setup: () => Promise<T>): Promise<T> {
  try {
    return await setup();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await getDb()
      .updateTable("ingest_jobs")
      .set({ status: "failed", finished_at: new Date(), last_error: message.slice(0, 500) })
      .where("client_id", "=", clientId)
      .where("source", "=", source)
      .where("status", "=", "pending")
      .execute();
    throw err;
  }
}
