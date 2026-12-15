import { afterEach, describe, expect, it, vi } from "vitest";
import type { CostExplorerClient, GetCostAndUsageCommandInput } from "@aws-sdk/client-cost-explorer";
import type { OrganizationsClient } from "@aws-sdk/client-organizations";
import { readCostInputs } from "./aws";

const NOW = new Date("2026-12-15T10:00:00Z");
const PROD = "838547582458";

/** Fake clients: Cost Explorer answers every query with one empty page, and pages a by-SERVICE query once. */
function fakes() {
  const sent: { name: string; input: GetCostAndUsageCommandInput }[] = [];
  const ce = {
    send: vi.fn(async (cmd: { constructor: { name: string }; input: GetCostAndUsageCommandInput }) => {
      sent.push({ name: cmd.constructor.name, input: cmd.input });
      const bySvc = cmd.input.GroupBy?.[0]?.Key === "SERVICE";
      return bySvc && !cmd.input.NextPageToken ? { ResultsByTime: [], NextPageToken: "p2" } : { ResultsByTime: [] };
    }),
  } as unknown as CostExplorerClient;
  const orgs = { send: vi.fn(async () => ({ Accounts: [{ Id: PROD, Name: "production" }] })) } as unknown as OrganizationsClient;
  return { ce, orgs, sent };
}

afterEach(() => vi.unstubAllEnvs());

describe("readCostInputs", () => {
  it("doesn't ask for mark8ly's costs by service when the account isn't configured", async () => {
    vi.stubEnv("MARK8LY_PRODUCTION_ACCOUNT_ID", "");
    const { ce, orgs, sent } = fakes();
    const out = await readCostInputs(NOW, { ce, orgs });
    expect(sent.some((s) => s.input.GroupBy?.[0]?.Key === "SERVICE")).toBe(false);
    expect(out.mark8lyByService).toBeUndefined();
  });

  it("reads the account's usage by service for last month and this month, every page", async () => {
    vi.stubEnv("MARK8LY_PRODUCTION_ACCOUNT_ID", PROD);
    const { ce, orgs, sent } = fakes();
    const out = await readCostInputs(NOW, { ce, orgs });
    const bySvc = sent.filter((s) => s.input.GroupBy?.[0]?.Key === "SERVICE");
    expect(bySvc).toHaveLength(2);
    expect(bySvc[1].input.NextPageToken).toBe("p2");
    expect(bySvc[0].input).toMatchObject({
      TimePeriod: { Start: "2026-11-01", End: "2026-12-16" },
      Granularity: "MONTHLY",
      Metrics: ["UnblendedCost"],
      GroupBy: [{ Type: "DIMENSION", Key: "SERVICE" }],
      Filter: {
        And: [
          { Dimensions: { Key: "LINKED_ACCOUNT", Values: [PROD] } },
          { Not: { Dimensions: { Key: "RECORD_TYPE", Values: ["Credit", "Refund", "Tax"] } } },
        ],
      },
    });
    expect(out.mark8lyByService).toEqual({ accountId: PROD, pages: [{ ResultsByTime: [], NextPageToken: "p2" }, { ResultsByTime: [] }] });
    expect(out.accounts).toEqual([{ id: PROD, name: "production" }]);
  });
});
