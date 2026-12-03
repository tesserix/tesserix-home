import { afterEach, describe, expect, it, vi } from "vitest";
import type { CaptureResult } from "posthog-js";

const ph = vi.hoisted(() => ({ __loaded: false, init: vi.fn(), register: vi.fn() }));
vi.mock("posthog-js", () => ({ default: ph }));

import { initPostHog, scrubEvent, scrubUrl } from "./posthog";

const ORIGIN = "https://tesserix.app";

afterEach(() => {
  ph.__loaded = false;
  vi.clearAllMocks();
});

describe("scrubUrl", () => {
  it("keeps campaign parameters and drops everything else", () => {
    expect(scrubUrl(`${ORIGIN}/contact?utm_source=li&token=secret&email=a@b.c#x`, ORIGIN)).toBe(
      `${ORIGIN}/contact?utm_source=li`,
    );
  });

  it("scrubs a bare pathname without making it absolute", () => {
    expect(scrubUrl("/pricing?session=abc", ORIGIN)).toBe("/pricing");
  });

  it("leaves other sites and non-URLs alone", () => {
    expect(scrubUrl("https://www.linkedin.com/feed?x=1", ORIGIN)).toBe("https://www.linkedin.com/feed?x=1");
    expect(scrubUrl("$direct", ORIGIN)).toBe("$direct");
  });
});

describe("scrubEvent", () => {
  it("scrubs URL properties, including $set and $set_once", () => {
    const event = {
      event: "$pageview",
      properties: { $current_url: `${ORIGIN}/a?code=c`, other: "/a?code=c" },
      $set: { $current_url: `${ORIGIN}/b?token=t` },
      $set_once: { $initial_current_url: `${ORIGIN}/c?utm_campaign=x&id=1` },
    } as unknown as CaptureResult;
    const out = scrubEvent(event, ORIGIN)!;
    expect(out.properties.$current_url).toBe(`${ORIGIN}/a`);
    expect(out.properties.other).toBe("/a?code=c");
    expect(out.$set!.$current_url).toBe(`${ORIGIN}/b`);
    expect(out.$set_once!.$initial_current_url).toBe(`${ORIGIN}/c?utm_campaign=x`);
  });
});

describe("initPostHog", () => {
  it("starts cookieless without autocapture or recordings and tags the site", () => {
    initPostHog("phc_test", "https://eu.i.posthog.com", "company");
    expect(ph.init).toHaveBeenCalledOnce();
    expect(ph.init.mock.calls[0]![1]).toMatchObject({
      api_host: "https://eu.i.posthog.com",
      cookieless_mode: "always",
      autocapture: false,
      disable_session_recording: true,
      disable_external_dependency_loading: true,
    });
    expect(ph.register).toHaveBeenCalledWith({ site: "company" });
  });

  it("does not start twice", () => {
    ph.__loaded = true;
    initPostHog("phc_test", "https://eu.i.posthog.com", "company");
    expect(ph.init).not.toHaveBeenCalled();
  });
});
