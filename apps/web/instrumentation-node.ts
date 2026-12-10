/**
 * Every 10 minutes, sends any client report that the morning run had to hold
 * back because data was still incomplete (see retryHeldReports). Production
 * only: `next dev` locally points at the production database too, and must
 * never send mail.
 */
import { retryHeldReports } from "./lib/daily-report-runner";

if (process.env.NODE_ENV === "production") {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const outcomes = await retryHeldReports();
      if (outcomes.length > 0) console.log("[daily-report] held reports retried", outcomes);
    } catch (err) {
      console.error("[daily-report] held report retry failed", err);
    } finally {
      running = false;
    }
  };
  setInterval(tick, 10 * 60_000);
  setTimeout(tick, 60_000);
}
