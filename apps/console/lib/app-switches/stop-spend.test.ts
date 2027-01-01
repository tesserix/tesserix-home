import { describe, expect, it, vi } from "vitest";
import { DevRuntimeUnavailableError } from "@/lib/dev-runtime";
import { StopSpendRefused, stopSpendDriver, type StopSpendDeps } from "./stop-spend";

const ARN = (name: string) => `arn:aws:lambda:ap-south-1:326820228159:function:${name}`;
const SERVER = "yes-hospital-production-SiteServerApsouth1Function-bcfakmao";
const IMAGES = "yes-hospital-production-SiteImageOptimizerFunction-mcevdact";
const SUBSCRIBER = "SiteRevalidationEventsSubscriberRmbzetFunctionFunction-bdmnwvzd";
const SEEDER = "yes-hospital-production-SiteRevalidationSeederFunction-tkxrrktx";

type Cmd = { constructor: { name: string }; input: Record<string, unknown> };

function lambdaDeps(opts: { reserved?: Record<string, number>; fail?: Record<string, string>; pages?: string[][] } = {}) {
  const pages = opts.pages ?? [[SERVER, IMAGES, SUBSCRIBER, SEEDER]];
  const calls: [string, Record<string, unknown>][] = [];
  const tagging = {
    send: vi.fn(async (cmd: Cmd) => {
      calls.push([cmd.constructor.name, cmd.input]);
      const i = cmd.input.PaginationToken ? Number(cmd.input.PaginationToken) : 0;
      return {
        ResourceTagMappingList: pages[i].map((n) => ({ ResourceARN: ARN(n) })),
        PaginationToken: i + 1 < pages.length ? String(i + 1) : "",
      };
    }),
  };
  const lambda = {
    send: vi.fn(async (cmd: Cmd) => {
      const name = cmd.input.FunctionName as string;
      calls.push([cmd.constructor.name, cmd.input]);
      if (opts.fail?.[name]) throw Object.assign(new Error("nope"), { name: opts.fail[name] });
      if (cmd.constructor.name === "GetFunctionConcurrencyCommand") {
        return { ReservedConcurrentExecutions: opts.reserved?.[name] };
      }
      return {};
    }),
  };
  const deps: StopSpendDeps = {
    lambda: vi.fn(async () => lambda),
    tagging: vi.fn(async () => tagging),
    dispatchDevRuntime: vi.fn(async () => undefined),
  };
  return { deps, calls, lambda, tagging };
}

const yes = (deps: StopSpendDeps) => stopSpendDriver("lambda:yes-hospital:production", "326820228159", deps);

describe("the Lambda driver", () => {
  it("finds the app's functions by tag, leaves the deploy-time seeder alone, and saves each one's reserved concurrency", async () => {
    const { deps, calls } = lambdaDeps({ reserved: { [IMAGES]: 5 } });
    expect(await yes(deps).snapshot()).toEqual({
      functions: [
        { name: SERVER, reserved: null },
        { name: IMAGES, reserved: 5 },
        { name: SUBSCRIBER, reserved: null },
      ],
    });
    expect(calls[0]).toEqual([
      "GetResourcesCommand",
      {
        TagFilters: [
          { Key: "sst:app", Values: ["yes-hospital"] },
          { Key: "sst:stage", Values: ["production"] },
        ],
        ResourceTypeFilters: ["lambda:function"],
      },
    ]);
    expect(deps.lambda).toHaveBeenCalledWith("326820228159");
  });

  it("reads every page of the tag lookup", async () => {
    const { deps } = lambdaDeps({ pages: [[SERVER], [SUBSCRIBER]] });
    const saved = (await yes(deps).snapshot()) as { functions: { name: string }[] };
    expect(saved.functions.map((f) => f.name)).toEqual([SERVER, SUBSCRIBER]);
  });

  it("refuses when no function carries the app's tags", async () => {
    const { deps } = lambdaDeps({ pages: [[]] });
    await expect(yes(deps).snapshot()).rejects.toEqual(
      new StopSpendRefused("No functions tagged sst:app=yes-hospital were found."),
    );
  });

  it("stops each saved function, and one failure doesn't stop the rest", async () => {
    const { deps, calls } = lambdaDeps({ fail: { [IMAGES]: "TooManyRequestsException" } });
    const saved = { functions: [{ name: SERVER, reserved: null }, { name: IMAGES, reserved: 5 }, { name: SUBSCRIBER, reserved: null }] };
    expect(await yes(deps).stop(saved)).toEqual([
      { name: SERVER, ok: true },
      { name: IMAGES, ok: false, detail: "TooManyRequestsException" },
      { name: SUBSCRIBER, ok: true },
    ]);
    expect(calls.filter(([c]) => c === "PutFunctionConcurrencyCommand").map(([, i]) => i)).toEqual([
      { FunctionName: SERVER, ReservedConcurrentExecutions: 0 },
      { FunctionName: IMAGES, ReservedConcurrentExecutions: 0 },
      { FunctionName: SUBSCRIBER, ReservedConcurrentExecutions: 0 },
    ]);
  });

  it("restores the saved value: deletes where there was none, puts back a number, skips a stop that failed", async () => {
    const { deps, calls } = lambdaDeps();
    const saved = { functions: [{ name: SERVER, reserved: null }, { name: IMAGES, reserved: 5 }, { name: SUBSCRIBER, reserved: null }] };
    const applied = [{ name: SERVER, ok: true }, { name: IMAGES, ok: true }, { name: SUBSCRIBER, ok: false, detail: "AccessDeniedException" }];
    expect(await yes(deps).restore(saved, applied)).toEqual([
      { name: SERVER, ok: true },
      { name: IMAGES, ok: true },
    ]);
    expect(calls).toEqual([
      ["DeleteFunctionConcurrencyCommand", { FunctionName: SERVER }],
      ["PutFunctionConcurrencyCommand", { FunctionName: IMAGES, ReservedConcurrentExecutions: 5 }],
    ]);
  });

  it("restores every saved function when no steps were recorded (the stop died part-way)", async () => {
    const { deps, calls } = lambdaDeps();
    const saved = { functions: [{ name: SERVER, reserved: null }, { name: IMAGES, reserved: 5 }] };
    await yes(deps).restore(saved, []);
    expect(calls.map(([c, i]) => [c, i.FunctionName])).toEqual([
      ["DeleteFunctionConcurrencyCommand", SERVER],
      ["PutFunctionConcurrencyCommand", IMAGES],
    ]);
  });

  it("reports a failed restore step by the error's name", async () => {
    const { deps } = lambdaDeps({ fail: { [SERVER]: "AccessDeniedException" } });
    expect(await yes(deps).restore({ functions: [{ name: SERVER, reserved: null }] }, [])).toEqual([
      { name: SERVER, ok: false, detail: "AccessDeniedException" },
    ]);
  });

  it("describes exactly what it touches", () => {
    expect(yes(lambdaDeps().deps).describe()).toBe(
      "Set reserved concurrency 0 on yes-hospital's production Lambda functions (the revalidation seeder excepted) in account 326820228159, and show the offline page",
    );
  });
});

describe("the dev-runtime driver", () => {
  const dev = (deps: StopSpendDeps) => stopSpendDriver("dev-runtime:mark8ly", "737498657979", deps);

  it("asks mark8ly's workflow to stop, and to start on restore", async () => {
    const { deps } = lambdaDeps();
    const d = dev(deps);
    expect(await d.snapshot()).toBeNull();
    expect(await d.stop(null)).toEqual([{ name: "mark8ly development runtime", ok: true, detail: "requested" }]);
    expect(deps.dispatchDevRuntime).toHaveBeenLastCalledWith("stop");
    expect(await d.restore(null, [])).toEqual([{ name: "mark8ly development runtime", ok: true, detail: "requested" }]);
    expect(deps.dispatchDevRuntime).toHaveBeenLastCalledWith("start");
    expect(d.describe()).toBe("Stop mark8ly development (ECS to 0, Lambda concurrency 0, saved by its dev-runtime workflow), and show the offline page");
  });

  it("turns a dispatch failure into a failed step", async () => {
    const { deps } = lambdaDeps();
    deps.dispatchDevRuntime = vi.fn(async () => {
      throw new DevRuntimeUnavailableError();
    });
    expect(await dev(deps).stop(null)).toEqual([
      { name: "mark8ly development runtime", ok: false, detail: "DevRuntimeUnavailableError" },
    ]);
  });
});

it("refuses an unknown target", () => {
  expect(() => stopSpendDriver("ecs:tesserix", "1", lambdaDeps().deps)).toThrow(/unknown stop target/);
  expect(() => stopSpendDriver("dev-runtime:roamie", "1", lambdaDeps().deps)).toThrow(/unknown stop target/);
});
