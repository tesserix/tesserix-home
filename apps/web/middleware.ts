import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

import { siteOrigin } from "@/lib/site-origin";

// CSRF guard for the public forms. The site has no session, but /api/contact
// and /api/waitlist accept text/plain JSON with no preflight, so any third-party
// page could drive a visitor's browser to write rows. Security headers and the
// CSP live in next.config.ts.
export const config = { matcher: ["/api/:path*"] };

const MUTATING = new Set(["POST", "PUT", "DELETE", "PATCH"]);

function allowedOrigins(): Set<string> {
  const allowed = new Set<string>([siteOrigin()]);
  const extra = process.env.NEXT_PUBLIC_ALLOWED_ORIGIN?.trim();
  if (extra) allowed.add(extra.replace(/\/+$/, ""));
  // Positive test on purpose: an unset NODE_ENV must behave like production.
  if (process.env.NODE_ENV === "development") {
    for (const o of ["http://localhost:3002", "http://127.0.0.1:3002"]) allowed.add(o);
  }
  return allowed;
}

const originOf = (raw: string): string | null => {
  try {
    return new URL(raw).origin;
  } catch {
    return null;
  }
};

export function middleware(request: NextRequest): NextResponse {
  const { pathname } = request.nextUrl;
  // The CMS publish webhook has no Origin; the route verifies x-cms-secret.
  if (!pathname.startsWith("/api/") || !MUTATING.has(request.method) || pathname === "/api/revalidate") {
    return NextResponse.next();
  }

  const origin = request.headers.get("origin");
  const referer = request.headers.get("referer");
  // A present Origin decides; Referer is only the fallback when it is absent.
  const claimed = origin ? originOf(origin) : referer ? originOf(referer) : null;
  if (!claimed || !allowedOrigins().has(claimed)) {
    return NextResponse.json({ error: "CSRF check failed" }, { status: 403 });
  }
  return NextResponse.next();
}
