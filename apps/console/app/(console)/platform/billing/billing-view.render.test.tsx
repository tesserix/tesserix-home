import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";

vi.mock("./actions", () => ({
  cutAiAction: vi.fn(),
  restoreAiAction: vi.fn(),
  offlineAction: vi.fn(),
  restoreOfflineAction: vi.fn(),
  stopSpendAction: vi.fn(),
  resumeSpendAction: vi.fn(),
  freezeAction: vi.fn(),
  restoreAllAction: vi.fn(),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
import type { CostSnapshot } from "@/lib/costs/assemble";
import type { BillingApp } from "@/lib/app-costs/registry";
import userEvent from "@testing-library/user-event";
import { BillingView } from "./billing-view";

const SNAPSHOT: CostSnapshot = {
  generatedAt: "2027-01-01T06:00:00.000Z",
  months: ["2026-07", "2026-08", "2026-09", "2026-10", "2026-11", "2026-12"],
  currentMonth: "2027-01",
  untaggedMonths: [],
  rows: [
    { accountId: "326820228159", accountName: "clients", product: "yes-hospital", months: { "2026-12": 4 }, monthToDate: 1.5 },
    { accountId: "326820228159", accountName: "clients", product: null, months: { "2026-12": 2 }, monthToDate: 0.5 },
    { accountId: "838547582458", accountName: "production", product: "mark8ly", months: { "2026-12": 120 }, monthToDate: 60 },
  ],
  totals: {},
  monthToDate: 62,
  lastMonth: 126,
  forecast: null,
  credits: {},
};

const app = (over: Partial<BillingApp> & Pick<BillingApp, "id" | "name" | "kind" | "accountId">): BillingApp => ({
  clientName: null,
  costKey: over.id,
  aiProduct: null,
  production: true,
  aiCapUsd: null,
  hostingFeeUsd: null,
  gatewayActor: null,
  offlineTarget: null,
  stopTarget: null,
  ...over,
});

const APPS: BillingApp[] = [
  app({ id: "yes-hospital", name: "YES Hospital", kind: "client", clientName: "YES Hospital & Research Centre", accountId: "326820228159" }),
  app({ id: "mark8ly-production", name: "mark8ly", kind: "tesserix", accountId: "838547582458", costKey: "mark8ly", gatewayActor: "mark8ly-api-production" }),
];

const AI = [{ key: "mark8ly-api-production", requests: 10, tokens: { input: 0, output: 0, cachedInput: 0 }, costUsd: 3.25, errors: 0, blocked: 0 }];

const ok = { state: "ok" as const, snapshot: SNAPSHOT, fetchedAt: SNAPSHOT.generatedAt, stale: false };

/** The Client apps and Tesserix apps tables sit on tabs: open the right one, then return its table. */
function table(name: "Client apps" | "Tesserix apps"): HTMLElement {
  const tab = screen.getByRole("tab", { name: new RegExp(name) });
  if (tab.getAttribute("aria-selected") !== "true") fireEvent.click(tab);
  return screen.getByRole("table", { name });
}

describe("BillingView", () => {
  it("lines up both tables' columns, with money headers over their right-aligned figures", () => {
    render(<BillingView result={ok} apps={APPS} ai={AI} />);
    const widths = (["Client apps", "Tesserix apps"] as const).map((name) => {
      const t = table(name);
      expect(t).toHaveClass("table-fixed");
      expect(within(t).getByRole("columnheader", { name: "Hosting · to date" })).toHaveClass("text-right");
      expect(within(t).getByRole("columnheader", { name: "App" })).not.toHaveClass("text-right");
      return within(t).getAllByRole("columnheader").map((h) => h.className);
    });
    expect(widths[0]).toEqual(widths[1]);
  });

  it("puts client apps and Tesserix apps on their own tabs, client apps first", async () => {
    render(<BillingView result={ok} apps={APPS} ai={AI} />);
    const tabs = within(screen.getByRole("tablist", { name: "Apps" })).getAllByRole("tab");
    expect(tabs.map((t) => t.textContent)).toEqual(["Client apps 1", "Tesserix apps 1"]);
    expect(screen.getAllByRole("table").map((t) => t.getAttribute("aria-label"))).toEqual(["Client apps"]);
    await userEvent.click(screen.getByRole("tab", { name: /Tesserix apps/ }));
    expect(screen.getAllByRole("table").map((t) => t.getAttribute("aria-label"))).toEqual(["Tesserix apps"]);
  });

  it("shows a client app's hosting, its share of the clients account and the total, in USD", () => {
    render(<BillingView result={ok} apps={APPS} ai={AI} />);
    const row = within(table("Client apps")).getByText("YES Hospital").closest("tr")!;
    expect(row).toHaveTextContent("YES Hospital & Research Centre");
    expect(row).toHaveTextContent("$1.50"); // hosting this month
    expect(row).toHaveTextContent("$4.00"); // hosting last month
    expect(row).toHaveTextContent("$0.50"); // shared share this month
    expect(row).toHaveTextContent("$2.00"); // total this month
    expect(row).toHaveTextContent("Running");
  });

  it("shows AI for the last 30 days, and a dash for an app without AI", () => {
    render(<BillingView result={ok} apps={APPS} ai={AI} />);
    expect(within(table("Tesserix apps")).getByText("mark8ly").closest("tr")).toHaveTextContent("$3.25");
    expect(within(table("Client apps")).getByText("YES Hospital").closest("tr")).toHaveTextContent("—");
  });

  it("still shows hosting when AI usage is unavailable", () => {
    render(<BillingView result={ok} apps={APPS} ai="unavailable" />);
    const row = within(table("Tesserix apps")).getByText("mark8ly").closest("tr")!;
    expect(row).toHaveTextContent("unavailable");
    expect(row).toHaveTextContent("$60.00");
  });

  it("links each app to its Cloud costs rows", () => {
    render(<BillingView result={ok} apps={APPS} ai={AI} />);
    expect(screen.getByRole("link", { name: "YES Hospital" })).toHaveAttribute(
      "href",
      "/platform/costs?account=326820228159&product=yes-hospital",
    );
  });

  it("labels the figures as estimates with the time they were read", () => {
    render(<BillingView result={ok} apps={APPS} ai={AI} />);
    expect(screen.getByText(/Estimates.*2027-01-01 06:00 UTC/)).toBeInTheDocument();
  });

  it("shows the not-connected state, not an empty table", () => {
    render(<BillingView result={{ state: "not-configured" }} apps={APPS} ai={AI} />);
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.getByText("Cloud costs aren't connected yet")).toBeInTheDocument();
  });

  it("shows the read failure, not an empty table", () => {
    render(<BillingView result={{ state: "unavailable" }} apps={APPS} ai={AI} />);
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.getByText(/Couldn't read costs from AWS/)).toBeInTheDocument();
  });

  it("shows the registry read failure, not the generic error page", () => {
    render(<BillingView result={ok} apps="unavailable" ai={AI} />);
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.getByText(/Couldn't read the app list/)).toBeInTheDocument();
  });

  it("explains a month without product tags instead of showing $0.00 hosting as fact", () => {
    const untagged = { ...ok, snapshot: { ...SNAPSHOT, untaggedMonths: [SNAPSHOT.currentMonth] } };
    render(<BillingView result={untagged} apps={APPS} ai={AI} />);
    expect(screen.getByText(/No product tags in this month's bill yet/)).toBeInTheDocument();
  });

  it("labels the month's total as an estimate", () => {
    render(<BillingView result={ok} apps={APPS} ai={AI} />);
    expect(screen.getByText("This month, all apps (estimate)")).toBeInTheDocument();
    for (const name of ["Client apps", "Tesserix apps"] as const) {
      expect(within(table(name)).getByRole("columnheader", { name: "Total · to date (estimate)" })).toBeInTheDocument();
    }
  });

  it("shows a capped app's use of its cap, and warns near it", () => {
    const capped = [{ ...APPS[0], gatewayActor: "yes-api", aiCapUsd: 50 }, APPS[1]];
    const ai = [...AI, { ...AI[0], key: "yes-api", costUsd: 41 }];
    render(<BillingView result={ok} apps={capped} ai={ai} />);
    const row = within(table("Client apps")).getByText("YES Hospital").closest("tr")!;
    expect(row).toHaveTextContent("$41.00 of $50.00 (82%)");
    expect(row).toHaveTextContent("near cap");
  });

  it("shows who cut an app's AI, when and why", () => {
    const switches = [{ appId: "mark8ly-production", switch: "cut-ai" as const, actor: "Mahesh", reason: "runaway agent loop", appliedAt: "2027-01-01T05:00:00.000Z", state: "on" as const, steps: [] }];
    render(<BillingView result={ok} apps={APPS} ai={AI} switches={switches} />);
    const row = within(table("Tesserix apps")).getByText("mark8ly").closest("tr")!;
    expect(row).toHaveTextContent("AI cut");
    expect(row).toHaveTextContent("Mahesh · 2027-01-01 05:00 UTC · runaway agent loop");
    expect(screen.getByText("Apps switched off").parentElement!.parentElement).toHaveTextContent("1");
  });

  it("names the monthly cap when it cut an app", () => {
    const switches = [{ appId: "mark8ly-production", switch: "cut-ai" as const, actor: "system:ai-cap", reason: "monthly AI cap of $50.00 reached", appliedAt: "2027-01-01T05:00:00.000Z", state: "on" as const, steps: [] }];
    render(<BillingView result={ok} apps={APPS} ai={AI} switches={switches} />);
    expect(within(table("Tesserix apps")).getByText("AI cut by the monthly cap")).toBeInTheDocument();
  });

  it("offers no switches without kill-switch", () => {
    render(<BillingView result={ok} apps={APPS} ai={AI} />);
    for (const name of ["Client apps", "Tesserix apps"] as const) {
      expect(within(table(name)).queryByRole("button", { name: /Cut AI|Restore AI/ })).toBeNull();
    }
  });

  it("offers Cut AI for an app with a caller, and explains why not for one without", () => {
    render(<BillingView result={ok} apps={APPS} ai={AI} canSwitch />);
    expect(within(table("Client apps")).getByText("no AI caller")).toBeInTheDocument();
    expect(within(table("Tesserix apps")).getByRole("button", { name: "Cut AI…" })).toBeEnabled();
  });

  it("offers Restore AI for a cut app", () => {
    const switches = [{ appId: "mark8ly-production", switch: "cut-ai" as const, actor: "Mahesh", reason: "runaway agent loop", appliedAt: "2027-01-01T05:00:00.000Z", state: "on" as const, steps: [] }];
    render(<BillingView result={ok} apps={APPS} ai={AI} switches={switches} canSwitch />);
    expect(within(table("Tesserix apps")).getByRole("button", { name: "Restore AI…" })).toBeEnabled();
  });

  it("asks for a reason and, for production, the typed id before it cuts", () => {
    render(<BillingView result={ok} apps={APPS} ai={AI} canSwitch />);
    fireEvent.click(within(table("Tesserix apps")).getByRole("button", { name: "Cut AI…" }));
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent("Block mark8ly-api-production at the AI gateway; its calls get 403 within a minute.");
    const confirm = within(dialog).getByRole("button", { name: "Cut AI" });
    expect(confirm).toBeDisabled();
    fireEvent.change(within(dialog).getByLabelText("Reason"), { target: { value: "runaway agent loop" } });
    expect(confirm).toBeDisabled();
    fireEvent.change(within(dialog).getByLabelText("Type mark8ly-production to confirm"), { target: { value: "mark8ly-production" } });
    expect(confirm).toBeEnabled();
  });

  it("offers allow over cap for a cut, capped app even when usage is unavailable", () => {
    const capped = [{ ...APPS[0], gatewayActor: "yes-api", aiCapUsd: 50 }, APPS[1]];
    const switches = [{ appId: "yes-hospital", switch: "cut-ai" as const, actor: "system:ai-cap", reason: "monthly AI cap of $50.00 reached", appliedAt: "2027-01-01T05:00:00.000Z", state: "on" as const, steps: [] }];
    render(<BillingView result={ok} apps={capped} ai="unavailable" switches={switches} canSwitch />);
    fireEvent.click(screen.getByRole("button", { name: "Restore AI…" }));
    expect(within(screen.getByRole("dialog")).getByLabelText("Allow over cap this month")).toBeInTheDocument();
  });

  it("says status is unknown and offers no switches when switches can't be read", () => {
    render(<BillingView result={ok} apps={APPS} ai={AI} switches="unavailable" canSwitch />);
    for (const name of ["Client apps", "Tesserix apps"] as const) {
      expect(within(table(name)).getByText("Status unknown")).toBeInTheDocument();
    }
    for (const name of ["Client apps", "Tesserix apps"] as const) {
      expect(within(table(name)).queryByRole("button", { name: /Cut AI|Restore AI/ })).toBeNull();
    }
    expect(screen.getByText("Apps switched off").parentElement!.parentElement).toHaveTextContent("unknown");
  });

  describe("Offline", () => {
    const wired = [APPS[0], { ...APPS[1], offlineTarget: "maintenance:mark8ly:production" }];
    const describeOffline = { "mark8ly-production": "Turn on mark8ly's production maintenance for storefront, admin and onboarding" };
    const at = "2027-01-01T05:00:00.000Z";

    it("shows every active switch in the status, with who, when and why", () => {
      const switches = [
        { appId: "mark8ly-production", switch: "cut-ai" as const, actor: "Mahesh", reason: "runaway agent loop", appliedAt: at, state: "on" as const, steps: [] },
        { appId: "mark8ly-production", switch: "offline" as const, actor: "Samyak", reason: "storefront incident", appliedAt: at, state: "on" as const, steps: [] },
      ];
      render(<BillingView result={ok} apps={wired} ai={AI} switches={switches} />);
      const row = within(table("Tesserix apps")).getByText("mark8ly").closest("tr")!;
      expect(row).toHaveTextContent("Offline · AI cut");
      expect(row).toHaveTextContent("Samyak · 2027-01-01 05:00 UTC · storefront incident");
      expect(row).toHaveTextContent("Mahesh · 2027-01-01 05:00 UTC · runaway agent loop");
      expect(screen.getByText("Apps switched off").parentElement!.parentElement).toHaveTextContent("1");
    });

    it("offers Offline beside Cut AI, and Restore for the active one", () => {
      const switches = [{ appId: "mark8ly-production", switch: "offline" as const, actor: "Samyak", reason: "storefront incident", appliedAt: at, state: "on" as const, steps: [] }];
      render(<BillingView result={ok} apps={wired} ai={AI} switches={switches} canSwitch offlineDescriptions={describeOffline} />);
      const row = within(table("Tesserix apps")).getByText("mark8ly").closest("tr")!;
      expect(within(row).getByRole("button", { name: "Cut AI…" })).toBeEnabled();
      expect(within(row).getByRole("button", { name: "Bring back online…" })).toBeEnabled();
    });

    it("says not wired for an app without an offline target", () => {
      render(<BillingView result={ok} apps={wired} ai={AI} canSwitch offlineDescriptions={describeOffline} />);
      const row = within(table("Client apps")).getByText("YES Hospital").closest("tr")!;
      expect(row).toHaveTextContent("Offline not wired");
      expect(within(row).queryByRole("button", { name: /Offline/ })).toBeNull();
    });

    it("says what Offline will do, and asks for a reason and the typed id", () => {
      render(<BillingView result={ok} apps={wired} ai={AI} canSwitch offlineDescriptions={describeOffline} />);
      fireEvent.click(within(table("Tesserix apps")).getByRole("button", { name: "Take offline…" }));
      const dialog = screen.getByRole("dialog");
      expect(dialog).toHaveTextContent("Turn on mark8ly's production maintenance for storefront, admin and onboarding");
      const confirm = within(dialog).getByRole("button", { name: "Take offline" });
      fireEvent.change(within(dialog).getByLabelText("Reason"), { target: { value: "storefront incident" } });
      expect(confirm).toBeDisabled();
      fireEvent.change(within(dialog).getByLabelText("Type mark8ly-production to confirm"), { target: { value: "mark8ly-production" } });
      expect(confirm).toBeEnabled();
    });

    it("says when maintenance was turned off elsewhere while Offline is on", () => {
      const switches = [{ appId: "mark8ly-production", switch: "offline" as const, actor: "Samyak", reason: "storefront incident", appliedAt: at, state: "on" as const, steps: [] }];
      render(<BillingView result={ok} apps={wired} ai={AI} switches={switches} offlineDrift={["mark8ly-production"]} />);
      const row = within(table("Tesserix apps")).getByText("mark8ly").closest("tr")!;
      expect(row).toHaveTextContent("Offline (maintenance was turned off elsewhere; restore to clear)");
    });

    it("keeps the dialog open to show a restore's notice", async () => {
      const { restoreOfflineAction } = await import("./actions");
      vi.mocked(restoreOfflineAction).mockResolvedValue({ ok: true, notice: "Restored. mark8ly's maintenance was changed since, so it is still on." });
      const switches = [{ appId: "mark8ly-production", switch: "offline" as const, actor: "Samyak", reason: "storefront incident", appliedAt: at, state: "on" as const, steps: [] }];
      render(<BillingView result={ok} apps={wired} ai={AI} switches={switches} canSwitch offlineDescriptions={describeOffline} />);
      fireEvent.click(within(table("Tesserix apps")).getByRole("button", { name: "Bring back online…" }));
      const dialog = screen.getByRole("dialog");
      fireEvent.change(within(dialog).getByLabelText("Reason"), { target: { value: "incident resolved now" } });
      fireEvent.change(within(dialog).getByLabelText("Type mark8ly-production to confirm"), { target: { value: "mark8ly-production" } });
      fireEvent.click(within(dialog).getByRole("button", { name: "Bring back online" }));
      expect(await within(dialog).findByText(/maintenance was changed since/)).toBeInTheDocument();
    });
  });
  describe("Stop spend", () => {
    const wired = [
      { ...APPS[0], stopTarget: "lambda:yes-hospital:production" },
      {
        ...APPS[1],
        id: "mark8ly-development",
        production: false,
        offlineTarget: "maintenance:mark8ly:development",
        stopTarget: "dev-runtime:mark8ly",
      },
    ];
    const stopDescriptions = {
      "mark8ly-development":
        "Stop mark8ly development (ECS to 0, Lambda concurrency 0, saved by its dev-runtime workflow), and show the offline page",
    };
    const offlineDescriptions = {
      "mark8ly-development": "Turn on mark8ly's development maintenance",
    };
    const at = "2027-01-01T05:00:00.000Z";
    const sw = (
      kind: "cut-ai" | "offline" | "stop-spend",
      over: Partial<{
        state: "on" | "partial" | "applying";
        steps: { name: string; ok: boolean; detail?: string }[];
      }> = {},
    ) => ({
      appId: "mark8ly-development",
      switch: kind,
      actor: "Mahesh",
      reason: "over budget this month",
      appliedAt: at,
      state: "on" as const,
      steps: [],
      ...over,
    });
    const row = () =>
      within(table("Tesserix apps"))
        .getByText("mark8ly")
        .closest("tr")!;

    it("reads Stop requested for a dev runtime, whose stop runs in a workflow", () => {
      const { unmount } = render(<BillingView result={ok} apps={wired} ai={AI} switches={[sw("offline"), sw("stop-spend")]} />);
      expect(row()).toHaveTextContent("Stop requested");
      unmount();
      render(<BillingView result={ok} apps={wired} ai={AI} switches={[sw("cut-ai"), sw("offline"), sw("stop-spend")]} />);
      expect(row()).toHaveTextContent("Stop requested · AI cut");
    });

    it("keeps AI cut in the status while a stop is partial", () => {
      const partial = sw("stop-spend", { state: "partial", steps: [{ name: "images", ok: false, detail: "TooManyRequestsException" }] });
      render(<BillingView result={ok} apps={wired} ai={AI} switches={[sw("cut-ai"), sw("offline"), partial]} />);
      expect(row()).toHaveTextContent("Partially switched: images (TooManyRequestsException) · AI cut");
    });

    // Stopped and Frozen are for stops the console made itself (Lambda concurrency), not a dispatched workflow.
    const lambda = [wired[0], { ...wired[1], stopTarget: "lambda:mark8ly:development" }];

    it("reads Stopped while spend is stopped, the offline page implied", () => {
      render(<BillingView result={ok} apps={lambda} ai={AI} switches={[sw("offline"), sw("stop-spend")]} />);
      expect(row()).toHaveTextContent("Stopped");
      expect(row()).not.toHaveTextContent("Offline ·");
    });

    it("reads Frozen with spend stopped and AI cut", () => {
      render(<BillingView result={ok} apps={lambda} ai={AI} switches={[sw("cut-ai"), sw("offline"), sw("stop-spend")]} />);
      expect(row()).toHaveTextContent("Frozen");
    });

    it("names the failed step of a partial stop, and says unknown for one that never finished", () => {
      const partial = sw("stop-spend", {
        state: "partial",
        steps: [
          { name: "server", ok: true },
          { name: "images", ok: false, detail: "TooManyRequestsException" },
        ],
      });
      const { unmount } = render(<BillingView result={ok} apps={wired} ai={AI} switches={[sw("offline"), partial]} />);
      expect(row()).toHaveTextContent("Partially switched: images (TooManyRequestsException)");
      unmount();
      render(<BillingView result={ok} apps={wired} ai={AI} switches={[sw("offline"), sw("stop-spend", { state: "applying" })]} />);
      expect(row()).toHaveTextContent("Partially switched (unknown)");
    });

    it("points a stopped dev runtime at mark8ly's runs", () => {
      render(<BillingView result={ok} apps={wired} ai={AI} switches={[sw("offline"), sw("stop-spend")]} />);
      expect(row()).toHaveTextContent("The stop runs in mark8ly's dev-runtime workflow; its runs are on mark8ly › Maintenance.");
    });

    it("offers Stop spend and Full freeze, and Restore everything once something is on", () => {
      const { unmount } = render(
        <BillingView
          result={ok}
          apps={wired}
          ai={AI}
          canSwitch
          stopDescriptions={stopDescriptions}
          offlineDescriptions={offlineDescriptions}
        />,
      );
      expect(within(row()).getByRole("button", { name: "Stop spend…" })).toBeEnabled();
      expect(within(row()).getByRole("button", { name: "Full freeze…" })).toBeEnabled();
      expect(within(row()).queryByRole("button", { name: "Restore everything…" })).toBeNull();
      unmount();
      render(
        <BillingView
          result={ok}
          apps={wired}
          ai={AI}
          switches={[sw("offline"), sw("stop-spend")]}
          canSwitch
          stopDescriptions={stopDescriptions}
          offlineDescriptions={offlineDescriptions}
        />,
      );
      expect(within(row()).getByRole("button", { name: "Resume spend…" })).toBeEnabled();
      expect(within(row()).queryByRole("button", { name: "Full freeze…" })).toBeNull();
      expect(within(row()).getByRole("button", { name: "Restore everything…" })).toBeEnabled();
    });

    it("says Stop spend isn't wired for an app without a described target", () => {
      render(
        <BillingView
          result={ok}
          apps={wired}
          ai={AI}
          canSwitch
          stopDescriptions={stopDescriptions}
          offlineDescriptions={offlineDescriptions}
        />,
      );
      const yes = within(table("Client apps"))
        .getByText("YES Hospital")
        .closest("tr")!;
      expect(yes).toHaveTextContent("Stop spend not wired");
      expect(within(yes).queryByRole("button", { name: /Stop spend|Full freeze/ })).toBeNull();
    });

    it("says exactly what Stop spend will do", () => {
      render(
        <BillingView
          result={ok}
          apps={wired}
          ai={AI}
          canSwitch
          stopDescriptions={stopDescriptions}
          offlineDescriptions={offlineDescriptions}
        />,
      );
      fireEvent.click(within(row()).getByRole("button", { name: "Stop spend…" }));
      expect(screen.getByRole("dialog")).toHaveTextContent(
        "Stop mark8ly development (ECS to 0, Lambda concurrency 0, saved by its dev-runtime workflow), and show the offline page. Data is kept.",
      );
    });
  });
});
