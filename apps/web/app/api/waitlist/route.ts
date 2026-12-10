// POST /api/waitlist — public "notify me when this launches" signup.
//
// The product page's "Get notified when we launch" button used to be a link to
// /contact, which recorded nothing and left us with no list to mail on launch
// day. This is where it writes to now.
//
// Signup is idempotent per (product, email): a double-tap, or someone coming
// back a month later, is the same intent restated — never an error.

import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";

import { subscribeToWaitlist } from "@/lib/db/product-waitlist";
import { screenSubmission } from "@/lib/form-guard";
import { logger } from "@/lib/logger";
import { getProducts } from "@/lib/cms/products";
import { siteWritesViaPlatformApi, submitToPlatformApi } from "@/lib/platform-api";
import { turnstileRefusal, verifyTurnstile } from "@/lib/turnstile";

const waitlistInputSchema = z.object({
  // Constrained to real product slugs so the table cannot be seeded with
  // arbitrary keys that no launch would ever match.
  productSlug: z.string().trim().min(1).max(64),
  email: z.string().trim().toLowerCase().email("Enter a valid email address"),
  name: z.string().trim().max(120).optional().default(""),
  source: z.string().trim().max(60).optional(),
});

const WAITLIST_FAILED = "Could not add you to the list. Please try again.";

export async function POST(request: NextRequest): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const fields = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const screened = screenSubmission(fields);
  if (screened) return screened;

  const parsed = waitlistInputSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? "Invalid input" },
      { status: 400 },
    );
  }

  const { productSlug, email, name, source } = parsed.data;

  if (!Object.hasOwn(await getProducts(), productSlug)) {
    return NextResponse.json({ error: "Unknown product" }, { status: 404 });
  }

  if (!(await verifyTurnstile(fields.turnstileToken, "waitlist", request.headers))) {
    return turnstileRefusal();
  }
  // platform-api cannot see the CMS, so the product check above stays here.
  if (siteWritesViaPlatformApi()) {
    return submitToPlatformApi("/v1/site/waitlist", parsed.data, WAITLIST_FAILED, "[Waitlist]");
  }

  try {
    await subscribeToWaitlist({ productSlug, email, name, source });
    // Product + outcome only — never the address, which is the PII here.
    logger.info("[Waitlist] signup recorded", { productSlug });
    return NextResponse.json({ success: true });
  } catch (error) {
    logger.error("[Waitlist] failed to record signup", { error, productSlug });
    return NextResponse.json(
      { error: WAITLIST_FAILED },
      { status: 500 },
    );
  }
}
