/**
 * Meta Marketing API Insights fetching, ad grain (campaign + adset + ad in
 * one request), one day per call to match the ingest_jobs grain. Unlike
 * GA4 this only needs one report shape: campaign- and network-level views
 * are aggregated from these ad-grain rows by the existing dashboard-data.ts
 * queries, the same way fact_ad_daily already worked for the mock layer.
 */

const GRAPH_VERSION = "v21.0";
const GRAPH_BASE = `https://graph.facebook.com/${GRAPH_VERSION}`;

interface MetaAction {
  action_type: string;
  value: string;
}

interface InsightsRow {
  campaign_id: string;
  campaign_name?: string;
  adset_id: string;
  adset_name?: string;
  ad_id: string;
  ad_name?: string;
  spend?: string;
  impressions?: string;
  clicks?: string;
  reach?: string;
  actions?: MetaAction[];
  action_values?: MetaAction[];
}

interface InsightsResponse {
  data?: InsightsRow[];
  paging?: { next?: string };
}

/**
 * Meta lists the SAME conversion under many action_type names at once
 * (omni_purchase, purchase, offsite_conversion.fb_pixel_purchase,
 * onsite_web_purchase, ...), so these must never be added together: doing
 * that reported a 46x ROAS on a day Meta's own purchase_roas was 8x.
 * Take one canonical name; accounts without any of them fall back to the
 * largest matching variant, which still counts each conversion once.
 */
function countAction(actions: MetaAction[] | undefined, preferred: string[], keyword: string): number {
  if (!actions) return 0;
  for (const type of preferred) {
    const match = actions.find((a) => a.action_type === type);
    if (match) return Number(match.value ?? 0);
  }
  return Math.max(0, ...actions.filter((a) => a.action_type.toLowerCase().includes(keyword)).map((a) => Number(a.value ?? 0)));
}
const PURCHASE = ["omni_purchase", "purchase", "offsite_conversion.fb_pixel_purchase"];
const ADD_TO_CART = ["omni_add_to_cart", "add_to_cart", "offsite_conversion.fb_pixel_add_to_cart"];
const CHECKOUT = ["omni_initiated_checkout", "initiate_checkout", "offsite_conversion.fb_pixel_initiate_checkout"];

export interface MetaAdInsightRow {
  campaignId: string;
  campaignName: string;
  adsetId: string;
  adsetName: string;
  adId: string;
  adName: string;
  spend: number;
  impressions: number;
  clicks: number;
  reach: number;
  purchases: number;
  purchaseValue: number;
  addToCarts: number;
  checkoutsInitiated: number;
}

export async function fetchMetaAdInsights(accessToken: string, accountId: string, date: string): Promise<MetaAdInsightRow[]> {
  const fields = "campaign_id,campaign_name,adset_id,adset_name,ad_id,ad_name,spend,impressions,clicks,reach,actions,action_values";
  const timeRange = encodeURIComponent(JSON.stringify({ since: date, until: date }));
  let url: string | undefined =
    `${GRAPH_BASE}/${accountId}/insights?level=ad&fields=${fields}&time_range=${timeRange}&limit=500&access_token=${encodeURIComponent(accessToken)}`;

  const rows: MetaAdInsightRow[] = [];
  for (let page = 0; page < 20 && url; page++) {
    const res: Response = await fetch(url);
    if (!res.ok) throw new Error(`Meta insights failed: ${res.status} ${await res.text()}`);
    const json: InsightsResponse = await res.json();
    for (const r of json.data ?? []) {
      rows.push({
        campaignId: r.campaign_id,
        campaignName: r.campaign_name ?? "",
        adsetId: r.adset_id,
        adsetName: r.adset_name ?? "",
        adId: r.ad_id,
        adName: r.ad_name ?? "",
        spend: Number(r.spend ?? 0),
        impressions: Number(r.impressions ?? 0),
        clicks: Number(r.clicks ?? 0),
        reach: Number(r.reach ?? 0),
        purchases: countAction(r.actions, PURCHASE, "purchase"),
        purchaseValue: countAction(r.action_values, PURCHASE, "purchase"),
        addToCarts: countAction(r.actions, ADD_TO_CART, "add_to_cart"),
        checkoutsInitiated: countAction(r.actions, CHECKOUT, "checkout"),
      });
    }
    url = json.paging?.next;
  }
  return rows;
}

export async function fetchMetaAdAccountCurrency(accessToken: string, accountId: string): Promise<string> {
  const res = await fetch(`${GRAPH_BASE}/${accountId}?fields=currency&access_token=${encodeURIComponent(accessToken)}`);
  if (!res.ok) throw new Error(`Meta account currency lookup failed: ${res.status} ${await res.text()}`);
  const json: { currency?: string } = await res.json();
  return json.currency ?? "USD";
}

/** The timezone the account's reporting days are cut in. */
export async function fetchMetaAdAccountTimezone(accessToken: string, accountId: string): Promise<string | null> {
  const res = await fetch(`${GRAPH_BASE}/${accountId}?fields=timezone_name&access_token=${encodeURIComponent(accessToken)}`);
  if (!res.ok) throw new Error(`Meta account timezone lookup failed: ${res.status}`);
  const json: { timezone_name?: string } = await res.json();
  return json.timezone_name ?? null;
}
