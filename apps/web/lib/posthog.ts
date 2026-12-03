"use client";

import posthog, { type CaptureResult } from "posthog-js";

// Campaign attribution is the only query data worth keeping. Any other
// parameter (tokens, session ids, emails in links) is dropped in the browser
// before the event is sent.
const KEEP_PARAMS = new Set([
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
  "gclid",
  "fbclid",
  "ref",
]);

const URL_KEY = /url|pathname|referrer/i;

/** Drops non-attribution query parameters and the hash from same-site URLs. */
export function scrubUrl(value: string, origin: string): string {
  if (value.startsWith("/")) {
    const url = new URL(value, origin);
    return scrubUrl(url.toString(), origin).slice(origin.length);
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return value;
  }
  if (url.origin !== origin) return value;
  for (const key of [...url.searchParams.keys()]) {
    if (!KEEP_PARAMS.has(key)) url.searchParams.delete(key);
  }
  url.hash = "";
  return url.toString();
}

function scrubProps(props: Record<string, unknown> | undefined, origin: string): void {
  if (!props) return;
  for (const [key, value] of Object.entries(props)) {
    if (typeof value === "string" && URL_KEY.test(key)) props[key] = scrubUrl(value, origin);
  }
}

/** before_send hook: scrubs every URL-like property, including $set/$set_once. */
export function scrubEvent(
  event: CaptureResult | null,
  origin: string = window.location.origin,
): CaptureResult | null {
  if (!event) return event;
  scrubProps(event.properties, origin);
  scrubProps(event.$set, origin);
  scrubProps(event.$set_once, origin);
  return event;
}

/**
 * Starts PostHog once, cookieless, and tags every event with `site` so the
 * company site, blog and docs can share one PostHog project. A no-op when
 * already started.
 */
export function initPostHog(key: string, host: string, site: string): void {
  if (posthog.__loaded) return;
  posthog.init(key, {
    api_host: host,
    person_profiles: "identified_only",
    capture_pageview: "history_change",
    capture_pageleave: true,
    // Element text can carry names typed into forms; page views only.
    autocapture: false,
    disable_session_recording: true,
    disable_surveys: true,
    // Bundled SDK: no extra script host for the CSP to allow.
    disable_external_dependency_loading: true,
    // No cookies or browser storage; PostHog counts visitors with a
    // daily-salted server-side hash. "Enable cookieless tracking" is on in
    // the tesserix PostHog project.
    cookieless_mode: "always",
    before_send: scrubEvent,
  });
  posthog.register({ site });
}
