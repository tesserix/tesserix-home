// GET /api/form-stamp — the signed timestamp a form submits back, so the
// server can refuse one filled in faster than a person could (lib/form-guard).
// Fetched when the form loads rather than baked into the page, because the
// pages carrying the forms are statically generated.

import { NextResponse } from "next/server";

import { issueFormStamp } from "@/lib/form-guard";

export const dynamic = "force-dynamic";

export function GET(): Response {
  return NextResponse.json({ stamp: issueFormStamp() }, { headers: { "cache-control": "no-store" } });
}
