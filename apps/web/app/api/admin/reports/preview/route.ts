import { cookies } from "next/headers";
import { NextResponse, type NextRequest } from "next/server";
import { getClient } from "@/lib/admin-store";
import { SESSION_COOKIE, verifySession } from "@/lib/auth";
import { dashboardUrl } from "@/lib/daily-report-runner";
import { buildReport } from "@/lib/report-data";
import { renderReport } from "@/lib/report-email";

/** Renders today's report in the browser exactly as it would be emailed. Sends nothing. */
export async function GET(request: NextRequest): Promise<NextResponse> {
  const jar = await cookies();
  const session = await verifySession(jar.get(SESSION_COOKIE)?.value);
  if (!session || session.role === "client") return new NextResponse("Not allowed", { status: 403 });

  const client = await getClient(request.nextUrl.searchParams.get("clientId") ?? "");
  if (!client) return new NextResponse("Client not found", { status: 404 });

  const audience = request.nextUrl.searchParams.get("audience") === "client" ? "client" : "agency";
  const { html } = renderReport(await buildReport(client), audience, dashboardUrl());
  return new NextResponse(html, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
}
