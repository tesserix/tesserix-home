// Server-sent events for the agent workspace. Each response holds until something happens (up to 20s), emits
// one frame and ends; EventSource reconnects at once with Last-Event-ID, so nothing is missed.

import { NextResponse, type NextRequest } from "next/server";
import { CapabilityError, getCurrentSession } from "@tesserix/platform-auth";

import { checkOperatorCapabilityLive } from "@/lib/auth/operator";
import { PlatformApiError } from "@/lib/platform-api";
import { isEnvironment, watch } from "@/lib/support-chat";
import { agentName } from "@/app/(console)/mark8ly/support-chat/actions";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const environment = req.nextUrl.searchParams.get("environment");
  if (!isEnvironment(environment)) return NextResponse.json({ error: "bad_environment" }, { status: 400 });
  const session = await getCurrentSession();
  if (!session) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
  try {
    await checkOperatorCapabilityLive(session, "support");
    if (environment === "development") await checkOperatorCapabilityLive(session, "platform");
  } catch (cause) {
    if (cause instanceof CapabilityError) return NextResponse.json({ error: "forbidden" }, { status: 403 });
    return NextResponse.json({ error: "unavailable" }, { status: 502 });
  }

  const last = req.headers.get("last-event-id") ?? req.nextUrl.searchParams.get("after") ?? "-1";
  const after = Number.isSafeInteger(Number(last)) ? Number(last) : -1;
  try {
    const batch = await watch(environment, after, 20, agentName(session));
    const body = `retry: 300\nid: ${batch.cursor}\nevent: batch\ndata: ${JSON.stringify(batch)}\n\n`;
    return new Response(body, { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store, no-transform", "x-accel-buffering": "no" } });
  } catch (cause) {
    const status = cause instanceof PlatformApiError && (cause.status === 401 || cause.status === 403) ? cause.status : 502;
    return NextResponse.json({ error: "upstream" }, { status });
  }
}
