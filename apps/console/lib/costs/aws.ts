import {
  CostExplorerClient,
  GetCostAndUsageCommand,
  GetCostForecastCommand,
  type Expression,
  type GetCostAndUsageCommandInput,
  type GetCostAndUsageResponse,
  type GetCostForecastResponse,
} from "@aws-sdk/client-cost-explorer";
import { ListAccountsCommand, OrganizationsClient } from "@aws-sdk/client-organizations";
import { AssumeRoleCommand, STSClient } from "@aws-sdk/client-sts";
import { costWindow, type CostInputs } from "./assemble";

/**
 * The AWS reads behind the Cloud costs page, as the management account's
 * read-only cost role (COST_READER_ROLE_ARN; aws-foundation org/console-costs.tf).
 * Cost Explorer's endpoint is us-east-1 whatever the console's region.
 */

/** A stalled network (the NAT) must not hang the page: the refresh fails and the last snapshot shows. */
const requestHandler = { connectionTimeout: 3_000, requestTimeout: 8_000 };

const USAGE_ONLY: Expression = { Not: { Dimensions: { Key: "RECORD_TYPE", Values: ["Credit", "Refund", "Tax"] } } };

export async function fetchCostInputs(now: Date, roleArn: string): Promise<CostInputs> {
  const credentials = await assumeCostRole(roleArn);
  return readCostInputs(now, {
    ce: new CostExplorerClient({ region: "us-east-1", credentials, requestHandler }),
    orgs: new OrganizationsClient({ region: "us-east-1", credentials, requestHandler }),
  });
}

/** The reads themselves, on clients already holding the cost role. */
export async function readCostInputs(
  now: Date,
  { ce, orgs }: { ce: CostExplorerClient; orgs: OrganizationsClient },
): Promise<CostInputs> {
  const { start, end, months } = costWindow(now);
  const period = { Start: start, End: end };
  // Per-store estimates (Billing page): every cost in mark8ly's production account, by service.
  const mark8lyAccount = process.env.MARK8LY_PRODUCTION_ACCOUNT_ID;

  const [usage, credits, forecast, accounts, mark8lyPages] = await Promise.all([
    allPages(ce, {
      TimePeriod: period,
      Granularity: "MONTHLY",
      Metrics: ["UnblendedCost"],
      GroupBy: [
        { Type: "DIMENSION", Key: "LINKED_ACCOUNT" },
        { Type: "TAG", Key: "sst:app" },
      ],
      Filter: USAGE_ONLY,
    }),
    allPages(ce, {
      TimePeriod: period,
      Granularity: "MONTHLY",
      Metrics: ["UnblendedCost"],
      Filter: { Dimensions: { Key: "RECORD_TYPE", Values: ["Credit"] } },
    }),
    monthEndForecast(ce, now),
    listAccounts(orgs),
    mark8lyAccount
      ? allPages(ce, {
          TimePeriod: { Start: `${months[months.length - 1]}-01`, End: end },
          Granularity: "MONTHLY",
          Metrics: ["UnblendedCost"],
          GroupBy: [{ Type: "DIMENSION", Key: "SERVICE" }],
          Filter: { And: [{ Dimensions: { Key: "LINKED_ACCOUNT", Values: [mark8lyAccount] } }, USAGE_ONLY] },
        })
      : null,
  ]);
  return {
    usage,
    credits,
    forecast,
    accounts,
    ...(mark8lyAccount && mark8lyPages && { mark8lyByService: { accountId: mark8lyAccount, pages: mark8lyPages } }),
  };
}

async function assumeCostRole(roleArn: string) {
  const res = await new STSClient({ requestHandler }).send(
    new AssumeRoleCommand({ RoleArn: roleArn, RoleSessionName: "tesserix-console-costs", DurationSeconds: 900 }),
  );
  const c = res.Credentials;
  if (!c?.AccessKeyId || !c.SecretAccessKey || !c.SessionToken) throw new Error("costs: AssumeRole returned no credentials");
  return { accessKeyId: c.AccessKeyId, secretAccessKey: c.SecretAccessKey, sessionToken: c.SessionToken, expiration: c.Expiration };
}

/** Every page: Cost Explorer pages by groups once accounts × products grow. */
async function allPages(ce: CostExplorerClient, input: GetCostAndUsageCommandInput): Promise<GetCostAndUsageResponse[]> {
  const pages: GetCostAndUsageResponse[] = [];
  let token: string | undefined;
  do {
    const page = await ce.send(new GetCostAndUsageCommand({ ...input, NextPageToken: token }));
    pages.push(page);
    token = page.NextPageToken;
  } while (token);
  return pages;
}

/**
 * AWS's forecast for tomorrow to the month's end (today's cost so far is in the month to date).
 * None on a month's last day. Optional: any failure leaves the forecast blank rather than
 * failing the whole refresh.
 */
async function monthEndForecast(ce: CostExplorerClient, now: Date): Promise<GetCostForecastResponse | null> {
  const nextMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  const tomorrow = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
  if (tomorrow >= nextMonth) return null;
  try {
    return await ce.send(
      new GetCostForecastCommand({
        TimePeriod: { Start: tomorrow.toISOString().slice(0, 10), End: nextMonth.toISOString().slice(0, 10) },
        Granularity: "MONTHLY",
        Metric: "UNBLENDED_COST",
        Filter: USAGE_ONLY,
      }),
    );
  } catch (error) {
    console.warn("[costs] no forecast", { cause: error instanceof Error ? error.name : String(error) });
    return null;
  }
}

async function listAccounts(orgs: OrganizationsClient): Promise<{ id: string; name: string }[]> {
  const out: { id: string; name: string }[] = [];
  let token: string | undefined;
  do {
    const page = await orgs.send(new ListAccountsCommand({ NextToken: token }));
    for (const a of page.Accounts ?? []) if (a.Id) out.push({ id: a.Id, name: a.Name ?? a.Id });
    token = page.NextToken;
  } while (token);
  return out;
}
