// The Billing page's Stop spend (docs/superpowers/plans/2027-01-01-billing-kill-switches-4.md).
// An app's stop_target picks the driver: an SST app's tagged Lambda functions, set to
// reserved concurrency 0, or mark8ly's snapshotted development runtime.
import {
  DeleteFunctionConcurrencyCommand,
  GetFunctionConcurrencyCommand,
  LambdaClient,
  PutFunctionConcurrencyCommand,
} from "@aws-sdk/client-lambda";
import { GetResourcesCommand, ResourceGroupsTaggingAPIClient } from "@aws-sdk/client-resource-groups-tagging-api";
import type { SwitchStep } from "@/lib/app-costs/registry";
import type { DevRuntimeAction } from "@/lib/dev-runtime";
import { assumeSwitchRole, requestHandler } from "./switch-role";

/** A refusal the operator can act on; its message is shown as is. */
export class StopSpendRefused extends Error {}

export interface StopSpendDriver {
  describe(): string;
  /** Reads what it will change, before changing anything. Stored as saved_state. */
  snapshot(): Promise<unknown>;
  /** One outcome per resource; never throws for a single resource's failure. */
  stop(saved: unknown): Promise<SwitchStep[]>;
  /** Puts back `saved` for the resources whose stop didn't fail. */
  restore(saved: unknown, applied: readonly SwitchStep[]): Promise<SwitchStep[]>;
}

type Sender = { send(command: unknown): Promise<unknown> };

export interface StopSpendDeps {
  lambda(accountId: string): Promise<Sender>;
  tagging(accountId: string): Promise<Sender>;
  dispatchDevRuntime(action: DevRuntimeAction): Promise<void>;
}

const REGION = "ap-south-1";

const defaultDeps: StopSpendDeps = {
  lambda: async (accountId) => new LambdaClient({ region: REGION, credentials: await assumeSwitchRole(accountId), requestHandler }),
  tagging: async (accountId) =>
    new ResourceGroupsTaggingAPIClient({ region: REGION, credentials: await assumeSwitchRole(accountId), requestHandler }),
  dispatchDevRuntime: (action) => import("@/lib/dev-runtime").then((m) => m.dispatchDevRuntime(action)),
};

const LAMBDA = /^lambda:([a-z0-9-]+):([a-z0-9-]+)$/;
// Runs only during deploys; blocking it would break the next deploy.
const LEFT_ALONE = /RevalidationSeeder/;

export function stopSpendDriver(target: string, accountId: string, deps: StopSpendDeps = defaultDeps): StopSpendDriver {
  const m = LAMBDA.exec(target);
  if (m) return lambdaDriver(m[1], m[2], accountId, deps);
  // dispatchDevRuntime is mark8ly's workflow only.
  if (target === "dev-runtime:mark8ly") return devRuntimeDriver(deps);
  throw new Error(`stop-spend: unknown stop target ${JSON.stringify(target)}`);
}

interface LambdaSaved {
  functions: { name: string; reserved: number | null }[];
}

const failed = (name: string, cause: unknown): SwitchStep => ({
  name,
  ok: false,
  detail: cause instanceof Error ? cause.name : "unknown",
});

function lambdaDriver(app: string, stage: string, accountId: string, deps: StopSpendDeps): StopSpendDriver {
  // One at a time: three or so functions, and no burst against Lambda's control-plane rate.
  async function each(names: string[], call: (name: string) => Promise<unknown>) {
    const steps: SwitchStep[] = [];
    for (const name of names) {
      try {
        await call(name);
        steps.push({ name, ok: true });
      } catch (cause) {
        steps.push(failed(name, cause));
      }
    }
    return steps;
  }
  return {
    describe: () =>
      `Set reserved concurrency 0 on ${app}'s ${stage} Lambda functions (the revalidation seeder excepted) in account ${accountId}, and show the offline page`,
    async snapshot(): Promise<LambdaSaved> {
      const tagging = await deps.tagging(accountId);
      const names: string[] = [];
      let token: string | undefined;
      do {
        const page = (await tagging.send(
          new GetResourcesCommand({
            TagFilters: [
              { Key: "sst:app", Values: [app] },
              { Key: "sst:stage", Values: [stage] },
            ],
            ResourceTypeFilters: ["lambda:function"],
            ...(token ? { PaginationToken: token } : {}),
          }),
        )) as { ResourceTagMappingList?: { ResourceARN?: string }[]; PaginationToken?: string };
        for (const r of page.ResourceTagMappingList ?? []) {
          const name = r.ResourceARN?.split(":")[6];
          if (name && !LEFT_ALONE.test(name)) names.push(name);
        }
        token = page.PaginationToken || undefined;
      } while (token);
      if (names.length === 0) throw new StopSpendRefused(`No functions tagged sst:app=${app} were found.`);
      const lambda = await deps.lambda(accountId);
      const functions: LambdaSaved["functions"] = [];
      for (const name of names) {
        const res = (await lambda.send(new GetFunctionConcurrencyCommand({ FunctionName: name }))) as {
          ReservedConcurrentExecutions?: number;
        };
        functions.push({ name, reserved: res.ReservedConcurrentExecutions ?? null });
      }
      return { functions };
    },
    async stop(saved) {
      const lambda = await deps.lambda(accountId);
      return each(
        (saved as LambdaSaved).functions.map((f) => f.name),
        (name) => lambda.send(new PutFunctionConcurrencyCommand({ FunctionName: name, ReservedConcurrentExecutions: 0 })),
      );
    },
    async restore(saved, applied) {
      // A function whose stop failed was never changed. One with no step at all (the stop
      // died part-way) may have been, so it gets its saved value back; that is a no-op if not.
      const untouched = new Set(applied.filter((s) => !s.ok).map((s) => s.name));
      const functions = (saved as LambdaSaved).functions.filter((f) => !untouched.has(f.name));
      const reserved = new Map(functions.map((f) => [f.name, f.reserved]));
      const lambda = await deps.lambda(accountId);
      return each(
        functions.map((f) => f.name),
        (name) => {
          const value = reserved.get(name) ?? null;
          return lambda.send(
            value === null
              ? new DeleteFunctionConcurrencyCommand({ FunctionName: name })
              : new PutFunctionConcurrencyCommand({ FunctionName: name, ReservedConcurrentExecutions: value }),
          );
        },
      );
    },
  };
}

function devRuntimeDriver(deps: StopSpendDeps): StopSpendDriver {
  const name = "mark8ly development runtime";
  // The workflow saves and checks ECS counts and Lambda concurrency itself; the dispatch is async.
  async function dispatch(action: DevRuntimeAction): Promise<SwitchStep[]> {
    try {
      await deps.dispatchDevRuntime(action);
      return [{ name, ok: true, detail: "requested" }];
    } catch (cause) {
      return [failed(name, cause)];
    }
  }
  return {
    describe: () => "Stop mark8ly development (ECS to 0, Lambda concurrency 0, saved by its dev-runtime workflow), and show the offline page",
    snapshot: async () => null,
    stop: () => dispatch("stop"),
    restore: () => dispatch("start"),
  };
}
