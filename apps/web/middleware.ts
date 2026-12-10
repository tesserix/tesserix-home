import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

// The company site is public and has no session, so there is nothing to gate.
// Security headers and the CSP live in next.config.ts.
export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|public/).*)"],
};

export function middleware(_request: NextRequest): NextResponse {
  return NextResponse.next();
}
