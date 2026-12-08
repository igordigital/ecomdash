"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { saveReportSettingsAction, sendReportNowAction, sendTestReportAction, type ReportActionResult } from "@/lib/report-actions";
import type { ReportSettings } from "@/lib/daily-report-runner";

const BUTTON = "rounded border border-slate-700 px-2.5 py-1 text-xs font-medium text-slate-300 hover:border-slate-600 disabled:opacity-50";

export function ReportControl({
  clientId,
  settings,
  agencyRecipients,
  missingConfig,
}: {
  clientId: string;
  settings: ReportSettings;
  agencyRecipients: string[];
  missingConfig: string[];
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [enabled, setEnabled] = useState(settings.enabled);
  const [recipients, setRecipients] = useState(settings.recipients.join(", "));
  const [result, setResult] = useState<ReportActionResult | null>(null);

  const run = (action: () => Promise<ReportActionResult>) =>
    startTransition(async () => {
      setResult(null);
      setResult(await action());
      router.refresh();
    });

  const preview = `/api/admin/reports/preview?clientId=${clientId}`;

  return (
    <div className="grid gap-3 text-sm">
      {missingConfig.length > 0 ? (
        <p className="rounded border border-amber-900/60 bg-amber-950/20 p-3 text-xs text-amber-300">
          Nothing can be sent yet: set {missingConfig.join(" and ")} on the web service in Railway. Previews work already.
        </p>
      ) : null}

      <p className="text-xs text-slate-500">Your copy goes to {agencyRecipients.join(", ") || "nobody (no admin address found)"}.</p>

      <form
        className="grid gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          run(() => saveReportSettingsAction(clientId, enabled, recipients));
        }}
      >
        <label className="grid gap-1 text-xs text-slate-400">
          Client addresses (comma separated)
          <input
            value={recipients}
            onChange={(e) => setRecipients(e.target.value)}
            disabled={pending}
            placeholder="owner@clientstore.com"
            className="rounded border border-slate-700 bg-slate-950 px-2 py-1 text-sm text-slate-200"
          />
        </label>
        <label className="flex items-center gap-2 text-xs text-slate-300">
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} disabled={pending} />
          Send the daily report to the client
        </label>
        <div>
          <button type="submit" disabled={pending} className={BUTTON}>
            Save
          </button>
        </div>
      </form>

      <div className="flex flex-wrap items-center gap-3 border-t border-slate-800 pt-3">
        <a href={preview} target="_blank" rel="noreferrer" className="text-xs text-sky-400 hover:underline">
          Preview your copy →
        </a>
        <a href={`${preview}&audience=client`} target="_blank" rel="noreferrer" className="text-xs text-sky-400 hover:underline">
          Preview the client&apos;s copy →
        </a>
        <button type="button" disabled={pending || missingConfig.length > 0} onClick={() => run(() => sendTestReportAction(clientId))} className={BUTTON}>
          Send test to me
        </button>
        <button
          type="button"
          disabled={pending || missingConfig.length > 0}
          onClick={() => {
            const toClient = settings.enabled ? ` and ${settings.recipients.join(", ")}` : "";
            if (window.confirm(`Send yesterday's report now to ${agencyRecipients.join(", ")}${toClient}?`)) {
              run(() => sendReportNowAction(clientId));
            }
          }}
          className={BUTTON}
        >
          Send now
        </button>
      </div>

      {result ? <p className={`text-xs ${result.ok ? "text-emerald-300" : "text-red-300"}`}>{result.message}</p> : null}

      {settings.recentSends.length > 0 ? (
        <ul className="grid gap-1 border-t border-slate-800 pt-3 text-xs text-slate-500">
          {settings.recentSends.map((s) => (
            <li key={`${s.date}-${s.recipient}`} title={s.error ?? undefined}>
              {s.date} · {s.recipient} ·{" "}
              <span className={s.status === "sent" ? "text-emerald-400" : s.status === "failed" ? "text-red-400" : "text-amber-400"}>{s.status}</span>
              {s.error ? <span className="text-slate-600"> · {s.error.slice(0, 120)}</span> : null}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
