import { consolePath } from "@tesserix/console-core";
/** The product whose signup funnel these surfaces read — mark8ly is the only one. */
export const SIGNUPS_SOURCE = "mark8ly";

/** The funnel and the session list behind it, from the route table. */
export const SIGNUPS_PATH = consolePath("mark8ly.signups");
export const SIGNUP_SESSIONS_PATH = consolePath("mark8ly.signupSessions");

/**
 * Copy for "nothing federates onboarding here", which is NOT an error: the
 * kit's default parked-plane text points at the wrong doc, and the remedy is a
 * federation declaration. Serves platform-api's 501.
 */
export const ONBOARDING_UNAVAILABLE_TITLE = "Onboarding is not federated here";
export const ONBOARDING_UNAVAILABLE_MESSAGE =
  "No product on this deployment federates an onboarding funnel yet. Nothing " +
  "is broken and there is nothing to retry — this surface turns on when a " +
  "product declares the onboarding endpoint.";

export type OnboardingSearchParams = Record<string, string | string[] | undefined>;
