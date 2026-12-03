import { NextResponse } from "next/server";

// The marketing pages are statically prerendered, so the PostHog key the Helm
// chart supplies at runtime can never be baked into their HTML. The browser
// reads it from here instead. It is a public browser key.
export const dynamic = "force-dynamic";

export function GET() {
  return NextResponse.json(
    {
      posthogKey: process.env.POSTHOG_KEY || null,
      posthogHost: process.env.POSTHOG_HOST || null,
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
