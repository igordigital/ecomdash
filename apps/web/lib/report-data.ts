/**
 * Everything one client's daily email needs, for that client's own latest
 * complete day. Money and ratios come from the same dashboard-data functions
 * the dashboard renders, so the email and the screen can't disagree.
 *
 * Queries run one after another on purpose: Supabase's session pooler has a
 * low connection cap, and a report is not latency sensitive.
 */

import { sql } from "kysely";
import { getMetaAccessToken, type AdminClient } from "./admin-store";
import {
  getLatestDate,
  getMerSeries,
  getNetworkKpis,
  getRunRate,
  getStoreKpis,
  getTrafficEcommerceSummary,
  type RunRate,
} from "./dashboard-data";
import { getDb } from "./db";
import { fetchMetaAdAccountTimezone } from "./meta-reports";
import { addDays, type ResolvedRange } from "./range";

export interface Compared {
  value: number | null;
  /** The day before the report date. */
  dayBefore: number | null;
  /** Daily average of the 7 days before the report date. */
  avg7: number | null;
}

export interface ReportChannel {
  name: "Meta" | "Google Ads";
  spend: number;
  spendLastWeek: number;
  clicks: number;
  cpc: number;
}

export interface ProductRow {
  name: string;
  units: number;
  revenue: number;
}

export interface ProductMove extends ProductRow {
  /** Revenue in the 7 days before the last 7. */
  previousRevenue: number;
  /** Revenue change in money; ranking uses this, so a tiny base can't top the list on percentage alone. */
  change: number;
  /** Null for a product with no sales in the earlier week. */
  changePct: number | null;
}

export interface ReportDay {
  date: string;
  spend: number;
  revenue: number | null;
  orders: number | null;
}

export interface ReportModel {
  clientName: string;
  currency: string;
  date: string;
  hasStore: boolean;
  headline: {
    spend: Compared;
    revenue: Compared;
    orders: Compared;
    aov: Compared;
    mer: Compared;
  };
  channels: ReportChannel[];
  /** GA4 website sessions. Traffic only: no revenue or purchase figure from GA4 or an ad platform is ever reported. */
  sessions: Compared | null;
  /** The last 5 days, oldest first, ending on the report date. */
  week: ReportDay[];
  monthToDate: { spend: number; revenue: number | null; runRate: RunRate };
  products: {
    yesterday: ProductRow[];
    monthToDate: ProductRow[];
    /** Biggest revenue gains, last 7 days vs the 7 before. */
    trending: ProductMove[];
    /** Biggest revenue losses over the same two weeks. */
    dropping: ProductMove[];
  };
  /** Missing data that makes the numbers wrong. While non-empty, the client's copy is held. */
  blocking: string[];
  /** False when GA4 clearly disagrees with the store; the client copy then omits sessions. */
  siteReliable: boolean;
}

const SOURCE_NAMES: Record<string, string> = {
  ga4: "GA4",
  meta: "Meta",
  "google-ads": "Google Ads",
  woo: "WooCommerce",
  shopify: "Shopify",
};

const span = (start: string, end: string, days: number): ResolvedRange => ({
  key: "custom",
  days,
  start,
  end,
  label: "",
  compareLabel: "",
});

const ratio = (a: number, b: number): number | null => (b > 0 ? a / b : null);
const sum = (values: number[]): number => values.reduce((s, v) => s + v, 0);

const shortDate = (date: string) =>
  new Date(`${date}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

/**
 * A source/day is a problem when no pull for it ever succeeded. For the
 * report date itself that includes "never attempted"; for older days only a
 * recorded attempt counts, so a client connected mid-month isn't flagged for
 * days nobody ever asked for.
 */
async function findDataGaps(client: AdminClient, windowStart: string, date: string): Promise<string[]> {
  const problems: string[] = [];
  const connections: [string, { status: string } | null][] = [
    ["ga4", client.ga4],
    ["meta", client.meta],
    ["google-ads", client.google],
    [client.store?.type === "shopify" ? "shopify" : "woo", client.store],
  ];

  const { rows } = await sql<{ source: string; date: string; ok: boolean; last_error: string | null }>`
    select source, date::text as date,
      bool_or(status = 'succeeded') as ok,
      max(last_error) as last_error
    from ingest_jobs
    where client_id = ${client.id}::uuid and date between ${windowStart}::date and ${date}::date
    group by source, date
    order by source, date
  `.execute(getDb());

  for (const [source, connection] of connections) {
    if (!connection) continue;
    const name = SOURCE_NAMES[source]!;
    if (connection.status !== "connected") {
      problems.push(`${name} needs to be reconnected.`);
      continue;
    }
    const mine = rows.filter((r) => r.source === source);
    const latest = mine.find((r) => r.date === date);
    if (!latest?.ok) {
      const reason = latest?.last_error ? `: ${latest.last_error.slice(0, 160)}` : latest ? "" : ": no pull was run";
      problems.push(`${name} has no data for ${shortDate(date)}${reason}`);
    }
    const older = mine.filter((r) => r.date !== date && !r.ok).map((r) => shortDate(r.date));
    if (older.length > 0) problems.push(`${name} is missing earlier days this report counts: ${older.join(", ")}.`);
  }
  return problems;
}

/**
 * An ad account reports days in its own timezone, which can be hours behind
 * the client's. A pull that ran before that day ended stored only part of the
 * spend, which would understate spend and overstate MER.
 */
async function findUnfinishedMetaDay(client: AdminClient, date: string): Promise<string | null> {
  if (client.meta?.status !== "connected") return null;
  const accessToken = await getMetaAccessToken();
  if (!accessToken) return null;
  const timezone = await fetchMetaAdAccountTimezone(accessToken, client.meta.accountId).catch(() => null);
  if (!timezone) return null;

  const { rows } = await sql<{ finished_at: Date | null }>`
    select max(finished_at) as finished_at from ingest_jobs
    where client_id = ${client.id}::uuid and source = 'meta' and date = ${date}::date and status = 'succeeded'
  `.execute(getDb());
  const pulledAt = rows[0]?.finished_at;
  if (!pulledAt) return null; // Already reported as a missing day.

  const pulledOn = new Intl.DateTimeFormat("en-CA", { timeZone: timezone }).format(new Date(pulledAt));
  if (pulledOn > date) return null;
  return `Meta spend for ${shortDate(date)} is partial: the ad account runs on ${timezone} time and that day had not ended when it was pulled. Pull Meta again, or schedule the daily sync later.`;
}

/**
 * True when the report date's Meta spend was pulled before the ad account's
 * own day ended, and that day has ended by now: a fresh pull will be complete.
 */
export async function metaDayReadyForRepull(client: AdminClient, date: string): Promise<boolean> {
  if (client.meta?.status !== "connected") return false;
  const accessToken = await getMetaAccessToken();
  if (!accessToken) return false;
  const timezone = await fetchMetaAdAccountTimezone(accessToken, client.meta.accountId).catch(() => null);
  if (!timezone) return false;

  const { rows } = await sql<{ finished_at: Date | null }>`
    select max(finished_at) as finished_at from ingest_jobs
    where client_id = ${client.id}::uuid and source = 'meta' and date = ${date}::date and status = 'succeeded'
  `.execute(getDb());
  const dayIn = (at: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: timezone }).format(at);
  const pulledAt = rows[0]?.finished_at;
  const pulledTooEarly = !pulledAt || dayIn(new Date(pulledAt)) <= date;
  return pulledTooEarly && dayIn(new Date()) > date;
}

/** Store line items are per size/colour variation ("Model - 42-5"); drop that suffix so one model counts once. */
const baseProductName = (name: string) => name.replace(/\s+-\s+(?:(?!\s-\s).)*$/, "").trim() || name;

/**
 * Store lines that are fees, not merchandise. They are real revenue, so every
 * revenue total still includes them, but they would crowd real products out of
 * the rankings. Exact names, so a real product can never be caught by accident.
 */
const NOT_PRODUCTS = new Set(["תשלום איסופים"]); // Sneakers Online: a fixed 39 pickup fee

/** Revenue and units per product model (size variations combined) over a date range. */
async function productSales(clientId: string, start: string, end: string): Promise<Map<string, ProductRow>> {
  const { rows } = await sql<{ product_name: string; units: string; revenue: string }>`
    select product_name, sum(units) as units, sum(revenue) as revenue
    from fact_order_items
    where client_id = ${clientId}::uuid and order_date between ${start}::date and ${end}::date
    group by product_name
  `.execute(getDb());

  const byModel = new Map<string, ProductRow>();
  for (const row of rows) {
    if (NOT_PRODUCTS.has(row.product_name.trim())) continue;
    const name = baseProductName(row.product_name);
    const entry = byModel.get(name) ?? { name, units: 0, revenue: 0 };
    entry.units += Number(row.units);
    entry.revenue += Number(row.revenue);
    byModel.set(name, entry);
  }
  return byModel;
}

const topByRevenue = (sales: Map<string, ProductRow>, n: number) =>
  [...sales.values()].sort((a, b) => b.revenue - a.revenue).slice(0, n);

async function productReport(clientId: string, date: string, monthStart: string): Promise<ReportModel["products"]> {
  const yesterday = await productSales(clientId, date, date);
  const monthToDate = await productSales(clientId, monthStart, date);
  const lastSeven = await productSales(clientId, addDays(date, -6), date);
  const priorSeven = await productSales(clientId, addDays(date, -13), addDays(date, -7));

  const moves: ProductMove[] = [];
  for (const name of new Set([...lastSeven.keys(), ...priorSeven.keys()])) {
    const now = lastSeven.get(name);
    const before = priorSeven.get(name)?.revenue ?? 0;
    const revenue = now?.revenue ?? 0;
    moves.push({
      name,
      units: now?.units ?? 0,
      revenue,
      previousRevenue: before,
      change: revenue - before,
      changePct: before > 0 ? (revenue - before) / before : null,
    });
  }

  return {
    yesterday: topByRevenue(yesterday, 15),
    monthToDate: topByRevenue(monthToDate, 15),
    trending: moves.filter((m) => m.change > 0).sort((a, b) => b.change - a.change).slice(0, 5),
    dropping: moves.filter((m) => m.change < 0).sort((a, b) => a.change - b.change).slice(0, 5),
  };
}

export async function buildReport(client: AdminClient): Promise<ReportModel> {
  const date = getLatestDate(client.timezone);
  const lastWeekDate = addDays(date, -7);
  const dayBeforeDate = addDays(date, -1);
  const monthStart = `${date.slice(0, 7)}-01`;
  const monthDays = Number(date.slice(8, 10));
  const hasStore = client.store !== null;

  // Eight days: the report date plus the 7 before it, which covers the day-before and 7-day-average comparisons.
  const eight = span(lastWeekDate, date, 8);
  const money = await getMerSeries(client.id, eight);
  const store = hasStore ? (await getStoreKpis(client.id, eight)).daily : [];

  const days: ReportDay[] = money.map((m) => ({
    date: m.date,
    spend: m.metaSpend + m.googleSpend,
    revenue: hasStore ? m.revenue : null,
    orders: hasStore ? (store.find((s) => s.date === m.date)?.orders ?? 0) : null,
  }));
  const today = days.find((d) => d.date === date)!;
  const dayBefore = days.find((d) => d.date === dayBeforeDate)!;
  const prior = days.filter((d) => d.date < date);

  const priorSpend = sum(prior.map((d) => d.spend));
  const priorRevenue = sum(prior.map((d) => d.revenue ?? 0));
  const priorOrders = sum(prior.map((d) => d.orders ?? 0));
  const compared = (pick: (d: ReportDay) => number | null, avg7: number | null): Compared => ({
    value: pick(today),
    dayBefore: pick(dayBefore),
    avg7,
  });
  const onlyStore = (n: number | null) => (hasStore ? n : null);

  const headline = {
    spend: compared((d) => d.spend, priorSpend / 7),
    revenue: compared((d) => d.revenue, onlyStore(priorRevenue / 7)),
    orders: compared((d) => d.orders, onlyStore(priorOrders / 7)),
    aov: compared((d) => (hasStore ? ratio(d.revenue ?? 0, d.orders ?? 0) : null), onlyStore(ratio(priorRevenue, priorOrders))),
    mer: compared((d) => (hasStore ? ratio(d.revenue ?? 0, d.spend) : null), onlyStore(ratio(priorRevenue, priorSpend))),
  };

  const channels: ReportChannel[] = [];
  for (const [platform, name, connection] of [
    ["meta", "Meta", client.meta],
    ["google", "Google Ads", client.google],
  ] as const) {
    if (!connection) continue;
    const { cur } = await getNetworkKpis(client.id, platform, span(date, date, 1));
    const weekAgo = money.find((m) => m.date === lastWeekDate)!;
    channels.push({
      name,
      spend: cur.spend,
      spendLastWeek: platform === "meta" ? weekAgo.metaSpend : weekAgo.googleSpend,
      clicks: cur.clicks,
      cpc: cur.cpc,
    });
  }

  let sessions: Compared | null = null;
  let siteReliable = true;
  if (client.ga4) {
    const day = await getTrafficEcommerceSummary(client.id, span(date, date, 1));
    const prev = await getTrafficEcommerceSummary(client.id, span(dayBeforeDate, dayBeforeDate, 1));
    const before = await getTrafficEcommerceSummary(client.id, span(lastWeekDate, addDays(date, -1), 7));
    sessions = { value: day.sessions, dayBefore: prev.sessions, avg7: before.sessions / 7 };
    // GA4 purchases are never reported; they are only a tracking health check. When GA4 clearly
    // disagrees with the store, sessions are left out of the client's copy.
    const ga4Purchases = before.transactions + day.transactions;
    const storeOrders = priorOrders + (today.orders ?? 0);
    if (hasStore && storeOrders >= 20 && ga4Purchases < storeOrders * 0.2) {
      siteReliable = false;
    }
  }

  const runRate = await getRunRate(client.id);
  const mtdRevenue = hasStore ? (await getStoreKpis(client.id, span(monthStart, date, monthDays))).cur.revenue : null;
  const mtdSpend = runRate.total.monthToDateSpend;

  // The trending/dropping products compare two full weeks, so a gap anywhere in the last 14 days matters.
  const windowStart = addDays(date, -13);
  const blocking = await findDataGaps(client, monthStart < windowStart ? monthStart : windowStart, date);
  const unfinished = await findUnfinishedMetaDay(client, date);
  if (unfinished) blocking.push(unfinished);

  return {
    clientName: client.name,
    currency: client.currency,
    date,
    hasStore,
    headline,
    channels,
    sessions,
    week: days.filter((d) => d.date > addDays(date, -5)),
    monthToDate: { spend: mtdSpend, revenue: mtdRevenue, runRate },
    products: hasStore
      ? await productReport(client.id, date, monthStart)
      : { yesterday: [], monthToDate: [], trending: [], dropping: [] },
    blocking,
    siteReliable,
  };
}
