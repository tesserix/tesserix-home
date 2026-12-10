import Link from "next/link";
import { ConsolePageHeader } from "@/components/kit/page-header";
// From `surface-state`, NOT `states`: this is a server component, and
// `states.tsx` carries a load-bearing `"use client"` that turns every export
// into a client reference — calling `resolveState` through it throws at
// runtime while tsc, `next build` and jsdom tests all pass. See
// `mark8ly/billing/page.tsx`'s identical comment.
import {
  NOT_IMPLEMENTED,
  resolveState,
  toSurfaceError,
  type SurfaceError,
} from "@/components/kit/surface-state";
import { fetchOnboardingFunnel } from "@/lib/platform-api";
import { ProductOverviewTabs } from "../../[product]/overview-tabs";
import {
  ONBOARDING_UNAVAILABLE_MESSAGE,
  ONBOARDING_UNAVAILABLE_TITLE,
  SIGNUP_SESSIONS_PATH,
  SIGNUPS_PATH,
  SIGNUPS_SOURCE,
} from "./constants";
import type { OnboardingFunnel } from "@/lib/onboarding-funnel";
import { FunnelView } from "./funnel-view";

/**
 * `/mark8ly/signups` — where signups stall, read from mark8ly's funnel
 * (`GET /v1/onboarding/funnel?source=mark8ly`). Reached through the tab row on
 * the mark8ly Overview.
 *
 * mark8ly is the only product, so the source is a constant: there is no
 * declarations read and no picker.
 *
 * # The 501 is the common path today, and it is not an error
 *
 * platform-api answers 501 until `FEDERATION_MARK8LY_ENDPOINTS` includes
 * `onboarding`. That is a deployment fact — nothing is broken, nothing is
 * worth retrying — so it renders as the calm parked callout with copy naming
 * THIS surface, never as an error and never as a funnel of zeroes.
 */

/**
 * Narrows a caught funnel read into the shape `resolveState` reads: a 501 gains
 * surface-specific parked copy, and every other failure keeps its status and
 * gains the source's NAME so the page says WHAT could not be read.
 */
export function onboardingReadError(caught: unknown, source: string): SurfaceError | null {
  const error = toSurfaceError(caught);
  if (error === null) return null;
  if (error.status === NOT_IMPLEMENTED) {
    return {
      ...error,
      unavailable: {
        title: ONBOARDING_UNAVAILABLE_TITLE,
        message: ONBOARDING_UNAVAILABLE_MESSAGE,
      },
    };
  }
  // The API's own words, already sanitised upstream, prefixed with the source.
  return { ...error, message: `${source}: ${error.message}` };
}

export interface OnboardingStateInput {
  readonly funnelError: unknown;
  readonly funnel: OnboardingFunnel | null;
}

/**
 * Which state the page is in.
 *
 * `rows` is `[funnel]` on a successful read and `[]` otherwise — never the
 * stage list. A funnel whose every stage is zero is a real, ready answer, and
 * a read that threw has no funnel, so nothing that looks like a count can
 * reach the page. `filtered` is false: there is nothing to narrow.
 */
export function onboardingPageState(input: OnboardingStateInput) {
  return resolveState({
    isLoading: false,
    error: onboardingReadError(input.funnelError, SIGNUPS_SOURCE),
    rows: input.funnel ? [input.funnel] : [],
    filtered: false,
  });
}

export default async function OnboardingFunnelPage() {
  let funnel: OnboardingFunnel | null = null;
  let funnelError: unknown = null;
  try {
    funnel = await fetchOnboardingFunnel(SIGNUPS_SOURCE);
  } catch (caught) {
    // Caught rather than thrown on to the error boundary: a 501 is the common
    // path on this deployment, and even a real outage has a better answer than
    // a blank screen — the page can say which product it could not read.
    funnelError = caught;
  }

  return (
    <div className="flex flex-col gap-6">
      <ConsolePageHeader
        title="Signups"
        description="Where merchants stall between signing up and finishing setup."
      />

      <ProductOverviewTabs product="mark8ly" active="signups" />

      <FunnelView
        funnel={funnel}
        source={SIGNUPS_SOURCE}
        state={onboardingPageState({ funnelError, funnel })}
        reauthReturnTo={SIGNUPS_PATH}
      />

      {/* Outside the view, and outside every `state.kind` branch: a funnel that
          will not load is exactly when an operator wants the rows. A separate
          page because it carries merchant email addresses and this one does
          not. */}
      <p className="text-sm">
        <Link className="underline underline-offset-4" href={SIGNUP_SESSIONS_PATH}>
          Sessions behind these counts
        </Link>
      </p>
    </div>
  );
}
