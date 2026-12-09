/**
 * Renders a ReportModel as an email. Table layout and inline styles only:
 * that is what Gmail and Outlook render reliably.
 *
 * "agency" adds the internal data warnings; "client" never contains them.
 *
 * Revenue comes from the store and nowhere else. Meta, Google Ads and GA4
 * revenue, purchases and ROAS are deliberately absent: their tracking isn't
 * accurate enough to put in front of a client.
 */

import { fmtNum, makeCurrencyFormatters } from "./format";
import type { Compared, ProductMove, ProductRow, ReportModel } from "./report-data";

export type Audience = "agency" | "client";

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const longDate = (date: string) =>
  new Date(`${date}T00:00:00Z`).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });

const MUTED = "#64748b";
const GOOD = "#047857";
const BAD = "#b91c1c";

/** Change against a baseline. `goodWhen` is "up" for outcomes; spend has no good direction. */
function delta(value: number | null, base: number | null, goodWhen: "up" | "neutral"): string {
  if (value === null || base === null || base === 0) return `<span style="color:${MUTED}">–</span>`;
  const pct = ((value - base) / base) * 100;
  const color = goodWhen === "neutral" || Math.abs(pct) < 0.5 ? MUTED : pct > 0 ? GOOD : BAD;
  return `<span style="color:${color}">${pct > 0 ? "+" : ""}${pct.toFixed(0)}%</span>`;
}

function table(head: string[], rows: string[][]): string {
  const cell = (content: string, i: number, tag: "th" | "td") =>
    `<${tag} style="padding:7px 6px;border-bottom:1px solid #e2e8f0;text-align:${i === 0 ? "left" : "right"};${
      tag === "th" ? `color:${MUTED};font-weight:600;font-size:11px;` : "font-size:13px;"
    }">${content}</${tag}>`;
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse">
<tr>${head.map((h, i) => cell(h, i, "th")).join("")}</tr>
${rows.map((r) => `<tr>${r.map((c, i) => cell(c, i, "td")).join("")}</tr>`).join("\n")}
</table>`;
}

const section = (title: string, body: string) =>
  `<h2 style="margin:26px 0 6px;font-size:14px;color:#0f172a">${title}</h2>${body}`;

export function renderReport(model: ReportModel, audience: Audience, dashboardUrl: string): RenderedEmail {
  const { fmtUsd, fmtUsdPrecise } = makeCurrencyFormatters(model.currency);
  const money = (n: number | null) => (n === null ? "–" : fmtUsd(n));
  const count = (n: number | null) => (n === null ? "–" : fmtNum(n));
  const times = (n: number | null) => (n === null ? "–" : `${n.toFixed(2)}x`);

  const metric = (label: string, c: Compared, fmt: (n: number | null) => string, goodWhen: "up" | "neutral" = "up") => [
    label,
    `<b>${fmt(c.value)}</b>`,
    delta(c.value, c.dayBefore, goodWhen),
    delta(c.value, c.avg7, goodWhen),
  ];

  const h = model.headline;
  const showSessions = model.sessions !== null && (audience === "agency" || model.siteReliable);
  const headlineRows = model.hasStore
    ? [
        metric("Net revenue", h.revenue, money),
        metric("Orders", h.orders, count),
        metric("Average order", h.aov, money),
        metric("Ad spend", h.spend, money, "neutral"),
        metric("MER", h.mer, times),
      ]
    : [metric("Ad spend", h.spend, money, "neutral")];
  if (showSessions && model.sessions) headlineRows.push(metric("Website sessions", model.sessions, count, "up"));

  const parts: string[] = [];

  if (audience === "agency" && (model.blocking.length > 0 || model.notes.length > 0)) {
    const urgent = model.blocking.length > 0;
    const items = [...model.blocking, ...model.notes].map((n) => `<li style="margin:3px 0">${esc(n)}</li>`).join("");
    parts.push(
      `<div style="margin-top:16px;padding:10px 14px;border:1px solid ${urgent ? "#fca5a5" : "#fcd34d"};background:${
        urgent ? "#fef2f2" : "#fffbeb"
      };border-radius:6px;font-size:12px;color:#334155"><b>${
        urgent ? "Data is incomplete. The client's copy is held until this is fixed." : "Notes for you (not sent to the client)"
      }</b><ul style="margin:6px 0 0;padding-left:18px">${items}</ul></div>`,
    );
  }

  const compareHead = ["", "Yesterday", "vs day before", "vs 7-day avg"];
  parts.push(section("Yesterday at a glance", table(compareHead, headlineRows)));

  if (model.channels.length > 0) {
    parts.push(
      section(
        "Ad channels",
        table(
          ["Channel", "Spend", "vs last week", "Clicks", "CPC"],
          model.channels.map((c) => [c.name, money(c.spend), delta(c.spend, c.spendLastWeek, "neutral"), count(c.clicks), fmtUsdPrecise(c.cpc)]),
        ),
      ),
    );
  }

  parts.push(
    section(
      "Last 5 days",
      model.hasStore
        ? table(
            ["Day", "Revenue", "Orders", "Ad spend", "MER"],
            model.week.map((d) => [
              longDate(d.date),
              money(d.revenue),
              count(d.orders),
              money(d.spend),
              times(d.spend > 0 ? (d.revenue ?? 0) / d.spend : null),
            ]),
          )
        : table(
            ["Day", "Ad spend"],
            model.week.map((d) => [longDate(d.date), money(d.spend)]),
          ),
    ),
  );

  const mtd = model.monthToDate;
  const run = mtd.runRate.total;
  const mtdRows = [
    ["Ad spend so far", money(mtd.spend)],
    ["Last month's spend", money(run.lastMonthSpend)],
  ];
  if (mtd.runRate.budget) {
    const b = mtd.runRate.budget;
    mtdRows.push(["Monthly budget", money(b.amount)]);
    mtdRows.push(["Budget used", `${(b.pctSpent * 100).toFixed(0)}% (day ${run.dayOfMonth} of ${run.daysInMonth})`]);
  }
  if (model.hasStore) mtdRows.push(["Net revenue so far", money(mtd.revenue)]);
  parts.push(section("Month to date", table(["", ""], mtdRows)));

  const productName = (name: string) => `<span dir="auto">${esc(name)}</span>`;
  const topTable = (rows: ProductRow[]) =>
    table(
      ["Product (sizes combined)", "Units", "Revenue"],
      rows.map((p) => [productName(p.name), count(p.units), money(p.revenue)]),
    );
  const moveTable = (rows: ProductMove[]) =>
    table(
      ["Product (sizes combined)", "Last 7 days", "Week before", "Change"],
      rows.map((p) => [
        productName(p.name),
        money(p.revenue),
        money(p.previousRevenue),
        `<span style="color:${p.change > 0 ? GOOD : BAD}">${p.change > 0 ? "+" : "−"}${money(Math.abs(p.change))}${
          p.changePct === null ? " (new)" : ` (${p.changePct > 0 ? "+" : ""}${(p.changePct * 100).toFixed(0)}%)`
        }</span>`,
      ]),
    );
  const pr = model.products;
  if (pr.yesterday.length > 0) parts.push(section("Top 15 products yesterday", topTable(pr.yesterday)));
  if (pr.monthToDate.length > 0) parts.push(section("Top 15 products month to date", topTable(pr.monthToDate)));
  if (pr.trending.length > 0) {
    parts.push(section("Trending up: biggest revenue growth, last 7 days vs the 7 before", moveTable(pr.trending)));
  }
  if (pr.dropping.length > 0) {
    parts.push(section("Dropping: biggest revenue decline, last 7 days vs the 7 before", moveTable(pr.dropping)));
  }

  const footnotes = [
    model.hasStore ? "Revenue is store net revenue. MER = store net revenue ÷ total ad spend. Product figures are line-item sales." : "",
    showSessions ? "Sessions for the latest day can still rise as Google finishes processing." : "",
  ]
    .filter(Boolean)
    .join(" ");

  const html = `<!doctype html>
<html><body style="margin:0;padding:0;background:#f1f5f9;font-family:Arial,Helvetica,sans-serif;color:#0f172a">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:16px 8px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:640px;background:#ffffff;border-radius:8px">
<tr><td style="padding:24px">
<div style="font-size:11px;color:${MUTED}">eComm Report</div>
<h1 style="margin:4px 0 0;font-size:20px">${esc(model.clientName)} · ${longDate(model.date)}</h1>
${parts.join("\n")}
<p style="margin:24px 0 0"><a href="${esc(dashboardUrl)}" style="display:inline-block;background:#0f172a;color:#ffffff;text-decoration:none;padding:9px 16px;border-radius:6px;font-size:13px">Open the dashboard</a></p>
<p style="margin:16px 0 0;font-size:11px;color:${MUTED}">${footnotes}</p>
</td></tr></table></td></tr></table></body></html>`;

  const lead = model.hasStore
    ? `${money(h.revenue.value)} revenue, MER ${times(h.mer.value)}`
    : `${money(h.spend.value)} ad spend`;
  const flag = audience === "agency" && model.blocking.length > 0 ? "[Check data] " : "";

  const text = [
    `eComm Report: ${model.clientName}, ${longDate(model.date)}`,
    ...(audience === "agency" ? [...model.blocking, ...model.notes] : []),
    ...(model.hasStore
      ? [`Net revenue: ${money(h.revenue.value)}`, `Orders: ${count(h.orders.value)}`, `MER: ${times(h.mer.value)}`]
      : []),
    `Ad spend: ${money(h.spend.value)}`,
    `Month-to-date ad spend: ${money(mtd.spend)}`,
    `Dashboard: ${dashboardUrl}`,
  ].join("\n");

  return { subject: `${flag}eComm Report · ${model.clientName} · ${longDate(model.date)}: ${lead}`, html, text };
}
