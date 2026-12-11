import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tesserix/aws-runtime/ssm-env", () => ({ ensureSsmEnv: vi.fn() }));
vi.mock("./parity-check", () => ({ EXIT_OK: 0, runParityCheckJob: vi.fn() }));

import { ensureSsmEnv } from "@tesserix/aws-runtime/ssm-env";

import { runParityCheckJob } from "./parity-check";
import { handler } from "./parity-lambda";

describe("parity Lambda handler", () => {
  beforeEach(() => {
    vi.mocked(ensureSsmEnv).mockResolvedValue(undefined);
  });

  it("loads the secrets first, then runs the job", async () => {
    vi.mocked(runParityCheckJob).mockResolvedValue(0);
    await expect(handler()).resolves.toEqual({ exitCode: 0 });
    expect(vi.mocked(ensureSsmEnv).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(runParityCheckJob).mock.invocationCallOrder[0]!,
    );
  });

  it("fails the invocation on a non-zero exit code", async () => {
    vi.mocked(runParityCheckJob).mockResolvedValue(2);
    await expect(handler()).rejects.toThrow("parity check exited 2");
  });

  it("does not run the job when the secrets cannot be loaded", async () => {
    vi.mocked(ensureSsmEnv).mockRejectedValue(new Error("ssm-env: /x: 400"));
    await expect(handler()).rejects.toThrow("ssm-env");
    expect(runParityCheckJob).not.toHaveBeenCalled();
  });
});
