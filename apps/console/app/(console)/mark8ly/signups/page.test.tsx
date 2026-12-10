import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";

const fetchOnboardingFunnel = vi.fn();

vi.mock("@/lib/platform-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/platform-api")>()),
  fetchOnboardingFunnel: (...args: unknown[]) => fetchOnboardingFunnel(...args),
}));

import { PlatformApiError } from "@/lib/platform-api";
import type { OnboardingFunnel } from "@/lib/onboarding-funnel";
import { ONBOARDING_UNAVAILABLE_TITLE } from "./constants";
import OnboardingFunnelPage, { onboardingPageState, onboardingReadError } from "./page";

const FUNNEL: OnboardingFunnel = {
  stages: [
    { stage: "started", count: 120 },
    { stage: "completed", count: 40 },
  ],
  medianCompletionSeconds: null,
  last24h: { started: 7, completed: 2 },
  window: { from: "2026-08-01T00:00:00Z", to: "2026-08-30T00:00:00Z" },
};

const ZEROED: OnboardingFunnel = {
  ...FUNNEL,
  stages: [
    { stage: "started", count: 0 },
    { stage: "completed", count: 0 },
  ],
  last24h: { started: 0, completed: 0 },
};

function ready(funnel: OnboardingFunnel | null) {
  return onboardingPageState({ funnelError: null, funnel });
}

describe("onboardingPageState", () => {
  it("is ready for a funnel of zeroes — that is a measurement", () => {
    expect(ready(ZEROED).kind).toBe("ready");
  });

  it("is instrumentation-unavailable for a 501, not an error", () => {
    const state = onboardingPageState({
      funnelError: new PlatformApiError("no product declares an onboarding funnel", 501),
      funnel: null,
    });
    expect(state.kind).toBe("instrumentation-unavailable");
    expect(state.kind === "instrumentation-unavailable" && state.title).toBe(
      ONBOARDING_UNAVAILABLE_TITLE,
    );
  });

  it("is an error for a funnel that could not be read", () => {
    // 503 — the product was unreachable, or answered with something
    // platform-api refused to call a funnel. Never an empty funnel.
    expect(
      onboardingPageState({
        funnelError: new PlatformApiError("the funnel could not be read", 503),
        funnel: null,
      }).kind,
    ).toBe("error");
  });

  it("is never ready without a funnel to be ready about", () => {
    expect(ready(null).kind).not.toBe("ready");
  });
});

describe("onboardingReadError", () => {
  it("names the surface in the parked copy rather than reusing the generic park text", () => {
    const error = onboardingReadError(new PlatformApiError("nope", 501), "mark8ly");
    expect(error?.unavailable?.message).toContain("onboarding");
  });

  it("leaves a genuine failure's status alone", () => {
    expect(
      onboardingReadError(new PlatformApiError("boom", 503), "mark8ly")?.unavailable,
    ).toBeUndefined();
  });
});

describe("OnboardingFunnelPage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function renderPage() {
    return OnboardingFunnelPage();
  }

  it("always reads the mark8ly funnel — there is no source to choose", async () => {
    // Asserts the argument `fetchOnboardingFunnel` turns into
    // `/v1/onboarding/funnel?source=mark8ly`.
    fetchOnboardingFunnel.mockResolvedValue(FUNNEL);
    render(await renderPage());
    expect(fetchOnboardingFunnel).toHaveBeenCalledWith("mark8ly");
  });

  it("renders no source picker", async () => {
    fetchOnboardingFunnel.mockResolvedValue(FUNNEL);
    render(await renderPage());
    expect(screen.queryAllByTestId("funnel-source")).toHaveLength(0);
    expect(screen.queryByRole("navigation", { name: /source/i })).toBeNull();
  });

  it("sits under the Signups tab", async () => {
    fetchOnboardingFunnel.mockResolvedValue(FUNNEL);
    render(await renderPage());
    expect(screen.getByRole("link", { name: "Signups" }).getAttribute("aria-current")).toBe("page");
    expect(screen.getByRole("link", { name: "Overview" }).getAttribute("href")).toBe("/mark8ly");
  });

  it("renders the product's stages when the funnel was read", async () => {
    fetchOnboardingFunnel.mockResolvedValue(FUNNEL);
    render(await renderPage());
    expect(screen.getAllByTestId("funnel-stage")).toHaveLength(2);
  });

  it("renders a 501 as a parked federation, not as an empty funnel", async () => {
    fetchOnboardingFunnel.mockRejectedValue(
      new PlatformApiError("no product declares an onboarding funnel", 501),
    );
    render(await renderPage());
    expect(screen.getByText(ONBOARDING_UNAVAILABLE_TITLE)).toBeTruthy();
    expect(screen.queryAllByTestId("funnel-stage")).toHaveLength(0);
    expect(screen.queryByTestId("funnel-pulse")).toBeNull();
  });

  it("names the product it could not read when the read fails", async () => {
    fetchOnboardingFunnel.mockRejectedValue(new PlatformApiError("upstream down", 503));
    render(await renderPage());
    expect(screen.getByText(/mark8ly/)).toBeTruthy();
    expect(screen.queryAllByTestId("funnel-stage")).toHaveLength(0);
  });

  it("links the sessions behind the counts even when the funnel could not be read", async () => {
    // A funnel that will not load is exactly when an operator wants the rows.
    fetchOnboardingFunnel.mockRejectedValue(new PlatformApiError("upstream down", 503));
    render(await renderPage());
    const link = screen.getByRole("link", { name: /sessions behind these counts/i });
    expect(link.getAttribute("href")).toBe("/mark8ly/signups/sessions");
  });
});
